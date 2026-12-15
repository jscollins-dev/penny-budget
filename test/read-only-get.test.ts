import { describe, expect, it } from "vitest";
import worker from "../src/index";
import { issueToken } from "../src/auth";
import { addDays } from "../src/domain/dates";
import { runScheduled } from "../src/jobs";
import { todayIn } from "../src/read";
import { createBill } from "../src/write";
import { HOST, addAccount, addCategory, addTx, api, count, envFor, freshDb } from "./helpers/seed";

export const GET_ROUTES = [
  "/",
  "/?month=2026-11",
  "/accounts",
  "/accounts/checking",
  "/bills",
  "/bills?days=45",
  "/review",
  "/transactions",
  "/settings",
  "/api/health",
  "/api/budget",
  "/api/parity",
  "/api/accounts",
  "/api/accounts/checking/transactions",
  "/api/bills",
  "/api/forecast",
  "/api/forecast?days=7",
  "/api/review",
  "/api/alerts",
  "/api/settings",
  "/api/sync/runs",
  "/api/push/public-key",
  "/api/tokens",
  "/api/export",
  "/api/audit",
];

async function seeded() {
  const db = freshDb();
  addAccount(db, "checking", { name: "Everyday Checking" });
  addCategory(db, "groceries");
  addTx(db, "open", "checking", 50_000, { source: "opening", date: "2026-11-01" });
  addTx(db, "pending", "checking", -1_200, { status: "pending" });
  const today = todayIn("America/Chicago");
  expect(
    await createBill(db, "tester", {
      name: "City Power",
      amountCents: 9_000,
      amountRule: "fixed",
      scheduleKind: "monthly",
      scheduleDay: Number(addDays(today, 3).slice(8, 10)),
      scheduleMonth: null,
      scheduleDate: null,
      direction: "outflow",
      accountId: "checking",
      autopay: true,
      payeePattern: "city power",
      categoryId: null,
      dateCertainty: "about",
      flexDays: 2,
      active: true,
    }),
  ).toEqual({ ok: true });
  return db;
}

/** Every row of every table, so a test can tell whether anything changed. */
function dump(db: ReturnType<typeof freshDb>, skip: string[] = []) {
  const tables = db.rows<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name");
  return Object.fromEntries(tables.filter((t) => !skip.includes(t.name)).map((t) => [t.name, db.rows(`SELECT * FROM ${t.name} ORDER BY rowid`)]));
}

const isWrite = (sql: string) => /^\s*(INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER)\b/i.test(sql);

describe("GET requests are read-only", () => {
  it("no GET route writes to the database", async () => {
    const db = await seeded();
    const before = dump(db);
    for (const path of GET_ROUTES) {
      const mark = db.statements.length;
      const response = await worker.fetch(new Request(`${HOST}${path}`), envFor(db));
      expect(response.status, path).toBeLessThan(400);
      expect(db.statements.slice(mark).filter(isWrite), path).toEqual([]);
    }
    expect(dump(db)).toEqual(before);
  });

  it("a read token can view Bills and the forecast without writing anything but its last-used time", async () => {
    const db = await seeded();
    const token = await issueToken(db, "reader", "read");
    const before = dump(db, ["api_tokens"]);
    for (const path of ["/bills", "/api/forecast"]) {
      const response = await worker.fetch(new Request(`${HOST}${path}`, { headers: { authorization: `Bearer ${token}` } }), envFor(db));
      expect(response.status).toBe(200);
    }
    expect(dump(db, ["api_tokens"])).toEqual(before);
  });

  it("the forecast is already built by the bill write, so GET shows it", async () => {
    const db = await seeded();
    db.run("DELETE FROM bills");
    const due = Number(addDays(todayIn("America/Chicago"), 2).slice(8, 10));
    const created = await api(envFor(db), "POST", "/api/bills", {
      name: "City Power",
      amount_cents: 9_000,
      scheduleKind: "monthly",
      scheduleDay: due,
      accountId: "checking",
      payeePattern: "city power",
    });
    expect(created.status).toBe(200);
    expect(count(db, "bill_occurrences")).toBeGreaterThan(0);
    const forecast = await api(envFor(db), "GET", "/api/forecast");
    const events = (forecast.body as { days: { events: { name: string }[] }[] }[])[0].days.flatMap((day) => day.events);
    expect(events.map((event) => event.name)).toContain("City Power");
  });

  it("a settings change rebuilds the forecast", async () => {
    const db = await seeded();
    db.run("DELETE FROM bill_occurrences");
    expect((await api(envFor(db), "PATCH", "/api/settings", { forecast_days: 60 })).status).toBe(200);
    expect(count(db, "bill_occurrences")).toBeGreaterThan(0);
  });

  it("the hourly cron rebuilds the forecast even with sync turned off or in the quiet hour", async () => {
    for (const settings of [{ key: "sync_enabled", value: "false", hour: 10 }, { key: "quiet_hour", value: "10", hour: 10 }]) {
      const db = await seeded();
      db.run("UPDATE settings SET value = ? WHERE key = ?", settings.value, settings.key);
      db.run("UPDATE settings SET value = 'UTC' WHERE key = 'timezone'");
      db.run("DELETE FROM bill_occurrences");
      const scheduledTime = Date.parse(`${todayIn("UTC")}T${String(settings.hour).padStart(2, "0")}:17:00Z`);
      await runScheduled({ scheduledTime, cron: "17 * * * *", noRetry() {} } as ScheduledController, envFor(db));
      expect(count(db, "bill_occurrences"), settings.key).toBeGreaterThan(0);
      expect(count(db, "sync_runs", "simplefin_request = 1")).toBe(0);
    }
  });
});
