import { describe, expect, it } from "vitest";
import worker from "../src/index";
import { HOST, TODAY, addAccount, addTx, envFor, formPost, freshDb } from "./helpers/seed";

const STALE = "I can't confirm the bank data is current. Two pulls in a row failed.";

describe("preview fixes", () => {
  it("collapses repeated bill alerts and resolves the whole group", async () => {
    const db = freshDb();
    const rows = [
      ["a1", "2026-12-13T15:00:00.000Z"],
      ["a2", "2026-12-14T15:00:00.000Z"],
      ["a3", "2026-12-15T15:00:00.000Z"],
    ];
    for (const [id, at] of rows) {
      db.run(
        "INSERT INTO alerts (id, kind, dedup_key, amount_cents, body, push_body, created_at) VALUES (?, 'stale_data', ?, 0, ?, ?, ?)",
        id,
        id,
        STALE,
        STALE,
        at,
      );
    }
    const env = envFor(db);
    const page = await (await worker.fetch(new Request(`${HOST}/bills`), env)).text();
    expect(page.match(/action="\/alerts\/resolve"/g)?.length).toBe(1);
    expect(page).toContain("3 times");
    expect(page).toContain("Dec 15, 9:00 AM");
    expect(page).not.toContain("2026-12-15T15:00:00.000Z");

    const resolved = await formPost(env, "/alerts/resolve", { kind: "stale_data", body: STALE });
    expect(resolved.status).toBe(303);
    expect(db.rows("SELECT id FROM alerts WHERE resolved_at IS NULL")).toEqual([]);
  });

  it("uses the same needs-attention count on Budget and Transactions", async () => {
    const db = freshDb();
    addAccount(db, "checking");
    addTx(db, "shop", "checking", -2500, { payee: "Corner Market" });
    const env = envFor(db);
    const budget = await (await worker.fetch(new Request(`${HOST}/`), env)).text();
    expect(budget).not.toContain("Needs attention");
    expect(budget).not.toContain("Something needs attention");

    db.run(
      "INSERT INTO sync_runs (id, started_at, finished_at, ok, error_code, simplefin_request) VALUES ('bad', ?, ?, 0, 'http_403', 1)",
      `${TODAY}T20:17:00.000Z`,
      `${TODAY}T20:17:01.000Z`,
    );
    const budgetAgain = await (await worker.fetch(new Request(`${HOST}/`), env)).text();
    const transactions = await (await worker.fetch(new Request(`${HOST}/transactions`), env)).text();
    expect(budgetAgain).toContain("Needs attention (1)");
    expect(transactions).toContain(">1<");
    expect(transactions).toContain("The last bank pull did not finish");
  });

  it("shows bank pulls in Chicago time and a real download button", async () => {
    const db = freshDb();
    db.run(
      "INSERT INTO sync_runs (id, started_at, finished_at, ok, simplefin_request) VALUES ('pull', '2026-12-15T20:17:00.000Z', '2026-12-15T20:17:01.000Z', 1, 1)",
    );
    const page = await (await worker.fetch(new Request(`${HOST}/settings`), envFor(db))).text();
    expect(page).toContain("Dec 15, 2:17 PM");
    expect(page).not.toContain("2026-12-15T20:17:00.000Z");
    expect(page).toContain('<form method="get" action="/api/export"><button type="submit">Download backup</button></form>');
  });
});
