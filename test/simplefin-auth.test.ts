import { afterEach, describe, expect, it, vi } from "vitest";
import { runSimpleFinSync } from "../src/jobs";
import { envFor, freshDb } from "./helpers/seed";

afterEach(() => {
  vi.unstubAllGlobals();
});

function captureFetch() {
  const calls: { url: string; authorization: string | null }[] = [];
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    calls.push({ url: String(input), authorization: headers.get("authorization") });
    return new Response(JSON.stringify({ accounts: [] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
  return calls;
}

/** Builds an access URL at runtime so the source never contains userinfo. */
function accessUrl(user: string, pass: string, trailingSlash = false): string {
  const url = new URL(`https://bridge.example.test/simplefin${trailingSlash ? "/" : ""}`);
  url.username = user;
  url.password = pass;
  return url.href;
}

describe("SimpleFIN access URL credentials", () => {
  it("sends Basic auth and strips userinfo from the request URL", async () => {
    const calls = captureFetch();
    const env = envFor(freshDb(), { SIMPLEFIN_ACCESS_URL: accessUrl("demo-user", "demo-pass") });
    expect(await runSimpleFinSync(env, "manual")).toEqual({ ok: true, error: null });
    expect(calls).toHaveLength(1);
    const requested = new URL(calls[0].url);
    expect(requested.username).toBe("");
    expect(requested.password).toBe("");
    expect(requested.href).not.toContain("@");
    expect(requested.origin + requested.pathname).toBe("https://bridge.example.test/simplefin/accounts");
    expect(requested.searchParams.get("version")).toBe("2");
    expect(requested.searchParams.get("pending")).toBe("1");
    expect(requested.searchParams.get("start-date")).toMatch(/^\d+$/);
    expect(calls[0].authorization).toBe(`Basic ${btoa("demo-user:demo-pass")}`);
  });

  it("decodes percent-encoded credentials into the Basic header", async () => {
    const calls = captureFetch();
    const href = accessUrl("user@name", "p@ss/word", true);
    const encoded = new URL(href);
    expect(encoded.username).toBe("user%40name");
    expect(encoded.password).toBe("p%40ss%2Fword");
    const env = envFor(freshDb(), { SIMPLEFIN_ACCESS_URL: href });
    expect(await runSimpleFinSync(env, "manual")).toEqual({ ok: true, error: null });
    expect(calls).toHaveLength(1);
    const requested = new URL(calls[0].url);
    expect(requested.username).toBe("");
    expect(requested.password).toBe("");
    expect(requested.href).not.toContain("@");
    expect(requested.pathname).toBe("/simplefin/accounts");
    expect(calls[0].authorization).toBe(`Basic ${btoa("user@name:p@ss/word")}`);
  });

  it("sends no Authorization header when the access URL has no credentials", async () => {
    const calls = captureFetch();
    const env = envFor(freshDb(), { SIMPLEFIN_ACCESS_URL: "https://bridge.example.test/simplefin" });
    expect(await runSimpleFinSync(env, "manual")).toEqual({ ok: true, error: null });
    expect(calls).toHaveLength(1);
    expect(new URL(calls[0].url).username).toBe("");
    expect(new URL(calls[0].url).password).toBe("");
    expect(calls[0].authorization).toBeNull();
  });
});
