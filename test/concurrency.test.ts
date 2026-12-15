import { afterEach, describe, expect, it, vi } from "vitest";
import { addDays } from "../src/domain/dates";
import { SIMPLEFIN_DAILY_CAP } from "../src/domain/sync";
import { raise, runScheduled, runSimpleFinSync } from "../src/jobs";
import { todayIn } from "../src/read";
import { saveSettings } from "../src/settings";
import { createBill } from "../src/write";
import { FEED_URL, addAccount, addTx, api, count, envFor, freshDb, noonUnix } from "./helpers/seed";
import type { AppEnv } from "../src/env";

afterEach(() => {
  vi.unstubAllGlobals();
});

/** A feed that answers after `delayMs`, so two pulls can overlap. Counts the requests it sees. */
function slowFeed(delayMs = 20) {
  const calls = { n: 0 };
  vi.stubGlobal("fetch", async () => {
    calls.n += 1;
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    return new Response(
      JSON.stringify({
        errors: [],
        accounts: [
          {
            id: "sf-check",
            name: "Everyday Checking",
            balance: "100.00",
            "available-balance": "100.00",
            "balance-date": noonUnix("2026-12-12"),
            transactions: [{ id: "b1", posted: noonUnix("2026-12-11"), amount: "-12.00", description: "CORNER MARKET" }],
          },
        ],
      }),
      { status: 200 },
    );
  });
  return calls;
}

/** An env whose email binding counts sends. */
function mailingEnv(db: ReturnType<typeof freshDb>, extra: Partial<AppEnv> = {}) {
  const sent: string[] = [];
  const env = envFor(db, {
    ALERT_EMAIL: "you@example.com",
    EMAIL_FROM: "penny@example.com",
    EMAIL: { send: async (message: { text: string }) => void sent.push(message.text) } as unknown as SendEmail,
    ...extra,
  });
  return { env, sent };
}

const alertInput = { kind: "test", key: "same-key", amount: 1_500, accountId: null, body: "Move $15.", push: "Move $15.", ttl: 60 };

describe("raise()", () => {
  it("two runs raising the same alert at once store one row and send once, without throwing", async () => {
    const db = freshDb();
    const { env, sent } = mailingEnv(db);
    await Promise.all([raise(env, alertInput), raise(env, alertInput), raise(env, alertInput)]);
    expect(count(db, "alerts")).toBe(1);
    expect(sent).toHaveLength(1);
    expect(db.rows("SELECT email_status FROM alerts")).toEqual([{ email_status: "sent" }]);
  });

  it("a different amount for the same key is a new alert", async () => {
    const db = freshDb();
    const { env, sent } = mailingEnv(db);
    await raise(env, alertInput);
    await raise(env, { ...alertInput, amount: 2_000 });
    expect(count(db, "alerts")).toBe(2);
    expect(sent).toHaveLength(2);
  });
});

describe("sync lease", () => {
  it("two overlapping pulls make one SimpleFIN request; the other reports busy", async () => {
    const db = freshDb();
    const calls = slowFeed();
    const env = envFor(db, { SIMPLEFIN_ACCESS_URL: FEED_URL });
    const results = await Promise.all([runSimpleFinSync(env, "schedule"), runSimpleFinSync(env, "manual")]);
    expect(results).toContainEqual({ ok: true, error: null });
    expect(results).toContainEqual({ ok: false, error: "busy" });
    expect(calls.n).toBe(1);
    expect(count(db, "sync_runs", "simplefin_request = 1")).toBe(1);
    expect(count(db, "transactions", "simplefin_id = 'b1'")).toBe(1);
    expect(db.rows("SELECT sync_lock_until FROM app_meta")).toEqual([{ sync_lock_until: null }]);
  });

  it("frees the lease when a pull fails, and lets a later pull run", async () => {
    const db = freshDb();
    vi.stubGlobal("fetch", async () => {
      throw new Error("offline");
    });
    const env = envFor(db, { SIMPLEFIN_ACCESS_URL: FEED_URL });
    expect(await runSimpleFinSync(env, "manual")).toEqual({ ok: false, error: "network" });
    expect(db.rows("SELECT sync_lock_until FROM app_meta")).toEqual([{ sync_lock_until: null }]);
    slowFeed(0);
    expect(await runSimpleFinSync(env, "manual")).toEqual({ ok: true, error: null });
  });

  it("waits for a live lease and takes over an expired one", async () => {
    const db = freshDb();
    slowFeed(0);
    const env = envFor(db, { SIMPLEFIN_ACCESS_URL: FEED_URL });
    db.run("UPDATE app_meta SET sync_lock_until = ?", new Date(Date.now() + 60_000).toISOString());
    expect(await runSimpleFinSync(env, "manual")).toEqual({ ok: false, error: "busy" });
    expect(count(db, "sync_runs", "simplefin_request = 1")).toBe(0);
    db.run("UPDATE app_meta SET sync_lock_until = ?", new Date(Date.now() - 1_000).toISOString());
    expect(await runSimpleFinSync(env, "manual")).toEqual({ ok: true, error: null });
  });

  it("POST /api/sync answers 409 while a pull holds the lease", async () => {
    const db = freshDb();
    db.run("UPDATE app_meta SET sync_lock_until = ?", new Date(Date.now() + 60_000).toISOString());
    const response = await api(envFor(db, { SIMPLEFIN_ACCESS_URL: FEED_URL }), "POST", "/api/sync");
    expect(response).toEqual({ status: 409, body: { ok: false, error: "busy" } });
  });
});

describe("SimpleFIN cap", () => {
  it("counts and records the request in one statement, so the cap is never passed", async () => {
    const db = freshDb();
    const calls = slowFeed(0);
    const recent = new Date(Date.now() - 3_600_000).toISOString();
    for (let i = 0; i < SIMPLEFIN_DAILY_CAP - 1; i++) {
      db.run("INSERT INTO sync_runs (id, started_at, finished_at, ok, simplefin_request) VALUES (?, ?, ?, 1, 1)", `old-${i}`, recent, recent);
    }
    const env = envFor(db, { SIMPLEFIN_ACCESS_URL: FEED_URL });
    expect(await runSimpleFinSync(env, "manual")).toEqual({ ok: true, error: null });
    expect(await runSimpleFinSync(env, "manual")).toEqual({ ok: false, error: "cap" });
    expect(calls.n).toBe(1);
    expect(count(db, "sync_runs", "simplefin_request = 1")).toBe(SIMPLEFIN_DAILY_CAP);
  });

  it("a request older than 24 hours no longer counts", async () => {
    const db = freshDb();
    slowFeed(0);
    const old = new Date(Date.now() - 25 * 3_600_000).toISOString();
    for (let i = 0; i < SIMPLEFIN_DAILY_CAP; i++) {
      db.run("INSERT INTO sync_runs (id, started_at, ok, simplefin_request) VALUES (?, ?, 1, 1)", `old-${i}`, old);
    }
    expect(await runSimpleFinSync(envFor(db, { SIMPLEFIN_ACCESS_URL: FEED_URL }), "manual")).toEqual({ ok: true, error: null });
  });

  it("counts a pull SimpleFIN accepts", async () => {
    const db = freshDb();
    slowFeed(0);
    expect(await runSimpleFinSync(envFor(db, { SIMPLEFIN_ACCESS_URL: FEED_URL }), "manual")).toEqual({ ok: true, error: null });
    expect(db.rows("SELECT ok, simplefin_request FROM sync_runs")).toEqual([{ ok: 1, simplefin_request: 1 }]);
  });

  it("does not count an HTTP 403 or a network error, so they do not fill the cap", async () => {
    const db = freshDb();
    const env = envFor(db, { SIMPLEFIN_ACCESS_URL: FEED_URL });
    vi.stubGlobal("fetch", async () => new Response("no", { status: 403 }));
    expect(await runSimpleFinSync(env, "manual")).toEqual({ ok: false, error: "http_403" });
    vi.stubGlobal("fetch", async () => {
      throw new Error("offline");
    });
    expect(await runSimpleFinSync(env, "manual")).toEqual({ ok: false, error: "network" });
    expect(count(db, "sync_runs", "simplefin_request = 1")).toBe(0);
    expect(db.rows("SELECT error_code, simplefin_request FROM sync_runs ORDER BY error_code")).toEqual([
      { error_code: "http_403", simplefin_request: 0 },
      { error_code: "network", simplefin_request: 0 },
    ]);
    slowFeed(0);
    expect(await runSimpleFinSync(env, "manual")).toEqual({ ok: true, error: null });
    expect(count(db, "sync_runs", "simplefin_request = 1")).toBe(1);
  });

  it("still counts HTTP 429 and a quota warning, and a 5xx or auth error does not", async () => {
    const limited = freshDb();
    vi.stubGlobal("fetch", async () => new Response("slow down", { status: 429 }));
    expect(await runSimpleFinSync(envFor(limited, { SIMPLEFIN_ACCESS_URL: FEED_URL }), "manual")).toEqual({ ok: false, error: "http_429" });
    expect(count(limited, "sync_runs", "simplefin_request = 1")).toBe(1);

    const quota = freshDb();
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ errors: ["quota exceeded"], accounts: [] }), { status: 200 }));
    expect(await runSimpleFinSync(envFor(quota, { SIMPLEFIN_ACCESS_URL: FEED_URL }), "manual")).toEqual({ ok: false, error: "quota" });
    expect(count(quota, "sync_runs", "simplefin_request = 1")).toBe(1);

    const down = freshDb();
    vi.stubGlobal("fetch", async () => new Response("down", { status: 503 }));
    expect(await runSimpleFinSync(envFor(down, { SIMPLEFIN_ACCESS_URL: FEED_URL }), "manual")).toEqual({ ok: false, error: "http_503" });
    expect(count(down, "sync_runs", "simplefin_request = 1")).toBe(0);

    const auth = freshDb();
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ errors: ["auth failed"], accounts: [] }), { status: 200 }));
    expect(await runSimpleFinSync(envFor(auth, { SIMPLEFIN_ACCESS_URL: FEED_URL }), "manual")).toEqual({ ok: false, error: "con.auth" });
    expect(count(auth, "sync_runs", "simplefin_request = 1")).toBe(0);
  });

  it("refuses when 23 accepted requests are already in the window", async () => {
    const db = freshDb();
    const calls = { n: 0 };
    vi.stubGlobal("fetch", async () => {
      calls.n += 1;
      return new Response(JSON.stringify({ accounts: [] }), { status: 200 });
    });
    const recent = new Date(Date.now() - 3_600_000).toISOString();
    for (let i = 0; i < SIMPLEFIN_DAILY_CAP; i++) {
      db.run("INSERT INTO sync_runs (id, started_at, finished_at, ok, simplefin_request) VALUES (?, ?, ?, 1, 1)", `old-${i}`, recent, recent);
    }
    expect(await runSimpleFinSync(envFor(db, { SIMPLEFIN_ACCESS_URL: FEED_URL }), "manual")).toEqual({ ok: false, error: "cap" });
    expect(calls.n).toBe(0);
    expect(count(db, "sync_runs", "simplefin_request = 1")).toBe(SIMPLEFIN_DAILY_CAP);
  });
});

describe("the scheduled handler running twice", () => {
  async function shortTomorrow() {
    const db = freshDb();
    expect(await saveSettings(db, { timezone: "UTC", alert_hour: 14, reminder_hour: 7, quiet_hour: 3 })).toEqual({ ok: true });
    addAccount(db, "checking", { name: "Household Checking" });
    const today = todayIn("UTC");
    addTx(db, "open", "checking", 10_000, { source: "opening", date: addDays(today, -5) });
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
    });
    return db;
  }

  const controller = (iso: string) => ({ scheduledTime: Date.parse(iso), cron: "17 * * * *", noRetry() {} }) as ScheduledController;

  it("two copies of the same run at once both finish, with one pull, one alert and one email", async () => {
    const db = await shortTomorrow();
    const calls = slowFeed();
    const { env, sent } = mailingEnv(db, { SIMPLEFIN_ACCESS_URL: FEED_URL });
    const run = controller(`${todayIn("UTC")}T14:17:00Z`);
    await expect(Promise.all([runScheduled(run, env), runScheduled(run, env)])).resolves.toBeDefined();
    expect(calls.n).toBe(1);
    expect(count(db, "sync_runs", "simplefin_request = 1")).toBe(1);
    expect(count(db, "alert_dispatches")).toBe(1);
    expect(count(db, "alerts", "kind LIKE 'shortfall%'")).toBe(1);
    expect(sent.filter((text) => text.includes("City Power"))).toHaveLength(1);
  });

  it("a scheduled run alongside Refresh now does not throw", async () => {
    const db = await shortTomorrow();
    slowFeed();
    const env = envFor(db, { SIMPLEFIN_ACCESS_URL: FEED_URL });
    const results = await Promise.all([
      runScheduled(controller(`${todayIn("UTC")}T10:17:00Z`), env),
      runSimpleFinSync(env, "manual"),
    ]);
    expect(results[1].ok === true || results[1].error === "busy").toBe(true);
    expect(count(db, "sync_runs", "simplefin_request = 1")).toBe(1);
  });
});
