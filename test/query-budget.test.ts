import { afterEach, describe, expect, it, vi } from "vitest";
import { BATCH_LIMIT } from "../src/db";
import { addDays } from "../src/domain/dates";
import { runScheduled, runSimpleFinSync } from "../src/jobs";
import { todayIn } from "../src/read";
import { saveSettings } from "../src/settings";
import { FEED_URL, count, envFor, freshDb, noonUnix } from "./helpers/seed";

// D1 limits this is measured against (developers.cloudflare.com/d1/platform/limits/, checked 2026-12-13):
// 50 queries per Worker invocation on Workers Free and 1,000 on Workers Paid, where a batch() counts
// as one query. Penny needs Workers Paid (README), but a cron run should stay far below even 50.
const CRON_QUERY_BUDGET = 40;

afterEach(() => {
  vi.unstubAllGlobals();
});

const today = () => todayIn("America/Chicago");

/** A made-up feed: `accounts` checking-style accounts, each with `lines` card purchases over 10 days. */
function feed(accounts: number, lines: number, extra: (account: number) => object[] = () => []) {
  const body = {
    errors: [],
    accounts: Array.from({ length: accounts }, (_, a) => ({
      id: `sf-${a}`,
      name: `Account ${a}`,
      balance: "900.00",
      "available-balance": "900.00",
      "balance-date": noonUnix(today()),
      transactions: [
        ...extra(a),
        ...Array.from({ length: lines }, (_, i) => ({
          id: `t${a}-${i}`,
          posted: noonUnix(addDays(today(), -(i % 10))),
          amount: `-${(i % 50) + 1}.${String(i % 100).padStart(2, "0")}`,
          description: `MARKET ${i}`,
        })),
      ],
    })),
  };
  const calls = { n: 0 };
  vi.stubGlobal("fetch", async () => {
    calls.n += 1;
    return new Response(JSON.stringify(body), { status: 200 });
  });
  return calls;
}

function budget(bills: number, feeds: number) {
  const db = freshDb();
  for (let a = 0; a < feeds; a++) {
    db.run(
      `INSERT INTO accounts (id, name, label, owner_name, kind, source, simplefin_id, balance_cents, hidden, created_at)
       VALUES (?, ?, ?, '', 'on_budget', 'simplefin', ?, 0, 0, '2026-12-01T00:00:00.000Z')`,
      `acct-${a}`,
      `Account ${a}`,
      `Account ${a}`,
      `sf-${a}`,
    );
  }
  for (let i = 0; i < bills; i++) {
    db.run(
      `INSERT INTO bills (id, name, amount_cents, amount_rule, schedule_kind, schedule_day, direction, account_id, payee_pattern, date_certainty, flex_days, created_at)
       VALUES (?, ?, ?, 'fixed', ?, ?, ?, 'acct-0', ?, ?, 2, '2026-12-01T00:00:00Z')`,
      `bill-${i}`,
      `Bill ${i}`,
      5_000,
      i % 5 === 4 ? "weekly" : "monthly",
      i % 5 === 4 ? i % 7 : 1 + ((i * 3) % 28),
      i % 6 === 5 ? "income" : "outflow",
      `payee ${i}`,
      i % 2 ? "about" : "confirmed",
    );
  }
  // Due tomorrow and larger than the balance, so account 0 runs short and alerts go out.
  db.run(
    `INSERT INTO bills (id, name, amount_cents, amount_rule, schedule_kind, schedule_date, direction, account_id, payee_pattern, date_certainty, created_at)
     VALUES ('big', 'Car Repair', 200000, 'fixed', 'once', ?, 'outflow', 'acct-0', 'garage', 'confirmed', '2026-12-01T00:00:00Z')`,
    addDays(today(), 1),
  );
  return db;
}

const at = (hourUtc: string) => ({ scheduledTime: Date.parse(`${today()}T${hourUtc}Z`), cron: "17 * * * *", noRetry() {} }) as ScheduledController;

/** One alert-hour run (16:17 Chicago in winter, 21:17 or 22:17 UTC), after a first run filled the ledger. */
async function alertHourRun(bills: number, feeds: number, lines: number) {
  const db = budget(bills, feeds);
  feed(feeds, lines);
  await saveSettings(db, { timezone: "America/Chicago", alert_hour: 16, reminder_hour: 16 });
  const env = envFor(db, { SIMPLEFIN_ACCESS_URL: FEED_URL });
  await runScheduled(at("15:17:00"), env);
  db.resetCounts();
  const offset = today() >= "2027-03-14" && today() < "2027-11-07" ? "21:17:00" : "22:17:00";
  await runScheduled(at(offset), env);
  return db;
}

describe("D1 queries per cron run", () => {
  it(`an alert-hour run with 12 bills, 2 feed accounts and 80 bank lines stays under ${CRON_QUERY_BUDGET} queries`, async () => {
    const db = await alertHourRun(12, 2, 40);
    expect(count(db, "alert_dispatches")).toBe(2);
    expect(count(db, "alerts", "kind LIKE 'shortfall%'")).toBeGreaterThan(0);
    expect(db.queries).toBeLessThanOrEqual(CRON_QUERY_BUDGET);
    for (const size of db.batchSizes) expect(size).toBeLessThanOrEqual(BATCH_LIMIT);
    // Settings load once, and the forecast is rebuilt once, for the sync and both timed alerts.
    expect(db.statements.filter((sql) => sql === "SELECT key, value FROM settings")).toHaveLength(1);
    expect(db.statements.filter((sql) => sql === "SELECT * FROM bills")).toHaveLength(1);
    // A pull that changes nothing at the bank writes nothing to the known lines.
    expect(db.statements.filter((sql) => sql.startsWith("UPDATE transactions"))).toEqual([]);
  });

  it("does not grow with the number of bills or bank lines", async () => {
    const small = await alertHourRun(12, 2, 40);
    const large = await alertHourRun(60, 2, 300);
    expect(large.queries).toBe(small.queries);
    for (const size of large.batchSizes) expect(size).toBeLessThanOrEqual(BATCH_LIMIT);
  });

  it("the very first pull, with every line new, also stays well under the Paid limit", async () => {
    const db = budget(12, 2);
    feed(2, 40);
    await saveSettings(db, { timezone: "America/Chicago" });
    db.resetCounts();
    await runScheduled(at("15:17:00"), envFor(db, { SIMPLEFIN_ACCESS_URL: FEED_URL }));
    expect(count(db, "transactions")).toBe(80);
    expect(db.queries).toBeLessThanOrEqual(CRON_QUERY_BUDGET);
  });
});

describe("a large first pull", () => {
  const LINES = 450;

  it("is written in chunks of at most BATCH_LIMIT statements and completes", async () => {
    const db = budget(0, 1);
    feed(1, LINES);
    db.resetCounts();
    expect(await runSimpleFinSync(envFor(db, { SIMPLEFIN_ACCESS_URL: FEED_URL }), "manual")).toEqual({ ok: true, error: null });
    expect(count(db, "transactions")).toBe(LINES);
    expect(db.batchSizes.length).toBeGreaterThanOrEqual(Math.ceil(LINES / BATCH_LIMIT));
    for (const size of db.batchSizes) expect(size).toBeLessThanOrEqual(BATCH_LIMIT);
    expect(db.queries).toBeLessThan(50);
  });

  it("recovers when a later chunk fails: the earlier chunks stay, the run is marked failed, and the next pull finishes it", async () => {
    const db = budget(0, 1);
    feed(1, LINES, () => [{ id: "nsf-1", posted: noonUnix(today()), amount: "-35.00", description: "RETURNED ITEM FEE" }]);
    const env = envFor(db, { SIMPLEFIN_ACCESS_URL: FEED_URL });
    db.resetCounts();
    db.failBatchAt = 3;
    expect(await runSimpleFinSync(env, "manual")).toEqual({ ok: false, error: "write_failed" });
    const partial = count(db, "transactions");
    expect(partial).toBeGreaterThan(0);
    expect(partial).toBeLessThan(LINES + 1);
    expect(db.rows("SELECT ok, error_code FROM sync_runs WHERE simplefin_request = 1")).toEqual([{ ok: 0, error_code: "write_failed" }]);
    // The lines that were written still got their "returned payment" check.
    expect(count(db, "alerts", "kind = 'returned_payment'")).toBe(1);
    expect(count(db, "app_meta", "sync_lock_until IS NULL")).toBe(1);

    db.failBatchAt = undefined;
    expect(await runSimpleFinSync(env, "manual")).toEqual({ ok: true, error: null });
    expect(count(db, "transactions")).toBe(LINES + 1);
    expect(db.rows("SELECT COUNT(DISTINCT simplefin_id) AS n FROM transactions")).toEqual([{ n: LINES + 1 }]);
    expect(count(db, "alerts", "kind = 'returned_payment'")).toBe(1);

    // A third pull changes nothing.
    db.resetCounts();
    expect(await runSimpleFinSync(env, "manual")).toEqual({ ok: true, error: null });
    expect(count(db, "transactions")).toBe(LINES + 1);
    // Every line is known and unchanged, so no transaction is written.
    expect(db.statements.filter((sql) => sql.includes("INTO transactions") || sql.startsWith("UPDATE transactions"))).toEqual([]);
  });
});
