import { describe, expect, it } from "vitest";
import worker from "../src/index";
import { computeBudget } from "../src/read";
import { createTransfer, deleteManual, updateManual } from "../src/write";
import { HOST, MONTH, TODAY, addAccount, addCategory, addTx, api, count, envFor, formPost, freshDb } from "./helpers/seed";

/** A cash wallet kept by hand, with $200 and a $30 grocery line typed in by mistake. */
function wallet() {
  const db = freshDb();
  addAccount(db, "cash", { name: "Cash Wallet" });
  addAccount(db, "bank", { name: "Everyday Checking", source: "simplefin", simplefinId: "sf-1" });
  addCategory(db, "groceries");
  addCategory(db, "dining");
  addTx(db, "open", "cash", 20_000, { source: "opening" });
  addTx(db, "typo", "cash", -3_000, { categoryId: "groceries", payee: "Corner Market" });
  return db;
}

async function activity(db: ReturnType<typeof freshDb>, category: string) {
  const budget = await computeBudget(db, MONTH, TODAY);
  return budget.groups.flatMap((group) => group.categories).find((cat) => cat.id === category)?.activityCents;
}

function audits(db: ReturnType<typeof freshDb>, action: string) {
  return db.rows<{ entity_id: string; before_json: string | null; after_json: string | null }>(
    "SELECT entity_id, before_json, after_json FROM audit_log WHERE action = ? ORDER BY at",
    action,
  );
}

describe("deleting manual lines", () => {
  it("deletes a posted line in a manual account and records what it was", async () => {
    const db = wallet();
    expect(await activity(db, "groceries")).toBe(-3_000);
    expect(await deleteManual(db, "tester", "typo")).toEqual({ ok: true });
    expect(count(db, "transactions", "id = 'typo'")).toBe(0);
    expect(await activity(db, "groceries")).toBe(0);
    const [row] = audits(db, "delete");
    expect(row.entity_id).toBe("typo");
    expect(JSON.parse(row.before_json ?? "")).toMatchObject({ amountCents: -3_000, payee: "Corner Market", categoryId: "groceries" });
  });

  it("still deletes a pending line in a feed account, but never a posted one there or a bank line", async () => {
    const db = wallet();
    addTx(db, "pending", "bank", -1_000, { status: "pending" });
    addTx(db, "posted-manual", "bank", -1_000, { status: "posted" });
    addTx(db, "bank-line", "bank", -1_000, { source: "bank", simplefinId: "b1" });
    addTx(db, "adjust", "cash", 500, { source: "adjustment" });
    expect(await deleteManual(db, "t", "pending")).toEqual({ ok: true });
    for (const id of ["posted-manual", "bank-line", "adjust", "open", "missing"]) {
      expect(await deleteManual(db, "t", id)).toEqual({ ok: false, error: "not_found" });
    }
  });

  it("deleting one side of a transfer you typed deletes both sides", async () => {
    const db = wallet();
    addAccount(db, "jar", { name: "Coin Jar" });
    expect(await createTransfer(db, "t", { fromId: "cash", toId: "jar", amountCents: 1_000, date: TODAY, payee: "", categoryId: null })).toEqual({ ok: true });
    const out = db.rows<{ id: string }>("SELECT outflow_id AS id FROM transfers")[0].id;
    expect(await deleteManual(db, "t", out)).toEqual({ ok: true });
    expect(count(db, "transfers")).toBe(0);
    expect(count(db, "transactions", "account_id = 'jar'")).toBe(0);
    expect(audits(db, "delete")).toHaveLength(2);
  });

  it("refuses to delete one side of a transfer when the bank has matched the other side", async () => {
    const db = wallet();
    db.run("UPDATE accounts SET balance_cents = 0, available_cents = 0, balance_at = '2026-12-01T00:00:00.000Z' WHERE id = 'bank'");
    const ready = async () => (await computeBudget(db, MONTH, TODAY)).readyToAssignCents;
    expect(await createTransfer(db, "t", { fromId: "cash", toId: "bank", amountCents: 20_000, date: TODAY, payee: "", categoryId: null })).toEqual({ ok: true });
    const link = db.rows<{ outflow_id: string; inflow_id: string }>("SELECT outflow_id, inflow_id FROM transfers")[0];
    // The bank posts the deposit and Penny attaches it to the typed inflow (as planSync does).
    db.run("UPDATE transactions SET status = 'posted', simplefin_id = 'dep-1' WHERE id = ?", link.inflow_id);
    db.run("UPDATE accounts SET balance_cents = 20000, available_cents = 20000 WHERE id = 'bank'");
    const before = await ready();
    const rows = db.rows("SELECT * FROM transactions ORDER BY id");

    expect(await deleteManual(db, "t", link.outflow_id)).toEqual({ ok: false, error: "in_transfer" });
    expect(db.rows("SELECT * FROM transactions ORDER BY id")).toEqual(rows);
    expect(count(db, "transfers")).toBe(1);
    expect(await ready()).toBe(before);
    expect(audits(db, "delete")).toEqual([]);

    expect(await api(envFor(db), "DELETE", `/api/transactions/${link.outflow_id}`)).toEqual({ status: 400, body: { error: "in_transfer" } });
    const form = await formPost(envFor(db), `/transactions/${link.outflow_id}/delete`, {});
    expect(form.headers.get("location")).toContain("error=in_transfer");
    expect(count(db, "transactions", "id = ?", link.outflow_id)).toBe(1);
    // The bank side itself is never deletable.
    expect(await deleteManual(db, "t", link.inflow_id)).toEqual({ ok: false, error: "not_found" });
  });

  it("puts a bill occurrence it paid back to expected", async () => {
    const db = wallet();
    db.run(
      `INSERT INTO bills (id, name, amount_cents, amount_rule, schedule_kind, direction, account_id, date_certainty, created_at)
       VALUES ('rent', 'Rent', 3000, 'fixed', 'monthly', 'outflow', 'cash', 'confirmed', ?)`,
      "2026-12-01T00:00:00Z",
    );
    db.run("INSERT INTO bill_occurrences (id, bill_id, nominal_on, amount_cents, status, transaction_id) VALUES ('o1', 'rent', '2026-12-10', 3000, 'paid', 'typo')");
    expect(await deleteManual(db, "t", "typo")).toEqual({ ok: true });
    expect(db.rows("SELECT status, transaction_id FROM bill_occurrences")).toEqual([{ status: "expected", transaction_id: null }]);
  });
});

describe("editing manual lines", () => {
  it("corrects the amount, date, payee and category, with an audit entry", async () => {
    const db = wallet();
    expect(await updateManual(db, "tester", "typo", { amountCents: -2_500, date: "2026-12-09", payee: " Cafe ", categoryId: "dining" })).toEqual({ ok: true });
    expect(db.rows("SELECT posted_on, amount_cents, payee, category_id FROM transactions WHERE id = 'typo'")).toEqual([
      { posted_on: "2026-12-09", amount_cents: -2_500, payee: "Cafe", category_id: "dining" },
    ]);
    expect(await activity(db, "groceries")).toBe(0);
    expect(await activity(db, "dining")).toBe(-2_500);
    const [row] = audits(db, "update");
    expect(JSON.parse(row.before_json ?? "")).toMatchObject({ amountCents: -3_000, categoryId: "groceries" });
    expect(JSON.parse(row.after_json ?? "")).toMatchObject({ amountCents: -2_500, categoryId: "dining" });
  });

  it("keeps fields that are left out, and can clear the category", async () => {
    const db = wallet();
    expect(await updateManual(db, "t", "typo", { categoryId: null })).toEqual({ ok: true });
    expect(db.rows("SELECT amount_cents, payee, category_id FROM transactions WHERE id = 'typo'")).toEqual([
      { amount_cents: -3_000, payee: "Corner Market", category_id: null },
    ]);
  });

  it("checks the new values", async () => {
    const db = wallet();
    expect(await updateManual(db, "t", "typo", { date: "12/09/2026" })).toEqual({ ok: false, error: "bad_date" });
    expect(await updateManual(db, "t", "typo", { amountCents: 0 })).toEqual({ ok: false, error: "bad_amount" });
    expect(await updateManual(db, "t", "typo", { amountCents: 12.5 })).toEqual({ ok: false, error: "bad_amount" });
    expect(await updateManual(db, "t", "typo", { categoryId: "nope" })).toEqual({ ok: false, error: "not_found" });
    expect(await updateManual(db, "t", "typo", { payee: "x".repeat(201) })).toEqual({ ok: false, error: "bad_name" });
    expect(db.rows("SELECT amount_cents FROM transactions WHERE id = 'typo'")).toEqual([{ amount_cents: -3_000 }]);
  });

  it("does not edit bank lines, opening balances or lines in a feed account", async () => {
    const db = wallet();
    addTx(db, "feed-manual", "bank", -1_000, { status: "pending" });
    addTx(db, "bank-line", "bank", -1_000, { source: "bank", simplefinId: "b1" });
    for (const id of ["feed-manual", "bank-line", "open", "missing"]) {
      expect(await updateManual(db, "t", id, { payee: "x" })).toEqual({ ok: false, error: "not_found" });
    }
  });

  it("will not change the amount or date of one side of a transfer, but allows a new payee", async () => {
    const db = wallet();
    addAccount(db, "jar", { name: "Coin Jar" });
    await createTransfer(db, "t", { fromId: "cash", toId: "jar", amountCents: 1_000, date: TODAY, payee: "", categoryId: null });
    const out = db.rows<{ id: string }>("SELECT outflow_id AS id FROM transfers")[0].id;
    expect(await updateManual(db, "t", out, { amountCents: -900 })).toEqual({ ok: false, error: "in_transfer" });
    expect(await updateManual(db, "t", out, { date: "2026-12-01" })).toEqual({ ok: false, error: "in_transfer" });
    expect(await updateManual(db, "t", out, { payee: "To the jar" })).toEqual({ ok: true });
  });
});

describe("manual line routes", () => {
  it("PATCH /api/transactions/:id edits, and DELETE removes", async () => {
    const db = wallet();
    const env = envFor(db);
    expect(await api(env, "PATCH", "/api/transactions/typo", { amount_cents: -2_000, memo: "fixed" })).toEqual({ status: 200, body: { ok: true } });
    expect(await api(env, "PATCH", "/api/transactions/typo", { amount_cents: "20" })).toEqual({ status: 400, body: { error: "bad_amount" } });
    expect(await api(env, "PATCH", "/api/transactions/typo", { date: 20261209 })).toEqual({ status: 400, body: { error: "bad_date" } });
    expect(await api(env, "PATCH", "/api/transactions/open", { memo: "x" })).toEqual({ status: 404, body: { error: "not_found" } });
    expect(db.rows("SELECT amount_cents, memo FROM transactions WHERE id = 'typo'")).toEqual([{ amount_cents: -2_000, memo: "fixed" }]);
    expect(await api(env, "DELETE", "/api/transactions/typo")).toEqual({ status: 200, body: { ok: true } });
    expect(count(db, "transactions", "id = 'typo'")).toBe(0);
  });

  it("the account page offers Edit and Delete for typed lines in a manual account, and the edit form saves", async () => {
    const db = wallet();
    const page = await (await worker.fetch(new Request(`${HOST}/accounts/cash`), envFor(db))).text();
    expect(page).toContain('action="/transactions/typo/edit"');
    expect(page).toContain('action="/transactions/typo/delete"');
    expect(page).not.toContain('action="/transactions/open/edit"');
    const response = await formPost(envFor(db), "/transactions/typo/edit", {
      date: "2026-12-08",
      amount: "12.34",
      direction: "out",
      payee: "Corner Market",
      memo: "",
      category_id: "groceries",
    });
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/accounts/cash");
    expect(db.rows("SELECT posted_on, amount_cents FROM transactions WHERE id = 'typo'")).toEqual([{ posted_on: "2026-12-08", amount_cents: -1_234 }]);
  });
});
