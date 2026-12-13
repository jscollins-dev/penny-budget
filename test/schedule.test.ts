import { describe, expect, it } from "vitest";
import { addDays } from "../src/domain/dates";
import { runScheduled } from "../src/jobs";
import { todayIn } from "../src/read";
import { saveSettings } from "../src/settings";
import { createBill } from "../src/write";
import { addAccount, addTx, count, envFor, freshDb } from "./helpers/seed";

function controller(iso: string): ScheduledController {
  return { scheduledTime: Date.parse(iso), cron: "17 * * * *", noRetry() {} } as ScheduledController;
}

/** An on-budget account with $100 and a $90 bill tomorrow: $10 left, under the $25 cushion. Only the afternoon alert sends it. */
async function shortTomorrow(timezone: string, settings: Record<string, unknown>) {
  const db = freshDb();
  expect(await saveSettings(db, { timezone, ...settings })).toEqual({ ok: true });
  addAccount(db, "checking", { name: "Everyday Checking" });
  const today = todayIn(timezone);
  addTx(db, "open", "checking", 10_000, { source: "opening", date: addDays(today, -5) });
  expect(
    await createBill(db, "tester", {
      name: "City Power",
      amountCents: 9_000,
      amountRule: "fixed",
      scheduleKind: "once",
      scheduleDay: null,
      scheduleMonth: null,
      scheduleDate: addDays(today, 1),
      direction: "outflow",
      accountId: "checking",
      autopay: true,
      payeePattern: "",
      categoryId: null,
      dateCertainty: "confirmed",
      flexDays: 2,
      active: true,
    }),
  ).toEqual({ ok: true });
  return db;
}

function dispatches(db: ReturnType<typeof freshDb>) {
  return db.rows<{ slot: string; reason: string }>("SELECT slot, reason FROM alert_dispatches ORDER BY slot");
}

describe("timed alerts from the hourly cron", () => {
  it("sends the afternoon alert at a non-Central zone and hour", async () => {
    // 20:17 UTC is 13:17 in Denver (MST). The old fixed crons never ran at this hour.
    const db = await shortTomorrow("America/Denver", { alert_hour: 13, reminder_hour: 7, quiet_hour: 3 });
    await runScheduled(controller("2026-12-14T20:17:00Z"), envFor(db));
    expect(dispatches(db)).toEqual([{ slot: "2026-12-14T13|afternoon", reason: "afternoon" }]);
    expect(count(db, "alerts", "kind = 'shortfall_tomorrow'")).toBe(1);
  });

  it("decides from scheduledTime, not the clock, so a late start still counts", async () => {
    const db = await shortTomorrow("Asia/Tokyo", { alert_hour: 9, reminder_hour: 20, quiet_hour: 3 });
    // 23:17 UTC is 08:17 in Tokyo: not the alert hour, whatever the real time is now.
    await runScheduled(controller("2026-12-13T23:17:00Z"), envFor(db));
    expect(dispatches(db)).toEqual([]);
    expect(count(db, "alerts", "kind = 'shortfall_tomorrow'")).toBe(0);
    // 00:17 UTC is 09:17 in Tokyo. The test runs at some other real time, which plays the part of a late start.
    await runScheduled(controller("2026-12-14T00:17:00Z"), envFor(db));
    expect(dispatches(db)).toEqual([{ slot: "2026-12-14T09|afternoon", reason: "afternoon" }]);
    expect(count(db, "alerts", "kind = 'shortfall_tomorrow'")).toBe(1);
  });

  it("dispatches once per local hour when a run repeats", async () => {
    const db = await shortTomorrow("Asia/Tokyo", { alert_hour: 9, reminder_hour: 20, quiet_hour: 3 });
    await runScheduled(controller("2026-12-14T00:17:00Z"), envFor(db));
    await runScheduled(controller("2026-12-14T00:17:00Z"), envFor(db));
    expect(dispatches(db)).toHaveLength(1);
    expect(count(db, "alerts", "kind = 'shortfall_tomorrow'")).toBe(1);
  });

  it("handles the repeated hour when daylight saving ends as one hour", async () => {
    const db = await shortTomorrow("America/Chicago", { alert_hour: 16, reminder_hour: 1, quiet_hour: 3 });
    // 06:17 UTC and 07:17 UTC on 2026-11-01 are both 1:17 AM in Chicago.
    await runScheduled(controller("2026-11-01T06:17:00Z"), envFor(db));
    await runScheduled(controller("2026-11-01T07:17:00Z"), envFor(db));
    expect(dispatches(db)).toEqual([{ slot: "2026-11-01T01|morning", reason: "morning" }]);
  });

  it("runs both alerts when the alert and reminder hour are the same, even in the quiet hour", async () => {
    const db = await shortTomorrow("UTC", { alert_hour: 5, reminder_hour: 5, quiet_hour: 5 });
    await runScheduled(controller("2026-12-14T05:17:00Z"), envFor(db));
    expect(dispatches(db).map((row) => row.reason).sort()).toEqual(["afternoon", "morning"]);
    expect(count(db, "sync_runs")).toBe(0);
  });

  it("releases the hour if sending fails, so a retry can send it", async () => {
    const db = await shortTomorrow("UTC", { alert_hour: 14, reminder_hour: 7, quiet_hour: 3 });
    db.failInsertsInto("alerts");
    await expect(runScheduled(controller("2026-12-14T14:17:00Z"), envFor(db))).rejects.toThrow();
    expect(dispatches(db)).toEqual([]);
    db.clearFailure("alerts");
    await runScheduled(controller("2026-12-14T14:17:00Z"), envFor(db));
    expect(dispatches(db)).toEqual([{ slot: "2026-12-14T14|afternoon", reason: "afternoon" }]);
    expect(count(db, "alerts", "kind = 'shortfall_tomorrow'")).toBe(1);
  });

  it("sends nothing when sync is turned off", async () => {
    const db = await shortTomorrow("UTC", { alert_hour: 14, sync_enabled: false });
    await runScheduled(controller("2026-12-14T14:17:00Z"), envFor(db));
    expect(dispatches(db)).toEqual([]);
    expect(count(db, "alerts")).toBe(0);
  });
});
