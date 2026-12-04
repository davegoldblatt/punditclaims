// Pure selection and composition logic for announcing settled claims on social
// accounts. Generic across any register configuration: reads subjects, names,
// and outcomes from the release manifest and policy labels only.
import { earliestDay } from "../../src/lib/dates.ts";
import type { PublicClaim, ReleaseManifest } from "../../src/lib/manifest.ts";
import { OUTCOME_LABEL } from "../../src/policy.ts";

export const X_LIMIT = 280;
export const URL_WEIGHT = 23; // X counts every link as 23 characters
export const SETTLED_OUTCOMES = new Set(["supported", "contradicted", "mixed"]);

export type AnnouncedLedger = {
  note: string;
  posted: Record<string, string>;
};

// Strict settled claims only: a current (not withdrawn, not under review)
// assessment whose outcome is Supported, Contradicted, or Mixed. Unresolved,
// uncheckable, held, and probable calls are never pushed to followers.
export function isStrictSettled(c: PublicClaim): boolean {
  return !!c.current && c.current.status === "current" && SETTLED_OUTCOMES.has(c.current.payload.outcome);
}

// Person, date, and verdict first, then the verified proposition (no quotation
// marks, since normalized_proposition is our reading, not a verbatim excerpt),
// then the link. Trim the proposition at a word boundary if the raw text would
// exceed X's 280-character limit (the posting action checks raw length).
export function composeTweet(c: PublicClaim, personName: string, url: string): string {
  const outcome = c.current!.payload.outcome;
  const head = `${personName} (${c.first_statement_date}) — ${OUTCOME_LABEL[outcome]}.`;
  const sep = "\n\n";
  const room = X_LIMIT - Math.max(URL_WEIGHT, url.length) - head.length - sep.length * 2;
  let body = c.normalized_proposition.replace(/\s+/g, " ").trim();
  if (room <= 1) return `${head}${sep}${url}`.slice(0, X_LIMIT);
  if (body.length > room) {
    const cut = room - 1;
    const prefix = body.slice(0, cut);
    const space = prefix.lastIndexOf(" ");
    body = prefix.slice(0, space >= Math.min(24, cut) ? space : cut).replace(/[\s,;:]+$/, "") + "…";
  }
  return `${head}${sep}${body}${sep}${url}`;
}

export function cardAlt(siteName: string, c: PublicClaim, personName: string): string {
  const label = OUTCOME_LABEL[c.current!.payload.outcome];
  const raw = `${siteName} share card: ${personName} (${c.first_statement_date}), ${label} — ${c.normalized_proposition}`;
  return raw.length <= 950 ? raw : `${raw.slice(0, 949).trimEnd()}…`;
}

const byNewest = (a: PublicClaim, b: PublicClaim): number =>
  earliestDay(b.first_statement_date).localeCompare(earliestDay(a.first_statement_date)) || a.claim_id.localeCompare(b.claim_id);

const postUrlOf = (c: PublicClaim): string => c.occurrences[0]?.document.url ?? c.claim_id;

// Round-robin across subjects (outcome-blind, newest statement first within
// each subject), preferring distinct source posts inside a single batch so one
// essay does not produce multiple posts on the same day.
function pickBalanced(
  candidates: PublicClaim[],
  subjectOrder: string[],
  limit: number,
): PublicClaim[] {
  if (limit <= 0 || candidates.length === 0) return [];
  const queues = new Map<string, PublicClaim[]>();
  for (const s of subjectOrder) queues.set(s, []);
  for (const c of candidates) {
    const q = queues.get(c.subject_id);
    if (q) q.push(c);
    else queues.set(c.subject_id, [c]);
  }
  for (const q of queues.values()) q.sort(byNewest);

  const order = [...queues.keys()];
  const chosen: PublicClaim[] = [];
  const usedPosts = new Set<string>();

  while (chosen.length < limit) {
    let pickedInRound = false;
    for (const s of order) {
      if (chosen.length >= limit) break;
      const q = queues.get(s)!;
      if (!q.length) continue;
      let idx = q.findIndex((c) => !usedPosts.has(postUrlOf(c)));
      if (idx < 0) idx = 0;
      const [item] = q.splice(idx, 1);
      chosen.push(item);
      usedPosts.add(postUrlOf(item));
      pickedInRound = true;
    }
    if (!pickedInRound) break;
  }
  return chosen;
}

// Claims newly strict-settled in `current` relative to `previous` (not already
// announced). Capped at `limit` (default 2) so a large release never floods X;
// the daily drip picks up any overflow.
export function selectNewSettled(
  current: ReleaseManifest,
  previous: ReleaseManifest | null,
  already: ReadonlySet<string>,
  limit = 2,
): PublicClaim[] {
  const prevSettled = new Set(
    (previous?.claims ?? []).filter(isStrictSettled).map((c) => c.claim_id),
  );
  const fresh = current.claims.filter(
    (c) => isStrictSettled(c) && !already.has(c.claim_id) && !prevSettled.has(c.claim_id),
  );
  return pickBalanced(fresh, subjectOrderByAnnounced(current, already), limit);
}

// Next `count` never-announced strict-settled claims for the daily drip:
// strictly outcome-blind, ordered newest-first per subject, rotating subjects
// starting with whoever has the fewest already-announced claims.
export function selectBackfill(
  manifest: ReleaseManifest,
  already: ReadonlySet<string>,
  count: number,
): PublicClaim[] {
  const pool = manifest.claims.filter((c) => isStrictSettled(c) && !already.has(c.claim_id));
  return pickBalanced(pool, subjectOrderByAnnounced(manifest, already), count);
}

function subjectOrderByAnnounced(manifest: ReleaseManifest, already: ReadonlySet<string>): string[] {
  const counts = new Map<string, number>(manifest.subjects.map((s) => [s.id, 0]));
  for (const c of manifest.claims) {
    if (already.has(c.claim_id) && counts.has(c.subject_id)) {
      counts.set(c.subject_id, (counts.get(c.subject_id) ?? 0) + 1);
    }
  }
  const index = new Map(manifest.subjects.map((s, i) => [s.id, i]));
  return manifest.subjects
    .map((s) => s.id)
    .sort((a, b) => (counts.get(a) ?? 0) - (counts.get(b) ?? 0) || (index.get(a) ?? 0) - (index.get(b) ?? 0));
}
