import { describe, expect, it } from "vitest";
import worker from "../src/index";
import { HOST, api, count, envFor, freshDb } from "./helpers/seed";

const jsonHeaders = { origin: HOST, "content-type": "application/json" };

describe("JSON request bodies", () => {
  it("returns 400 bad_json for malformed JSON instead of a 500", async () => {
    const env = envFor(freshDb());
    for (const body of ["{", "{\"name\": }", "not json", "{'a':1}"]) {
      expect(await api(env, "POST", "/api/accounts", body)).toEqual({ status: 400, body: { error: "bad_json" } });
    }
  });

  it("returns 400 bad_json for JSON that is null or a bare value", async () => {
    const env = envFor(freshDb());
    for (const body of ["null", "5", "\"text\"", "true"]) {
      expect(await api(env, "POST", "/api/budget/assign", body)).toEqual({ status: 400, body: { error: "bad_json" } });
    }
  });

  it("refuses a declared content-length over 2 MB before reading the body", async () => {
    const db = freshDb();
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new TextEncoder().encode("{}"));
        controller.close();
      },
    });
    const request = new Request(`${HOST}/api/accounts`, {
      method: "POST",
      headers: { ...jsonHeaders, "content-length": "3000000" },
      body: stream,
      duplex: "half",
    } as RequestInit);
    const response = await worker.fetch(request, envFor(db));
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: "body_too_large" });
    expect(pulled).toBeLessThanOrEqual(1);
    expect(count(db, "accounts")).toBe(0);
  });

  it("stops reading a body with no content-length once it passes the limit", async () => {
    const chunk = new Uint8Array(512 * 1024).fill(32);
    let sent = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += chunk.byteLength;
        controller.enqueue(chunk);
      },
    });
    const request = new Request(`${HOST}/api/accounts`, { method: "POST", headers: jsonHeaders, body: endless, duplex: "half" } as RequestInit);
    const response = await worker.fetch(request, envFor(freshDb()));
    expect(response.status).toBe(413);
    expect(sent).toBeLessThan(4 * 1024 * 1024);
  });

  it("caps form posts too", async () => {
    const request = new Request(`${HOST}/groups`, {
      method: "POST",
      headers: { origin: HOST, "content-type": "application/x-www-form-urlencoded" },
      body: `name=${"x".repeat(200_000)}`,
    });
    const response = await worker.fetch(request, envFor(freshDb()));
    expect(response.status).toBe(413);
  });

  it("still treats an empty body as an empty object", async () => {
    const env = envFor(freshDb());
    expect(await api(env, "POST", "/api/accounts", "")).toEqual({ status: 400, body: { error: "bad_name" } });
  });
});
