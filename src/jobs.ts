import { addDays, formatWhen, unixToZonedDate, zonedParts, type ZonedParts } from "./domain/dates";
import { parseMoney } from "./domain/cents";
import { coverAccount, isStale, shortfallCopy, shortfallKind, shouldSendShortfall } from "./domain/alerts";
import {
  expandBill,
  isReturnOrFee,
  lastDueDate,
  legacyNominalDate,
  projectBalance,
  shortfallCents,
  windowLowest,
  type BillSpec,
} from "./domain/forecast";
import { SIMPLEFIN_DAILY_CAP, planSync, planTransfers, shouldRunScheduledSync, syncStartUnix, type BankRow, type LedgerTx } from "./domain/sync";
import { BATCH_LIMIT, all, exec, first, nid, nowIso, runBatch, runChunked, stmt } from "./db";
import type { AppEnv } from "./env";
import { log } from "./log";
import { balances, billPaymentPlan, forecastEvents, todayIn, type AccountRow } from "./read";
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
 * A run loads settings once, rebuilds the forecast at most once, and reads balances and the forecast
 * for alerts at most once, however many alerts it sends, to keep its D1 queries few (README: plans).
 */
export async function runScheduled(controller: ScheduledController, env: AppEnv): Promise<void> {
  const settings = await loadSettings(env.DB);
  if (!settings.syncEnabled) {
    // No pulls and no alerts, but the Bills page still rolls forward. Pages never rebuild it themselves.
    await rebuildForecast(env.DB, settings);
    log("schedule_skipped", { reason: "killed" });
    return;
  }
  const scheduled = new Date(controller.scheduledTime);
  const zone = zonedParts(scheduled, settings.timezone);
  let rebuilt = false;
  let state: AlertState | null = null;
  const prepared = async (): Promise<AlertState> => {
    if (!rebuilt) {
      await rebuildForecast(env.DB, settings);
      rebuilt = true;
    }
    state ??= await loadAlertState(env.DB, settings);
    return state;
  };
  let syncError: unknown = null;
  if (shouldRunScheduledSync(zone.hour, settings.quietHour)) {
    try {
      await runSimpleFinSync(env, "schedule", settings);
      const ready = await prepared();
      await dispatchAlerts(env, "sync", ready);
      await dispatchHealth(env, ready);
    } catch (error) {
      // Timed alerts below still run. The error is rethrown after them.
      syncError = error;
    }
  } else {
    await rebuildForecast(env.DB, settings);
    rebuilt = true;
    log("schedule_skipped", { reason: "quiet_hour" });
  }
  await runTimedAlerts(env, settings, zone, scheduled, prepared);
  if (syncError) throw syncError;
}

/** The afternoon and morning alerts, when the scheduled local hour is the configured one. Once per local hour. */
async function runTimedAlerts(
  env: AppEnv,
  settings: Settings,
  zone: ZonedParts,
  scheduled: Date,
  prepared: () => Promise<AlertState>,
): Promise<void> {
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
      const ready = await prepared();
      await dispatchAlerts(env, reason, ready);
      if (reason === "afternoon") await dispatchHealth(env, ready);
    } catch (error) {
      // Release the hour so a retry of this run can send it.
      await exec(env.DB, "DELETE FROM alert_dispatches WHERE slot = ?", slot);
      throw error;
    }
  }
}

/** How long one pull may hold the sync lease. A pull that dies mid-way frees it after this. */
const SYNC_LEASE_MS = 5 * 60 * 1000;

export async function runSimpleFinSync(
  env: AppEnv,
  source: "schedule" | "manual",
  loaded?: Settings,
): Promise<{ ok: boolean; error: string | null }> {
  const settings = loaded ?? (await loadSettings(env.DB));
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
  // The cap check and the reservation are one statement, so the cap is strict:
  // the row is inserted only while fewer than SIMPLEFIN_DAILY_CAP accepted requests are in the last 24 hours.
  // The slot starts counted. It is released after the call when SimpleFIN did not accept it.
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
      await completeRun(env, runId, false, pulled.code, pulled.rowsSeen, 0, countsTowardCap(false, pulled.code));
      log("sync_failed", { code: pulled.code, source });
      return { ok: false, error: pulled.code };
    }
    const inserted = await applyFeed(env, pulled.accounts, settings, meta?.cutover_on ?? null, startUnix);
    await completeRun(env, runId, true, pulled.warning, pulled.rowsSeen, inserted, true);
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
    const code = error instanceof FeedWriteError ? "write_failed" : "network";
    await completeRun(env, runId, false, code, 0, 0, countsTowardCap(false, code));
    log("sync_failed", { code, name: error instanceof Error ? error.name : "error", source });
    return { ok: false, error: code };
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

async function completeRun(env: AppEnv, id: string, ok: boolean, code: string | null, seen: number, created: number, counted: boolean): Promise<void> {
  await exec(
    env.DB,
    "UPDATE sync_runs SET finished_at = ?, ok = ?, error_code = ?, rows_seen = ?, rows_new = ?, simplefin_request = ? WHERE id = ?",
    nowIso(),
    ok ? 1 : 0,
    code,
    seen,
    created,
    counted ? 1 : 0,
    id,
  );
}

/**
 * A slot counts when SimpleFIN accepted the request: any 2xx, including a quota warning,
 * and HTTP 429. Auth failures, network errors, and 5xx release the slot reserved before the call.
 * A local write failure still counts: SimpleFIN already accepted that request.
 */
function countsTowardCap(ok: boolean, code: string | null): boolean {
  if (ok || code === "quota" || code === "http_429" || code === "write_failed") return true;
  if (code === "network" || code === "con.auth" || code === "http_401" || code === "http_403") return false;
  if (code != null && /^http_5\d\d$/.test(code)) return false;
  if (code != null && /^http_4\d\d$/.test(code)) return false;
  return true;
}

async function pullSimpleFin(accessUrl: string, startUnix: number): Promise<
  { ok: true; accounts: SfAccount[]; rowsSeen: number; warning: string | null } | { ok: false; code: string; rowsSeen: number }
> {
  let response: Response;
  try {
    // Workers fetch() drops URL userinfo, so SimpleFIN would see an anonymous request and answer 403.
    const url = new URL(accessUrl);
    const user = decodeURIComponent(url.username);
    const pass = decodeURIComponent(url.password);
    const authorization = user !== "" || pass !== "" ? `Basic ${btoa(user + ":" + pass)}` : null;
    url.username = "";
    url.password = "";
    const root = url.toString().replace(/\/$/, "");
    response = await fetch(`${root}/accounts?version=2&pending=1&start-date=${startUnix}`, {
      ...(authorization ? { headers: { Authorization: authorization } } : {}),
      signal: AbortSignal.timeout(20_000),
    });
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

/** A failed write part way through a pull. The chunks before it are committed. */
class FeedWriteError extends Error {
  constructor(readonly cause: unknown) {
    super("feed_write_failed");
  }
}

/**
 * Writes one pull. Reads and planning come first, then the writes go to D1 in chunks of at most
 * BATCH_LIMIT statements, each one batch and so atomic.
 * - All the writes that depend on each other for one account (its row, the patches to existing
 *   lines, drops, and its staged rows) are in one chunk, followed by that account's new bank lines.
 *   Only new bank lines are ever split across chunks. Each is an INSERT OR IGNORE on the unique
 *   (account_id, simplefin_id) index and stands on its own.
 * - If a chunk fails, the chunks before it stay, the pull is recorded as failed, and the sync
 *   window does not move. The next pull asks for the same window: lines already written are known
 *   and change nothing, and the rest are written then. Auto transfer links and "returned payment"
 *   alerts still run for the lines that were written before the failure.
 */
async function applyFeed(env: AppEnv, accounts: SfAccount[], settings: Settings, cutoverOn: string | null, startUnix: number): Promise<number> {
  const db = env.DB;
  const today = todayIn(settings.timezone);
  const windowStart = unixToZonedDate(startUnix, settings.timezone);
  const keepRows = await all<{ manual_id: string; simplefin_id: string }>(
    db,
    "SELECT manual_id, simplefin_id FROM match_decisions",
  );
  const keepBoth = new Set(keepRows.map((row) => `${row.manual_id}|${row.simplefin_id}`));
  const transferRows = await all<{ outflow_id: string; inflow_id: string }>(db, "SELECT outflow_id, inflow_id FROM transfers");
  const linkedIds = new Set(transferRows.flatMap((row) => [row.outflow_id, row.inflow_id]));
  const known = await all<KnownAccount>(db, "SELECT id, simplefin_id, name FROM accounts");
  const chunks: D1PreparedStatement[][] = [];
  const inserted: { id: string; chunk: number; index: number; payee: string; status: string }[] = [];
  const claimed = new Set<string>();
  const seenFeeds = new Set<string>();
  /** Adds statements that must commit together, starting a new chunk when they do not fit. */
  const place = (group: D1PreparedStatement[]): { chunk: number; index: number } => {
    let last = chunks[chunks.length - 1];
    if (!last || (last.length > 0 && last.length + group.length > BATCH_LIMIT)) {
      last = [];
      chunks.push(last);
    }
    const at = { chunk: chunks.length - 1, index: last.length };
    last.push(...group);
    return at;
  };
  for (const account of accounts) {
    if (!account.id || !account.name) continue;
    if (seenFeeds.has(account.id)) continue;
    seenFeeds.add(account.id);
    const core: D1PreparedStatement[] = [];
    const accountId = planFeedAccount(db, account, known, claimed, core);
    const existing = await all<LedgerTx & { memo?: string }>(
      db,
      `SELECT id, account_id AS accountId, posted_on AS date, amount_cents AS amountCents, payee, category_id AS categoryId,
              status, source, simplefin_id AS simplefinId
       FROM transactions WHERE account_id = ?`,
      accountId,
    );
    const byId = new Map(existing.map((row) => [row.id, row]));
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
    for (const patch of plan.patches) {
      const current = byId.get(patch.id) as Record<string, unknown> | undefined;
      const sets: string[] = [];
      const binds: (string | number | null)[] = [];
      for (const [key, value] of Object.entries(patch.set)) {
        const column = PATCH_COLUMNS[key];
        if (!column) continue;
        // A known bank line is re-sent on every pull. Skip what would not change anything.
        if (current && (current[key] ?? null) === (value ?? null)) continue;
        sets.push(`${column} = ?`);
        binds.push(value ?? null);
      }
      if (sets.length) {
        sets.push("updated_at = ?");
        binds.push(nowIso(), patch.id);
        core.push(stmt(db, `UPDATE transactions SET ${sets.join(", ")} WHERE id = ?`, ...binds));
      }
    }
    for (const id of plan.droppedIds) {
      core.push(stmt(db, "UPDATE transactions SET status = 'dropped', updated_at = ? WHERE id = ?", nowIso(), id));
    }
    core.push(stmt(db, "DELETE FROM staged_bank WHERE account_id = ?", accountId));
    for (const row of plan.staged) {
      core.push(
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
    place(core);
    for (const row of plan.inserts) {
      const id = nid();
      const stamp = nowIso();
      const at = place([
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
      ]);
      inserted.push({ id, ...at, payee: row.payee, status: row.status });
    }
  }
  const changes: number[][] = [];
  let failure: unknown = null;
  for (const chunk of chunks) {
    try {
      changes.push(await runBatch(db, chunk));
    } catch (error) {
      failure = error;
      break;
    }
  }
  let created = 0;
  const freshIds: string[] = [];
  for (const row of inserted) {
    if (!changes[row.chunk]?.[row.index]) continue;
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
  if (failure) {
    log("sync_partial", { chunks: chunks.length, committed: changes.length, rows_new: created });
    throw new FeedWriteError(failure);
  }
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

interface KnownAccount {
  id: string;
  simplefin_id: string | null;
  name: string;
}

/**
 * Finds or plans the Penny account for one feed account, from accounts read once for the pull.
 * Writes are added to `statements`, not run.
 */
function planFeedAccount(
  db: D1Database,
  account: SfAccount,
  known: KnownAccount[],
  claimed: Set<string>,
  statements: D1PreparedStatement[],
): string {
  const balance = parseMoney(account.balance ?? "0") ?? 0;
  const available = account["available-balance"] ? parseMoney(account["available-balance"] ?? "") : null;
  const balanceAt = account["balance-date"] ? new Date(account["balance-date"] * 1000).toISOString() : nowIso();
  const existing = known.find((row) => row.simplefin_id === (account.id ?? ""));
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
  const wanted = (account.name ?? "").toLowerCase();
  const named = known.filter((row) => row.simplefin_id === null && row.name.toLowerCase() === wanted && !claimed.has(row.id));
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

interface BillRow {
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
}

interface OccurrenceRow {
  id: string;
  bill_id: string;
  nominal_on: string | null;
  legacy_on: string | null;
  amount_cents: number;
  status: "expected" | "paid" | "skipped" | "late";
  transaction_id: string | null;
}

function billSpec(bill: BillRow, settings: Settings): BillSpec {
  return {
    scheduleKind: bill.schedule_kind,
    scheduleDay: bill.schedule_day,
    scheduleMonth: bill.schedule_month,
    scheduleDate: bill.schedule_date,
    direction: bill.direction,
    dateCertainty: bill.date_certainty,
    flexDays: bill.flex_days || settings.flexDays,
    amountRule: bill.amount_rule,
    amountCents: bill.amount_cents,
  };
}

const OCCURRENCE_COLUMNS = "id, bill_id, nominal_on, legacy_on, amount_cents, status, transaction_id";

/**
 * Plans bill occurrences for the forecast window. Each occurrence is stored once, by its nominal date
 * (the bill's own date); the early or late planned date is worked out when the forecast is read
 * (see forecastEvents). An open occurrence turns late only once its last due day has passed.
 * All writes go out in batches, so a rebuild costs a handful of D1 queries however many bills there are.
 */
export async function rebuildForecast(db: D1Database, loaded?: Settings): Promise<void> {
  const settings = loaded ?? (await loadSettings(db));
  const today = todayIn(settings.timezone);
  const end = addDays(today, settings.forecastDays - 1);
  const bills = await all<BillRow>(db, "SELECT * FROM bills");
  const billsById = new Map(bills.map((bill) => [bill.id, bill]));
  const selectOpen = `SELECT ${OCCURRENCE_COLUMNS} FROM bill_occurrences
     WHERE nominal_on IS NULL OR status IN ('expected', 'paid') OR nominal_on >= ? ORDER BY nominal_on`;
  let rows = await all<OccurrenceRow>(db, selectOpen, today);
  if (rows.some((row) => row.nominal_on === null)) {
    await runChunked(db, backfillLegacy(db, await all<OccurrenceRow>(db, `SELECT ${OCCURRENCE_COLUMNS} FROM bill_occurrences`), billsById, settings));
    rows = await all<OccurrenceRow>(db, selectOpen, today);
  }
  const statements: D1PreparedStatement[] = [];
  for (const bill of bills) {
    if (bill.active !== 1) continue;
    const mine = rows.filter((row) => row.bill_id === bill.id);
    const recent = mine.filter((row) => row.status === "paid").map((row) => row.amount_cents);
    const spec = billSpec(bill, settings);
    const dates = expandBill(spec, today, settings.forecastDays, recent);
    const wanted = new Map(dates.map((row) => [row.nominal, row.amountCents]));
    const existing = new Map(mine.filter((row) => row.nominal_on !== null).map((row) => [row.nominal_on as string, row]));
    for (const row of mine) {
      const nominal = row.nominal_on as string;
      if (row.status === "expected" && nominal >= today && nominal <= end && !wanted.has(nominal)) {
        statements.push(stmt(db, "DELETE FROM bill_occurrences WHERE id = ? AND status = 'expected'", row.id));
      }
    }
    for (const [nominal, amountCents] of wanted) {
      const row = existing.get(nominal);
      if (!row) {
        statements.push(
          stmt(
            db,
            `INSERT INTO bill_occurrences (id, bill_id, nominal_on, amount_cents, status) VALUES (?, ?, ?, ?, 'expected')
             ON CONFLICT(bill_id, nominal_on) DO NOTHING`,
            nid(),
            bill.id,
            nominal,
            amountCents,
          ),
        );
      } else if (row.status === "expected" && row.amount_cents !== amountCents) {
        statements.push(stmt(db, "UPDATE bill_occurrences SET amount_cents = ? WHERE id = ? AND status = 'expected'", amountCents, row.id));
      }
    }
  }
  // Late once the last due day has passed: the nominal date, or for "about" income its latest day.
  for (const row of rows) {
    const bill = billsById.get(row.bill_id);
    if (!bill || row.status !== "expected" || row.nominal_on === null) continue;
    const spec = billSpec(bill, settings);
    if (lastDueDate(row.nominal_on, spec.direction, spec.dateCertainty, spec.flexDays) < today) {
      statements.push(stmt(db, "UPDATE bill_occurrences SET status = 'late' WHERE id = ? AND status = 'expected'", row.id));
    }
  }
  await runChunked(db, statements);
  await markPaidFromBank(db, today, settings);
}

const STATUS_RANK: Record<OccurrenceRow["status"], number> = { paid: 3, skipped: 2, late: 1, expected: 0 };

/**
 * Rows stored before migration 0007 held the planned date, and an "about" bill could have several
 * rows for one due date. Each is given its nominal date; copies for the same due date are merged,
 * keeping a paid or skipped one over a late or expected one.
 */
function backfillLegacy(db: D1Database, rows: OccurrenceRow[], billsById: Map<string, BillRow>, settings: Settings): D1PreparedStatement[] {
  const groups = new Map<string, (OccurrenceRow & { nominal: string })[]>();
  for (const row of rows) {
    const bill = billsById.get(row.bill_id);
    const nominal = row.nominal_on ?? (bill ? legacyNominalDate(billSpec(bill, settings), row.legacy_on as string) : (row.legacy_on as string));
    const key = `${row.bill_id}|${nominal}`;
    groups.set(key, [...(groups.get(key) ?? []), { ...row, nominal }]);
  }
  const deletes: D1PreparedStatement[] = [];
  const updates: D1PreparedStatement[] = [];
  for (const group of groups.values()) {
    group.sort(
      (a, b) =>
        STATUS_RANK[b.status] - STATUS_RANK[a.status] ||
        Number(a.nominal_on === null) - Number(b.nominal_on === null) ||
        Number(b.transaction_id !== null) - Number(a.transaction_id !== null) ||
        a.id.localeCompare(b.id),
    );
    const [keep, ...drop] = group;
    for (const row of drop) deletes.push(stmt(db, "DELETE FROM bill_occurrences WHERE id = ?", row.id));
    if (keep.nominal_on === null) {
      updates.push(stmt(db, "UPDATE bill_occurrences SET nominal_on = ?, legacy_on = NULL WHERE id = ?", keep.nominal, keep.id));
    }
  }
  // Deletes first, so a kept row never collides with a copy that is about to go.
  return [...deletes, ...updates];
}

/** Marks open occurrences paid when a posted bank line clearly pays them. Unclear ones wait in Review. */
async function markPaidFromBank(db: D1Database, today: string, settings: Settings): Promise<void> {
  const plan = await billPaymentPlan(db, today, settings);
  const statements: D1PreparedStatement[] = [];
  for (const match of plan.paid) {
    const tx = plan.txs.get(match.txId);
    if (!tx) continue;
    statements.push(
      stmt(
        db,
        `UPDATE bill_occurrences SET status = 'paid', transaction_id = ? WHERE id = ? AND status IN ('expected', 'late')
         AND NOT EXISTS (SELECT 1 FROM bill_occurrences used WHERE used.transaction_id = ?)`,
        tx.id,
        match.occurrenceId,
        tx.id,
      ),
      stmt(
        db,
        "UPDATE bills SET last_seen_amount_cents = ?, last_seen_day = ?, last_verified_on = ? WHERE id = ?",
        Math.abs(tx.amountCents),
        Number(tx.date.slice(8, 10)),
        today,
        match.billId,
      ),
    );
  }
  await runChunked(db, statements);
}

interface AlertSummary {
  id: string;
  label: string;
  lowestCents: number;
  moveCents: number;
  kind: ReturnType<typeof shortfallKind>;
  billName: string | null;
  billAmount: number | null;
  balance: number;
  asOf: string | null;
  draft: string;
}

/** What every alert in one run looks at: read once per run and shared (see runScheduled). */
export interface AlertState {
  settings: Settings;
  today: string;
  summaries: AlertSummary[];
  stale: Awaited<ReturnType<typeof staleState>>;
}

export async function loadAlertState(db: D1Database, settings: Settings): Promise<AlertState> {
  const today = todayIn(settings.timezone);
  const info = await balances(db, settings);
  const occurrences = await forecastEvents(db, today, settings.forecastDays, settings);
  const summaries: AlertSummary[] = [];
  for (const account of info.accounts) {
    if (account.kind !== "on_budget") continue;
    const events = occurrences.filter((row) => row.accountId === account.id);
    const projection = projectBalance(info.balance.get(account.id) ?? 0, today, settings.forecastDays, events);
    const window = windowLowest(projection, today, settings.headsUpDays);
    const move = shortfallCents(window.lowestCents, settings.cushionCents);
    const kind = move > 0 ? shortfallKind(today, window.lowestDate, settings.headsUpDays) : null;
    const day = projection.days.find((item) => item.date === window.lowestDate);
    const bill = day?.events.filter((event) => event.direction === "outflow" && (event.status === "expected" || event.status === "late")).sort((a, b) => b.amountCents - a.amountCents)[0];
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
  return { settings, today, summaries, stale: await staleState(db) };
}

export async function dispatchAlerts(env: AppEnv, reason: "sync" | "afternoon" | "morning", loaded?: AlertState): Promise<void> {
  const { settings, today, summaries, stale } = loaded ?? (await loadAlertState(env.DB, await loadSettings(env.DB)));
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

async function dispatchHealth(env: AppEnv, loaded?: AlertState): Promise<void> {
  const state = loaded ?? (await loadAlertState(env.DB, await loadSettings(env.DB)));
  if (!state.stale.stale) return;
  const body = state.stale.reason === "failures"
    ? "I can't confirm the bank data is current. Two pulls in a row failed."
    : "I can't confirm the bank data is current. The last good pull is more than 30 hours old.";
  await raise(env, {
    kind: "stale_data",
    key: `stale|${state.today}|${state.stale.reason}`,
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
