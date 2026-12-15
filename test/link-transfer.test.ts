import { afterEach, describe, expect, it, vi } from "vitest";
import { runSimpleFinSync } from "../src/jobs";
import { computeBudget } from "../src/read";
import { linkTransfer } from "../src/write";
import { FEED_URL, MONTH, TODAY, addAccount, addCategory, addTx, api, count, envFor, formPost, freshDb, noonUnix } from "./helpers/seed";

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Checking (on budget) with $1,000, Savings (on budget), and a Car Loan (tracking). */
function ledger() {
  const db = freshDb();
  addAccount(db, "checking", { name: "Everyday Checking" });
  addAccount(db, "savings", { name: "Rainy Day Savings" });
  addAccount(db, "loan", { name: "Car Loan", kind: "tracking" });
  addCategory(db, "car");
  addCategory(db, "fun");
  addTx(db, "open", "checking", 100_000, { source: "opening" });
  return db;
}

function categories(db: ReturnType<typeof freshDb>) {
  return Object.fromEntries(db.rows<{ id: string; category_id: string | null }>("SELECT id, category_id FROM transactions").map((row) => [row.id, row.category_id]));
}

describe("linkTransfer checks the pair", () => {
  it("refuses a positive 'outflow', mismatched amounts and two lines in one account", async () => {
    const db = ledger();
    addTx(db, "in-a", "checking", 5_000);
    addTx(db, "in-b", "savings", 5_000);
    addTx(db, "out", "checking", -5_000);
    addTx(db, "out-small", "checking", -4_000);
    addTx(db, "in-same", "checking", 5_000);
    expect(await linkTransfer(db, "t", "in-a", "in-b")).toEqual({ ok: false, error: "bad_pair" });
    expect(await linkTransfer(db, "t", "in-b", "out")).toEqual({ ok: false, error: "bad_pair" });
    expect(await linkTransfer(db, "t", "out-small", "in-b")).toEqual({ ok: false, error: "bad_pair" });
    expect(await linkTransfer(db, "t", "out", "in-same")).toEqual({ ok: false, error: "same_account" });
    expect(await linkTransfer(db, "t", "out", "out")).toEqual({ ok: false, error: "not_found" });
    expect(await linkTransfer(db, "t", "out", "missing")).toEqual({ ok: false, error: "not_found" });
    expect(count(db, "transfers")).toBe(0);
  });

  it("refuses a dropped or merged line", async () => {
    const db = ledger();
    addTx(db, "out", "checking", -5_000, { status: "dropped", source: "bank" });
    addTx(db, "in", "savings", 5_000);
    expect(await linkTransfer(db, "t", "out", "in")).toEqual({ ok: false, error: "not_found" });
  });

  it("refuses a line that is already linked, on either side", async () => {
    const db = ledger();
    addTx(db, "out", "checking", -5_000);
    addTx(db, "in", "savings", 5_000);
    addTx(db, "out2", "checking", -5_000);
    addTx(db, "in2", "savings", 5_000);
    expect(await linkTransfer(db, "t", "out", "in")).toEqual({ ok: true });
    expect(await linkTransfer(db, "t", "out", "in2")).toEqual({ ok: false, error: "already_linked" });
    expect(await linkTransfer(db, "t", "out2", "in")).toEqual({ ok: false, error: "already_linked" });
    expect(count(db, "transfers")).toBe(1);
  });
});

describe("linkTransfer keeps a needed category", () => {
  it("a payment to a tracking loan needs a category, and keeps Ready to Assign whole", async () => {
    const db = ledger();
    addTx(db, "pay", "checking", -10_000, { source: "bank" });
    addTx(db, "loan-in", "loan", 10_000, { source: "bank" });
    const before = (await computeBudget(db, MONTH, TODAY)).readyToAssignCents;
    expect(await linkTransfer(db, "t", "pay", "loan-in")).toEqual({ ok: false, error: "needs_category" });
    expect(count(db, "transfers")).toBe(0);
    expect(await linkTransfer(db, "t", "pay", "loan-in", "car")).toEqual({ ok: true });
    expect(categories(db)).toMatchObject({ pay: "car", "loan-in": null });
    // The payment draws from the Car envelope instead of shrinking Ready to Assign.
    expect((await computeBudget(db, MONTH, TODAY)).readyToAssignCents).toBe(before! + 10_000);
  });

  it("keeps a category the outflow already has", async () => {
    const db = ledger();
    addTx(db, "pay", "checking", -10_000, { categoryId: "car" });
    addTx(db, "loan-in", "loan", 10_000);
    expect(await linkTransfer(db, "t", "pay", "loan-in")).toEqual({ ok: true });
    expect(categories(db).pay).toBe("car");
  });

  it("clears both categories between two on-budget accounts", async () => {
    const db = ledger();
    addTx(db, "out", "checking", -5_000, { categoryId: "fun" });
    addTx(db, "in", "savings", 5_000, { categoryId: "fun" });
    expect(await linkTransfer(db, "t", "out", "in", "car")).toEqual({ ok: true });
    expect(categories(db)).toMatchObject({ out: null, in: null });
  });

  it("keeps the inflow's category when money enters the budget", async () => {
    const db = ledger();
    addTx(db, "loan-out", "loan", -5_000, { categoryId: "fun" });
    addTx(db, "in", "checking", 5_000, { categoryId: "car" });
    expect(await linkTransfer(db, "t", "loan-out", "in")).toEqual({ ok: true });
    expect(categories(db)).toMatchObject({ "loan-out": null, in: "car" });
  });

  it("writes an audit row with the categories before and after", async () => {
    const db = ledger();
    addTx(db, "pay", "checking", -10_000);
    addTx(db, "loan-in", "loan", 10_000);
    await linkTransfer(db, "tester", "pay", "loan-in", "car");
    const row = db.rows<{ actor: string; before_json: string; after_json: string }>("SELECT actor, before_json, after_json FROM audit_log WHERE action = 'link_transfer'")[0];
    expect(row.actor).toBe("tester");
    expect(JSON.parse(row.before_json)).toEqual({ outCategory: null, inCategory: null });
    expect(JSON.parse(row.after_json)).toEqual({ inflowId: "loan-in", outCategory: "car", inCategory: null });
  });
});

describe("link routes", () => {
  it("POST /api/transfers passes category_id when linking", async () => {
    const db = ledger();
    addTx(db, "pay", "checking", -10_000);
    addTx(db, "loan-in", "loan", 10_000);
    const env = envFor(db);
    expect(await api(env, "POST", "/api/transfers", { outflow_id: "pay", inflow_id: "loan-in" })).toEqual({ status: 400, body: { error: "needs_category" } });
    expect(await api(env, "POST", "/api/transfers", { outflow_id: "pay", inflow_id: "loan-in", category_id: "car" })).toEqual({ status: 200, body: { ok: true } });
    expect(await api(env, "POST", "/api/transfers", { outflow_id: "pay", inflow_id: "loan-in", category_id: "car" })).toEqual({ status: 400, body: { error: "already_linked" } });
  });

  it("the Review link form reports a bad pair", async () => {
    const db = ledger();
    addTx(db, "a", "checking", 5_000);
    addTx(db, "b", "savings", 5_000);
    const response = await formPost(envFor(db), "/review/link", { outflow_id: "a", inflow_id: "b" });
    expect(response.headers.get("location")).toBe("/transactions?error=bad_pair");
  });
});

describe("automatic links after a pull", () => {
  it("skips a second link when one bank line is the only match of two others", async () => {
    const db = freshDb();
    for (const id of ["a", "b", "c"]) addAccount(db, id, { source: "simplefin", simplefinId: `sf-${id}` });
    const feed = (id: string, tx: string, amount: string) => ({
      id: `sf-${id}`,
      name: `Account ${id}`,
      balance: "0.00",
      "balance-date": noonUnix(TODAY),
      transactions: [{ id: tx, posted: noonUnix("2026-12-11"), amount, description: "TRANSFER" }],
    });
    vi.stubGlobal("fetch", async () =>
      new Response(JSON.stringify({ errors: [], accounts: [feed("a", "ta", "-50.00"), feed("b", "tb", "50.00"), feed("c", "tc", "-50.00")] })),
    );
    expect(await runSimpleFinSync(envFor(db, { SIMPLEFIN_ACCESS_URL: FEED_URL }), "manual")).toEqual({ ok: true, error: null });
    expect(count(db, "transactions", "source = 'bank'")).toBe(3);
    expect(count(db, "transfers")).toBe(1);
  });
});
