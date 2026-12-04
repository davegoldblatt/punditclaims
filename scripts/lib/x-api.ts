// X API v2 client using OAuth 2.0 User Context (PKCE + rotating refresh token).
// Zero external dependencies. Supports:
//   - Token refresh via POST /2/oauth2/token (persisting rotated refresh_token
//     atomically to the local token file and optional callback, e.g. R2 save)
//   - Media upload via POST /2/media/upload (base64 JSON, tweet_image)
//   - Media alt text via POST /2/media/metadata
//   - Post creation via POST /2/tweets
//   - Digest reads: GET /2/users/me, GET /2/users/:id/tweets, GET /2/users/:id/mentions
//
// Env vars:
//   X_CLIENT_ID      OAuth 2.0 Client ID (required)
//   X_CLIENT_SECRET  OAuth 2.0 Client Secret (required for confidential clients)
//   PC_X_TOKEN_FILE  Path to the JSON token bundle fetched from private R2
//   X_API_BASE       Optional override for testing (default https://api.x.com)
import fs from "node:fs";
import path from "node:path";

export const X_OAUTH2_SCOPES = ["tweet.read", "tweet.write", "users.read", "media.write", "offline.access"] as const;
const REFRESH_BUFFER_MS = 10 * 60_000; // renew if within 10 minutes of expiry

export type XOAuthConfig = {
  clientId: string;
  clientSecret: string | null;
  tokenFile: string;
  apiBase: string;
  onTokenSaved?: (file: string) => void | Promise<void>;
};

export type XTokenBundle = {
  access_token: string;
  refresh_token: string;
  expires_at: string; // ISO-8601 UTC timestamp
  token_type?: string;
  scope?: string;
  user_id?: string;
  username?: string;
  updated_at?: string;
};

export function xConfigFromEnv(opts: { onTokenSaved?: (file: string) => void | Promise<void> } = {}): XOAuthConfig | null {
  const clientId = process.env.X_CLIENT_ID?.trim();
  const tokenFile = process.env.PC_X_TOKEN_FILE?.trim();
  if (!clientId || !tokenFile || !fs.existsSync(tokenFile)) return null;
  return {
    clientId,
    clientSecret: process.env.X_CLIENT_SECRET?.trim() || null,
    tokenFile,
    apiBase: (process.env.X_API_BASE || "https://api.x.com").replace(/\/+$/, ""),
    onTokenSaved: opts.onTokenSaved,
  };
}

export function readTokenBundle(file: string): XTokenBundle {
  const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<XTokenBundle>;
  if (typeof raw.refresh_token !== "string" || !raw.refresh_token.trim()) {
    throw new Error(`X OAuth token file ${path.basename(file)} is missing refresh_token`);
  }
  return {
    access_token: typeof raw.access_token === "string" ? raw.access_token : "",
    refresh_token: raw.refresh_token.trim(),
    expires_at: typeof raw.expires_at === "string" ? raw.expires_at : "1970-01-01T00:00:00Z",
    token_type: raw.token_type,
    scope: raw.scope,
    user_id: raw.user_id,
    username: raw.username,
    updated_at: raw.updated_at,
  };
}

export function writeTokenBundle(file: string, bundle: XTokenBundle): void {
  if (!bundle.refresh_token?.trim()) throw new Error("refusing to write X token bundle without refresh_token");
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(bundle, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function isExpired(bundle: XTokenBundle, nowMs = Date.now()): boolean {
  if (!bundle.access_token) return true;
  const exp = Date.parse(bundle.expires_at);
  return !Number.isFinite(exp) || exp - nowMs <= REFRESH_BUFFER_MS;
}

export function tokenEndpointAuth(clientId: string, clientSecret: string | null, params: URLSearchParams): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/x-www-form-urlencoded",
    "User-Agent": "punditclaims-x/2.0",
  };
  if (clientSecret) {
    headers.Authorization = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`;
  } else {
    params.set("client_id", clientId);
  }
  return headers;
}

export async function refreshAccessToken(cfg: XOAuthConfig, nowMs = Date.now()): Promise<XTokenBundle> {
  const current = readTokenBundle(cfg.tokenFile);
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: current.refresh_token,
  });
  const headers = tokenEndpointAuth(cfg.clientId, cfg.clientSecret, body);
  const r = await fetch(`${cfg.apiBase}/2/oauth2/token`, {
    method: "POST",
    headers,
    body: body.toString(),
    signal: AbortSignal.timeout(30_000),
  });
  const data = (await r.json().catch(() => ({}))) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    token_type?: string;
    scope?: string;
    error?: string;
    error_description?: string;
  };
  if (!r.ok || !data.access_token) {
    throw new Error(`X OAuth 2.0 refresh failed (${r.status}): ${data.error_description ?? data.error ?? "no access_token returned"}`);
  }
  const expiresIn = typeof data.expires_in === "number" && data.expires_in > 0 ? data.expires_in : 7200;
  const next: XTokenBundle = {
    ...current,
    access_token: data.access_token,
    refresh_token: data.refresh_token?.trim() || current.refresh_token,
    expires_at: new Date(nowMs + expiresIn * 1000).toISOString().replace(/\.\d{3}Z$/, "Z"),
    token_type: data.token_type ?? current.token_type ?? "bearer",
    scope: data.scope ?? current.scope,
    updated_at: new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, "Z"),
  };
  // Persist immediately so a rotated refresh_token is never lost if a later call fails.
  writeTokenBundle(cfg.tokenFile, next);
  if (cfg.onTokenSaved) await cfg.onTokenSaved(cfg.tokenFile);
  return next;
}

export async function ensureFreshToken(cfg: XOAuthConfig, opts: { forceRefresh?: boolean; nowMs?: number } = {}): Promise<XTokenBundle> {
  const current = readTokenBundle(cfg.tokenFile);
  if (opts.forceRefresh || isExpired(current, opts.nowMs)) {
    return refreshAccessToken(cfg, opts.nowMs);
  }
  return current;
}

async function xRequest<T>(
  cfg: XOAuthConfig,
  method: "GET" | "POST",
  apiPath: string,
  opts: { query?: Record<string, string>; json?: unknown; retryOn401?: boolean } = {},
): Promise<T> {
  let token = await ensureFreshToken(cfg);
  const qs = opts.query ? new URLSearchParams(Object.entries(opts.query).sort(([a], [b]) => a.localeCompare(b))).toString() : "";
  const url = `${cfg.apiBase}${apiPath}${qs ? `?${qs}` : ""}`;

  const attempt = async (accessToken: string) => {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${accessToken}`,
      "User-Agent": "punditclaims-x/2.0",
    };
    const init: RequestInit = { method, headers, signal: AbortSignal.timeout(30_000) };
    if (opts.json !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(opts.json);
    }
    return fetch(url, init);
  };

  let r = await attempt(token.access_token);
  if (r.status === 401 && opts.retryOn401 !== false) {
    token = await refreshAccessToken(cfg);
    r = await attempt(token.access_token);
  }
  const text = await r.text();
  const body = (text ? (() => { try { return JSON.parse(text); } catch { return { raw: text.slice(0, 300) }; } })() : {}) as T & {
    title?: string;
    detail?: string;
    errors?: { message?: string; detail?: string }[];
  };
  if (!r.ok) {
    const msg = body.detail ?? body.errors?.[0]?.detail ?? body.errors?.[0]?.message ?? body.title ?? text.slice(0, 200);
    throw new Error(`X API ${r.status} on ${method} ${apiPath}: ${msg}`);
  }
  return body;
}

export type XPostKind = "post" | "quote" | "reply_self" | "reply";

export type XReferencedTweet = {
  type: "replied_to" | "quoted" | "retweeted";
  id: string;
};

export type XPost = {
  id: string;
  text: string;
  created_at: string;
  public_metrics?: Record<string, number>;
  non_public_metrics?: Record<string, number>;
  author_id?: string;
  in_reply_to_user_id?: string;
  referenced_tweets?: XReferencedTweet[];
};

export function classifyXPost(p: XPost, selfUserId: string): XPostKind {
  const refs = p.referenced_tweets ?? [];
  if (refs.some((r) => r.type === "replied_to") || p.in_reply_to_user_id) {
    return p.in_reply_to_user_id === selfUserId ? "reply_self" : "reply";
  }
  if (refs.some((r) => r.type === "quoted")) return "quote";
  return "post";
}

export async function me(cfg: XOAuthConfig): Promise<{ id: string; username: string; followers: number | null }> {
  const r = await xRequest<{ data: { id: string; username: string; public_metrics?: { followers_count?: number } } }>(
    cfg, "GET", "/2/users/me", { query: { "user.fields": "public_metrics" } },
  );
  return { id: r.data.id, username: r.data.username, followers: r.data.public_metrics?.followers_count ?? null };
}

export async function ownPosts(cfg: XOAuthConfig, userId: string, max = 100): Promise<XPost[]> {
  const clamped = Math.max(5, Math.min(100, Math.floor(max)));
  const r = await xRequest<{ data?: XPost[] }>(
    cfg, "GET", `/2/users/${userId}/tweets`,
    {
      query: {
        max_results: String(clamped),
        "tweet.fields": "created_at,public_metrics,non_public_metrics,referenced_tweets,in_reply_to_user_id",
        exclude: "retweets",
      },
    },
  );
  return r.data ?? [];
}

export async function mentions(cfg: XOAuthConfig, userId: string, sinceIso: string, max = 50): Promise<(XPost & { username?: string })[]> {
  const r = await xRequest<{ data?: XPost[]; includes?: { users?: { id: string; username: string }[] } }>(
    cfg, "GET", `/2/users/${userId}/mentions`,
    {
      query: {
        max_results: String(max),
        start_time: sinceIso,
        "tweet.fields": "created_at,author_id,public_metrics,in_reply_to_user_id",
        expansions: "author_id",
        "user.fields": "username",
      },
    },
  );
  const names = new Map((r.includes?.users ?? []).map((u) => [u.id, u.username]));
  return (r.data ?? []).map((p) => ({ ...p, username: p.author_id ? names.get(p.author_id) : undefined }));
}

// Upload an image (PNG/JPG/WEBP, <= 5 MB) in one v2 request and return its media id.
export async function uploadMedia(cfg: XOAuthConfig, pngBuffer: Buffer): Promise<string> {
  const r = await xRequest<{ data?: { id?: string } }>(cfg, "POST", "/2/media/upload", {
    json: {
      media: pngBuffer.toString("base64"),
      media_category: "tweet_image",
    },
  });
  const id = r.data?.id;
  if (!id) throw new Error("X API /2/media/upload succeeded without returning data.id");
  return id;
}

// Attach accessibility alt text (up to 1,000 characters) to an uploaded media id.
export async function setMediaAltText(cfg: XOAuthConfig, mediaId: string, altText: string): Promise<void> {
  const text = altText.trim().slice(0, 1000);
  if (!text) return;
  await xRequest(cfg, "POST", "/2/media/metadata", {
    json: {
      id: mediaId,
      metadata: { alt_text: { text } },
    },
  });
}

// Fetch a single post with author, media dimensions/alt text, reply refs, and expanded URLs.
export async function getPost(
  cfg: XOAuthConfig,
  id: string,
): Promise<{
  id: string;
  text: string;
  author_id?: string;
  created_at?: string;
  referenced_tweets?: XReferencedTweet[];
  expanded_urls: string[];
  media: { media_key?: string; alt_text?: string; width?: number; height?: number }[];
}> {
  const r = await xRequest<{
    data: {
      id: string;
      text: string;
      author_id?: string;
      created_at?: string;
      referenced_tweets?: XReferencedTweet[];
      entities?: { urls?: { expanded_url?: string }[] };
    };
    includes?: { media?: { media_key?: string; alt_text?: string; width?: number; height?: number }[] };
  }>(cfg, "GET", `/2/tweets/${id}`, {
    query: {
      "tweet.fields": "created_at,author_id,attachments,referenced_tweets,entities",
      expansions: "attachments.media_keys",
      "media.fields": "alt_text,width,height",
    },
  });
  return {
    id: r.data.id,
    text: r.data.text,
    author_id: r.data.author_id,
    created_at: r.data.created_at,
    referenced_tweets: r.data.referenced_tweets,
    expanded_urls: (r.data.entities?.urls ?? []).map((u) => u.expanded_url ?? "").filter(Boolean),
    media: r.includes?.media ?? [],
  };
}

// Publish a post on X, optionally with uploaded media ids, reply target, or quote target. Returns the accepted post id.
export async function createPost(
  cfg: XOAuthConfig,
  text: string,
  mediaIds: string[] = [],
  opts: { replyToId?: string; quoteTweetId?: string } = {},
): Promise<{ id: string; text: string }> {
  const payload: {
    text: string;
    media?: { media_ids: string[] };
    reply?: { in_reply_to_tweet_id: string };
    quote_tweet_id?: string;
  } = { text };
  if (mediaIds.length) payload.media = { media_ids: mediaIds };
  if (opts.replyToId) payload.reply = { in_reply_to_tweet_id: opts.replyToId };
  if (opts.quoteTweetId) payload.quote_tweet_id = opts.quoteTweetId;
  const r = await xRequest<{ data?: { id?: string; text?: string } }>(cfg, "POST", "/2/tweets", { json: payload });
  if (!r.data?.id) throw new Error("X API /2/tweets succeeded without returning data.id");
  return { id: r.data.id, text: r.data.text ?? text };
}
