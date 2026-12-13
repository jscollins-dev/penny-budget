import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { verifyAccessJwt } from "../src/auth";
import { bytesToB64Url } from "../src/bytes";
import { HOST, envFor, freshDb } from "./helpers/seed";

// A made-up Access team and audience. The signing keys are generated for this run only.
const TEAM = "penny-test-team";
const ISSUER = `https://${TEAM}.cloudflareaccess.com`;
const AUD = "test-audience-tag";
const KID = "test-kid-1";
const NOW = 1_800_000_000;

let signingKey: CryptoKey;
let otherKey: CryptoKey;
let certFetches = 0;

async function rsaPair() {
  return crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  ) as Promise<CryptoKeyPair>;
}

beforeAll(async () => {
  const pair = await rsaPair();
  signingKey = pair.privateKey;
  otherKey = (await rsaPair()).privateKey;
  const publicJwk = { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid: KID, alg: "RS256", use: "sig" };
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === `${ISSUER}/cdn-cgi/access/certs`) {
      certFetches += 1;
      return Response.json({ keys: [publicJwk] });
    }
    return new Response("not stubbed", { status: 404 });
  });
});

afterAll(() => {
  vi.unstubAllGlobals();
});

const text = (value: unknown) => bytesToB64Url(new TextEncoder().encode(JSON.stringify(value)));

async function jwt(
  claims: Record<string, unknown> = {},
  header: Record<string, unknown> = {},
  key: CryptoKey = signingKey,
): Promise<string> {
  const head = text({ alg: "RS256", kid: KID, typ: "JWT", ...header });
  const body = text({ iss: ISSUER, aud: [AUD], exp: NOW + 600, email: "you@example.com", ...claims });
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(`${head}.${body}`));
  return `${head}.${body}.${bytesToB64Url(new Uint8Array(signature))}`;
}

const verify = (token: string, aud = AUD) => verifyAccessJwt(token, TEAM, aud, NOW);

describe("verifyAccessJwt", () => {
  it("accepts a good token and names the person as a write actor", async () => {
    expect(await verify(await jwt())).toEqual({ id: "you@example.com", role: "write" });
    expect(await verify(await jwt({ aud: AUD }))).toEqual({ id: "you@example.com", role: "write" });
    expect(await verify(await jwt({ email: undefined, common_name: "service-token-client" }))).toEqual({ id: "service-token-client", role: "write" });
  });

  it("refuses an algorithm other than RS256, including none", async () => {
    expect(await verify(await jwt({}, { alg: "HS256" }))).toBeNull();
    expect(await verify(await jwt({}, { alg: "RS512" }))).toBeNull();
    const [head, body] = (await jwt({}, { alg: "none" })).split(".");
    expect(await verify(`${head}.${body}.`)).toBeNull();
  });

  it("refuses the wrong audience or issuer", async () => {
    expect(await verify(await jwt({ aud: ["some-other-app"] }))).toBeNull();
    expect(await verify(await jwt(), "another-audience")).toBeNull();
    expect(await verify(await jwt({ iss: "https://evil.cloudflareaccess.com" }))).toBeNull();
  });

  it("refuses an expired token, or one with no expiry", async () => {
    expect(await verify(await jwt({ exp: NOW - 1 }))).toBeNull();
    expect(await verify(await jwt({ exp: undefined }))).toBeNull();
    expect(await verify(await jwt({ exp: String(NOW + 600) }))).toBeNull();
  });

  it("refuses a key id that Access does not publish, or no key id", async () => {
    expect(await verify(await jwt({}, { kid: "rotated-away" }))).toBeNull();
    expect(await verify(await jwt({}, { kid: undefined }))).toBeNull();
  });

  it("refuses a bad signature: another key, or a changed payload", async () => {
    expect(await verify(await jwt({}, {}, otherKey))).toBeNull();
    const [head, , signature] = (await jwt()).split(".");
    expect(await verify(`${head}.${text({ iss: ISSUER, aud: [AUD], exp: NOW + 600, email: "intruder@example.com" })}.${signature}`)).toBeNull();
  });

  it("refuses garbage", async () => {
    for (const token of ["", "a.b", "a.b.c.d", "!!!.###.$$$"]) expect(await verify(token)).toBeNull();
  });

  it("caches the published keys", async () => {
    const before = certFetches;
    await verify(await jwt());
    await verify(await jwt());
    expect(certFetches - before).toBe(0);
  });
});

describe("the REQUIRE_ACCESS switch", () => {
  const accessEnv = (db: ReturnType<typeof freshDb>, extra = {}) =>
    envFor(db, { REQUIRE_ACCESS: "true", CF_ACCESS_TEAM_DOMAIN: TEAM, CF_ACCESS_AUD: AUD, ...extra });

  it("with Access required, a request without a valid assertion gets 401", async () => {
    const db = freshDb();
    const api = await worker.fetch(new Request(`${HOST}/api/budget`), accessEnv(db));
    expect(api.status).toBe(401);
    expect(await api.json()).toEqual({ error: "unauthorized" });
    const page = await worker.fetch(new Request(`${HOST}/`), accessEnv(db));
    expect(page.status).toBe(401);
    expect(await page.text()).toContain("Sign in required");
    const forged = await worker.fetch(new Request(`${HOST}/api/budget`, { headers: { "cf-access-jwt-assertion": await jwt({}, {}, otherKey) } }), accessEnv(db));
    expect(forged.status).toBe(401);
  });

  it("with Access required, static files are checked too", async () => {
    const db = freshDb();
    const env = accessEnv(db, { ASSETS: { fetch: async () => new Response("body{}") } });
    expect((await worker.fetch(new Request(`${HOST}/app.css`), env)).status).toBe(401);
  });

  it("with Access required but not configured, every request gets 401", async () => {
    const db = freshDb();
    const env = envFor(db, { REQUIRE_ACCESS: "true" });
    const response = await worker.fetch(new Request(`${HOST}/api/health`, { headers: { "cf-access-jwt-assertion": await jwt() } }), env);
    expect(response.status).toBe(401);
  });

  it("is on by default when the variable is missing", async () => {
    const db = freshDb();
    const env = envFor(db, { REQUIRE_ACCESS: undefined });
    expect((await worker.fetch(new Request(`${HOST}/api/health`), env)).status).toBe(401);
  });

  it("only REQUIRE_ACCESS=false opens the app without an assertion", async () => {
    const db = freshDb();
    // envFor sets REQUIRE_ACCESS to "false" (the generated Env type only allows the deployed "true").
    const env = envFor(db);
    expect(env.REQUIRE_ACCESS).toBe("false");
    expect((await worker.fetch(new Request(`${HOST}/api/health`), env)).status).toBe(200);
  });

  it("a valid Access assertion lets the request through", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW * 1000);
    try {
      const db = freshDb();
      const response = await worker.fetch(new Request(`${HOST}/api/health`, { headers: { "cf-access-jwt-assertion": await jwt() } }), accessEnv(db));
      expect(response.status).toBe(200);
    } finally {
      vi.useRealTimers();
    }
  });

  it("an unknown bearer token gets 401 even in local mode", async () => {
    const db = freshDb();
    const response = await worker.fetch(new Request(`${HOST}/api/health`, { headers: { authorization: "Bearer penny_not_a_real_token" } }), envFor(db));
    expect(response.status).toBe(401);
  });
});
