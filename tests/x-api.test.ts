// X API v2 OAuth 2.0 client tests against a local mock HTTP server:
// token expiry/renewal, refresh-token rotation + immediate persistence,
// confidential vs public client auth headers, 401 retry, media upload + alt
// text + post creation payloads, and digest reads.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  classifyXPost,
  createPost,
  ensureFreshToken,
  getPost,
  isExpired,
  me,
  mentions,
  ownPosts,
  readTokenBundle,
  setMediaAltText,
  uploadMedia,
  writeTokenBundle,
  type XOAuthConfig,
} from "../scripts/lib/x-api.ts";

type Recorded = { method: string; url: string; headers: http.IncomingHttpHeaders; body: string };

async function withMockServer(
  handler: (req: Recorded, res: http.ServerResponse) => void,
  fn: (baseUrl: string, requests: Recorded[]) => Promise<void>,
): Promise<void> {
  const requests: Recorded[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const rec: Recorded = {
        method: req.method ?? "GET",
        url: req.url ?? "/",
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      };
      requests.push(rec);
      handler(rec, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as { port: number };
  try {
    await fn(`http://127.0.0.1:${addr.port}`, requests);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function makeTempToken(bundle: Record<string, unknown>): { dir: string; file: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pc-x-test-"));
  const file = path.join(dir, "oauth2.json");
  fs.writeFileSync(file, JSON.stringify(bundle));
  return { dir, file };
}

test("token renewal rotates refresh_token, uses Basic auth for confidential clients, and triggers onTokenSaved", async () => {
  const { dir, file } = makeTempToken({
    access_token: "old-access",
    refresh_token: "old-refresh",
    expires_at: "2020-01-01T00:00:00Z",
  });
  let savedCount = 0;
  try {
    await withMockServer((req, res) => {
      assert.equal(req.method, "POST");
      assert.equal(req.url, "/2/oauth2/token");
      assert.equal(req.headers.authorization, `Basic ${Buffer.from("cid-1:csec-1").toString("base64")}`);
      const params = new URLSearchParams(req.body);
      assert.equal(params.get("grant_type"), "refresh_token");
      assert.equal(params.get("refresh_token"), "old-refresh");
      assert.equal(params.get("client_id"), null);
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
        access_token: "new-access",
        refresh_token: "new-refresh",
        expires_in: 7200,
        token_type: "bearer",
      }));
    }, async (apiBase) => {
      const cfg: XOAuthConfig = { clientId: "cid-1", clientSecret: "csec-1", tokenFile: file, apiBase, onTokenSaved: () => { savedCount++; } };
      assert.equal(isExpired(readTokenBundle(file)), true);
      const next = await ensureFreshToken(cfg);
      assert.equal(next.access_token, "new-access");
      assert.equal(next.refresh_token, "new-refresh");
      assert.equal(isExpired(next), false);
      assert.equal(savedCount, 1);
      assert.equal(readTokenBundle(file).refresh_token, "new-refresh");
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("public client sends client_id in body, retries once on 401, and refuses missing refresh_token", async () => {
  const { dir, file } = makeTempToken({
    access_token: "stale-access",
    refresh_token: "ref-1",
    expires_at: "2099-01-01T00:00:00Z",
  });
  try {
    assert.throws(() => writeTokenBundle(file, { access_token: "x", refresh_token: "", expires_at: "2099-01-01T00:00:00Z" }), /refresh_token/);
    let meCalls = 0;
    await withMockServer((req, res) => {
      if (req.url?.startsWith("/2/users/me")) {
        meCalls++;
        if (req.headers.authorization === "Bearer stale-access") {
          res.writeHead(401, { "Content-Type": "application/json" }).end(JSON.stringify({ title: "Unauthorized" }));
          return;
        }
        assert.equal(req.headers.authorization, "Bearer fresh-access");
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
          data: { id: "42", username: "botacct", public_metrics: { followers_count: 7 } },
        }));
        return;
      }
      if (req.url === "/2/oauth2/token") {
        assert.equal(req.headers.authorization, undefined);
        const params = new URLSearchParams(req.body);
        assert.equal(params.get("client_id"), "pub-cid");
        assert.equal(params.get("refresh_token"), "ref-1");
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
          access_token: "fresh-access",
          refresh_token: "ref-2",
          expires_in: 7200,
        }));
        return;
      }
      res.writeHead(404).end();
    }, async (apiBase) => {
      const cfg: XOAuthConfig = { clientId: "pub-cid", clientSecret: null, tokenFile: file, apiBase };
      const who = await me(cfg);
      assert.deepEqual(who, { id: "42", username: "botacct", followers: 7 });
      assert.equal(meCalls, 2);
      assert.equal(readTokenBundle(file).refresh_token, "ref-2");
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("media upload, alt text, post creation, and digest reads use exact X API v2 OAuth 2.0 payloads", async () => {
  const { dir, file } = makeTempToken({
    access_token: "tok-live",
    refresh_token: "ref-live",
    expires_at: "2099-01-01T00:00:00Z",
  });
  try {
    await withMockServer((req, res) => {
      assert.equal(req.headers.authorization, "Bearer tok-live");
      if (req.url === "/2/media/upload") {
        const body = JSON.parse(req.body);
        assert.deepEqual(Object.keys(body).sort(), ["media", "media_category"]);
        assert.equal(body.media_category, "tweet_image");
        assert.equal(Buffer.from(body.media, "base64").toString("utf8"), "PNGDATA");
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ data: { id: "999001" } }));
        return;
      }
      if (req.url === "/2/media/metadata") {
        const body = JSON.parse(req.body);
        assert.deepEqual(body, { id: "999001", metadata: { alt_text: { text: "Share card description" } } });
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ data: { id: "999001" } }));
        return;
      }
      if (req.url === "/2/tweets") {
        const body = JSON.parse(req.body);
        assert.deepEqual(body, { text: "Claim text https://example.test/claims/c1", media: { media_ids: ["999001"] } });
        res.writeHead(201, { "Content-Type": "application/json" }).end(JSON.stringify({ data: { id: "888001", text: body.text } }));
        return;
      }
      if (req.url?.startsWith("/2/users/42/tweets")) {
        const u = new URL(req.url, "http://127.0.0.1");
        assert.equal(u.searchParams.get("max_results"), "100");
        assert.equal(u.searchParams.get("tweet.fields"), "created_at,public_metrics,non_public_metrics,referenced_tweets,in_reply_to_user_id");
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
          data: [
            { id: "888001", text: "Hello", created_at: "2026-12-04T12:00:00Z", public_metrics: { like_count: 3 }, non_public_metrics: { impression_count: 120, user_profile_clicks: 5, url_link_clicks: 2 } },
            { id: "888002", text: "Quote receipt", created_at: "2026-12-04T12:05:00Z", referenced_tweets: [{ type: "quoted", id: "555001" }] },
            { id: "888003", text: "[1] Footnote link", created_at: "2026-12-04T12:10:00Z", in_reply_to_user_id: "42", referenced_tweets: [{ type: "replied_to", id: "888001" }] },
            { id: "888004", text: "@alice thread reply", created_at: "2026-12-04T12:20:00Z", in_reply_to_user_id: "77", referenced_tweets: [{ type: "replied_to", id: "666001" }] },
          ],
        }));
        return;
      }
      if (req.url?.startsWith("/2/users/42/mentions")) {
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
          data: [{ id: "777001", text: "@botacct nice", created_at: "2026-12-04T13:00:00Z", author_id: "99", in_reply_to_user_id: "42" }],
          includes: { users: [{ id: "99", username: "reader1" }] },
        }));
        return;
      }
      res.writeHead(404).end();
    }, async (apiBase) => {
      const cfg: XOAuthConfig = { clientId: "cid", clientSecret: "sec", tokenFile: file, apiBase };
      const mediaId = await uploadMedia(cfg, Buffer.from("PNGDATA"));
      assert.equal(mediaId, "999001");
      await setMediaAltText(cfg, mediaId, "Share card description");
      const post = await createPost(cfg, "Claim text https://example.test/claims/c1", [mediaId]);
      assert.equal(post.id, "888001");
      const posts = await ownPosts(cfg, "42");
      assert.equal(posts.length, 4);
      assert.equal(posts[0].non_public_metrics?.user_profile_clicks, 5);
      assert.equal(posts[0].non_public_metrics?.url_link_clicks, 2);
      assert.deepEqual(posts.map((p) => classifyXPost(p, "42")), ["post", "quote", "reply_self", "reply"]);
      const m = await mentions(cfg, "42", "2026-12-01T00:00:00Z");
      assert.equal(m[0].username, "reader1");
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("createPost supports replyToId and quoteTweetId and getPost returns verified media and reply links", async () => {
  const { dir, file } = makeTempToken({
    access_token: "tok-live",
    refresh_token: "ref-live",
    expires_at: "2099-01-01T00:00:00Z",
  });
  try {
    const seenBodies: unknown[] = [];
    await withMockServer((req, res) => {
      if (req.url === "/2/tweets" && req.method === "POST") {
        const body = JSON.parse(req.body);
        seenBodies.push(body);
        const id = seenBodies.length === 1 ? "900001" : "900002";
        res.writeHead(201, { "Content-Type": "application/json" }).end(JSON.stringify({ data: { id, text: body.text } }));
        return;
      }
      if (req.url?.startsWith("/2/tweets/900001")) {
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
          data: {
            id: "900001",
            text: "[1] Footnote https://example.test/claims/c1",
            author_id: "42",
            created_at: "2026-12-04T22:20:00Z",
            referenced_tweets: [{ type: "replied_to", id: "888001" }],
            entities: { urls: [{ expanded_url: "https://example.test/claims/c1" }] },
          },
          includes: { media: [{ media_key: "m1", alt_text: "Card alt", width: 1200, height: 630 }] },
        }));
        return;
      }
      res.writeHead(404).end();
    }, async (apiBase) => {
      const cfg: XOAuthConfig = { clientId: "cid", clientSecret: "sec", tokenFile: file, apiBase };
      const foot = await createPost(cfg, "[1] Footnote https://example.test/claims/c1", [], { replyToId: "888001" });
      assert.equal(foot.id, "900001");
      const qt = await createPost(cfg, "Contrast receipt", ["999001"], { quoteTweetId: "555001" });
      assert.equal(qt.id, "900002");
      assert.deepEqual(seenBodies, [
        { text: "[1] Footnote https://example.test/claims/c1", reply: { in_reply_to_tweet_id: "888001" } },
        { text: "Contrast receipt", media: { media_ids: ["999001"] }, quote_tweet_id: "555001" },
      ]);
      const live = await getPost(cfg, "900001");
      assert.equal(live.author_id, "42");
      assert.deepEqual(live.expanded_urls, ["https://example.test/claims/c1"]);
      assert.equal(live.media[0].width, 1200);
      assert.equal(live.referenced_tweets?.[0].id, "888001");
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
