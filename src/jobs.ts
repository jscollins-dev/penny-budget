import { addDays, formatWhen, unixToZonedDate, zonedParts, type ZonedParts } from "./domain/dates";
import { parseMoney } from "./domain/cents";
import { coverAccount, isStale, shortfallCopy, shortfallKind, shouldSendShortfall } from "./domain/alerts";
import {
  expandBill,
  isReturnOrFee,
  payeeMatches,
  projectBalance,
  shortfallCents,
  windowLowest,
  type BillSpec,
  type ForecastEvent,
} from "./domain/forecast";
import { SIMPLEFIN_DAILY_CAP, planSync, planTransfers, shouldRunScheduledSync, syncStartUnix, type BankRow, type LedgerTx } from "./domain/sync";
import { all, exec, first, nid, nowIso, runBatch, stmt } from "./db";
import type { AppEnv } from "./env";
import { log } from "./log";
import { balances, todayIn, type AccountRow } from "./read";
import { loadSettings, setSyncBackoffUntil, type Settings } from "./settings";
import { sendWebPush } from "./webpush";

interface SfTransaction {
  id?: string;
  posted?: number;
  amount?: string;
  description?: string;
  pending?: boolean;
}
interface SfAccount {
  id?: string;
  name?: string;
  balance?: string;
  "available-balance"?: string;
  "balance-date"?: number;
  transactions?: SfTransaction[];
}

/**
 * One hourly cron (17 * * * *) does everything. The local hour comes from controller.scheduledTime,
 * not from the clock, so a run that starts late still counts for the hour it was scheduled for.
 */
export async function runScheduled(controller: ScheduledController, env: AppEnv): Promise<void> {
  const settings = await loadSettings(env.DB);
  if (!settings.syncEnabled) {
    log("schedule_skipped", { reason: "killed" });
    return;
  }
  const scheduled = new Date(controller.scheduledTime);
  const zone = zonedParts(scheduled, settings.timezone);
  let syncError: unknown = null;
  if (shouldRunScheduledSync(zone.hour, settings.quietHour)) {
    try {
      await runSimpleFinSync(env, "schedule");
      await rebuildForecast(env.DB);
      await dispatchAlerts(env, "sync");
      await dispatchHealth(env);
    } catch (error) {
      // Timed alerts below still run. The error is rethrown after them.
      syncError = error;
    }
  } else {
    log("schedule_skipped", { reason: "quiet_hour" });
  }
  await runTimedAlerts(env, settings, zone, scheduled);
  if (syncError) throw syncError;
}

/** The afternoon and morning alerts, when the scheduled local hour is the configured one. Once per local hour. */
async function runTimedAlerts(env: AppEnv, settings: Settings, zone: ZonedParts, scheduled: Date): Promise<void> {
  const due: ("afternoon" | "morning")[] = [];
  if (zone.hour === settings.alertHour) due.push("afternoon");
  if (zone.hour === settings.reminderHour) due.push("morning");
  for (const reason of due) {
    const slot = `${zone.date}T${String(zone.hour).padStart(2, "0")}|${reason}`;
    const claimed = await exec(
      env.DB,
      "INSERT INTO alert_dispatches (slot, reason, scheduled_at, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(slot) DO NOTHING",
      slot,
      reason,
      scheduled.toISOString(),
      nowIso(),
    );
    if (!claimed) {
      log("alerts_skipped", { reason, why: "already_sent_this_hour" });
      continue;
    }
    try {
      await rebuildForecast(env.DB);
      await dispatchAlerts(env, reason);
      if (reason === "afternoon") await dispatchHealth(env);
    } catch (error) {
      // Release the hour so a retry of this run can send it.
      await exec(env.DB, "DELETE FROM alert_dispatches WHERE slot = ?", slot);
      throw error;
    }
  }
}

/** How long one pull may hold the sync lease. A pull that dies mid-way frees it after this. */
const SYNC_LEASE_MS = 5 * 60 * 1000;

export async function runSimpleFinSync(env: AppEnv, source: "schedule" | "manual"): Promise<{ ok: boolean; error: string | null }> {
  const settings = await loadSettings(env.DB);
  if (!settings.syncEnabled) return { ok: false, error: "killed" };
  if (!env.SIMPLEFIN_ACCESS_URL) return finish(env, false, "not_configured", 0, 0, 0);
  if (settings.syncBackoffUntil && Date.parse(settings.syncBackoffUntil) > Date.now()) return finish(env, false, "backoff", 0, 0, 0);
  // Only one pull at a time. The conditional UPDATE is the lock: whoever changes the row holds it.
  const leaseUntil = new Date(Date.now() + SYNC_LEASE_MS).toISOString();
  const leased = await exec(
    env.DB,
    "UPDATE app_meta SET sync_lock_until = ? WHERE id = 1 AND (sync_lock_until IS NULL OR sync_lock_until < ?)",
    leaseUntil,
    nowIso(),
  );
  if (!leased) {
    log("sync_skipped", { reason: "busy", source });
    return finish(env, false, "busy", 0, 0, 0);
  }
  try {
    return await leasedSync(env, env.SIMPLEFIN_ACCESS_URL, settings, source);
  } finally {
    await exec(env.DB, "UPDATE app_meta SET sync_lock_until = NULL WHERE id = 1 AND sync_lock_until = ?", leaseUntil);
  }
}

async function leasedSync(env: AppEnv, accessUrl: string, settings: Settings, source: "schedule" | "manual"): Promise<{ ok: boolean; error: string | null }> {
  // The cap check and the record of this request are one statement, so the cap is strict:
  // the row is inserted only while fewer than SIMPLEFIN_DAILY_CAP requests are in the last 24 hours.
  const runId = nid();
  const started = nowIso();
  const counted = await exec(
    env.DB,
    `INSERT INTO sync_runs (id, started_at, ok, rows_seen, rows_new, simplefin_request)
     SELECT ?, ?, 0, 0, 0, 1
     WHERE (SELECT COUNT(*) FROM sync_runs WHERE simplefin_request = 1 AND started_at > ?) < ?`,
    runId,
    started,
    new Date(Date.parse(started) - 86_400_000).toISOString(),
    SIMPLEFIN_DAILY_CAP,
  );
  if (!counted) return finish(env, false, "cap", 0, 0, 0);
  try {
    const meta = await first<{ cutover_on: string | null }>(env.DB, "SELECT cutover_on FROM app_meta WHERE id = 1");
    const lastOk = await first<{ started_at: string }>(
      env.DB,
      "SELECT started_at FROM sync_runs WHERE ok = 1 AND simplefin_request = 1 ORDER BY started_at DESC LIMIT 1",
    );
    const startUnix = syncStartUnix(lastOk?.started_at ?? null, meta?.cutover_on ?? null, new Date());
    const pulled = await pullSimpleFin(accessUrl, startUnix);
    if (!pulled.ok) {
      if (pulled.code === "quota") {
        await setSyncBackoffUntil(env.DB, new Date(Date.now() + 6 * 3600 * 1000).toISOString());
        await raise(env, {
          kind: "quota",
          key: `quota|${todayIn(settings.timezone)}`,
          amount: 0,
          accountId: null,
          body: "SimpleFIN is close to its request limit. Penny will pause pulls for a few hours.",
          push: "Penny is pausing bank pulls for a few hours.",
          ttl: 43_200,
        });
      }
      if (pulled.code === "con.auth") {
        await raise(env, {
          kind: "needs_reconnect",
          key: `reconnect|${todayIn(settings.timezone)}`,
          amount: 0,
          accountId: null,
          body: "A bank connection needs reconnecting in SimpleFIN.",
          push: "A bank connection needs reconnecting.",
          ttl: 43_200,
        });
      }
      await completeRun(env, runId, false, pulled.code, pulled.rowsSeen, 0);
      log("sync_failed", { code: pulled.code, source });
      return { ok: false, error: pulled.code };
    }
    const inserted = await applyFeed(env, pulled.accounts, settings, meta?.cutover_on ?? null, startUnix);
    await completeRun(env, runId, true, pulled.warning, pulled.rowsSeen, inserted);
    if (pulled.warning === "quota" || pulled.warning === "con.auth") {
      if (pulled.warning === "quota") {
        await setSyncBackoffUntil(env.DB, new Date(Date.now() + 6 * 3600 * 1000).toISOString());
      }
      await raise(env, pulled.warning === "quota"
        ? {
            kind: "quota",
            key: `quota|${todayIn(settings.timezone)}`,
            amount: 0,
            accountId: null,
            body: "SimpleFIN is close to its request limit. Penny will pause pulls for a few hours.",
            push: "Penny is pausing bank pulls for a few hours.",
            ttl: 43_200,
          }
        : {
            kind: "needs_reconnect",
            key: `reconnect|${todayIn(settings.timezone)}`,
            amount: 0,
            accountId: null,
            body: "A bank connection needs reconnecting in SimpleFIN.",
            push: "A bank connection needs reconnecting.",
            ttl: 43_200,
          });
    }
    log("sync_ok", { source, rows_seen: pulled.rowsSeen, rows_new: inserted });
    return { ok: true, error: null };
  } catch (error) {
    await completeRun(env, runId, false, "network", 0, 0);
    log("sync_failed", { code: "network", name: error instanceof Error ? error.name : "error", source });
    return { ok: false, error: "network" };
  }
}

async function finish(env: AppEnv, ok: boolean, code: string, seen: number, created: number, request: number): Promise<{ ok: boolean; error: string | null }> {
  if (request === 0) {
    await exec(
      env.DB,
      "INSERT INTO sync_runs (id, started_at, finished_at, ok, error_code, rows_seen, rows_new, simplefin_request) VALUES (?, ?, ?, ?, ?, ?, ?, 0)",
      nid(),
      nowIso(),
      nowIso(),
      ok ? 1 : 0,
      code,
      seen,
      created,
    );
  }
  return { ok, error: ok ? null : code };
}

async function completeRun(env: AppEnv, id: string, ok: boolean, code: string | null, seen: number, created: number): Promise<void> {
  await exec(
    env.DB,
    "UPDATE sync_runs SET finished_at = ?, ok = ?, error_code = ?, rows_seen = ?, rows_new = ? WHERE id = ?",
    nowIso(),
    ok ? 1 : 0,
    code,
    seen,
    created,
    id,
  );
}

async function pullSimpleFin(accessUrl: string, startUnix: number): Promise<
  { ok: true; accounts: SfAccount[]; rowsSeen: number; warning: string | null } | { ok: false; code: string; rowsSeen: number }
> {
  const root = accessUrl.replace(/\/$/, "");
  let response: Response;
  try {
    response = await fetch(`${root}/accounts?version=2&pending=1&start-date=${startUnix}`, { signal: AbortSignal.timeout(20_000) });
  } catch {
    return { ok: false, code: "network", rowsSeen: 0 };
  }
  if (!response.ok) return { ok: false, code: `http_${response.status}`, rowsSeen: 0 };
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return { ok: false, code: "bad_json", rowsSeen: 0 };
  }
  const code = simpleFinError(body);
  const accounts = accountsFrom(body);
  const rowsSeen = accounts.reduce((sum, account) => sum + (account.transactions?.length ?? 0), 0);
  if (code && accounts.length === 0) return { ok: false, code, rowsSeen };
  if (!Array.isArray((body as { accounts?: unknown }).accounts)) return { ok: false, code: code ?? "bad_shape", rowsSeen: 0 };
  return { ok: true, accounts, rowsSeen, warning: code };
}

function simpleFinError(body: unknown): string | null {
  if (!body || typeof body !== "object" || !("errors" in body)) return null;
  const errors = (body as { errors?: unknown }).errors;
  if (!Array.isArray(errors) || errors.length === 0) return null;
  const firstError = errors[0];
  const code =
    typeof firstError === "string"
      ? firstError
      : firstError && typeof firstError === "object" && "code" in firstError
        ? String((firstError as { code: unknown }).code)
        : "simplefin_error";
  if (/auth/i.test(code)) return "con.auth";
  if (/quota|limit|429|too many/i.test(code)) return "quota";
  return code.slice(0, 40);
}

function accountsFrom(body: unknown): SfAccount[] {
  if (!body || typeof body !== "object" || !("accounts" in body)) return [];
  const accounts = (body as { accounts?: unknown }).accounts;
  return Array.isArray(accounts) ? (accounts as SfAccount[]) : [];
}

async function applyFeed(env: AppEnv, accounts: SfAccount[], settings: Settings, cutoverOn: string | null, startUnix: number): Promise<number> {
  const db = env.DB;
  const today = todayIn(settings.timezone);
  const windowStart = unixToZonedDate(startUnix, settings.timezone);
  // Reads and planning come first. Every write for every account then goes to D1 in one batch,
  // so a failure part way through a pull leaves the ledger as it was.
  const keepRows = await all<{ manual_id: string; simplefin_id: string }>(
    db,
    "SELECT manual_id, simplefin_id FROM match_decisions",
  );
  const keepBoth = new Set(keepRows.map((row) => `${row.manual_id}|${row.simplefin_id}`));
  const transferRows = await all<{ outflow_id: string; inflow_id: string }>(db, "SELECT outflow_id, inflow_id FROM transfers");
  const linkedIds = new Set(transferRows.flatMap((row) => [row.outflow_id, row.inflow_id]));
  const statements: D1PreparedStatement[] = [];
  const inserted: { id: string; index: number; payee: string; status: string }[] = [];
  const claimed = new Set<string>();
  const seenFeeds = new Set<string>();
  for (const account of accounts) {
    if (!account.id || !account.name) continue;
    if (seenFeeds.has(account.id)) continue;
    seenFeeds.add(account.id);
    const accountId = await planFeedAccount(db, account, claimed, statements);
    const existing = await all<LedgerTx & { memo?: string }>(
      db,
      `SELECT id, account_id AS accountId, posted_on AS date, amount_cents AS amountCents, payee, category_id AS categoryId,
              status, source, simplefin_id AS simplefinId
       FROM transactions WHERE account_id = ?`,
      accountId,
    );
    const incoming: BankRow[] = [];
    for (const tx of account.transactions ?? []) {
      if (!tx.id || !tx.amount) continue;
      const amount = parseMoney(tx.amount);
      if (amount === null) continue;
      const posted = typeof tx.posted === "number" && tx.posted > 0 ? tx.posted : Math.floor(Date.now() / 1000);
      incoming.push({
        simplefinId: tx.id,
        accountId,
        date: unixToZonedDate(posted, settings.timezone),
        amountCents: amount,
        payee: (tx.description ?? "").slice(0, 180),
        pending: tx.pending === true,
      });
    }
    const plan = planSync({
      existing: existing.map((row) => ({ ...row, categoryId: row.categoryId })),
      incoming,
      cutoverOn,
      matchWindowDays: settings.matchWindowDays,
      pendingLinkDays: settings.pendingLinkDays,
      windowStart,
      keepBoth,
      linkedIds,
    });
    for (const row of plan.inserts) {
      const id = nid();
      const stamp = nowIso();
      inserted.push({ id, index: statements.length, payee: row.payee, status: row.status });
      statements.push(
        stmt(
          db,
          `INSERT OR IGNORE INTO transactions
            (id, account_id, posted_on, amount_cents, payee, memo, category_id, status, source, simplefin_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, '', NULL, ?, 'bank', ?, ?, ?)`,
          id,
          row.accountId,
          row.date,
          row.amountCents,
          row.payee,
          row.status,
          row.simplefinId,
          stamp,
          stamp,
        ),
      );
    }
    for (const patch of plan.patches) {
      const sets: string[] = [];
      const binds: (string | number | null)[] = [];
      for (const [key, value] of Object.entries(patch.set)) {
        const column = PATCH_COLUMNS[key];
        if (!column) continue;
        sets.push(`${column} = ?`);
        binds.push(value ?? null);
      }
      if (sets.length) {
        sets.push("updated_at = ?");
        binds.push(nowIso(), patch.id);
        statements.push(stmt(db, `UPDATE transactions SET ${sets.join(", ")} WHERE id = ?`, ...binds));
      }
    }
    for (const id of plan.droppedIds) {
      statements.push(stmt(db, "UPDATE transactions SET status = 'dropped', updated_at = ? WHERE id = ?", nowIso(), id));
    }
    statements.push(stmt(db, "DELETE FROM staged_bank WHERE account_id = ?", accountId));
    for (const row of plan.staged) {
      statements.push(
        stmt(
          db,
          "INSERT INTO staged_bank (id, account_id, simplefin_id, posted_on, amount_cents, payee, first_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
          nid(),
          row.accountId,
          row.simplefinId,
          row.date,
          row.amountCents,
          row.payee,
          nowIso(),
        ),
      );
    }
  }
  const changes = await runBatch(db, statements);
  let created = 0;
  const freshIds: string[] = [];
  for (const row of inserted) {
    if (!changes[row.index]) continue;
    created += 1;
    freshIds.push(row.id);
    if (row.status === "posted" && isReturnOrFee(row.payee)) {
      await raise(env, {
        kind: "returned_payment",
        key: `return|${today}|${row.id}`,
        amount: 0,
        accountId: null,
        body: `A bank line looks like a returned payment or a fee (${row.payee.slice(0, 80)}).`,
        push: "A bank line looks like a returned payment or a fee.",
        ttl: 43_200,
      });
    }
  }
  await linkFreshTransfers(db, freshIds);
  return created;
}

const PATCH_COLUMNS: Record<string, string> = {
  status: "status",
  date: "posted_on",
  payee: "payee",
  simplefinId: "simplefin_id",
  amountCents: "amount_cents",
  categoryId: "category_id",
};

/** Finds or plans the Penny account for one feed account. Writes are added to `statements`, not run. */
async function planFeedAccount(db: D1Database, account: SfAccount, claimed: Set<string>, statements: D1PreparedStatement[]): Promise<string> {
  const balance = parseMoney(account.balance ?? "0") ?? 0;
  const available = account["available-balance"] ? parseMoney(account["available-balance"] ?? "") : null;
  const balanceAt = account["balance-date"] ? new Date(account["balance-date"] * 1000).toISOString() : nowIso();
  const existing = await first<{ id: string }>(db, "SELECT id FROM accounts WHERE simplefin_id = ?", account.id ?? "");
  if (existing) {
    claimed.add(existing.id);
    statements.push(
      stmt(
        db,
        "UPDATE accounts SET balance_cents = ?, available_cents = ?, balance_at = ?, last_sync_at = ? WHERE id = ?",
        balance,
        available,
        balanceAt,
        nowIso(),
        existing.id,
      ),
    );
    return existing.id;
  }
  const named = (
    await all<{ id: string }>(db, "SELECT id FROM accounts WHERE simplefin_id IS NULL AND lower(name) = lower(?)", account.name ?? "")
  ).filter((row) => !claimed.has(row.id));
  if (named.length === 1) {
    claimed.add(named[0].id);
    statements.push(
      stmt(
        db,
        "UPDATE accounts SET simplefin_id = ?, source = 'simplefin', balance_cents = ?, available_cents = ?, balance_at = ?, last_sync_at = ? WHERE id = ?",
        account.id ?? "",
        balance,
        available,
        balanceAt,
        nowIso(),
        named[0].id,
      ),
    );
    return named[0].id;
  }
  // A feed account Penny has not seen could be a card, a loan or a brokerage account.
  // It starts as hidden tracking, so it cannot move Ready to Assign, and Review asks about it.
  const id = nid();
  claimed.add(id);
  statements.push(
    stmt(
      db,
      `INSERT INTO accounts (id, name, label, owner_name, kind, source, simplefin_id, balance_cents, available_cents, balance_at, last_sync_at, hidden, needs_review, created_at)
       VALUES (?, ?, ?, '', 'tracking', 'simplefin', ?, ?, ?, ?, ?, 1, 1, ?)`,
      id,
      account.name ?? "Account",
      (account.name ?? "Account").slice(0, 40),
      account.id ?? "",
      balance,
      available,
      balanceAt,
      nowIso(),
      nowIso(),
    ),
  );
  return id;
}

async function linkFreshTransfers(db: D1Database, freshIds: string[]): Promise<void> {
  if (freshIds.length === 0) return;
  const accounts = await all<AccountRow>(db, "SELECT * FROM accounts");
  const onBudget = new Set(accounts.filter((account) => account.kind === "on_budget").map((account) => account.id));
  const links = await all<{ outflow_id: string; inflow_id: string }>(db, "SELECT outflow_id, inflow_id FROM transfers");
  const linked = new Set<string>();
  for (const link of links) {
    linked.add(link.outflow_id);
    linked.add(link.inflow_id);
  }
  const pool = await all<LedgerTx>(
    db,
    `SELECT id, account_id AS accountId, posted_on AS date, amount_cents AS amountCents, payee,
            category_id AS categoryId, status, source, simplefin_id AS simplefinId
     FROM transactions WHERE status IN ('pending', 'posted') AND category_id IS NULL`,
  );
  const plan = planTransfers({ freshIds, pool, onBudget, linked, windowDays: 3 });
  const statements: D1PreparedStatement[] = [];
  for (const [left, right] of plan.auto) {
    const a = pool.find((row) => row.id === left);
    const b = pool.find((row) => row.id === right);
    if (!a || !b) continue;
    const outflow = a.amountCents < 0 ? a.id : b.id;
    const inflow = a.amountCents < 0 ? b.id : a.id;
    // One line can be the only match of two others. The unique indexes keep the first link; the rest are skipped.
    statements.push(
      stmt(db, "INSERT INTO transfers (id, outflow_id, inflow_id, created_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING", nid(), outflow, inflow, nowIso()),
    );
  }
  await runBatch(db, statements);
}

export async function rebuildForecast(db: D1Database): Promise<void> {
  const settings = await loadSettings(db);
  const today = todayIn(settings.timezone);
  const end = addDays(today, settings.forecastDays - 1);
  const bills = await all<{
    id: string;
    name: string;
    amount_cents: number;
    amount_rule: BillSpec["amountRule"];
    schedule_kind: BillSpec["scheduleKind"];
    schedule_day: number | null;
    schedule_month: number | null;
    schedule_date: string | null;
    direction: "outflow" | "income";
    account_id: string | null;
    payee_pattern: string;
    date_certainty: BillSpec["dateCertainty"];
    flex_days: number;
    active: number;
  }>(db, "SELECT * FROM bills WHERE active = 1");
  const paid = await all<{ bill_id: string; amount_cents: number; occurs_on: string }>(
    db,
    "SELECT bill_id, amount_cents, occurs_on FROM bill_occurrences WHERE status = 'paid' ORDER BY occurs_on",
  );
  for (const bill of bills) {
    const recent = paid.filter((row) => row.bill_id === bill.id).map((row) => row.amount_cents);
    const dates = expandBill(
      {
        scheduleKind: bill.schedule_kind,
        scheduleDay: bill.schedule_day,
        scheduleMonth: bill.schedule_month,
        scheduleDate: bill.schedule_date,
        direction: bill.direction,
        dateCertainty: bill.date_certainty,
        flexDays: bill.flex_days || settings.flexDays,
        amountRule: bill.amount_rule,
        amountCents: bill.amount_cents,
      },
      today,
      settings.forecastDays,
      recent,
    );
    const wanted = new Set(dates.map((row) => row.forecast));
    const existing = await all<{ id: string; occurs_on: string; status: string }>(
      db,
      "SELECT id, occurs_on, status FROM bill_occurrences WHERE bill_id = ?",
      bill.id,
    );
    for (const row of existing) {
      if (row.status === "expected" && row.occurs_on >= today && row.occurs_on <= end && !wanted.has(row.occurs_on)) {
        await exec(db, "DELETE FROM bill_occurrences WHERE id = ?", row.id);
      }
    }
    for (const row of dates) {
      await exec(
        db,
        `INSERT INTO bill_occurrences (id, bill_id, occurs_on, amount_cents, status) VALUES (?, ?, ?, ?, 'expected')
         ON CONFLICT(bill_id, occurs_on) DO UPDATE SET amount_cents = excluded.amount_cents
         WHERE bill_occurrences.status = 'expected'`,
        nid(),
        bill.id,
        row.forecast,
        row.amountCents,
      );
    }
  }
  await exec(db, "UPDATE bill_occurrences SET status = 'late' WHERE status = 'expected' AND occurs_on < ?", today);
  await markPaidFromBank(db, today);
}

async function markPaidFromBank(db: D1Database, today: string): Promise<void> {
  const since = addDays(today, -10);
  const txs = await all<{ id: string; account_id: string; posted_on: string; amount_cents: number; payee: string }>(
    db,
    "SELECT id, account_id, posted_on, amount_cents, payee FROM transactions WHERE status = 'posted' AND posted_on >= ?",
    since,
  );
  const bills = await all<{ id: string; account_id: string | null; payee_pattern: string; direction: string }>(
    db,
    "SELECT id, account_id, payee_pattern, direction FROM bills WHERE active = 1 AND payee_pattern != ''",
  );
  const occurrences = await all<{ id: string; bill_id: string; occurs_on: string; status: string }>(
    db,
    "SELECT id, bill_id, occurs_on, status FROM bill_occurrences WHERE status IN ('expected', 'late')",
  );
  for (const tx of txs) {
    const direction = tx.amount_cents < 0 ? "outflow" : "income";
    let best: { occurrenceId: string; billId: string; distance: number } | null = null;
    let tie = false;
    for (const bill of bills) {
      if (bill.direction !== direction) continue;
      if (bill.account_id && bill.account_id !== tx.account_id) continue;
      if (!payeeMatches(tx.payee, bill.payee_pattern)) continue;
      for (const occurrence of occurrences) {
        if (occurrence.bill_id !== bill.id) continue;
        const distance = Math.abs(Number(occurrence.occurs_on.replaceAll("-", "")) - Number(tx.posted_on.replaceAll("-", "")));
        const days = Math.abs((Date.parse(`${occurrence.occurs_on}T00:00:00Z`) - Date.parse(`${tx.posted_on}T00:00:00Z`)) / 86_400_000);
        if (days > 5) continue;
        if (!best || distance < best.distance) {
          best = { occurrenceId: occurrence.id, billId: bill.id, distance };
          tie = false;
        } else if (best && distance === best.distance && best.billId !== bill.id) {
          tie = true;
        }
      }
    }
    if (!best || tie) continue;
    await exec(
      db,
      "UPDATE bill_occurrences SET status = 'paid', transaction_id = ? WHERE id = ? AND status IN ('expected', 'late')",
      tx.id,
      best.occurrenceId,
    );
    await exec(
      db,
      "UPDATE bills SET last_seen_amount_cents = ?, last_seen_day = ?, last_verified_on = ? WHERE id = ?",
      Math.abs(tx.amount_cents),
      Number(tx.posted_on.slice(8, 10)),
      today,
      best.billId,
    );
  }
}

export async function dispatchAlerts(env: AppEnv, reason: "sync" | "afternoon" | "morning"): Promise<void> {
  const settings = await loadSettings(env.DB);
  const today = todayIn(settings.timezone);
  const info = await balances(env.DB, settings);
  const occurrences = await all<{
    occurs_on: string;
    amount_cents: number;
    status: ForecastEvent["status"];
    name: string;
    direction: "outflow" | "income";
    account_id: string | null;
  }>(
    env.DB,
    `SELECT o.occurs_on, o.amount_cents, o.status, b.name, b.direction, b.account_id
     FROM bill_occurrences o JOIN bills b ON b.id = o.bill_id
     WHERE o.occurs_on >= ? AND o.occurs_on <= ?`,
    today,
    addDays(today, settings.forecastDays - 1),
  );
  const summaries: { id: string; label: string; lowestCents: number; moveCents: number; kind: ReturnType<typeof shortfallKind>; billName: string | null; billAmount: number | null; balance: number; asOf: string | null; draft: string }[] = [];
  for (const account of info.accounts) {
    if (account.kind !== "on_budget") continue;
    const events: ForecastEvent[] = occurrences
      .filter((row) => row.account_id === account.id)
      .map((row) => ({ date: row.occurs_on, name: row.name, amountCents: row.amount_cents, direction: row.direction, status: row.status }));
    const projection = projectBalance(info.balance.get(account.id) ?? 0, today, settings.forecastDays, events);
    const window = windowLowest(projection, today, settings.headsUpDays);
    const move = shortfallCents(window.lowestCents, settings.cushionCents);
    const kind = move > 0 ? shortfallKind(today, window.lowestDate, settings.headsUpDays) : null;
    const day = projection.days.find((item) => item.date === window.lowestDate);
    const bill = day?.events.filter((event) => event.direction === "outflow" && event.status !== "paid" && event.status !== "skipped").sort((a, b) => b.amountCents - a.amountCents)[0];
    summaries.push({
      id: account.id,
      label: account.label,
      lowestCents: window.lowestCents,
      moveCents: move,
      kind,
      billName: bill?.name ?? null,
      billAmount: bill?.amountCents ?? null,
      balance: info.balance.get(account.id) ?? 0,
      asOf: account.balance_at,
      draft: window.lowestDate,
    });
  }
  const stale = await staleState(env.DB);
  for (const account of summaries) {
    if (!account.kind || account.moveCents <= 0) continue;
    if (!shouldSendShortfall(account.kind, reason)) continue;
    const cover = coverAccount(
      summaries.map((item) => ({ id: item.id, label: item.label, lowestCents: item.lowestCents })),
      account.id,
      account.moveCents,
      settings.cushionCents,
    );
    const asOf = account.asOf ? zonedParts(new Date(account.asOf), settings.timezone) : null;
    const asOfLabel = asOf ? `${asOf.hour % 12 || 12}:${String(asOf.minute).padStart(2, "0")} ${asOf.hour < 12 ? "AM" : "PM"}` : "an unknown time";
    const copy = shortfallCopy({
      moveCents: account.moveCents,
      billName: account.billName,
      billAmountCents: account.billAmount,
      whenLabel: formatWhen(today, account.draft),
      balanceCents: account.balance,
      asOfLabel,
      accountLabel: account.label,
      coverLabel: cover?.label ?? null,
      stale: stale.stale,
      kind: account.kind,
    });
    const kindName = reason === "morning" ? "shortfall_repeat" : account.kind === "today" ? "shortfall_today" : account.kind === "tomorrow" ? "shortfall_tomorrow" : "shortfall_heads_up";
    await raise(env, {
      kind: kindName,
      key: `${kindName}|${account.id}|${account.draft}`,
      amount: account.moveCents,
      accountId: account.id,
      body: copy.dashboard,
      push: copy.push,
      ttl: 14_400,
    });
  }
}

async function dispatchHealth(env: AppEnv): Promise<void> {
  const settings = await loadSettings(env.DB);
  const state = await staleState(env.DB);
  if (!state.stale) return;
  const today = todayIn(settings.timezone);
  const body = state.reason === "failures"
    ? "I can't confirm the bank data is current. Two pulls in a row failed."
    : "I can't confirm the bank data is current. The last good pull is more than 30 hours old.";
  await raise(env, {
    kind: "stale_data",
    key: `stale|${today}|${state.reason}`,
    amount: 0,
    accountId: null,
    body,
    push: "I can't confirm the bank data is current.",
    ttl: 14_400,
  });
}

async function staleState(db: D1Database): Promise<{ stale: boolean; reason: "age" | "failures" | null }> {
  const lastOk = await first<{ started_at: string }>(
    db,
    "SELECT started_at FROM sync_runs WHERE ok = 1 AND simplefin_request = 1 ORDER BY started_at DESC LIMIT 1",
  );
  const recent = await all<{ ok: number }>(
    db,
    "SELECT ok FROM sync_runs WHERE simplefin_request = 1 AND finished_at IS NOT NULL ORDER BY started_at DESC LIMIT 2",
  );
  const consecutiveFailures = recent.length === 2 && recent.every((row) => row.ok === 0) ? 2 : 0;
  return isStale({ lastOkAt: lastOk?.started_at ?? null, now: new Date(), consecutiveFailures });
}

export async function raise(
  env: AppEnv,
  input: { kind: string; key: string; amount: number; accountId: string | null; body: string; push: string; ttl: number },
): Promise<void> {
  // The unique index on (dedup_key, amount_cents) decides who sends. Two runs raising the same
  // alert at once cannot both insert, and the loser neither throws nor sends a second copy.
  const id = nid();
  const inserted = await exec(
    env.DB,
    `INSERT INTO alerts (id, kind, dedup_key, amount_cents, account_id, body, push_body, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT DO NOTHING`,
    id,
    input.kind,
    input.key,
    input.amount,
    input.accountId,
    input.body,
    input.push,
    nowIso(),
  );
  if (inserted !== 1) return;
  const emailStatus = await deliverEmail(env, input.body);
  const pushStatus = await deliverPush(env, input.push, input.ttl);
  await exec(env.DB, "UPDATE alerts SET email_status = ?, push_status = ? WHERE id = ?", emailStatus, pushStatus, id);
}

async function deliverEmail(env: AppEnv, body: string): Promise<string> {
  if (!env.ALERT_EMAIL || !env.EMAIL_FROM) return "skipped";
  try {
    await env.EMAIL.send({
      from: env.EMAIL_FROM,
      to: env.ALERT_EMAIL,
      subject: body.slice(0, 90),
      text: body,
    });
    return "sent";
  } catch (error) {
    log("email_failed", { name: error instanceof Error ? error.name : "error" });
    return "failed";
  }
}

async function deliverPush(env: AppEnv, body: string, ttl: number): Promise<string> {
  if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY || !env.VAPID_SUBJECT) return "skipped";
  const subs = await all<{ id: string; endpoint: string; p256dh: string; auth: string }>(
    env.DB,
    "SELECT id, endpoint, p256dh, auth FROM push_subscriptions",
  );
  if (subs.length === 0) return "skipped";
  let sent = 0;
  for (const sub of subs) {
    try {
      const result = await sendWebPush({
        endpoint: sub.endpoint,
        p256dh: sub.p256dh,
        auth: sub.auth,
        payload: JSON.stringify({ title: "Penny", body, url: "/bills" }),
        vapidPublicKey: env.VAPID_PUBLIC_KEY,
        vapidPrivateKey: env.VAPID_PRIVATE_KEY,
        subject: env.VAPID_SUBJECT,
        ttl,
      });
      if (result.gone) await exec(env.DB, "DELETE FROM push_subscriptions WHERE id = ?", sub.id);
      else if (result.status >= 200 && result.status < 300) sent += 1;
      else log("push_failed", { status: result.status });
    } catch (error) {
      log("push_failed", { name: error instanceof Error ? error.name : "error" });
    }
  }
  return sent > 0 ? "sent" : "failed";
}

export async function sendTestAlert(env: AppEnv): Promise<void> {
  const stamp = nowIso();
  await raise(env, {
    kind: "test",
    key: `test|${stamp}`,
    amount: 0,
    accountId: null,
    body: "This is a test from Penny.",
    push: "This is a test from Penny.",
    ttl: 3600,
  });
}
