// Publish a custom-copy editorial post (e.g., single receipt, 2-card diptych,
// open-horizon spotlight, or quote-tweet) plus optional delayed self-reply
// footnotes via X API v2 OAuth 2.0.
//
// Renders 1200x630 PNG share cards directly from the current release manifest
// (including unresolved claims), verifies account identity, checks recent posts
// for idempotency before creating, verifies media/reply readback, and persists
// rotated refresh tokens back to private R2 immediately.
//
//   node --no-warnings scripts/post-receipt.ts \
//     --claims <id1[,id2]> \
//     --main "<main post text>" \
//     [--footnote "<[1] self-reply text>"] \
//     [--footnote2 "<[2] self-reply text>"] \
//     [--quote <tweet_id>] \
//     [--delay 300] \
//     [--dry-run]
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { FIXTURE_MODE, loadRelease } from "../src/lib/published.ts";
import { renderClaimCard } from "../src/og/render.ts";
import { KIND_LABEL, OUTCOME_LABEL } from "../src/policy.ts";
import { SITE } from "../src/site.ts";
import { cardAlt } from "./lib/announce.ts";
import {
  createPost,
  ensureFreshToken,
  getPost,
  me,
  ownPosts,
  setMediaAltText,
  uploadMedia,
  xConfigFromEnv,
} from "./lib/x-api.ts";

function arg(name: string): string {
  const i = process.argv.indexOf(name);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : "";
}
const flag = (name: string) => process.argv.includes(name);

function persistTokenToR2IfConfigured(tokenFile: string): void {
  if (!process.env.R2_ACCESS_KEY_ID || !process.env.R2_SECRET_ACCESS_KEY || !process.env.R2_ENDPOINT) return;
  execFileSync("bash", ["scripts/ci/x-login.sh", "save"], {
    stdio: "inherit",
    env: { ...process.env, PC_X_TOKEN_FILE: tokenFile, PC_X_TOKEN_DIR: path.dirname(tokenFile) },
  });
}

function writeGitHubOutput(key: string, value: string): void {
  const out = process.env.GITHUB_OUTPUT;
  if (out) fs.appendFileSync(out, `${key}=${value}\n`);
}

async function renderCards(claimIds: string[], outDir: string): Promise<{ id: string; image: string; alt: string }[]> {
  if (!claimIds.length) return [];
  const manifest = loadRelease();
  if (!manifest) throw new Error("no current release manifest available to render cards");
  const byId = new Map(manifest.claims.map((c) => [c.claim_id, c]));
  const nameOf = new Map(manifest.subjects.map((s) => [s.id, s.name]));
  const host = new URL(SITE.origin).host;
  fs.mkdirSync(outDir, { recursive: true });

  const cards: { id: string; image: string; alt: string }[] = [];
  for (const id of claimIds) {
    const c = byId.get(id);
    if (!c) throw new Error(`claim not found in current release: ${id}`);
    const person = nameOf.get(c.subject_id) ?? c.subject_id;
    const outcome = c.current?.payload.outcome ?? "unresolved";
    const png = await renderClaimCard({
      person,
      kind: KIND_LABEL[c.kind],
      proposition: c.normalized_proposition,
      label: OUTCOME_LABEL[outcome],
      flags: [],
      said: c.first_statement_date,
      evidenceAsOf: c.current?.payload.evaluation_as_of ?? null,
      synthetic: FIXTURE_MODE,
      host,
    });
    const image = path.join(outDir, `${id}.png`);
    fs.writeFileSync(image, png);
    const alt = c.current
      ? cardAlt(SITE.name, c, person)
      : `${SITE.name} share card. ${person} (${c.first_statement_date}), ${OUTCOME_LABEL[outcome]}: ${c.normalized_proposition}`.slice(0, 990);
    cards.push({ id, image, alt });
  }
  return cards;
}

async function main(): Promise<void> {
  const claimsRaw = (arg("--claims") || process.env.RECEIPT_CLAIMS || "").trim();
  const mainText = (arg("--main") || process.env.RECEIPT_MAIN_TEXT || "").trim();
  const foot1 = (arg("--footnote") || process.env.RECEIPT_FOOTNOTE_TEXT || "").trim();
  const foot2 = (arg("--footnote2") || process.env.RECEIPT_FOOTNOTE2_TEXT || "").trim();
  const quoteId = (arg("--quote") || process.env.RECEIPT_QUOTE_TWEET_ID || "").trim();
  const delaySec = Math.max(0, Math.min(900, Number(arg("--delay") || process.env.RECEIPT_DELAY_SECONDS || "300") || 0));
  const dryRun = flag("--dry-run") || process.env.DRY_RUN === "true";
  const outDir = arg("--out") || ".runs/receipt";

  if (!mainText) throw new Error("missing --main (or RECEIPT_MAIN_TEXT)");
  if (mainText.length > 280) throw new Error(`main text exceeds 280 chars (${mainText.length})`);
  if (foot1.length > 280) throw new Error(`footnote 1 exceeds 280 chars (${foot1.length})`);
  if (foot2.length > 280) throw new Error(`footnote 2 exceeds 280 chars (${foot2.length})`);
  if (quoteId && !/^\d+$/.test(quoteId)) throw new Error(`invalid --quote tweet id: ${quoteId}`);

  const claimIds = claimsRaw ? claimsRaw.split(",").map((s) => s.trim()).filter(Boolean) : [];
  if (claimIds.length > 4) throw new Error(`X allows at most 4 images per post (got ${claimIds.length})`);

  const cards = await renderCards(claimIds, outDir);
  console.log(`Rendered ${cards.length} card(s) to ${outDir}`);
  for (const card of cards) console.log(`  card ${card.id}: ${card.image} (alt: ${card.alt.slice(0, 90)})`);
  console.log(`\n=== MAIN (${mainText.length} chars) ===\n${mainText}`);
  if (foot1) console.log(`\n=== FOOTNOTE 1 (${foot1.length} chars, delay ${delaySec}s) ===\n${foot1}`);
  if (foot2) console.log(`\n=== FOOTNOTE 2 (${foot2.length} chars) ===\n${foot2}`);
  if (quoteId) console.log(`\n=== QUOTE TARGET ===\n${quoteId}`);

  const cfg = xConfigFromEnv({ onTokenSaved: persistTokenToR2IfConfigured });
  if (dryRun) {
    if (cfg) {
      await ensureFreshToken(cfg);
      const who = await me(cfg);
      if (SITE.x && who.username.toLowerCase() !== SITE.x.toLowerCase()) {
        throw new Error(`X token belongs to @${who.username}, expected @${SITE.x}`);
      }
      console.log(`\nDRY RUN: X OAuth 2.0 verified for @${who.username}; nothing posted.`);
    } else {
      console.log("\nDRY RUN: cards rendered and payloads checked (X OAuth not configured); nothing posted.");
    }
    return;
  }

  if (!cfg) throw new Error("X OAuth 2.0 is not configured (need X_CLIENT_ID and PC_X_TOKEN_FILE)");
  const who = await me(cfg);
  if (SITE.x && who.username.toLowerCase() !== SITE.x.toLowerCase()) {
    throw new Error(`refusing to post: X token belongs to @${who.username}, expected @${SITE.x}`);
  }
  const statusUrl = (id: string) => `https://x.com/${who.username}/status/${id}`;

  // Idempotent lookup: reuse an identical recent post instead of double-posting on retry.
  const recent = await ownPosts(cfg, who.id, 30);
  const existingMain = recent.find((p) => p.text === mainText || p.text.startsWith(`${mainText} https://t.co/`));
  let mainId: string;
  if (existingMain) {
    mainId = existingMain.id;
    console.log(`Reusing existing main post: ${statusUrl(mainId)}`);
  } else {
    const mediaIds: string[] = [];
    for (const card of cards) {
      const mid = await uploadMedia(cfg, fs.readFileSync(card.image));
      await setMediaAltText(cfg, mid, card.alt);
      mediaIds.push(mid);
    }
    const created = await createPost(cfg, mainText, mediaIds, quoteId ? { quoteTweetId: quoteId } : {});
    mainId = created.id;
    console.log(`Posted main: ${statusUrl(mainId)}`);
  }

  const liveMain = await getPost(cfg, mainId);
  if (liveMain.author_id && liveMain.author_id !== who.id) {
    throw new Error(`main post author mismatch: expected ${who.id}, got ${liveMain.author_id}`);
  }
  if (cards.length > 0 && liveMain.media.length < cards.length) {
    throw new Error(`expected ${cards.length} attached media item(s), got ${liveMain.media.length}`);
  }
  writeGitHubOutput("post_id", mainId);
  writeGitHubOutput("post_url", statusUrl(mainId));

  const footnotes = [foot1, foot2].filter(Boolean);
  const footUrls: string[] = [];
  if (footnotes.length > 0) {
    if (delaySec > 0) {
      const createdMs = liveMain.created_at ? Date.parse(liveMain.created_at) : Date.now();
      const remainingMs = Math.max(0, createdMs + delaySec * 1000 - Date.now());
      if (remainingMs > 0) {
        console.log(`Waiting ${Math.ceil(remainingMs / 1000)}s before posting footnote self-reply...`);
        await new Promise((r) => setTimeout(r, remainingMs));
      }
    }
    let parentId = mainId;
    const latest = await ownPosts(cfg, who.id, 30);
    for (let idx = 0; idx < footnotes.length; idx++) {
      const text = footnotes[idx];
      const prefix = text.split(" https://")[0];
      const existingFoot = latest.find(
        (p) =>
          p.referenced_tweets?.some((ref) => ref.type === "replied_to" && ref.id === parentId) &&
          p.text.startsWith(prefix),
      );
      let footId: string;
      if (existingFoot) {
        footId = existingFoot.id;
        console.log(`Reusing existing footnote ${idx + 1}: ${statusUrl(footId)}`);
      } else {
        const accepted = await createPost(cfg, text, [], { replyToId: parentId });
        footId = accepted.id;
        console.log(`Posted footnote ${idx + 1}: ${statusUrl(footId)}`);
      }
      const liveFoot = await getPost(cfg, footId);
      const linkedParent = liveFoot.referenced_tweets?.some((ref) => ref.type === "replied_to" && ref.id === parentId);
      if (liveFoot.author_id && liveFoot.author_id !== who.id) {
        throw new Error(`footnote ${idx + 1} author mismatch`);
      }
      if (!linkedParent) {
        throw new Error(`footnote ${idx + 1} (${footId}) is not linked as a reply to ${parentId}`);
      }
      footUrls.push(statusUrl(footId));
      writeGitHubOutput(idx === 0 ? "footnote_url" : `footnote${idx + 1}_url`, statusUrl(footId));
      parentId = footId;
    }
  }

  const summary = {
    post_id: mainId,
    post_url: statusUrl(mainId),
    footnote_url: footUrls[0] ?? null,
    footnote2_url: footUrls[1] ?? null,
    claims: claimIds,
  };
  console.log(`\nRECEIPT_JSON=${JSON.stringify(summary)}`);
}

main().catch((err) => { console.error(err?.stack ?? err); process.exit(1); });
