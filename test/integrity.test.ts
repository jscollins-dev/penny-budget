import { describe, expect, it } from "vitest";
import { createTestDb } from "./helpers/d1.mjs";
import { keepBoth, matchStaged } from "../src/write";
import { addAccount, addCategory, addTx, count, freshDb } from "./helpers/seed";

const STAMP = "2026-12-01T00:00:00.000Z";

function indexNames(db: ReturnType<typeof freshDb>, table: string): string[] {
  return db.rows<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND name NOT LIKE 'sqlite_%' ORDER BY name", table).map((row) => row.name);
}

describe("0006 schema rules", () => {
  it("has the new indexes", () => {
    const db = freshDb();
    expect(indexNames(db, "transfers")).toEqual(["idx_transfers_inflow", "idx_transfers_outflow"]);
    expect(indexNames(db, "alerts")).toContain("idx_alerts_open");
    expect(indexNames(db, "audit_log")).toEqual(["idx_audit_at"]);
    expect(indexNames(db, "bill_occurrences")).toEqual(["idx_occurrences_date", "idx_occurrences_legacy", "idx_occurrences_tx"]);
  });

  it("refuses a second link for a line that is already linked", () => {
    const db = freshDb();
    addAccount(db, "a");
    addAccount(db, "b");
    addTx(db, "out", "a", -500);
    addTx(db, "in1", "b", 500);
    addTx(db, "in2", "b", 500);
    db.run("INSERT INTO transfers (id, outflow_id, inflow_id, created_at) VALUES ('t1', 'out', 'in1', ?)", STAMP);
    expect(() => db.run("INSERT INTO transfers (id, outflow_id, inflow_id, created_at) VALUES ('t2', 'out', 'in2', ?)", STAMP)).toThrow(/UNIQUE/);
    expect(() => db.run("INSERT INTO transfers (id, outflow_id, inflow_id, created_at) VALUES ('t3', 'in2', 'in1', ?)", STAMP)).toThrow(/UNIQUE/);
  });

  it("refuses rows that point at nothing", () => {
    const db = freshDb();
    addAccount(db, "a");
    addCategory(db, "food");
    expect(() => addTx(db, "x1", "missing-account", -100)).toThrow(/FOREIGN KEY/);
    expect(() => addTx(db, "x2", "a", -100, { categoryId: "missing-category" })).toThrow(/FOREIGN KEY/);
    addTx(db, "ok", "a", -100, { categoryId: "food" });
    expect(() => db.run("UPDATE transactions SET category_id = 'nope' WHERE id = 'ok'")).toThrow(/FOREIGN KEY/);
    expect(() => db.run("INSERT INTO transfers (id, outflow_id, inflow_id, created_at) VALUES ('t', 'ok', 'ghost', ?)", STAMP)).toThrow(/FOREIGN KEY/);
    expect(() => db.run("INSERT INTO monthly_assignments (category_id, month, assigned_cents) VALUES ('ghost', '2026-12', 1)")).toThrow(/FOREIGN KEY/);
    expect(() => db.run("INSERT INTO opening_balances (category_id, available_cents) VALUES ('ghost', 1)")).toThrow(/FOREIGN KEY/);
    expect(() => db.run("INSERT INTO staged_bank (id, account_id, simplefin_id, posted_on, amount_cents, payee, first_seen_at) VALUES ('s', 'ghost', 'b', '2026-12-01', 1, '', ?)", STAMP)).toThrow(/FOREIGN KEY/);
    expect(() =>
      db.run(
        `INSERT INTO bills (id, name, amount_cents, amount_rule, schedule_kind, direction, account_id, date_certainty, created_at)
         VALUES ('b', 'Rent', 1, 'fixed', 'monthly', 'outflow', 'ghost', 'confirmed', ?)`,
        STAMP,
      ),
    ).toThrow(/FOREIGN KEY/);
    expect(() => db.run("INSERT INTO bill_occurrences (id, bill_id, nominal_on, amount_cents, status) VALUES ('o', 'ghost', '2026-12-01', 1, 'expected')")).toThrow(/FOREIGN KEY/);
    expect(() =>
      db.run("INSERT INTO categories (id, group_id, name, sort_order, created_at) VALUES ('c2', 'no-group', 'X', 1, ?)", STAMP),
    ).toThrow(/FOREIGN KEY/);
    expect(() => db.run("DELETE FROM accounts WHERE id = 'a'")).toThrow(/FOREIGN KEY/);
    expect(() => db.run("DELETE FROM categories WHERE id = 'food'")).toThrow(/FOREIGN KEY/);
  });

  it("deleting a line removes its transfer link and clears a paid occurrence's pointer", () => {
    const db = freshDb();
    addAccount(db, "a");
    addAccount(db, "b");
    addTx(db, "out", "a", -500);
    addTx(db, "in", "b", 500);
    db.run("INSERT INTO transfers (id, outflow_id, inflow_id, created_at) VALUES ('t1', 'out', 'in', ?)", STAMP);
    db.run(
      `INSERT INTO bills (id, name, amount_cents, amount_rule, schedule_kind, direction, account_id, date_certainty, created_at)
       VALUES ('rent', 'Rent', 500, 'fixed', 'monthly', 'outflow', 'a', 'confirmed', ?)`,
      STAMP,
    );
    db.run("INSERT INTO bill_occurrences (id, bill_id, nominal_on, amount_cents, status, transaction_id) VALUES ('o1', 'rent', '2026-12-10', 500, 'paid', 'out')");
    db.run("DELETE FROM transactions WHERE id = 'out'");
    expect(count(db, "transfers")).toBe(0);
    expect(db.rows("SELECT status, transaction_id FROM bill_occurrences")).toEqual([{ status: "paid", transaction_id: null }]);
  });
});

describe("0006 applied over an existing database", () => {
  it("keeps good rows, keeps the oldest of duplicate links, and logs every row it removes", () => {
    const db = createTestDb("0005_sync_lease.sql");
    addAccount(db, "a");
    addAccount(db, "b");
    addCategory(db, "food");
    addTx(db, "out", "a", -500, { categoryId: "food" });
    addTx(db, "in1", "b", 500);
    addTx(db, "in2", "b", 500);
    addTx(db, "keep-out", "a", -700);
    addTx(db, "keep-in", "b", 700);
    // Before 0006 nothing stopped these.
    db.run("INSERT INTO transfers (id, outflow_id, inflow_id, created_at) VALUES ('first', 'out', 'in1', '2026-12-01T00:00:00Z')");
    db.run("INSERT INTO transfers (id, outflow_id, inflow_id, created_at) VALUES ('second', 'out', 'in2', '2026-12-02T00:00:00Z')");
    db.run("INSERT INTO transfers (id, outflow_id, inflow_id, created_at) VALUES ('ghost', 'deleted-line', 'in2', '2026-12-03T00:00:00Z')");
    db.run("INSERT INTO transfers (id, outflow_id, inflow_id, created_at) VALUES ('good', 'keep-out', 'keep-in', '2026-12-04T00:00:00Z')");
    db.run("INSERT INTO monthly_assignments (category_id, month, assigned_cents) VALUES ('food', '2026-12', 4000), ('gone', '2026-12', 100)");
    db.run("INSERT INTO opening_balances (category_id, available_cents) VALUES ('food', 2500), ('gone', 9)");
    db.run(
      `INSERT INTO bills (id, name, amount_cents, amount_rule, schedule_kind, direction, account_id, date_certainty, created_at)
       VALUES ('rent', 'Rent', 500, 'fixed', 'monthly', 'outflow', 'a', 'confirmed', ?)`,
      STAMP,
    );
    db.run(
      `INSERT INTO bill_occurrences (id, bill_id, occurs_on, amount_cents, status, transaction_id) VALUES
       ('o1', 'rent', '2026-12-10', 500, 'paid', 'out'),
       ('o2', 'rent', '2026-11-10', 500, 'paid', 'deleted-line'),
       ('o3', 'old-bill', '2026-12-10', 500, 'expected', NULL)`,
    );
    db.run("INSERT INTO staged_bank (id, account_id, simplefin_id, posted_on, amount_cents, payee, first_seen_at) VALUES ('s1', 'a', 'b1', '2026-12-10', -5, 'X', ?)", STAMP);
    const before = { tx: count(db, "transactions"), accounts: count(db, "accounts"), categories: count(db, "categories") };

    db.applyMigration("0006_integrity.sql");

    expect(db.rows("SELECT id FROM transfers ORDER BY id")).toEqual([{ id: "first" }, { id: "good" }]);
    expect(db.rows("SELECT category_id FROM monthly_assignments")).toEqual([{ category_id: "food" }]);
    expect(db.rows("SELECT category_id, available_cents FROM opening_balances")).toEqual([{ category_id: "food", available_cents: 2500 }]);
    expect(db.rows("SELECT id, status, transaction_id FROM bill_occurrences ORDER BY id")).toEqual([
      { id: "o1", status: "paid", transaction_id: "out" },
      { id: "o2", status: "paid", transaction_id: null },
    ]);
    expect(count(db, "staged_bank")).toBe(1);
    expect({ tx: count(db, "transactions"), accounts: count(db, "accounts"), categories: count(db, "categories") }).toEqual(before);
    const logged = db.rows<{ action: string; entity: string; entity_id: string; before_json: string }>(
      "SELECT action, entity, entity_id, before_json FROM audit_log WHERE actor = 'migration' ORDER BY entity, entity_id",
    );
    expect(logged.map((row) => `${row.action} ${row.entity} ${row.entity_id}`)).toEqual([
      "drop_orphan bill_occurrence o3",
      "drop_orphan monthly_assignment gone",
      "drop_orphan opening_balance gone",
      "drop_orphan transfer ghost",
      "drop_duplicate transfer second",
    ]);
    expect(JSON.parse(logged[4].before_json)).toMatchObject({ outflow_id: "out", inflow_id: "in2" });
    // The money CHECKs from 0002 survive the rebuild.
    expect(() => db.run("INSERT INTO monthly_assignments (category_id, month, assigned_cents) VALUES ('food', '2027-01', 1.5)")).toThrow(/CHECK/);
  });

  it("removes nothing from a clean database", () => {
    const db = createTestDb("0005_sync_lease.sql");
    addAccount(db, "a");
    addAccount(db, "b");
    addTx(db, "out", "a", -500);
    addTx(db, "in", "b", 500);
    db.run("INSERT INTO transfers (id, outflow_id, inflow_id, created_at) VALUES ('t', 'out', 'in', ?)", STAMP);
    db.applyMigration("0006_integrity.sql");
    expect(count(db, "transfers")).toBe(1);
    expect(count(db, "audit_log")).toBe(0);
  });
});

describe("staged bank lookups use the account", () => {
  /** Two feed accounts whose banks both use the id "dup-1". */
  function twoAccountsSameBankId() {
    const db = freshDb();
    addAccount(db, "a", { source: "simplefin", simplefinId: "sf-a" });
    addAccount(db, "b", { source: "simplefin", simplefinId: "sf-b" });
    addTx(db, "manual-b", "b", -2_000, { status: "pending", source: "manual" });
    for (const [id, account, amount] of [["sa", "a", -9_999], ["sb", "b", -2_000]] as const) {
      db.run(
        "INSERT INTO staged_bank (id, account_id, simplefin_id, posted_on, amount_cents, payee, first_seen_at) VALUES (?, ?, 'dup-1', '2026-12-11', ?, 'Cafe', ?)",
        id,
        account,
        amount,
        STAMP,
      );
    }
    return db;
  }

  it("matchStaged takes the staged row from the manual entry's account", async () => {
    const db = twoAccountsSameBankId();
    expect(await matchStaged(db, "tester", "manual-b", "dup-1")).toEqual({ ok: true });
    expect(db.rows("SELECT status, simplefin_id FROM transactions WHERE id = 'manual-b'")).toEqual([{ status: "posted", simplefin_id: "dup-1" }]);
    expect(db.rows("SELECT account_id FROM staged_bank")).toEqual([{ account_id: "a" }]);
  });

  it("keepBoth inserts the staged row from the manual entry's account only", async () => {
    const db = twoAccountsSameBankId();
    expect(await keepBoth(db, "tester", "manual-b", "dup-1")).toEqual({ ok: true });
    expect(db.rows("SELECT account_id, amount_cents FROM transactions WHERE source = 'bank'")).toEqual([{ account_id: "b", amount_cents: -2_000 }]);
    expect(db.rows("SELECT account_id FROM staged_bank")).toEqual([{ account_id: "a" }]);
    expect(await keepBoth(db, "tester", "no-such-entry", "dup-1")).toEqual({ ok: false, error: "not_found" });
  });
});
