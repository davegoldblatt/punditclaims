// Announce strict settled claims: find claims newly settled by a release (or
// pick the next never-announced settled claims for the daily drip), wait until
// their live pages return 200, render each claim's 1200x630 share card PNG
// locally (ADR 0004 keeps static per-claim PNGs out of dist/), and write the
// posts the workflow sends.
//
//   node --no-warnings scripts/announce.ts --before <sha> --after <sha>
//   node --no-warnings scripts/announce.ts --claim <id>[,<id>]
//   node --no-warnings scripts/announce.ts --backfill <n>
//   node --no-warnings scripts/announce.ts --record <id>[,<id>]
//
// Flags: --no-wait (skip the live check), --force (ignore the ledger),
//        --out <dir> (default .runs/announce)
//
// research/announced.json is the ledger of claim ids already posted; every
// mode skips them unless --force is passed, and the workflow appends posted ids.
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

const LEDGER = "research/announced.json";
const MAX_PER_RELEASE = 2;

type Post = { id: string; url: string; text: string; image: string; alt: string };

function arg(name: string): string | null {
  const i = process.argv.indexOf(name);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : null;
}
const flag = (name: string) => process.argv.includes(name);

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

async function main(): Promise<void> {
  if (arg("--record")) return record(arg("--record")!.split(",").map((s) => s.trim()));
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
    throw new Error("pass --before <sha> --after <sha>, --claim <id>, --backfill <n>, or --record <id>");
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
