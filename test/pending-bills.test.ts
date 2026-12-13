import { describe, expect, it } from "vitest";
import { addDays } from "../src/domain/dates";
import { dispatchAlerts, rebuildForecast } from "../src/jobs";
import { projections, todayIn } from "../src/read";
import { createBill } from "../src/write";
import { addAccount, addTx, count, envFor, freshDb } from "./helpers/seed";

const today = () => todayIn("America/Chicago");

/**
 * A bank-linked checking account with $500 at the bank and a $90 power bill. When the charge is
 * pending, the bank's available balance is already $410.
 */
async function setup(options: { dueIn: number; pendingCents?: number | null; pendingAccount?: string; availableCents?: number }) {
  const db = freshDb();
  addAccount(db, "checking", { name: "Everyday Checking", source: "simplefin", simplefinId: "sf-1" });
  addAccount(db, "savings", { name: "Rainy Day", source: "simplefin", simplefinId: "sf-2" });
  const pending = options.pendingCents ?? null;
  const available = options.availableCents ?? 50_000 - (pending ?? 0);
  db.run("UPDATE accounts SET balance_cents = 50000, available_cents = ?, balance_at = '2026-12-01T00:00:00.000Z' WHERE id = 'checking'", available);
  db.run("UPDATE accounts SET balance_cents = 100000, available_cents = 100000, balance_at = '2026-12-01T00:00:00.000Z' WHERE id = 'savings'");
  const due = addDays(today(), options.dueIn);
  expect(
    await createBill(db, "tester", {
      name: "City Power",
      amountCents: 9_000,
      amountRule: "fixed",
      scheduleKind: "once",
      scheduleDay: null,
      scheduleMonth: null,
      scheduleDate: due,
      direction: "outflow",
      accountId: "checking",
      autopay: true,
      payeePattern: "city power",
      categoryId: null,
      dateCertainty: "confirmed",
      flexDays: 0,
      active: true,
    }),
  ).toEqual({ ok: true });
  if (options.dueIn < 0) {
    const billId = db.rows<{ id: string }>("SELECT id FROM bills")[0].id;
    db.run("INSERT INTO bill_occurrences (id, bill_id, nominal_on, amount_cents, status) VALUES ('occ', ?, ?, 9000, 'expected')", billId, due);
  }
  await rebuildForecast(db);
  if (pending !== null) {
    addTx(db, "hold", options.pendingAccount ?? "checking", -pending, {
      source: "bank",
      status: "pending",
      payee: "CITY POWER AUTOPAY",
      date: today(),
      simplefinId: "p-1",
    });
  }
  return db;
}

async function checking(db: ReturnType<typeof freshDb>) {
  const view = (await projections(db, today(), 14)).find((item) => item.accountId === "checking")!;
  const power = view.days.flatMap((day) => day.events.filter((event) => event.name === "City Power"));
  return { view, power };
}

/** The bank drops the pending charge: the line goes and the available balance comes back. */
function disappear(db: ReturnType<typeof freshDb>) {
  db.run("UPDATE transactions SET status = 'dropped' WHERE id = 'hold'");
  db.run("UPDATE accounts SET available_cents = 50000 WHERE id = 'checking'");
}

describe("a bill whose charge is pending at the bank", () => {
  it("an expected occurrence is covered and not taken off twice, and counts again if the pending line disappears", async () => {
    const db = await setup({ dueIn: 2, pendingCents: 9_000 });
    let { view, power } = await checking(db);
    expect(view.startCents).toBe(41_000);
    expect(power).toEqual([expect.objectContaining({ status: "covered", date: addDays(today(), 2) })]);
    expect(view.lowestCents).toBe(41_000);
    expect(db.rows("SELECT status FROM bill_occurrences")).toEqual([{ status: "expected" }]);

    disappear(db);
    ({ view, power } = await checking(db));
    expect(power).toEqual([expect.objectContaining({ status: "expected" })]);
    expect(view.lowestCents).toBe(41_000);
    expect(view.days[0].endCents).toBe(50_000);
  });

  it("a late occurrence is covered, and counts on today again if the pending line disappears", async () => {
    const db = await setup({ dueIn: -1, pendingCents: 9_000 });
    expect(db.rows("SELECT status FROM bill_occurrences")).toEqual([{ status: "late" }]);
    let { view, power } = await checking(db);
    expect(power).toEqual([expect.objectContaining({ status: "covered", date: today() })]);
    expect(view.days[0].endCents).toBe(41_000);

    disappear(db);
    ({ view, power } = await checking(db));
    expect(power).toEqual([expect.objectContaining({ status: "late", date: today() })]);
    expect(view.days[0].endCents).toBe(41_000);
    expect(view.startCents).toBe(50_000);
  });

  it("raises no shortfall when the only problem was counting the pending charge twice", async () => {
    // $120 at the bank, $90 pending: $30 available, above the $25 cushion.
    const db = await setup({ dueIn: -1, pendingCents: 9_000, availableCents: 3_000 });
    await dispatchAlerts(envFor(db), "sync");
    expect(count(db, "alerts")).toBe(0);

    disappear(db);
    db.run("UPDATE accounts SET available_cents = 3000 WHERE id = 'checking'");
    await dispatchAlerts(envFor(db), "sync");
    expect(db.rows("SELECT kind FROM alerts")).toEqual([{ kind: "shortfall_today" }]);
  });

  it("is not covered by a pending line that does not fit: wrong amount, wrong account, or too far from the date", async () => {
    const wrongAmount = await setup({ dueIn: 2, pendingCents: 30_000 });
    expect((await checking(wrongAmount)).power).toEqual([expect.objectContaining({ status: "expected" })]);

    const otherAccount = await setup({ dueIn: 2, pendingCents: 9_000, pendingAccount: "savings", availableCents: 50_000 });
    expect((await checking(otherAccount)).power).toEqual([expect.objectContaining({ status: "expected" })]);

    const farAhead = await setup({ dueIn: 9, pendingCents: 9_000 });
    expect((await checking(farAhead)).power).toEqual([expect.objectContaining({ status: "expected" })]);
  });

  it("stores nothing: reading the forecast leaves the occurrence open", async () => {
    const db = await setup({ dueIn: 1, pendingCents: 9_000 });
    const before = db.rows("SELECT * FROM bill_occurrences");
    await checking(db);
    await rebuildForecast(db);
    expect(db.rows("SELECT * FROM bill_occurrences")).toEqual(before);
  });
});
