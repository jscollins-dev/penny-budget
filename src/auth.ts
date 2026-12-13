import { b64UrlToBytes, sha256Hex } from "./bytes";
import { exec, first, nid, nowIso } from "./db";
import type { AppEnv } from "./env";
import { log } from "./log";

export interface Actor {
  id: string;
  role: "read" | "write";
}

interface AccessClaims {
  iss?: string;
  aud?: string | string[];
  exp?: number;
  email?: string;
  common_name?: string;
}

let certCache: { host: string; at: number; keys: JsonWebKey[] } | null = null;

export function accessHost(team: string): string {
  const trimmed = team.trim().replace(/^https?:\/\//, "").replace(/\/$/, "");
  if (trimmed.includes(".")) return trimmed;
  return `${trimmed}.cloudflareaccess.com`;
}

export async function verifyAccessJwt(jwt: string, team: string, audience: string, nowSec = Math.floor(Date.now() / 1000)): Promise<Actor | null> {
  const parts = jwt.split(".");
  if (parts.length !== 3) return null;
  let header: { kid?: string; alg?: string };
  let claims: AccessClaims;
  try {
    header = JSON.parse(new TextDecoder().decode(b64UrlToBytes(parts[0]))) as { kid?: string; alg?: string };
    claims = JSON.parse(new TextDecoder().decode(b64UrlToBytes(parts[1]))) as AccessClaims;
  } catch {
    return null;
  }
  if (!header.kid || header.alg !== "RS256") return null;
  const host = accessHost(team);
  if (claims.iss !== `https://${host}`) return null;
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!audiences.includes(audience)) return null;
  if (typeof claims.exp !== "number" || claims.exp < nowSec) return null;
  const keys = await loadCerts(host);
  const jwk = keys.find((key) => (key as JsonWebKey & { kid?: string }).kid === header.kid);
  if (!jwk) return null;
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const ok = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    key,
    b64UrlToBytes(parts[2]),
    new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
  );
  if (!ok) return null;
  const actor = claims.email || claims.common_name || "access";
  return { id: actor, role: "write" };
}

async function loadCerts(host: string): Promise<JsonWebKey[]> {
  if (certCache && certCache.host === host && Date.now() - certCache.at < 60 * 60 * 1000) return certCache.keys;
  const response = await fetch(`https://${host}/cdn-cgi/access/certs`);
  if (!response.ok) {
    log("access_certs_failed", { status: response.status });
    return certCache?.keys ?? [];
  }
  const body = (await response.json()) as { keys?: JsonWebKey[] };
  const keys = body.keys ?? [];
  certCache = { host, at: Date.now(), keys };
  return keys;
}

export async function authenticate(request: Request, env: AppEnv, db: D1Database): Promise<Actor | Response> {
  const requireAccess = (env.REQUIRE_ACCESS ?? "true") === "true";
  let actor: Actor | null = null;
  if (requireAccess) {
    const team = env.CF_ACCESS_TEAM_DOMAIN ?? "";
    const audience = env.CF_ACCESS_AUD ?? "";
    const jwt = request.headers.get("Cf-Access-Jwt-Assertion") ?? "";
    if (!team || !audience || !jwt) return unauthorized(request);
    actor = await verifyAccessJwt(jwt, team, audience);
    if (!actor) return unauthorized(request);
  } else {
    actor = { id: "local", role: "write" };
  }

  const bearer = bearerToken(request);
  if (bearer) {
    const token = await first<{ name: string; role: "read" | "write"; id: string }>(
      db,
      "SELECT id, name, role FROM api_tokens WHERE token_hash = ?",
      await sha256Hex(bearer),
    );
    if (!token) return unauthorized(request);
    await exec(db, "UPDATE api_tokens SET last_used_at = ? WHERE id = ?", nowIso(), token.id);
    actor = { id: token.name, role: token.role };
  }
  return actor;
}

/** The `Authorization: Bearer ...` value, or "" when there is none. A browser never adds this header by itself. */
export function bearerToken(request: Request): string {
  const header = request.headers.get("Authorization") ?? "";
  return header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
}

function unauthorized(request: Request): Response {
  if (new URL(request.url).pathname.startsWith("/api/")) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><title>Penny</title><body style="font:18px system-ui;background:#f4f1ea;color:#1b1916;padding:2rem"><h1>Sign in required</h1><p>Penny checks the Cloudflare Access login on every request. Open the dashboard through your Access application.</p></body></html>`,
    { status: 401, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } },
  );
}

export async function issueToken(db: D1Database, name: string, role: "read" | "write"): Promise<string> {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const token = `penny_${btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "")}`;
  await exec(
    db,
    "INSERT INTO api_tokens (id, name, token_hash, role, created_at) VALUES (?, ?, ?, ?, ?)",
    nid(),
    name.trim(),
    await sha256Hex(token),
    role,
    nowIso(),
  );
  return token;
}
