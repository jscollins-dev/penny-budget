import { afterEach, describe, expect, it, vi } from "vitest";
import { runSimpleFinSync } from "../src/jobs";
import { createTransfer, importYnab, keepBoth, linkAccounts, matchStaged, moveMoney } from "../src/write";
import { FEED_URL, MONTH, TODAY, addAccount, addCategory, addTx, count, envFor, freshDb, noonUnix } from "./helpers/seed";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("multi-step writes are all or nothing", () => {
  it("createTransfer leaves no outflow leg when a later step fails", async () => {
    const db = freshDb();
    addAccount(db, "checking");
    addAccount(db, "savings");
    db.failInsertsInto("audit_log");
    await expect(
      createTransfer(db, "tester", { fromId: "checking", toId: "savings", amountCents: 5_000, date: TODAY, payee: "", categoryId: null }),
    ).rejects.toThrow();
    expect(count(db, "transactions")).toBe(0);
    expect(count(db, "transfers")).toBe(0);

    db.clearFailure("audit_log");
    const ok = await createTransfer(db, "tester", { fromId: "checking", toId: "savings", amountCents: 5_000, date: TODAY, payee: "", categoryId: null });
    expect(ok).toEqual({ ok: true });
    expect(count(db, "transactions")).toBe(2);
    expect(count(db, "transfers")).toBe(1);
    expect(count(db, "audit_log")).toBe(1);
  });

  it("moveMoney applies both sides or neither", async () => {
    const db = freshDb();
    addCategory(db, "rent");
    addCategory(db, "food");
    db.run("INSERT INTO monthly_assignments (category_id, month, assigned_cents) VALUES ('rent', ?, 10000)", MONTH);
    db.failInsertsInto("audit_log");
    await expect(moveMoney(db, "tester", "rent", "food", MONTH, 2_500, TODAY)).rejects.toThrow();
    expect(db.rows("SELECT category_id, assigned_cents FROM monthly_assignments ORDER BY category_id")).toEqual([
      { category_id: "rent", assigned_cents: 10_000 },
    ]);

    db.clearFailure("audit_log");
    expect(await moveMoney(db, "tester", "rent", "food", MONTH, 2_500, TODAY)).toEqual({ ok: true });
    expect(db.rows("SELECT category_id, assigned_cents FROM monthly_assignments ORDER BY category_id")).toEqual([
      { category_id: "food", assigned_cents: 2_500 },
      { category_id: "rent", assigned_cents: 7_500 },
    ]);
  });

  it("linkAccounts does not leave the feed id half moved", async () => {
    const db = freshDb();
    addAccount(db, "feed", { source: "simplefin", simplefinId: "sf-1" });
    addAccount(db, "imported");
    addTx(db, "t1", "feed", -1_000, { source: "bank", simplefinId: "bank-1" });
    db.failInsertsInto("audit_log");
    await expect(linkAccounts(db, "tester", "feed", "imported")).rejects.toThrow();
    expect(db.rows("SELECT id, simplefin_id, source, hidden FROM accounts ORDER BY id")).toEqual([
      { id: "feed", simplefin_id: "sf-1", source: "simplefin", hidden: 0 },
      { id: "imported", simplefin_id: null, source: "manual", hidden: 0 },
    ]);
    expect(db.rows("SELECT account_id FROM transactions")).toEqual([{ account_id: "feed" }]);
  });

  it("matchStaged and keepBoth keep the staged row when they fail", async () => {
    const db = freshDb();
    addAccount(db, "card", { source: "simplefin", simplefinId: "sf-card" });
    addTx(db, "m1", "card", -2_500, { status: "pending", source: "manual" });
    db.run(
      "INSERT INTO staged_bank (id, account_id, simplefin_id, posted_on, amount_cents, payee, first_seen_at) VALUES ('s1', 'card', 'bank-9', ?, -2500, 'CORNER MARKET', ?)",
      TODAY,
      TODAY,
    );
    db.failInsertsInto("audit_log");
    await expect(matchStaged(db, "tester", "m1", "bank-9")).rejects.toThrow();
    await expect(keepBoth(db, "tester", "m1", "bank-9")).rejects.toThrow();
    expect(count(db, "staged_bank")).toBe(1);
    expect(count(db, "match_decisions")).toBe(0);
    expect(db.rows("SELECT id, status, simplefin_id FROM transactions")).toEqual([{ id: "m1", status: "pending", simplefin_id: null }]);
  });

  it("a failed YNAB import writes nothing and can be retried", async () => {
    const db = freshDb();
    const payload = {
      cutover_on: "2026-12-01",
      month: MONTH,
      accounts: [{ name: "Everyday Checking", kind: "on_budget" as const, balance_cents: 120_000 }],
      groups: [
        {
          name: "Bills",
          sort_order: 1,
          hidden: false,
          categories: [{ name: "Rent", sort_order: 1, hidden: false, available_cents: 50_000, assigned_cents: 50_000 }],
        },
      ],
    };
    db.failInsertsInto("transactions");
    await expect(importYnab(db, "tester", payload)).rejects.toThrow();
    expect(count(db, "categories")).toBe(0);
    expect(count(db, "category_groups")).toBe(0);
    expect(count(db, "accounts")).toBe(0);
    expect(db.rows("SELECT cutover_on FROM app_meta")).toEqual([{ cutover_on: null }]);

    db.clearFailure("transactions");
    expect(await importYnab(db, "tester", payload)).toMatchObject({ ok: true });
    expect(count(db, "categories")).toBe(1);
    expect(count(db, "accounts")).toBe(1);
  });

  it("a bank pull that fails part way leaves the ledger untouched", async () => {
    const db = freshDb();
    const body = {
      errors: [],
      accounts: [
        {
          id: "sf-checking",
          name: "Everyday Checking",
          balance: "800.00",
          "available-balance": "800.00",
          "balance-date": noonUnix(TODAY),
          transactions: [
            { id: "b1", posted: noonUnix("2026-12-11"), amount: "-12.00", description: "CORNER MARKET" },
            { id: "b2", posted: noonUnix("2026-12-12"), amount: "-30.00", description: "CITY POWER" },
          ],
        },
      ],
    };
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify(body), { status: 200 }));
    const env = envFor(db, { SIMPLEFIN_ACCESS_URL: FEED_URL });
    db.run("CREATE TRIGGER fail_second_tx BEFORE INSERT ON transactions WHEN NEW.simplefin_id = 'b2' BEGIN SELECT RAISE(ABORT, 'injected failure'); END");
    const failed = await runSimpleFinSync(env, "manual");
    expect(failed.ok).toBe(false);
    expect(count(db, "accounts")).toBe(0);
    expect(count(db, "transactions")).toBe(0);

    db.run("DROP TRIGGER fail_second_tx");
    const ok = await runSimpleFinSync(env, "manual");
    expect(ok).toEqual({ ok: true, error: null });
    expect(count(db, "accounts")).toBe(1);
    expect(count(db, "transactions")).toBe(2);
  });
});
