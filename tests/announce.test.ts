// Pure announcer selection and tweet-composition rules: strict settled only,
// never exceeds X's raw 280-character limit, never puts quote marks around a
// normalised proposition, balances subjects outcome-blind, and prefers distinct
// source posts inside one batch.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { verifyManifest } from "../src/lib/published.ts";
import type { PublicClaim, ReleaseManifest } from "../src/lib/manifest.ts";
import {
  X_LIMIT,
  cardAlt,
  composeTweet,
  isStrictSettled,
  selectBackfill,
  selectNewSettled,
} from "../scripts/lib/announce.ts";

const fixture = (): ReleaseManifest =>
  verifyManifest(JSON.parse(fs.readFileSync("fixtures/release/manifest.json", "utf8")), { fixture: true });

function settledStub(overrides: {
  claim_id: string;
  subject_id: string;
  first_statement_date: string;
  outcome?: "supported" | "contradicted" | "mixed" | "unresolved" | "not_adjudicable";
  status?: "current" | "under_review" | "withdrawn";
  proposition?: string;
  postUrl?: string;
}): PublicClaim {
  const base = structuredClone(fixture().claims.find((c) => c.current?.status === "current")!);
  base.claim_id = overrides.claim_id;
  base.subject_id = overrides.subject_id;
  base.first_statement_date = overrides.first_statement_date;
  if (overrides.proposition) base.normalized_proposition = overrides.proposition;
  if (overrides.postUrl) base.occurrences[0].document.url = overrides.postUrl;
  base.current!.status = overrides.status ?? "current";
  base.current!.payload.outcome = overrides.outcome ?? "supported";
  return base;
}

test("only current strict settled claims are eligible to announce", () => {
  const m = fixture();
  const eligible = m.claims.filter(isStrictSettled).map((c) => c.claim_id);
  for (const c of m.claims) {
    const ok = eligible.includes(c.claim_id);
    if (!c.current || c.current.status !== "current") assert.equal(ok, false, `${c.claim_id} (${c.current?.status ?? "none"})`);
    else if (["supported", "contradicted", "mixed"].includes(c.current.payload.outcome)) assert.equal(ok, true, c.claim_id);
    else assert.equal(ok, false, `${c.claim_id} (${c.current.payload.outcome})`);
  }
  assert.equal(isStrictSettled(settledStub({ claim_id: "c-ur", subject_id: m.subjects[0].id, first_statement_date: "2026-10-01", outcome: "supported", status: "under_review" })), false);
  assert.equal(isStrictSettled(settledStub({ claim_id: "c-wd", subject_id: m.subjects[0].id, first_statement_date: "2026-10-01", outcome: "contradicted", status: "withdrawn" })), false);
  assert.equal(isStrictSettled(settledStub({ claim_id: "c-un", subject_id: m.subjects[0].id, first_statement_date: "2026-10-01", outcome: "unresolved" })), false);
  assert.equal(isStrictSettled(settledStub({ claim_id: "c-na", subject_id: m.subjects[0].id, first_statement_date: "2026-10-01", outcome: "not_adjudicable" })), false);
});

test("composeTweet respects raw 280-char limit even with long URLs and omits quote marks", () => {
  const m = fixture();
  const longProp = "A very long verified proposition about frontier model deployment and capital expenditure timelines that keeps adding specific technical clauses well past the usual tweet budget to confirm clean word-boundary clipping.";
  const c = settledStub({
    claim_id: "c-long-slug-example",
    subject_id: m.subjects[0].id,
    first_statement_date: "2026-11-24",
    outcome: "contradicted",
    proposition: longProp,
  });
  const url = "https://punditclaims.ai/claims/example-person-very-long-post-slug-title-that-keeps-going-5fdb59";
  const text = composeTweet(c, "Jane Doe", url);
  assert.ok(text.length <= X_LIMIT, `length ${text.length} exceeded ${X_LIMIT}`);
  assert.ok(text.startsWith("Jane Doe (2026-11-24) — Contradicted.\n\n"));
  assert.ok(text.endsWith(`\n\n${url}`));
  assert.ok(text.includes("…\n\n"));
  assert.equal(text.includes('"'), false, "normalised proposition is never wrapped in quotation marks");
  assert.ok(cardAlt("Pundit Claims", c, "Jane Doe").length <= 950);
});

test("selectBackfill balances subjects, prefers distinct posts, and skips already-announced claims", () => {
  const m = fixture();
  const [s1, s2] = m.subjects.map((s) => s.id);
  const manifest: ReleaseManifest = {
    ...m,
    claims: [
      settledStub({ claim_id: "a-new-1", subject_id: s1, first_statement_date: "2026-11-25", outcome: "supported", postUrl: "https://example.test/post-a1" }),
      settledStub({ claim_id: "a-new-2", subject_id: s1, first_statement_date: "2026-11-25", outcome: "contradicted", postUrl: "https://example.test/post-a1" }),
      settledStub({ claim_id: "a-older", subject_id: s1, first_statement_date: "2026-11-20", outcome: "mixed", postUrl: "https://example.test/post-a2" }),
      settledStub({ claim_id: "b-new-1", subject_id: s2, first_statement_date: "2026-11-24", outcome: "supported", postUrl: "https://example.test/post-b1" }),
      settledStub({ claim_id: "b-older", subject_id: s2, first_statement_date: "2026-11-18", outcome: "contradicted", postUrl: "https://example.test/post-b2" }),
    ],
  };

  // Fresh ledger: picks newest from s1 and newest from s2.
  assert.deepEqual(selectBackfill(manifest, new Set(), 2).map((c) => c.claim_id), ["a-new-1", "b-new-1"]);

  // When s1 already has 1 announced claim and s2 has 0, s2 goes first; picking 3 avoids duplicating post-a1 before trying post-a2.
  assert.deepEqual(
    selectBackfill(manifest, new Set(["a-new-1"]), 3).map((c) => c.claim_id),
    ["b-new-1", "a-new-2", "b-older"],
  );
  // Picking 2 from s1 alone prefers distinct posts (post-a1 then post-a2) over two from post-a1.
  const onlyS1: ReleaseManifest = { ...manifest, claims: manifest.claims.filter((c) => c.subject_id === s1) };
  assert.deepEqual(selectBackfill(onlyS1, new Set(), 2).map((c) => c.claim_id), ["a-new-1", "a-older"]);
});

test("selectNewSettled emits newly settled claims capped at limit and ignores previously settled or announced ones", () => {
  const m = fixture();
  const [s1, s2] = m.subjects.map((s) => s.id);
  const prev: ReleaseManifest = {
    ...m,
    claims: [
      settledStub({ claim_id: "old-settled", subject_id: s1, first_statement_date: "2026-11-01", outcome: "supported" }),
      settledStub({ claim_id: "was-unresolved", subject_id: s2, first_statement_date: "2026-11-10", outcome: "unresolved" }),
    ],
  };
  const cur: ReleaseManifest = {
    ...m,
    claims: [
      settledStub({ claim_id: "old-settled", subject_id: s1, first_statement_date: "2026-11-01", outcome: "supported" }),
      settledStub({ claim_id: "was-unresolved", subject_id: s2, first_statement_date: "2026-11-10", outcome: "contradicted" }),
      settledStub({ claim_id: "brand-new-1", subject_id: s1, first_statement_date: "2026-11-25", outcome: "supported", postUrl: "https://example.test/p1" }),
      settledStub({ claim_id: "brand-new-2", subject_id: s1, first_statement_date: "2026-11-24", outcome: "mixed", postUrl: "https://example.test/p2" }),
      settledStub({ claim_id: "still-unresolved", subject_id: s2, first_statement_date: "2026-11-26", outcome: "unresolved" }),
    ],
  };

  // Both was-unresolved (newly settled) and brand-new-1 are selected, balanced across subjects, capped at 2.
  assert.deepEqual(
    selectNewSettled(cur, prev, new Set(), 2).map((c) => c.claim_id),
    ["brand-new-1", "was-unresolved"],
  );
  // Already-announced claims are never emitted again.
  assert.deepEqual(
    selectNewSettled(cur, prev, new Set(["brand-new-1", "was-unresolved"]), 2).map((c) => c.claim_id),
    ["brand-new-2"],
  );
});
