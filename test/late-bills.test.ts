import { describe, expect, it } from "vitest";
import { addDays } from "../src/domain/dates";
import { dispatchAlerts, rebuildForecast } from "../src/jobs";
import { LATE_LOOKBACK_DAYS, projections, todayIn } from "../src/read";
import { createBill } from "../src/write";
import { addAccount, addTx, count, envFor, freshDb } from "./helpers/seed";

const today = () => todayIn("America/Chicago");

/** Checking with $100 and a $90 autopay power bill dated `daysAgo` days back that has not cleared. */
async function overdue(daysAgo: number, options: { pattern?: string } = {}) {
  const db = freshDb();
  addAccount(db, "checking", { name: "Everyday Checking" });
  addTx(db, "open", "checking", 10_000, { source: "opening", date: addDays(today(), -30) });
  const due = addDays(today(), -daysAgo);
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
      payeePattern: options.pattern ?? "city power",
      categoryId: null,
      dateCertainty: "confirmed",
      flexDays: 2,
      active: true,
    }),
  ).toEqual({ ok: true });
  const billId = db.rows<{ id: string }>("SELECT id FROM bills")[0].id;
  // The occurrence was planned while its day was still ahead.
  db.run("INSERT INTO bill_occurrences (id, bill_id, occurs_on, amount_cents, status) VALUES ('occ', ?, ?, 9000, 'expected')", billId, due);
  await rebuildForecast(db);
  return db;
}

async function checking(db: ReturnType<typeof freshDb>) {
  return (await projections(db, today(), 14)).find((view) => view.accountId === "checking")!;
}

describe("overdue bills in the forecast", () => {
  it("an unpaid autopay bill from yesterday still counts against today", async () => {
    const db = await overdue(1);
    expect(db.rows("SELECT status FROM bill_occurrences")).toEqual([{ status: "late" }]);
    const view = await checking(db);
    expect(view.days[0].date).toBe(today());
    expect(view.days[0].events).toMatchObject([{ name: "City Power", status: "late", amountCents: 9_000 }]);
    expect(view.lowestCents).toBe(1_000);
    expect(view.lowestDate).toBe(today());
    expect(view.moveCents).toBe(1_500);
    expect(view.kind).toBe("today");
    expect(view.billName).toBe("City Power");
  });

  it("raises the shortfall alert for it", async () => {
    const db = await overdue(2);
    await dispatchAlerts(envFor(db), "sync");
    expect(count(db, "alerts", "kind = 'shortfall_today'")).toBe(1);
  });

  it(`stops counting it after ${LATE_LOOKBACK_DAYS} days`, async () => {
    expect((await checking(await overdue(LATE_LOOKBACK_DAYS))).lowestCents).toBe(1_000);
    expect((await checking(await overdue(LATE_LOOKBACK_DAYS + 1))).lowestCents).toBe(10_000);
  });

  it("leaves out a late bill with no payee pattern, since Penny cannot see it being paid", async () => {
    expect((await checking(await overdue(1, { pattern: "" }))).lowestCents).toBe(10_000);
  });

  it("drops out once the bank line posts, or when you skip it", async () => {
    const paid = await overdue(1);
    addTx(paid, "power", "checking", -9_000, { source: "bank", payee: "CITY POWER AUTOPAY", date: today(), simplefinId: "b1" });
    await rebuildForecast(paid);
    expect(paid.rows("SELECT status, transaction_id FROM bill_occurrences")).toEqual([{ status: "paid", transaction_id: "power" }]);
    expect((await checking(paid)).lowestCents).toBe(1_000);

    const skipped = await overdue(1);
    skipped.run("UPDATE bill_occurrences SET status = 'skipped'");
    expect((await checking(skipped)).lowestCents).toBe(10_000);
  });
});
