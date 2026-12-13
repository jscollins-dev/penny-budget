import { describe, expect, it } from "vitest";
import { issueToken } from "../src/auth";
import { HOST, api, count, envFor, formPost, freshDb } from "./helpers/seed";

const noOrigin = { origin: "" };

/** Posts the "Add a group" form with exactly the given headers (an empty value removes the header). */
async function addGroup(headers: Record<string, string>) {
  const db = freshDb();
  const { default: worker } = await import("../src/index");
  const merged: Record<string, string> = { "content-type": "application/x-www-form-urlencoded", ...headers };
  for (const key of Object.keys(merged)) if (merged[key] === "") delete merged[key];
  const response = await worker.fetch(
    new Request(`${HOST}/groups`, { method: "POST", headers: merged, body: new URLSearchParams({ name: "Bills" }).toString() }),
    envFor(db),
  );
  return { status: response.status, groups: count(db, "category_groups"), db };
}

describe("CSRF checks on writes", () => {
  it("accepts a form post whose Origin is this host", async () => {
    expect(await addGroup({ origin: HOST })).toMatchObject({ status: 303, groups: 1 });
  });

  it("refuses a form post from another origin, or with an opaque Origin", async () => {
    expect(await addGroup({ origin: "https://evil.example" })).toMatchObject({ status: 403, groups: 0 });
    expect(await addGroup({ origin: "null" })).toMatchObject({ status: 403, groups: 0 });
    expect(await addGroup({ origin: "https://penny.example.test.evil.example" })).toMatchObject({ status: 403, groups: 0 });
  });

  it("refuses a cookie-style write with neither Origin nor Sec-Fetch-Site", async () => {
    expect(await addGroup({})).toMatchObject({ status: 403, groups: 0 });
  });

  it("falls back to Sec-Fetch-Site when Origin is missing", async () => {
    expect(await addGroup({ "sec-fetch-site": "same-origin" })).toMatchObject({ status: 303, groups: 1 });
    expect(await addGroup({ "sec-fetch-site": "cross-site" })).toMatchObject({ status: 403, groups: 0 });
    expect(await addGroup({ "sec-fetch-site": "same-site" })).toMatchObject({ status: 403, groups: 0 });
  });

  it("a request with a bearer token needs no Origin", async () => {
    const db = freshDb();
    const token = await issueToken(db, "assistant", "write");
    const response = await api(envFor(db), "POST", "/api/accounts", { name: "Cash", kind: "on_budget" }, { ...noOrigin, authorization: `Bearer ${token}` });
    expect(response.status).toBe(200);
    expect(count(db, "accounts")).toBe(1);
  });

  it("GET requests need neither header", async () => {
    const db = freshDb();
    expect((await api(envFor(db), "GET", "/api/health")).status).toBe(200);
  });
});

describe("JSON API content type", () => {
  it("refuses a text/plain or form-encoded write, even from the same origin", async () => {
    const db = freshDb();
    const env = envFor(db);
    const body = JSON.stringify({ name: "Cash", kind: "on_budget" });
    expect(await api(env, "POST", "/api/accounts", body, { "content-type": "text/plain" })).toEqual({ status: 415, body: { error: "bad_content_type" } });
    expect(await api(env, "POST", "/api/accounts", body, { "content-type": "application/x-www-form-urlencoded" })).toMatchObject({ status: 415 });
    expect(await api(env, "PATCH", "/api/settings", { cushion_cents: 0 }, { "content-type": "" })).toMatchObject({ status: 415 });
    expect(count(db, "accounts")).toBe(0);
  });

  it("refuses a text/plain write that carries a bearer token too", async () => {
    const db = freshDb();
    const token = await issueToken(db, "assistant", "write");
    const response = await api(envFor(db), "POST", "/api/accounts", { name: "Cash" }, { authorization: `Bearer ${token}`, "content-type": "text/plain" });
    expect(response.status).toBe(415);
  });

  it("accepts application/json with a charset", async () => {
    const db = freshDb();
    const response = await api(envFor(db), "POST", "/api/accounts", { name: "Cash", kind: "on_budget" }, { "content-type": "application/json; charset=utf-8" });
    expect(response.status).toBe(200);
  });

  it("does not ask for a content type on form posts or API deletes", async () => {
    const db = freshDb();
    const token = await issueToken(db, "spare", "read");
    const id = db.rows<{ id: string }>("SELECT id FROM api_tokens")[0].id;
    expect(token.startsWith("penny_")).toBe(true);
    expect((await api(envFor(db), "DELETE", `/api/tokens/${id}`, undefined, { "content-type": "" })).status).toBe(200);
    expect((await formPost(envFor(db), "/groups", { name: "Bills" })).status).toBe(303);
  });
});
