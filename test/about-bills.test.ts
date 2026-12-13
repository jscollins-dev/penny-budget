import { afterEach, describe, expect, it, vi } from "vitest";
import { addDays } from "../src/domain/dates";
import { dispatchAlerts, rebuildForecast } from "../src/jobs";
import { projections, todayIn } from "../src/read";
import { createBill } from "../src/write";
import { createTestDb } from "./helpers/d1.mjs";
import { addAccount, addTx, count, envFor, freshDb } from "./helpers/seed";

// Made-up budget: $500 in checking and a $90 power bill due on the 15th, date marked "about".
const NOMINAL = "2026-12-15";

/** Midday in Chicago (the default zone) on `date`. */
function setDay(date: string) {
  vi.setSystemTime(new Date(`${date}T18:00:00Z`));
}

afterEach(() => {
  vi.useRealTimers();
});

async function aboutBill(db: ReturnType<typeof freshDb>, flexDays: number, nominal = NOMINAL) {
  expect(
    await createBill(db, "tester", {
      name: "City Power",
      amountCents: 9_000,
      amountRule: "fixed",
      scheduleKind: "monthly",
      scheduleDay: Number(nominal.slice(8, 10)),
      scheduleMonth: null,
      scheduleDate: null,
      direction: "outflow",
      accountId: "checking",
      autopay: true,
      payeePattern: "city power",
      categoryId: null,
      dateCertainty: "about",
      flexDays,
      active: true,
    }),
  ).toEqual({ ok: true });
}

function budget() {
  const db = freshDb();
  addAccount(db, "checking", { name: "Everyday Checking" });
  addTx(db, "open", "checking", 50_000, { source: "opening", date: "2026-11-01" });
  return db;
}

/** Every City Power event that moves the balance in the next 14 days. */
async function counted(db: ReturnType<typeof freshDb>) {
  const today = todayIn("America/Chicago");
  const view = (await projections(db, today, 14)).find((item) => item.accountId === "checking")!;
  const events = view.days.flatMap((day) =>
    day.events.filter((event) => event.name === "City Power" && (event.status === "expected" || event.status === "late")).map((event) => ({ ...event, day: day.date })),
  );
  return { today, view, events, decemberRows: count(db, "bill_occurrences", "nominal_on = ?", NOMINAL) };
}

describe("bills with an 'about' date", () => {
  it("count once a day across the flex window, and not at all once paid", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const db = budget();
    await aboutBill(db, 2);
    const seen: Record<string, { day: string; endCents: number }[]> = {};
    for (const day of ["2026-12-11", "2026-12-12", "2026-12-13", "2026-12-14", "2026-12-15"]) {
      setDay(day);
      await rebuildForecast(db);
      const { events, view, decemberRows } = await counted(db);
      expect(decemberRows, day).toBe(1);
      const december = events.filter((event) => event.amountCents === 9_000 && event.day <= "2026-12-20");
      expect(december, day).toHaveLength(1);
      seen[day] = december.map((event) => ({ day: event.day, endCents: view.days.find((item) => item.date === event.day)!.endCents }));
    }
    // Two days early, never before today, and the balance only ever drops by $90.
    expect(seen).toEqual({
      "2026-12-11": [{ day: "2026-12-13", endCents: 41_000 }],
      "2026-12-12": [{ day: "2026-12-13", endCents: 41_000 }],
      "2026-12-13": [{ day: "2026-12-13", endCents: 41_000 }],
      "2026-12-14": [{ day: "2026-12-14", endCents: 41_000 }],
      "2026-12-15": [{ day: "2026-12-15", endCents: 41_000 }],
    });

    // The charge posts on the due date.
    addTx(db, "power", "checking", -9_000, { source: "bank", status: "posted", payee: "CITY POWER AUTOPAY", date: NOMINAL, simplefinId: "b1" });
    await rebuildForecast(db);
    expect(db.rows("SELECT status, transaction_id FROM bill_occurrences WHERE nominal_on = ?", NOMINAL)).toEqual([{ status: "paid", transaction_id: "power" }]);
    for (const day of ["2026-12-15", "2026-12-16", "2026-12-17", "2026-12-20", "2026-12-22"]) {
      setDay(day);
      await rebuildForecast(db);
      const { events, view } = await counted(db);
      expect(events.filter((event) => event.day <= "2026-12-31"), day).toEqual([]);
      expect(view.days[0].endCents, day).toBe(41_000);
      expect(count(db, "bill_occurrences", "nominal_on = ?", NOMINAL)).toBe(1);
    }
    setDay("2026-12-16");
    await dispatchAlerts(envFor(db), "sync");
    expect(count(db, "alerts")).toBe(0);
  });

  it("an unpaid one is late from the day after its date, counts once on today for 7 days, then stops", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const db = budget();
    await aboutBill(db, 2);
    for (const day of ["2026-12-13", "2026-12-14", "2026-12-15"]) {
      setDay(day);
      await rebuildForecast(db);
      expect(db.rows("SELECT status FROM bill_occurrences WHERE nominal_on = ?", NOMINAL)).toEqual([{ status: "expected" }]);
    }
    for (let i = 1; i <= 8; i++) {
      const day = addDays(NOMINAL, i);
      setDay(day);
      await rebuildForecast(db);
      expect(db.rows("SELECT status FROM bill_occurrences WHERE nominal_on = ?", NOMINAL)).toEqual([{ status: "late" }]);
      const { events } = await counted(db);
      const december = events.filter((event) => event.day <= "2026-12-31");
      expect(december, day).toEqual(i <= 7 ? [expect.objectContaining({ day, status: "late", amountCents: 9_000 })] : []);
    }
  });

  it("with flex days wider than the payment window, still matches the payment against the due date", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    // Paid on the due date: the old shifted date was 8 days earlier, outside the 5-day window.
    const onTime = budget();
    await aboutBill(onTime, 8, "2026-12-21");
    for (const day of ["2026-12-13", "2026-12-16", "2026-12-21"]) {
      setDay(day);
      await rebuildForecast(onTime);
      expect(count(onTime, "bill_occurrences", "nominal_on = '2026-12-21'"), day).toBe(1);
    }
    addTx(onTime, "power", "checking", -9_000, { source: "bank", payee: "CITY POWER", date: "2026-12-21", simplefinId: "b1" });
    await rebuildForecast(onTime);
    expect(onTime.rows("SELECT status FROM bill_occurrences WHERE nominal_on = '2026-12-21'")).toEqual([{ status: "paid" }]);

    // Paid 7 days early, inside the 8 flex days but outside the 5-day window.
    const early = budget();
    setDay("2026-12-13");
    await aboutBill(early, 8, "2026-12-21");
    await rebuildForecast(early);
    addTx(early, "power", "checking", -9_000, { source: "bank", payee: "CITY POWER", date: "2026-12-14", simplefinId: "b1" });
    setDay("2026-12-14");
    await rebuildForecast(early);
    expect(early.rows("SELECT status, transaction_id FROM bill_occurrences WHERE nominal_on = '2026-12-21'")).toEqual([{ status: "paid", transaction_id: "power" }]);
    const { events } = await counted(early);
    expect(events.filter((event) => event.day <= "2026-12-31")).toEqual([]);
  });

  it("a confirmed bill still uses the 5-day window", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    setDay("2026-12-13");
    const db = budget();
    await aboutBill(db, 8, "2026-12-21");
    db.run("UPDATE bills SET date_certainty = 'confirmed'");
    await rebuildForecast(db);
    addTx(db, "power", "checking", -9_000, { source: "bank", payee: "CITY POWER", date: "2026-12-14", simplefinId: "b1" });
    await rebuildForecast(db);
    expect(db.rows("SELECT status FROM bill_occurrences WHERE nominal_on = '2026-12-21'")).toEqual([{ status: "expected" }]);
  });
});

describe("migration 0007 over occurrences stored by planned date", () => {
  it("gives each row its nominal date and merges the copies, keeping the paid one", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    setDay("2026-12-16");
    const db = createTestDb("0006_integrity.sql");
    addAccount(db, "checking");
    addTx(db, "open", "checking", 50_000, { source: "opening", date: "2026-11-01" });
    addTx(db, "power", "checking", -9_000, { source: "bank", payee: "CITY POWER", date: NOMINAL, simplefinId: "b1" });
    db.run(
      `INSERT INTO bills (id, name, amount_cents, amount_rule, schedule_kind, schedule_day, direction, account_id, payee_pattern, date_certainty, flex_days, created_at)
       VALUES ('power-bill', 'City Power', 9000, 'fixed', 'monthly', 15, 'outflow', 'checking', 'city power', 'about', 2, '2026-12-01T00:00:00Z'),
              ('pay-bill', 'Paycheck', 200000, 'fixed', 'monthly', 1, 'income', 'checking', 'payroll', 'about', 2, '2026-12-01T00:00:00Z'),
              ('rent-bill', 'Rent', 100000, 'fixed', 'monthly', 1, 'outflow', 'checking', 'landlord', 'confirmed', 0, '2026-12-01T00:00:00Z')`,
    );
    // What the old rebuild left behind: one copy per day across the flex window, and the paid one.
    db.run(
      `INSERT INTO bill_occurrences (id, bill_id, occurs_on, amount_cents, status, transaction_id) VALUES
        ('p13', 'power-bill', '2026-12-13', 9000, 'late', NULL),
        ('p14', 'power-bill', '2026-12-14', 9000, 'late', NULL),
        ('p15', 'power-bill', '2026-12-15', 9000, 'paid', 'power'),
        ('pnov', 'power-bill', '2026-11-13', 9000, 'paid', NULL),
        ('pay', 'pay-bill', '2026-12-03', 200000, 'paid', NULL),
        ('jan', 'pay-bill', '2027-01-03', 200000, 'expected', NULL),
        ('rent', 'rent-bill', '2027-01-01', 100000, 'expected', NULL)`,
    );
    db.applyMigration("0007_occurrence_nominal_dates.sql");
    expect(count(db, "bill_occurrences", "nominal_on IS NULL")).toBe(7);

    await rebuildForecast(db);
    expect(count(db, "bill_occurrences", "nominal_on IS NULL OR legacy_on IS NOT NULL")).toBe(0);
    expect(db.rows("SELECT id, nominal_on, status FROM bill_occurrences WHERE id IN ('p13', 'p14', 'p15', 'pnov', 'pay', 'jan', 'rent') ORDER BY id")).toEqual([
      { id: "jan", nominal_on: "2027-01-01", status: "expected" },
      { id: "p15", nominal_on: "2026-12-15", status: "paid" },
      { id: "pay", nominal_on: "2026-12-01", status: "paid" },
      { id: "pnov", nominal_on: "2026-11-15", status: "paid" },
      { id: "rent", nominal_on: "2027-01-01", status: "expected" },
    ]);
    expect(count(db, "bill_occurrences", "bill_id = 'power-bill' AND nominal_on = ?", NOMINAL)).toBe(1);
    const view = (await projections(db, "2026-12-16", 14)).find((item) => item.accountId === "checking")!;
    expect(view.days[0].events.filter((event) => event.name === "City Power")).toEqual([]);
    // A second rebuild changes nothing.
    const snapshot = db.rows("SELECT * FROM bill_occurrences ORDER BY id");
    await rebuildForecast(db);
    expect(db.rows("SELECT * FROM bill_occurrences ORDER BY id")).toEqual(snapshot);
  });
});
