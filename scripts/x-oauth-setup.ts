// One-time interactive OAuth 2.0 PKCE authorization helper for the site's X
// account. Starts a local loopback server on 127.0.0.1:8787/callback so the
// 30-second authorization code is exchanged immediately, verifies the signed-in
// handle via GET /2/users/me against config/register.yaml (site.x), writes the
// token bundle to a temporary mode-600 file, and optionally uploads it directly
// to private R2 storage via scripts/ci/x-login.sh save.
//
// Usage:
//   X_CLIENT_ID=... [X_CLIENT_SECRET=...] node --no-warnings scripts/x-oauth-setup.ts [--port 8787] [--upload]
//
// Never prints access_token, refresh_token, or client_secret.
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { SITE } from "../src/site.ts";
import { X_OAUTH2_SCOPES, me, tokenEndpointAuth, writeTokenBundle, type XTokenBundle } from "./lib/x-api.ts";

const argv = process.argv.slice(2);
const opt = (k: string) => { const i = argv.indexOf(k); return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null; };
const upload = argv.includes("--upload");
const port = Number(opt("--port") ?? 8787);
const redirectUri = opt("--redirect-uri") ?? `http://127.0.0.1:${port}/callback`;
const apiBase = (process.env.X_API_BASE || "https://api.x.com").replace(/\/+$/, "");
const clientId = process.env.X_CLIENT_ID?.trim();
const clientSecret = process.env.X_CLIENT_SECRET?.trim() || null;

if (!clientId) {
  console.error("Set X_CLIENT_ID (and X_CLIENT_SECRET for a confidential app) in the environment.");
  process.exit(1);
}

const b64url = (b: Buffer) => b.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const verifier = b64url(crypto.randomBytes(48));
const challenge = b64url(crypto.createHash("sha256").update(verifier).digest());
const state = b64url(crypto.randomBytes(24));

const authorizeUrl = new URL("https://x.com/i/oauth2/authorize");
authorizeUrl.searchParams.set("response_type", "code");
authorizeUrl.searchParams.set("client_id", clientId);
authorizeUrl.searchParams.set("redirect_uri", redirectUri);
authorizeUrl.searchParams.set("scope", X_OAUTH2_SCOPES.join(" "));
authorizeUrl.searchParams.set("state", state);
authorizeUrl.searchParams.set("code_challenge", challenge);
authorizeUrl.searchParams.set("code_challenge_method", "S256");

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pc-x-oauth-"));
const outFile = opt("--out") ?? path.join(tmpDir, "oauth2.json");

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
    if (u.pathname !== new URL(redirectUri).pathname) {
      res.writeHead(404).end("not found");
      return;
    }
    const err = u.searchParams.get("error");
    if (err) {
      const desc = u.searchParams.get("error_description") ?? err;
      res.writeHead(400, { "Content-Type": "text/plain" }).end(`Authorization failed: ${desc}\n`);
      console.error(`Authorization failed: ${desc}`);
      server.close();
      process.exit(1);
    }
    if (u.searchParams.get("state") !== state) {
      res.writeHead(400, { "Content-Type": "text/plain" }).end("State mismatch.\n");
      console.error("State mismatch");
      server.close();
      process.exit(1);
    }
    const code = u.searchParams.get("code");
    if (!code) {
      res.writeHead(400, { "Content-Type": "text/plain" }).end("Missing authorization code.\n");
      return;
    }

    const body = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      code_verifier: verifier,
    });
    const headers = tokenEndpointAuth(clientId, clientSecret, body);
    const tokRes = await fetch(`${apiBase}/2/oauth2/token`, {
      method: "POST",
      headers,
      body: body.toString(),
      signal: AbortSignal.timeout(30_000),
    });
    const tok = (await tokRes.json().catch(() => ({}))) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      token_type?: string;
      scope?: string;
      error?: string;
      error_description?: string;
    };
    if (!tokRes.ok || !tok.access_token || !tok.refresh_token) {
      const msg = tok.error_description ?? tok.error ?? `HTTP ${tokRes.status}`;
      res.writeHead(500, { "Content-Type": "text/plain" }).end(`Token exchange failed: ${msg}\n`);
      console.error(`Token exchange failed: ${msg}`);
      server.close();
      process.exit(1);
    }

    const nowMs = Date.now();
    const expiresIn = typeof tok.expires_in === "number" && tok.expires_in > 0 ? tok.expires_in : 7200;
    const bundle: XTokenBundle = {
      access_token: tok.access_token,
      refresh_token: tok.refresh_token,
      expires_at: new Date(nowMs + expiresIn * 1000).toISOString().replace(/\.\d{3}Z$/, "Z"),
      token_type: tok.token_type ?? "bearer",
      scope: tok.scope ?? X_OAUTH2_SCOPES.join(" "),
      updated_at: new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, "Z"),
    };
    writeTokenBundle(outFile, bundle);

    const who = await me({ clientId, clientSecret, tokenFile: outFile, apiBase });
    if (SITE.x && who.username.toLowerCase() !== SITE.x.toLowerCase()) {
      fs.rmSync(outFile, { force: true });
      const msg = `Authorized @${who.username}, but config/register.yaml expects @${SITE.x}. Sign in to @${SITE.x} and retry.`;
      res.writeHead(400, { "Content-Type": "text/plain" }).end(`${msg}\n`);
      console.error(msg);
      server.close();
      process.exit(1);
    }
    bundle.user_id = who.id;
    bundle.username = who.username;
    writeTokenBundle(outFile, bundle);

    console.log(`Authorized @${who.username} (id ${who.id}, scopes: ${bundle.scope}).`);
    if (upload) {
      execFileSync("bash", ["scripts/ci/x-login.sh", "save"], {
        stdio: "inherit",
        env: { ...process.env, PC_X_TOKEN_FILE: outFile, PC_X_TOKEN_DIR: path.dirname(outFile) },
      });
      fs.rmSync(tmpDir, { recursive: true, force: true });
      console.log("Uploaded token bundle to private R2 and deleted local temporary copy.");
    } else {
      console.log(`Token bundle written to ${outFile} (mode 600). Upload to R2 and delete the local file.`);
    }

    res.writeHead(200, { "Content-Type": "text/plain" }).end(`Authorized @${who.username}. You can close this tab.\n`);
    server.close();
  } catch (e) {
    console.error((e as Error).stack ?? e);
    res.writeHead(500, { "Content-Type": "text/plain" }).end("Internal error; check terminal.\n");
    server.close();
    process.exit(1);
  }
});

server.listen(port, "127.0.0.1", () => {
  console.log(`Listening on ${redirectUri}`);
  console.log(`Make sure you are signed into @${SITE.x ?? "the bot account"} in your browser, then open:\n`);
  console.log(authorizeUrl.toString());
  console.log("\nWaiting for X callback...");
});
