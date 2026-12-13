import { describe, expect, it } from "vitest";
import { addDays } from "../src/domain/dates";
import { rebuildForecast } from "../src/jobs";
import { todayIn } from "../src/read";
import { addAccount, count, freshDb } from "./helpers/seed";

const today = () => todayIn("America/Chicago");

function withMonthlyBill(day: number) {
  const db = freshDb();
  addAccount(db, "checking");
  db.run(
    `INSERT INTO bills (id, name, amount_cents, amount_rule, schedule_kind, schedule_day, direction, account_id, payee_pattern, date_certainty, created_at)
     VALUES ('rent', 'Rent', 120000, 'fixed', 'monthly', ?, 'outflow', 'checking', 'landlord', 'confirmed', '2026-12-01T00:00:00Z')`,
    day,
  );
  return db;
}

describe("rebuildForecast against D1", () => {
  it("plans each occurrence in the forecast window once, and a second run changes nothing", async () => {
    const db = withMonthlyBill(15);
    await rebuildForecast(db);
    const first = db.rows<{ nominal_on: string }>("SELECT nominal_on FROM bill_occurrences ORDER BY nominal_on");
    expect(first.length).toBeGreaterThanOrEqual(1);
    expect(first.length).toBeLessThanOrEqual(2);
    for (const row of first) {
      expect(row.nominal_on.slice(8, 10)).toBe("15");
      expect(row.nominal_on >= today() && row.nominal_on <= addDays(today(), 44)).toBe(true);
    }
    await rebuildForecast(db);
    expect(db.rows("SELECT nominal_on FROM bill_occurrences ORDER BY nominal_on")).toEqual(first);
  });

  it("follows a schedule change, keeps paid and skipped occurrences, and marks past ones late", async () => {
    const db = withMonthlyBill(15);
    await rebuildForecast(db);
    db.run("INSERT INTO bill_occurrences (id, bill_id, nominal_on, amount_cents, status) VALUES ('past', 'rent', ?, 120000, 'expected')", addDays(today(), -3));
    // A day soon that is neither the old nor the new bill day, so it never collides with a planned row.
    const skipDay = [1, 2, 3].map((n) => addDays(today(), n)).find((date) => !["15", "20"].includes(date.slice(8, 10)))!;
    db.run("INSERT INTO bill_occurrences (id, bill_id, nominal_on, amount_cents, status) VALUES ('skip', 'rent', ?, 120000, 'skipped')", skipDay);
    db.run("UPDATE bills SET schedule_day = 20, amount_cents = 125000");
    await rebuildForecast(db);
    const rows = db.rows<{ id: string; nominal_on: string; status: string; amount_cents: number }>("SELECT id, nominal_on, status, amount_cents FROM bill_occurrences ORDER BY nominal_on");
    expect(rows.find((row) => row.id === "past")?.status).toBe("late");
    expect(rows.find((row) => row.id === "skip")?.status).toBe("skipped");
    const planned = rows.filter((row) => row.status === "expected");
    expect(planned.length).toBeGreaterThan(0);
    for (const row of planned) {
      expect(row.nominal_on.slice(8, 10)).toBe("20");
      expect(row.amount_cents).toBe(125_000);
    }
  });

  it("a bill that is turned off plans nothing new", async () => {
    const db = withMonthlyBill(15);
    db.run("UPDATE bills SET active = 0");
    await rebuildForecast(db);
    expect(count(db, "bill_occurrences")).toBe(0);
  });
});
