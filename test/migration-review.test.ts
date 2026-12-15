import { describe, expect, it } from "vitest";
import { createTestDb, migrationFiles } from "./helpers/d1.mjs";
import { reviewItems } from "../src/read";
import { HOST, TODAY, addAccount, addCategory, addTx, api, count, envFor, formPost, freshDb } from "./helpers/seed";


/** A database from before 0006 that holds a line linked twice and an orphan assignment, upgraded to the latest schema. */
function upgraded() {
  const db = createTestDb("0005_sync_lease.sql");
  addAccount(db, "a", { name: "Everyday Checking" });
  addAccount(db, "b", { name: "Rainy Day Savings" });
  addCategory(db, "food");
  addTx(db, "out", "a", -5_000, { payee: "To savings" });
  addTx(db, "in1", "b", 5_000, { payee: "From checking (auto)" });
  addTx(db, "in2", "b", 5_000, { payee: "From checking (mine)" });
  db.run("INSERT INTO transfers (id, outflow_id, inflow_id, created_at) VALUES ('auto', 'out', 'in1', '2026-12-01T00:00:00Z')");
  db.run("INSERT INTO transfers (id, outflow_id, inflow_id, created_at) VALUES ('mine', 'out', 'in2', '2026-12-02T00:00:00Z')");
  db.run("INSERT INTO monthly_assignments (category_id, month, assigned_cents) VALUES ('gone', '2026-12', 1234)");
  for (const file of migrationFiles().filter((name) => name > "0005_sync_lease.sql")) db.applyMigration(file);
  return db;
}

const migrationItems = async (db: ReturnType<typeof freshDb>) => (await reviewItems(db, TODAY)).filter((item) => item.kind === "migration");

describe("rows an upgrade removed show in Review", () => {
  it("shows each removed row once, with what it was, until it is dismissed", async () => {
    const db = upgraded();
    expect(count(db, "audit_log", "actor = 'migration'")).toBe(2);
    const items = await migrationItems(db);
    expect(items.map((item) => item.title)).toEqual(["An upgrade removed a transfer link", "An upgrade removed a record"]);
    expect(items[0].detail).toContain("From checking (mine)");
    expect(items[0].detail).toContain("Rainy Day Savings");
    expect(items[1].detail).toContain("$12.34");
    // The line whose link was dropped is uncategorized again, and Review says so too.
    expect((await reviewItems(db, TODAY)).some((item) => item.kind === "uncategorized" && item.targetId === "in2")).toBe(true);
    // The kept link still holds `out`, so linking again is not offered.
    expect(items[0].forms.map((form) => form.label)).toEqual(["Noted"]);

    const page = await (await import("../src/index")).default.fetch(new Request(`${HOST}/transactions`), envFor(db));
    expect(await page.text()).toContain("An upgrade removed a transfer link");

    const response = await formPost(envFor(db), "/review/dismiss", items[0].forms[0].fields);
    expect(response.status).toBe(303);
    expect((await migrationItems(db)).map((item) => item.title)).toEqual(["An upgrade removed a record"]);
    expect(await api(envFor(db), "POST", "/api/review/dismiss", { kind: "migration", target_id: items[1].targetId })).toEqual({ status: 200, body: { ok: true } });
    expect(await migrationItems(db)).toEqual([]);
    // Dismissing hides it from Review only. The audit copy stays.
    expect(count(db, "audit_log", "actor = 'migration'")).toBe(2);
  });

  it("offers to link the two lines again when neither is linked now", async () => {
    const db = upgraded();
    db.run("DELETE FROM transfers WHERE id = 'auto'");
    const item = (await migrationItems(db)).find((entry) => entry.title.includes("transfer link"))!;
    expect(item.forms[0]).toEqual({ action: "/review/link", label: "Link these two again", fields: { outflow_id: "out", inflow_id: "in2" } });
    const response = await formPost(envFor(db), "/review/link", item.forms[0].fields);
    expect(response.status).toBe(303);
    expect(db.rows("SELECT outflow_id, inflow_id FROM transfers")).toEqual([{ outflow_id: "out", inflow_id: "in2" }]);
    expect((await migrationItems(db)).find((entry) => entry.title.includes("transfer link"))!.forms.map((form) => form.label)).toEqual(["Noted"]);
  });

  it("shows nothing on a database no migration removed anything from", async () => {
    expect(await migrationItems(freshDb())).toEqual([]);
  });
});
