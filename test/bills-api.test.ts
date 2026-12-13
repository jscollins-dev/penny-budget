import { describe, expect, it } from "vitest";
import { addDays } from "../src/domain/dates";
import { todayIn } from "../src/read";
import { addAccount, addCategory, api, count, envFor, formPost, freshDb } from "./helpers/seed";

const today = () => todayIn("America/Chicago");

async function withBill() {
  const db = freshDb();
  addAccount(db, "checking", { name: "Everyday Checking" });
  addCategory(db, "utilities");
  const env = envFor(db);
  const created = await api(env, "POST", "/api/bills", {
    name: "City Power",
    amount_cents: 9_000,
    scheduleKind: "once",
    scheduleDate: addDays(today(), 3),
    accountId: "checking",
    payeePattern: "city power",
  });
  expect(created).toEqual({ status: 200, body: { ok: true } });
  const id = db.rows<{ id: string }>("SELECT id FROM bills")[0].id;
  return { db, env, id };
}

describe("PATCH /api/bills/:id", () => {
  it("changes only the fields sent and replans the forecast", async () => {
    const { db, env, id } = await withBill();
    expect(db.rows("SELECT nominal_on, amount_cents FROM bill_occurrences")).toEqual([{ nominal_on: addDays(today(), 3), amount_cents: 9_000 }]);
    const response = await api(env, "PATCH", `/api/bills/${id}`, { amount_cents: 9_500, scheduleDate: addDays(today(), 5), categoryId: "utilities" });
    expect(response).toEqual({ status: 200, body: { ok: true } });
    expect(db.rows("SELECT name, amount_cents, schedule_date, category_id, payee_pattern FROM bills")).toEqual([
      { name: "City Power", amount_cents: 9_500, schedule_date: addDays(today(), 5), category_id: "utilities", payee_pattern: "city power" },
    ]);
    expect(db.rows("SELECT nominal_on, amount_cents, status FROM bill_occurrences")).toEqual([
      { nominal_on: addDays(today(), 5), amount_cents: 9_500, status: "expected" },
    ]);
    const audit = db.rows<{ before_json: string }>("SELECT before_json FROM audit_log WHERE action = 'update' AND entity = 'bill'")[0];
    expect(JSON.parse(audit.before_json)).toMatchObject({ amount_cents: 9_000 });
  });

  it("turning a bill off removes its open occurrences", async () => {
    const { db, env, id } = await withBill();
    expect((await api(env, "PATCH", `/api/bills/${id}`, { active: false })).status).toBe(200);
    expect(count(db, "bill_occurrences")).toBe(0);
  });

  it("returns 404 for a missing bill and 400 for bad values, saving nothing", async () => {
    const { db, env, id } = await withBill();
    expect(await api(env, "PATCH", "/api/bills/nope", { name: "X" })).toEqual({ status: 404, body: { error: "not_found" } });
    const bad: [Record<string, unknown>, string][] = [
      [{ amount_cents: 12.5 }, "bad_amount"],
      [{ amount_cents: -1 }, "bad_amount"],
      [{ name: "  " }, "bad_name"],
      [{ scheduleKind: "daily" }, "bad_bill"],
      [{ scheduleKind: "weekly", scheduleDay: 7 }, "bad_bill"],
      [{ scheduleKind: "monthly", scheduleDay: 32 }, "bad_bill"],
      [{ scheduleKind: "monthly", scheduleDay: "15" }, "bad_bill"],
      [{ scheduleKind: "yearly", scheduleDay: 1, scheduleMonth: 13 }, "bad_bill"],
      [{ scheduleKind: "once", scheduleDate: null }, "bad_bill"],
      [{ scheduleDate: "next week" }, "bad_bill"],
      [{ direction: "sideways" }, "bad_bill"],
      [{ amountRule: "average" }, "bad_bill"],
      [{ dateCertainty: "maybe" }, "bad_bill"],
      [{ flexDays: 11 }, "bad_bill"],
      [{ autopay: "yes" }, "bad_bill"],
      [{ accountId: "missing" }, "not_found"],
      [{ categoryId: "missing" }, "not_found"],
    ];
    for (const [body, error] of bad) {
      expect(await api(env, "PATCH", `/api/bills/${id}`, body), JSON.stringify(body)).toMatchObject({ body: { error } });
    }
    expect(db.rows("SELECT amount_cents, schedule_kind FROM bills")).toEqual([{ amount_cents: 9_000, schedule_kind: "once" }]);
  });

  it("POST /api/bills applies the same checks, so a weekly day of 7 cannot hang the forecast", async () => {
    const db = freshDb();
    const response = await api(envFor(db), "POST", "/api/bills", { name: "Gym", amount_cents: 1_000, scheduleKind: "weekly", scheduleDay: 7 });
    expect(response).toEqual({ status: 400, body: { error: "bad_bill" } });
    expect(count(db, "bills")).toBe(0);
  });

  it("the Bills form still accepts a monthly bill with no day", async () => {
    const db = freshDb();
    const response = await formPost(envFor(db), "/bills", { name: "Rent", amount: "1200.00", schedule_kind: "monthly", schedule_day: "", flex_days: "2" });
    expect(response.headers.get("location")).toBe("/bills");
    expect(count(db, "bills")).toBe(1);
    const weekly = await formPost(envFor(db), "/bills", { name: "Gym", amount: "10", schedule_kind: "weekly", schedule_day: "9", flex_days: "2" });
    expect(weekly.headers.get("location")).toBe("/bills?error=bad_bill");
  });
});

describe("GET /api/forecast?days=", () => {
  it("returns that many days, up to the forecast length", async () => {
    const { env } = await withBill();
    const seven = await api(env, "GET", "/api/forecast?days=7");
    expect(seven.status).toBe(200);
    expect(seven.body[0].days).toHaveLength(7);
    const all = await api(env, "GET", "/api/forecast");
    expect(all.body[0].days).toHaveLength(45);
  });

  it("refuses a day count that is not a whole number from 1 to the forecast length", async () => {
    const { env } = await withBill();
    for (const days of ["0", "46", "7.5", "abc", "-3"]) {
      expect(await api(env, "GET", `/api/forecast?days=${days}`), days).toEqual({ status: 400, body: { error: "bad_days", max: 45 } });
    }
  });
});
