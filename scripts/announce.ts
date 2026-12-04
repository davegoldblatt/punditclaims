// Announce strict settled claims: find claims newly settled by a release (or
// pick the next never-announced settled claims for the daily drip), wait until
// their live pages return 200, render each claim's 1200x630 share card PNG
// locally (ADR 0004 keeps static per-claim PNGs out of dist/), post to X via
// OAuth 2.0 (native PNG media upload + alt text + create post), and record
// accepted claim ids in research/announced.json.
//
//   node --no-warnings scripts/announce.ts --before <sha> --after <sha>
//   node --no-warnings scripts/announce.ts --claim <id>[,<id>]
//   node --no-warnings scripts/announce.ts --backfill <n>
//   node --no-warnings scripts/announce.ts --verify-auth [--force-refresh]
//   node --no-warnings scripts/announce.ts --post <posts.json> [--posted-dir posted]
//   node --no-warnings scripts/announce.ts --record <id>[,<id>]
//
// Flags: --no-wait (skip the live check), --force (ignore the ledger),
//        --out <dir> (default .runs/announce)
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { FIXTURE_MODE, loadRelease, verifyManifest } from "../src/lib/published.ts";
import type { PublicClaim, ReleaseManifest } from "../src/lib/manifest.ts";
import { renderClaimCard } from "../src/og/render.ts";
import { KIND_LABEL, OUTCOME_LABEL } from "../src/policy.ts";
import { SITE } from "../src/site.ts";
import {
  cardAlt,
  composeTweet,
  isStrictSettled,
  selectBackfill,
  selectNewSettled,
  type AnnouncedLedger,
} from "./lib/announce.ts";
import {
  createPost,
  ensureFreshToken,
  me,
  setMediaAltText,
  uploadMedia,
  xConfigFromEnv,
} from "./lib/x-api.ts";

const LEDGER = "research/announced.json";
const MAX_PER_RELEASE = 2;

type Post = { id: string; url: string; text: string; image: string; alt: string };

function arg(name: string): string | null {
  const i = process.argv.indexOf(name);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : null;
}
const flag = (name: string) => process.argv.includes(name);

function persistTokenToR2IfConfigured(tokenFile: string): void {
  if (!process.env.R2_ACCESS_KEY_ID || !process.env.R2_SECRET_ACCESS_KEY || !process.env.R2_ENDPOINT) return;
  execFileSync("bash", ["scripts/ci/x-login.sh", "save"], {
    stdio: "inherit",
    env: { ...process.env, PC_X_TOKEN_FILE: tokenFile, PC_X_TOKEN_DIR: path.dirname(tokenFile) },
  });
}

function gitShow(spec: string): string | null {
  try {
    return execFileSync("git", ["show", spec], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  } catch {
    return null;
  }
}

function releaseChanged(before: string, after: string): boolean {
  if (/^0+$/.test(before) || before === after) return false;
  const out = execFileSync("git", ["diff", "--name-only", before, after, "--", "data/current-release.json"], { encoding: "utf8" }).trim();
  return out.length > 0;
}

function loadPreviousManifest(before: string, current: ReleaseManifest): ReleaseManifest | null {
  const ptrRaw = gitShow(`${before}:data/current-release.json`);
  const prevId = ptrRaw ? (JSON.parse(ptrRaw) as { release_id?: string }).release_id : current.predecessor_release_id;
  if (!prevId) return null;
  const diskPath = path.join("data/releases", prevId, "manifest.json");
  if (fs.existsSync(diskPath)) {
    return verifyManifest(JSON.parse(fs.readFileSync(diskPath, "utf8")), { fixture: false });
  }
  const gitRaw = gitShow(`${before}:data/releases/${prevId}/manifest.json`);
  if (!gitRaw) return null;
  return verifyManifest(JSON.parse(gitRaw), { fixture: false });
}

function readLedger(): AnnouncedLedger {
  if (!fs.existsSync(LEDGER)) {
    return {
      note: "Claim ids already posted to the social accounts, with the date. The announcer skips these; the daily backfill drip posts a few of the rest.",
      posted: {},
    };
  }
  return JSON.parse(fs.readFileSync(LEDGER, "utf8")) as AnnouncedLedger;
}

function record(ids: string[]): void {
  const clean = ids.filter(Boolean);
  const ledger = readLedger();
  const today = new Date().toISOString().slice(0, 10);
  let added = 0;
  for (const id of clean) {
    if (!ledger.posted[id]) {
      ledger.posted[id] = today;
      added++;
    }
  }
  fs.mkdirSync(path.dirname(LEDGER), { recursive: true });
  fs.writeFileSync(LEDGER, JSON.stringify(ledger, null, 2) + "\n");
  console.log(`recorded ${added} new id(s) (${clean.length} passed) in ${LEDGER}`);
}

async function waitLive(url: string, minutes: number): Promise<boolean> {
  const until = Date.now() + minutes * 60_000;
  while (Date.now() < until) {
    try {
      const r = await fetch(url, { method: "HEAD", redirect: "manual", signal: AbortSignal.timeout(15_000) });
      if (r.status === 200) return true;
    } catch { /* retry until timeout */ }
    await new Promise((r) => setTimeout(r, 15_000));
  }
  return false;
}

async function verifyAuth(): Promise<void> {
  const cfg = xConfigFromEnv({ onTokenSaved: persistTokenToR2IfConfigured });
  if (!cfg) throw new Error("X OAuth 2.0 is not configured (need X_CLIENT_ID and PC_X_TOKEN_FILE)");
  const tok = await ensureFreshToken(cfg, { forceRefresh: flag("--force-refresh") });
  const who = await me(cfg);
  if (SITE.x && who.username.toLowerCase() !== SITE.x.toLowerCase()) {
    throw new Error(`X token belongs to @${who.username}, expected @${SITE.x}`);
  }
  console.log(`X OAuth 2.0 verified: @${who.username} (id ${who.id}, followers ${who.followers ?? "unknown"}, expires ${tok.expires_at})`);
}

async function postAll(postsPath: string): Promise<void> {
  const posts = JSON.parse(fs.readFileSync(postsPath, "utf8")) as Post[];
  if (!posts.length) { console.log("0 posts to publish"); return; }
  const cfg = xConfigFromEnv({ onTokenSaved: persistTokenToR2IfConfigured });
  if (!cfg) throw new Error("X OAuth 2.0 is not configured (need X_CLIENT_ID and PC_X_TOKEN_FILE)");
  const postedDir = arg("--posted-dir") ?? "posted";
  fs.mkdirSync(postedDir, { recursive: true });

  const who = await me(cfg);
  if (SITE.x && who.username.toLowerCase() !== SITE.x.toLowerCase()) {
    throw new Error(`refusing to post: X token belongs to @${who.username}, expected @${SITE.x}`);
  }
  console.log(`posting ${posts.length} claim(s) as @${who.username}`);

  let failed = 0;
  for (const p of posts) {
    try {
      const mediaIds: string[] = [];
      if (p.image) {
        if (!fs.existsSync(p.image)) throw new Error(`share card missing: ${p.image}`);
        const mediaId = await uploadMedia(cfg, fs.readFileSync(p.image));
        if (p.alt) await setMediaAltText(cfg, mediaId, p.alt);
        mediaIds.push(mediaId);
      }
      const created = await createPost(cfg, p.text, mediaIds);
      const postUrl = `https://x.com/${who.username}/status/${created.id}`;
      // Record acceptance immediately so even a subsequent failure never drops a live post.
      fs.writeFileSync(path.join(postedDir, p.id), `${postUrl}\n`);
      console.log(`posted ${p.id} -> ${postUrl}`);
    } catch (err) {
      failed++;
      console.error(`failed to post ${p.id}: ${(err as Error).message}`);
    }
  }
  if (failed > 0) throw new Error(`${failed} of ${posts.length} post(s) failed`);
}

async function main(): Promise<void> {
  if (arg("--record")) return record(arg("--record")!.split(",").map((s) => s.trim()));
  if (flag("--verify-auth")) return verifyAuth();
  if (arg("--post")) return postAll(arg("--post")!);

  const out = arg("--out") ?? ".runs/announce";
  fs.mkdirSync(out, { recursive: true });
  const manifest = loadRelease();
  if (!manifest) {
    fs.writeFileSync(path.join(out, "posts.json"), "[]\n");
    console.log("no current release; 0 posts written");
    return;
  }

  const ledger = readLedger();
  const already = new Set(Object.keys(ledger.posted));
  const byId = new Map(manifest.claims.map((c) => [c.claim_id, c]));
  const nameOf = new Map(manifest.subjects.map((s) => [s.id, s.name]));
  const force = flag("--force");

  let selected: PublicClaim[] = [];
  if (arg("--claim")) {
    const ids = arg("--claim")!.split(",").map((s) => s.trim()).filter(Boolean);
    for (const id of ids) {
      if (!force && already.has(id)) {
        console.log(`skip ${id}: already announced on ${ledger.posted[id]}`);
        continue;
      }
      const c = byId.get(id);
      if (!c) { console.log(`skip ${id}: not in current release`); continue; }
      if (!isStrictSettled(c)) {
        const state = !c.current ? "withdrawn" : `${c.current.status}/${c.current.payload.outcome}`;
        console.log(`skip ${id}: ${state}, only strict settled claims are announced`);
        continue;
      }
      selected.push(c);
    }
  } else if (arg("--before") && arg("--after")) {
    const before = arg("--before")!;
    const after = arg("--after")!;
    if (!releaseChanged(before, after)) {
      console.log(`no release change between ${before.slice(0, 9)} and ${after.slice(0, 9)}; nothing to announce`);
    } else {
      const prev = loadPreviousManifest(before, manifest);
      selected = selectNewSettled(manifest, prev, force ? new Set() : already, MAX_PER_RELEASE);
      console.log(`release diff: ${selected.length} newly settled claim(s) selected (cap ${MAX_PER_RELEASE})`);
    }
  } else if (arg("--backfill") !== null) {
    const n = Number(arg("--backfill"));
    if (!Number.isFinite(n) || n < 0) throw new Error(`invalid --backfill count: ${arg("--backfill")}`);
    const totalRemaining = manifest.claims.filter((c) => isStrictSettled(c) && (force || !already.has(c.claim_id))).length;
    selected = selectBackfill(manifest, force ? new Set() : already, Math.floor(n));
    console.log(`backfill: ${selected.length} of ${totalRemaining} never-announced strict settled claims`);
  } else {
    throw new Error("pass --before <sha> --after <sha>, --claim <id>, --backfill <n>, --verify-auth, --post <file>, or --record <id>");
  }

  const host = new URL(SITE.origin).host;
  const posts: Post[] = [];
  for (const c of selected) {
    const url = `${SITE.origin}/claims/${c.claim_id}`;
    if (!flag("--no-wait")) {
      const live = await waitLive(url, 12);
      if (!live) {
        console.log(`skip ${c.claim_id}: page not live after 12 minutes (${url})`);
        continue;
      }
    }
    const person = nameOf.get(c.subject_id) ?? c.subject_id;
    const outcome = c.current!.payload.outcome;
    const png = await renderClaimCard({
      person,
      kind: KIND_LABEL[c.kind],
      proposition: c.normalized_proposition,
      label: OUTCOME_LABEL[outcome],
      flags: [],
      said: c.first_statement_date,
      evidenceAsOf: c.current!.payload.evaluation_as_of,
      synthetic: FIXTURE_MODE,
      host,
    });
    const image = path.join(out, `${c.claim_id}.png`);
    fs.writeFileSync(image, png);
    posts.push({
      id: c.claim_id,
      url,
      text: composeTweet(c, person, url),
      image,
      alt: cardAlt(SITE.name, c, person),
    });
  }

  fs.writeFileSync(path.join(out, "posts.json"), JSON.stringify(posts, null, 2) + "\n");
  for (const p of posts) console.log(`post ${p.id} (${p.text.length} chars, card ${p.image})\n${p.text}\n`);
  console.log(`${posts.length} post(s) written to ${out}/posts.json`);
}

main().catch((err) => { console.error(err?.stack ?? err); process.exit(1); });
