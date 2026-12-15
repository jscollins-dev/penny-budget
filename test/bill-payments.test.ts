import { describe, expect, it } from "vitest";
import { addDays } from "../src/domain/dates";
import { amountFits, matchBillPayments } from "../src/domain/forecast";
import { rebuildForecast } from "../src/jobs";
import { reviewItems, todayIn } from "../src/read";
import { addAccount, addTx, api, envFor, formPost, freshDb } from "./helpers/seed";

const power = { id: "power", accountId: "checking", payeePattern: "city power", direction: "outflow" as const, amountRule: "fixed" as const };
const tx = (id: string, date: string, amountCents: number, payee = "CITY POWER AUTOPAY") => ({ id, accountId: "checking", date, amountCents, payee });

describe("amountFits", () => {
  it("a fixed bill allows 10% or $1 either way", () => {
    expect(amountFits("fixed", 9_000, -9_000)).toBe(true);
    expect(amountFits("fixed", 9_000, -9_900)).toBe(true);
    expect(amountFits("fixed", 9_000, -9_901)).toBe(false);
    expect(amountFits("fixed", 9_000, -8_099)).toBe(false);
    expect(amountFits("fixed", 500, -599)).toBe(true);
    expect(amountFits("fixed", 500, -601)).toBe(false);
  });

  it("'highest of the last 3' treats the amount as a ceiling, down to half of it", () => {
    expect(amountFits("highest_of_last_3", 12_000, -7_000)).toBe(true);
    expect(amountFits("highest_of_last_3", 12_000, -13_200)).toBe(true);
    expect(amountFits("highest_of_last_3", 12_000, -13_201)).toBe(false);
    expect(amountFits("highest_of_last_3", 12_000, -5_999)).toBe(false);
  });
});

describe("matchBillPayments", () => {
  it("ranks by real days across a month boundary", () => {
    // 2026-12-01 is 1 day after 2026-11-30 and 3 days before 2026-12-04. As YYYYMMDD numbers the gaps were 71 and 3.
    const result = matchBillPayments({
      txs: [tx("t1", "2026-12-01", -9_000)],
      bills: [power],
      occurrences: [
        { id: "nov", billId: "power", date: "2026-11-30", amountCents: 9_000 },
        { id: "dec", billId: "power", date: "2026-12-04", amountCents: 9_000 },
      ],
      usedTxIds: new Set(),
    });
    expect(result.paid).toEqual([{ occurrenceId: "nov", billId: "power", txId: "t1" }]);
  });

  it("skips a line already used to pay an occurrence, and uses a line once per run", () => {
    const occurrences = [
      { id: "w1", billId: "power", date: "2026-12-07", amountCents: 9_000 },
      { id: "w2", billId: "power", date: "2026-12-14", amountCents: 9_000 },
    ];
    const first = matchBillPayments({ txs: [tx("t1", "2026-12-10", -9_000)], bills: [power], occurrences, usedTxIds: new Set() });
    expect(first.paid).toEqual([{ occurrenceId: "w1", billId: "power", txId: "t1" }]);
    const second = matchBillPayments({ txs: [tx("t1", "2026-12-10", -9_000)], bills: [power], occurrences: [occurrences[1]], usedTxIds: new Set(["t1"]) });
    expect(second).toEqual({ paid: [], review: [] });
    const both = matchBillPayments({
      txs: [tx("t1", "2026-12-10", -9_000), tx("t2", "2026-12-11", -9_000)],
      bills: [power],
      occurrences,
      usedTxIds: new Set(),
    });
    expect(both.paid.map((match) => `${match.txId}>${match.occurrenceId}`)).toEqual(["t1>w1", "t2>w2"]);
  });

  it("sends a line whose amount does not fit to Review instead of marking it paid", () => {
    const result = matchBillPayments({
      txs: [tx("t1", "2026-12-10", -25_000)],
      bills: [power],
      occurrences: [{ id: "o1", billId: "power", date: "2026-12-10", amountCents: 9_000 }],
      usedTxIds: new Set(),
    });
    expect(result).toEqual({ paid: [], review: [{ occurrenceId: "o1", billId: "power", txId: "t1" }] });
  });

  it("ignores lines more than 5 days away, in the wrong direction, account or payee", () => {
    const occurrences = [{ id: "o1", billId: "power", date: "2026-12-10", amountCents: 9_000 }];
    for (const line of [
      tx("far", "2026-12-16", -9_000),
      tx("refund", "2026-12-10", 9_000),
      { ...tx("other", "2026-12-10", -9_000), accountId: "savings" },
      tx("payee", "2026-12-10", -9_000, "CORNER MARKET"),
    ]) {
      expect(matchBillPayments({ txs: [line], bills: [power], occurrences, usedTxIds: new Set() }), line.id).toEqual({ paid: [], review: [] });
    }
  });

  it("leaves a tie between two bills alone", () => {
    const water = { ...power, id: "water", payeePattern: "city" };
    const result = matchBillPayments({
      txs: [tx("t1", "2026-12-10", -9_000)],
      bills: [power, water],
      occurrences: [
        { id: "p", billId: "power", date: "2026-12-09", amountCents: 9_000 },
        { id: "w", billId: "water", date: "2026-12-11", amountCents: 9_000 },
      ],
      usedTxIds: new Set(),
    });
    expect(result).toEqual({ paid: [], review: [] });
  });
});

describe("paid matching against D1", () => {
  const today = () => todayIn("America/Chicago");

  /** Checking with a $90 power bill due yesterday, and an occurrence that is open. */
  function billDueYesterday() {
    const db = freshDb();
    addAccount(db, "checking", { name: "Everyday Checking" });
    db.run(
      `INSERT INTO bills (id, name, amount_cents, amount_rule, schedule_kind, schedule_date, direction, account_id, payee_pattern, date_certainty, created_at)
       VALUES ('power', 'City Power', 9000, 'fixed', 'once', ?, 'outflow', 'checking', 'city power', 'confirmed', '2026-12-01T00:00:00Z')`,
      addDays(today(), -1),
    );
    db.run("INSERT INTO bill_occurrences (id, bill_id, nominal_on, amount_cents, status) VALUES ('occ', 'power', ?, 9000, 'expected')", addDays(today(), -1));
    return db;
  }

  it("marks the bill paid when the amount fits, and records what was seen", async () => {
    const db = billDueYesterday();
    addTx(db, "pay", "checking", -9_150, { source: "bank", payee: "CITY POWER AUTOPAY", date: today(), simplefinId: "b1" });
    await rebuildForecast(db);
    expect(db.rows("SELECT status, transaction_id FROM bill_occurrences")).toEqual([{ status: "paid", transaction_id: "pay" }]);
    expect(db.rows("SELECT last_seen_amount_cents, last_verified_on FROM bills")).toEqual([{ last_seen_amount_cents: 9_150, last_verified_on: today() }]);
  });

  it("asks in Review when the amount is far off, and Mark paid settles it", async () => {
    const db = billDueYesterday();
    addTx(db, "pay", "checking", -30_000, { source: "bank", payee: "CITY POWER AUTOPAY", date: today(), simplefinId: "b1" });
    await rebuildForecast(db);
    expect(db.rows("SELECT status FROM bill_occurrences")).toEqual([{ status: "late" }]);
    const item = (await reviewItems(db, today())).find((row) => row.kind === "bill_payment");
    expect(item?.title).toBe("Did this pay City Power?");
    expect(item?.forms[0]).toEqual({ action: "/review/bill-paid", label: "Mark City Power paid", fields: { occurrence_id: "occ", transaction_id: "pay" } });
    const response = await formPost(envFor(db), "/review/bill-paid", item!.forms[0].fields);
    expect(response.headers.get("location")).toBe("/transactions");
    expect(db.rows("SELECT status, transaction_id FROM bill_occurrences")).toEqual([{ status: "paid", transaction_id: "pay" }]);
    expect((await reviewItems(db, today())).some((row) => row.kind === "bill_payment")).toBe(false);
    expect(await api(envFor(db), "POST", "/api/review/bill-paid", item!.forms[0].fields)).toEqual({ status: 400, body: { error: "not_found" } });
  });

  it("'Not this bill' hides the question", async () => {
    const db = billDueYesterday();
    addTx(db, "pay", "checking", -30_000, { source: "bank", payee: "CITY POWER AUTOPAY", date: today(), simplefinId: "b1" });
    const item = (await reviewItems(db, today())).find((row) => row.kind === "bill_payment")!;
    expect((await formPost(envFor(db), "/review/dismiss", item.forms[1].fields)).status).toBe(303);
    expect((await reviewItems(db, today())).some((row) => row.kind === "bill_payment")).toBe(false);
  });

  it("one bank line never pays a second occurrence on a later run", async () => {
    const db = billDueYesterday();
    addTx(db, "pay", "checking", -9_000, { source: "bank", payee: "CITY POWER AUTOPAY", date: today(), simplefinId: "b1" });
    await rebuildForecast(db);
    // The next occurrence, two days out, is within 5 days of the same bank line.
    db.run("UPDATE bills SET schedule_date = ?", addDays(today(), 2));
    await rebuildForecast(db);
    expect(db.rows("SELECT nominal_on, status, transaction_id FROM bill_occurrences ORDER BY nominal_on")).toEqual([
      { nominal_on: addDays(today(), -1), status: "paid", transaction_id: "pay" },
      { nominal_on: addDays(today(), 2), status: "expected", transaction_id: null },
    ]);
  });

  it("Mark paid refuses a line already used, or one going the wrong way", async () => {
    const db = billDueYesterday();
    addTx(db, "refund", "checking", 9_000, { source: "bank", payee: "CITY POWER", date: today(), simplefinId: "b2" });
    expect(await api(envFor(db), "POST", "/api/review/bill-paid", { occurrence_id: "occ", transaction_id: "refund" })).toEqual({ status: 400, body: { error: "bad_pair" } });
    db.run("INSERT INTO bill_occurrences (id, bill_id, nominal_on, amount_cents, status, transaction_id) VALUES ('old', 'power', '2026-11-01', 9000, 'paid', 'refund')");
    addTx(db, "pay", "checking", -9_000, { source: "bank", payee: "CITY POWER", date: today(), simplefinId: "b3" });
    db.run("UPDATE bill_occurrences SET transaction_id = 'pay' WHERE id = 'old'");
    expect(await api(envFor(db), "POST", "/api/review/bill-paid", { occurrence_id: "occ", transaction_id: "pay" })).toEqual({ status: 400, body: { error: "already_linked" } });
  });
});
