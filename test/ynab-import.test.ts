import { describe, expect, it } from "vitest";
import { importYnab } from "../src/write";
import { addAccount, addTx, freshDb } from "./helpers/seed";

const group = {
  name: "Bills",
  ynab_id: "grp-1",
  categories: [{ name: "Rent", ynab_id: "cat-rent", available_cents: 5_000, assigned_cents: 4_000 }],
};

describe("idempotent YNAB import", () => {
  it("updates the same groups and categories on a second run and does not touch an existing account's kind", async () => {
    const db = freshDb();
    addAccount(db, "checking", { name: "Everyday Checking (2528)" });
    db.run("UPDATE accounts SET kind = 'on_budget', label = 'Everyday Checking (2528)' WHERE id = 'checking'");
    const payload = {
      cutover_on: "2026-12-01",
      month: "2026-12",
      accounts: [] as { name: string; kind: "on_budget"; balance_cents: number; ynab_id: string }[],
      groups: [group],
      transactions: [
        {
          penny_account_id: "checking",
          ynab_id: "ytx-1",
          date: "2026-12-12",
          amount_cents: -2500,
          payee: "Corner Market",
          category_ynab_id: "cat-rent",
        },
      ],
    };
    addTx(db, "shop", "checking", -2500, { payee: "Corner Market", date: "2026-12-14", source: "bank" });

    const first = await importYnab(db, "tester", payload);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.summary).toMatchObject({ groups_created: 1, categories_created: 1, matched: 1 });
    expect(db.rows("SELECT category_id FROM transactions WHERE id = 'shop'")[0].category_id).toBeTruthy();

    const again = await importYnab(db, "tester", {
      ...payload,
      groups: [{ ...group, categories: [{ ...group.categories[0], assigned_cents: 9_000 }] }],
      transactions: payload.transactions,
    });
    expect(again.ok).toBe(true);
    if (!again.ok) return;
    expect(again.summary).toMatchObject({ groups_created: 0, groups_updated: 1, categories_created: 0, categories_updated: 1, matched: 0 });
    expect(db.rows<{ n: number }>("SELECT COUNT(*) AS n FROM category_groups")[0].n).toBe(1);
    expect(db.rows<{ n: number }>("SELECT COUNT(*) AS n FROM categories")[0].n).toBe(1);
    expect(db.rows("SELECT assigned_cents FROM monthly_assignments")).toEqual([{ assigned_cents: 9_000 }]);
    expect(db.rows("SELECT kind FROM accounts WHERE id = 'checking'")).toEqual([{ kind: "on_budget" }]);
  });

  it("creates the allowlisted account once, with an opening balance and no second copy", async () => {
    const db = freshDb();
    const account = { name: "X Money savings", kind: "on_budget" as const, balance_cents: 5_000, ynab_id: "ynab-x" };
    const payload = { cutover_on: "2026-12-01", month: "2026-12", accounts: [account], groups: [group] };
    expect((await importYnab(db, "tester", payload)).ok).toBe(true);
    expect(db.rows("SELECT name, kind, ynab_id FROM accounts")).toEqual([{ name: "X Money savings", kind: "on_budget", ynab_id: "ynab-x" }]);
    expect(db.rows("SELECT payee, source, amount_cents FROM transactions")).toEqual([{ payee: "Opening balance", source: "opening", amount_cents: 5_000 }]);
    expect((await importYnab(db, "tester", payload)).ok).toBe(true);
    expect(db.rows<{ n: number }>("SELECT COUNT(*) AS n FROM accounts")[0].n).toBe(1);
    expect(db.rows<{ n: number }>("SELECT COUNT(*) AS n FROM transactions")[0].n).toBe(1);
  });

  it("a dry run reports the match and writes nothing", async () => {
    const db = freshDb();
    addAccount(db, "checking");
    addTx(db, "shop", "checking", -2500, { date: "2026-12-14", source: "bank" });
    const result = await importYnab(db, "tester", {
      cutover_on: "2026-12-01",
      month: "2026-12",
      accounts: [],
      groups: [group],
      dry_run: true,
      transactions: [{ penny_account_id: "checking", ynab_id: "ytx-1", date: "2026-12-14", amount_cents: -2500, payee: "Corner Market", category_ynab_id: "cat-rent" }],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.summary?.matched).toBe(1);
    expect(db.rows("SELECT category_id FROM transactions WHERE id = 'shop'")).toEqual([{ category_id: null }]);
    expect(db.rows<{ n: number }>("SELECT COUNT(*) AS n FROM categories")[0].n).toBe(0);
  });
});
