import { authenticate, bearerToken, issueToken, type Actor } from "./auth";
import { parseMoney, requireCents } from "./domain/cents";
import { isCalendarMonth } from "./domain/dates";
import { all, exec, first } from "./db";
import type { AppEnv } from "./env";
import { ERROR_TEXT, accountPage, accountsPage, billsPage, budgetPage, categoriesPage, settingsPage, transactionsPage, moneyInputValue } from "./html";
import { rebuildForecast, runSimpleFinSync, sendTestAlert } from "./jobs";
import { balances, computeBudget, manageCategories, needsAttention, projections, requestsSince, reviewItems, todayIn, type AccountRow } from "./read";
import { loadSettings, saveSettings } from "./settings";
import {
  adjustBalance,
  bulkCategorize,
  categorize,
  coverOverspent,
  moveCategory,
  moveGroup,
  renameCategory,
  renameGroup,
  setCategoryHidden,
  createAccount,
  createBill,
  createCategory,
  createGroup,
  createTransaction,
  createTransfer,
  decideNewAccount,
  deleteManual,
  deleteSubscription,
  dismissReview,
  importAssignments,
  importYnab,
  keepBoth,
  linkAccounts,
  linkTransfer,
  markBillPaid,
  matchStaged,
  moveMoney,
  resolveAlert,
  resolveAlertGroup,
  saveSubscription,
  setAssignment,
  skipOccurrence,
  updateAccount,
  updateBill,
  updateManual,
  type BillInput,
  type ManualEdit,
} from "./write";

const STATIC = /^\/(app\.css|app\.js|sw\.js|manifest\.webmanifest|icons\/[a-z0-9.-]+)$/;

export async function route(request: Request, env: AppEnv): Promise<Response> {
  const url = new URL(request.url);
  if (request.method === "GET" && STATIC.test(url.pathname)) return asset(request, env, url.pathname);
  if (request.method !== "GET" && request.method !== "HEAD") {
    const denied = crossSiteDenied(request, url);
    if (denied) return denied;
  }
  const auth = await authenticate(request, env, env.DB);
  if (auth instanceof Response) return auth;
  try {
    if (url.pathname.startsWith("/api/")) return await api(request, env, auth, url);
    return await pages(request, env, auth, url);
  } catch (error) {
    if (error instanceof BadRequest) return json({ error: error.code }, error.status);
    throw error;
  }
}

/** A request body Penny will not read or parse. Returned as a 4xx instead of the generic 500. */
class BadRequest extends Error {
  constructor(readonly code: string, readonly status: number) {
    super(code);
  }
}

const JSON_BODY_LIMIT = 2_000_000;
const FORM_BODY_LIMIT = 100_000;

/**
 * CSRF defense for state-changing requests. A request with a bearer token is exempt: a browser
 * never attaches one by itself, and a cross-site page cannot add it without a CORS preflight,
 * which Penny never answers. Every other write (Access cookie or local mode) must show it came
 * from this host: `Origin` equal to the host, or, when there is no `Origin`,
 * `Sec-Fetch-Site: same-origin`. A write with neither is refused.
 * JSON API writes (POST, PUT, PATCH under /api/) must also be `application/json`, so a
 * cross-site "simple" `text/plain` or form post cannot reach the JSON API.
 */
export function crossSiteDenied(request: Request, url: URL): Response | null {
  if (url.pathname.startsWith("/api/") && ["POST", "PUT", "PATCH"].includes(request.method)) {
    const type = (request.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    if (type !== "application/json") return json({ error: "bad_content_type" }, 415);
  }
  if (bearerToken(request)) return null;
  const origin = request.headers.get("origin");
  if (origin !== null) {
    let host = "";
    try {
      host = new URL(origin).host;
    } catch {
      return json({ error: "bad_origin" }, 403);
    }
    return host === url.host ? null : json({ error: "bad_origin" }, 403);
  }
  if (request.headers.get("sec-fetch-site") === "same-origin") return null;
  return json({ error: "bad_origin" }, 403);
}

async function asset(request: Request, env: AppEnv, pathname: string): Promise<Response> {
  if ((env.REQUIRE_ACCESS ?? "true") === "true") {
    const auth = await authenticate(request, env, env.DB);
    if (auth instanceof Response) return auth;
  }
  const response = await env.ASSETS.fetch(request);
  const headers = new Headers(response.headers);
  headers.set("x-robots-tag", "noindex");
  if (pathname === "/sw.js") {
    headers.set("content-type", "application/javascript; charset=utf-8");
    headers.set("cache-control", "no-cache");
  }
  if (pathname === "/manifest.webmanifest") headers.set("content-type", "application/manifest+json");
  return new Response(response.body, { status: response.status, headers });
}

const TX_PAGE = 50;

interface TxFilter {
  accountId: string;
  needsCategory: boolean;
  categoryId: string;
  q: string;
  from: string;
  to: string;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function readFilter(source: URLSearchParams): TxFilter {
  const account = source.get("account") ?? "";
  const category = source.get("category") ?? "";
  const date = (key: string) => {
    const value = source.get(key) ?? "";
    return DATE_RE.test(value) ? value : "";
  };
  return {
    accountId: /^[A-Za-z0-9_-]{1,80}$/.test(account) ? account : "",
    needsCategory: source.get("needs") === "category",
    categoryId: category === "none" || /^[A-Za-z0-9_-]{1,80}$/.test(category) ? category : "",
    q: (source.get("q") ?? "").trim().slice(0, 80),
    from: date("from"),
    to: date("to"),
  };
}

function filterQuery(filter: TxFilter, page: number): string {
  const params = new URLSearchParams();
  if (filter.q) params.set("q", filter.q);
  if (filter.accountId) params.set("account", filter.accountId);
  if (filter.categoryId) params.set("category", filter.categoryId);
  if (filter.from) params.set("from", filter.from);
  if (filter.to) params.set("to", filter.to);
  if (filter.needsCategory) params.set("needs", "category");
  if (page > 1 && page < 10_000) params.set("page", String(page));
  return params.toString();
}

function transactionListPath(raw: string | null): string {
  const source = new URLSearchParams((raw ?? "").replace(/^\?/, ""));
  const page = Number.parseInt(source.get("page") ?? "", 10);
  const text = filterQuery(readFilter(source), page);
  return text ? `/transactions?${text}` : "/transactions";
}

function stale(asOf: string | null, now = new Date()): boolean {
  if (!asOf) return false;
  const at = Date.parse(asOf);
  return Number.isFinite(at) && now.getTime() - at > 26 * 3600 * 1000;
}

async function renderTransactions(env: AppEnv, url: URL, today: string, note: string | null, vapid: string | null, timeZone: string) {
  const accounts = await all<{ id: string; label: string }>(env.DB, "SELECT id, label FROM accounts WHERE hidden = 0 ORDER BY name");
  const parsed = readFilter(url.searchParams);
  const filter: TxFilter = { ...parsed, accountId: accounts.some((account) => account.id === parsed.accountId) ? parsed.accountId : "" };
  const requestedPage = Number.parseInt(url.searchParams.get("page") ?? "1", 10);
  const like = `%${filter.q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
  const where = `FROM transactions t JOIN accounts a ON a.id = t.account_id
    WHERE t.status != 'merged'
      AND (? = '' OR t.account_id = ?)
      AND (? = '' OR (? = 'none' AND t.category_id IS NULL) OR t.category_id = ?)
      AND (? = '' OR t.posted_on >= ?)
      AND (? = '' OR t.posted_on <= ?)
      AND (? = '' OR t.payee LIKE ? ESCAPE '\\' OR t.memo LIKE ? ESCAPE '\\')
      AND (? = 0 OR (
        t.category_id IS NULL AND a.kind = 'on_budget' AND a.hidden = 0
        AND t.source IN ('bank', 'manual') AND t.status IN ('pending', 'posted')
        AND NOT EXISTS (SELECT 1 FROM transfers x WHERE x.outflow_id = t.id OR x.inflow_id = t.id)
      ))`;
  const binds = [
    filter.accountId, filter.accountId,
    filter.categoryId, filter.categoryId, filter.categoryId,
    filter.from, filter.from,
    filter.to, filter.to,
    filter.q, like, like,
    filter.needsCategory ? 1 : 0,
  ] as const;
  const counted = await first<{ n: number }>(env.DB, `SELECT COUNT(*) AS n ${where}`, ...binds);
  const total = Number(counted?.n ?? 0);
  const pageCount = Math.max(1, Math.ceil(total / TX_PAGE));
  const page = Math.min(pageCount, Math.max(1, Number.isFinite(requestedPage) ? requestedPage : 1));
  const rows = await all<{
    id: string; date: string; payee: string; accountLabel: string; categoryId: string | null; amountCents: number; status: string;
  }>(
    env.DB,
    `SELECT t.id, t.posted_on AS date, t.payee, a.label AS accountLabel, t.category_id AS categoryId, t.amount_cents AS amountCents, t.status ${where}
     ORDER BY t.posted_on DESC, t.created_at DESC LIMIT ? OFFSET ?`,
    ...binds,
    TX_PAGE,
    (page - 1) * TX_PAGE,
  );
  const categories = await all<{ id: string; name: string }>(env.DB, "SELECT id, name FROM categories WHERE hidden = 0 ORDER BY name");
  const attention = needsAttention(await reviewItems(env.DB, today));
  const uncategorized = await first<{ n: number }>(
    env.DB,
    `SELECT COUNT(*) AS n FROM transactions t JOIN accounts a ON a.id = t.account_id
     WHERE t.status != 'merged' AND t.category_id IS NULL AND a.kind = 'on_budget' AND a.hidden = 0
       AND t.source IN ('bank', 'manual') AND t.status IN ('pending', 'posted')
       AND NOT EXISTS (SELECT 1 FROM transfers x WHERE x.outflow_id = t.id OR x.inflow_id = t.id)`,
  );
  const text = filterQuery(filter, page);
  return transactionsPage({
    rows,
    accounts,
    categories,
    attention,
    filter,
    uncategorizedCount: Number(uncategorized?.n ?? 0),
    page,
    pageCount,
    total,
    pageQuery: (target) => {
      const q = filterQuery(filter, target);
      return q ? `?${q}` : "";
    },
    returnQuery: text ? `?${text}` : "",
    today,
    notice: note,
    vapid,
    timeZone,
  });
}

async function pages(request: Request, env: AppEnv, actor: Actor, url: URL): Promise<Response> {
  const settings = await loadSettings(env.DB);
  const today = todayIn(settings.timezone);
  const vapid = env.VAPID_PUBLIC_KEY || null;
  const note = ERROR_TEXT[url.searchParams.get("error") ?? ""] ?? null;
  const path = url.pathname;

  if (request.method === "GET" && path === "/") {
    const month = url.searchParams.get("month") || today.slice(0, 7);
    if (!isCalendarMonth(month)) return redirect("/?error=bad_date");
    const budget = await computeBudget(env.DB, month, today);
    const attentionCount = needsAttention(await reviewItems(env.DB, today)).length;
    return html(budgetPage({
      budget,
      attentionCount,
      stale: stale(budget.asOf) ? { asOf: budget.asOf } : null,
      moveAmount: url.searchParams.get("amount") ?? "",
      moveOpen: url.searchParams.get("move") === "1",
      notice: note,
      fromId: url.searchParams.get("from") ?? "",
      toId: url.searchParams.get("to") ?? "",
      timeZone: settings.timezone,
      vapid,
    }));
  }
  if (request.method === "POST" && path === "/budget/assign") {
    const denied = mustWrite(actor);
    if (denied) return denied;
    const form = await fields(request);
    const amount = parseMoney(form.get("assigned") ?? "");
    if (amount === null) return redirect(`/?month=${form.get("month")}&error=bad_amount`);
    const result = await setAssignment(env.DB, actor.id, form.get("category_id") ?? "", form.get("month") ?? "", amount, today);
    return redirect(`/?month=${form.get("month") ?? today.slice(0, 7)}${result.ok ? "" : `&error=${result.error}`}`);
  }
  if (request.method === "POST" && path === "/budget/move") {
    const denied = mustWrite(actor);
    if (denied) return denied;
    const form = await fields(request);
    const amount = parseMoney(form.get("amount") ?? "");
    const month = form.get("month") ?? today.slice(0, 7);
    if (amount === null) return redirect(`/?month=${month}&error=bad_amount`);
    const result = await moveMoney(env.DB, actor.id, form.get("from_id") ?? "", form.get("to_id") ?? "", month, amount, today);
    return redirect(`/?month=${month}${result.ok ? "" : `&error=${result.error}`}`);
  }
  if (request.method === "POST" && path === "/budget/cover") {
    const denied = mustWrite(actor);
    if (denied) return denied;
    const form = await fields(request);
    const month = form.get("month") ?? today.slice(0, 7);
    const raw = form.get("amount") ?? "";
    const amount = raw.trim() === "" ? null : parseMoney(raw);
    if (raw.trim() !== "" && amount === null) return redirect(`/?month=${month}&error=bad_amount`);
    const result = await coverOverspent(env.DB, actor.id, form.get("to_id") ?? "", form.get("from_id") ?? "", month, amount, today);
    return redirect(`/?month=${month}${result.ok ? "" : `&error=${result.error}`}`);
  }
  if (request.method === "GET" && path === "/categories") {
    return html(categoriesPage({ groups: await manageCategories(env.DB), notice: note, vapid, timeZone: settings.timezone }));
  }
  const categoryEdit = path.match(/^\/categories\/([^/]+)\/(rename|hide|unhide|up|down)$/);
  if (request.method === "POST" && categoryEdit) {
    const denied = mustWrite(actor);
    if (denied) return denied;
    const form = await fields(request);
    const id = decodeURIComponent(categoryEdit[1]);
    const action = categoryEdit[2];
    const result = action === "rename"
      ? await renameCategory(env.DB, actor.id, id, form.get("name") ?? "")
      : action === "hide" || action === "unhide"
        ? await setCategoryHidden(env.DB, actor.id, id, action === "hide")
        : await moveCategory(env.DB, actor.id, id, action);
    return redirect(result.ok ? "/categories" : `/categories?error=${result.error}`);
  }
  const groupEdit = path.match(/^\/groups\/([^/]+)\/(rename|up|down)$/);
  if (request.method === "POST" && groupEdit) {
    const denied = mustWrite(actor);
    if (denied) return denied;
    const form = await fields(request);
    const id = decodeURIComponent(groupEdit[1]);
    const result = groupEdit[2] === "rename"
      ? await renameGroup(env.DB, actor.id, id, form.get("name") ?? "")
      : await moveGroup(env.DB, actor.id, id, groupEdit[2]);
    return redirect(result.ok ? "/categories" : `/categories?error=${result.error}`);
  }
  if (request.method === "POST" && path === "/transactions/bulk") {
    const denied = mustWrite(actor);
    if (denied) return denied;
    const form = await fields(request);
    const back = transactionListPath(form.get("return"));
    const joiner = back.includes("?") ? "&" : "?";
    const result = await bulkCategorize(env.DB, actor.id, form.getAll("id"), form.get("category_id") || null);
    return redirect(result.ok ? back : `${back}${joiner}error=${result.error}`);
  }
  if (request.method === "POST" && path === "/groups") {
    const denied = mustWrite(actor);
    if (denied) return denied;
    const form = await fields(request);
    const result = await createGroup(env.DB, actor.id, form.get("name") ?? "");
    return redirect(result.ok ? "/" : `/?error=${result.error}`);
  }
  if (request.method === "POST" && path === "/categories") {
    const denied = mustWrite(actor);
    if (denied) return denied;
    const form = await fields(request);
    const result = await createCategory(env.DB, actor.id, form.get("group_id") ?? "", form.get("name") ?? "");
    return redirect(result.ok ? "/" : `/?error=${result.error}`);
  }
  if (request.method === "GET" && path === "/accounts") {
    const info = await balances(env.DB, settings);
    return html(accountsPage({
      accounts: info.accounts.map((account) => ({
        id: account.id,
        label: account.label,
        name: account.name,
        kind: account.kind,
        source: account.source,
        balance: info.balance.get(account.id) ?? 0,
        pending: info.pending.get(account.id) ?? 0,
        asOf: account.balance_at,
        hidden: account.hidden === 1,
      })),
      notice: note,
      timeZone: settings.timezone,
      vapid,
    }));
  }
  const accountMatch = path.match(/^\/accounts\/([^/]+)$/);
  if (request.method === "GET" && accountMatch) {
    return html(await renderAccount(env, decodeURIComponent(accountMatch[1]), note, settings.timezone, vapid));
  }
  if (request.method === "POST" && path === "/accounts") {
    const denied = mustWrite(actor);
    if (denied) return denied;
    const form = await fields(request);
    const kind = form.get("kind") === "tracking" ? "tracking" : "on_budget";
    const result = await createAccount(env.DB, actor.id, {
      name: form.get("name") ?? "",
      label: form.get("label") ?? "",
      ownerName: form.get("owner_name") ?? "",
      kind,
    });
    return redirect(result.ok ? "/accounts" : `/accounts?error=${result.error}`);
  }
  const accountPost = path.match(/^\/accounts\/([^/]+)(?:\/(balance|link))?$/);
  if (request.method === "POST" && accountPost) {
    const denied = mustWrite(actor);
    if (denied) return denied;
    const id = decodeURIComponent(accountPost[1]);
    const form = await fields(request);
    if (accountPost[2] === "balance") {
      const amount = parseMoney(form.get("balance") ?? "");
      if (amount === null) return redirect(`/accounts/${id}?error=bad_amount`);
      const result = await adjustBalance(env.DB, actor.id, id, amount, today);
      return redirect(`/accounts/${id}${result.ok ? "" : `?error=${result.error}`}`);
    }
    if (accountPost[2] === "link") {
      const result = await linkAccounts(env.DB, actor.id, id, form.get("target_id") ?? "");
      return redirect(`/accounts/${form.get("target_id") || id}${result.ok ? "" : `?error=${result.error}`}`);
    }
    const result = await updateAccount(env.DB, actor.id, id, {
      name: form.get("name") ?? "",
      label: form.get("label") ?? "",
      ownerName: form.get("owner_name") ?? "",
      kind: form.get("kind") === "tracking" ? "tracking" : "on_budget",
      simplefinId: form.get("simplefin_id") ?? "",
      hidden: form.get("hidden") === "on",
    });
    return redirect(`/accounts/${id}${result.ok ? "" : `?error=${result.error}`}`);
  }
  if (request.method === "POST" && path === "/transactions") {
    const denied = mustWrite(actor);
    if (denied) return denied;
    const form = await fields(request);
    const magnitude = parseMoney(form.get("amount") ?? "");
    const accountId = form.get("account_id") ?? "";
    const toList = form.get("next") === "transactions";
    const listBack = toList ? transactionListPath(form.get("return")) : "";
    const listJoin = listBack.includes("?") ? "&" : "?";
    if (magnitude === null) return redirect(toList ? `${listBack}${listJoin}error=bad_amount` : `/accounts/${accountId}?error=bad_amount`);
    const signed = form.get("direction") === "in" ? Math.abs(magnitude) : -Math.abs(magnitude);
    const result = await createTransaction(env.DB, actor.id, {
      accountId,
      date: form.get("date") ?? "",
      amountCents: signed,
      payee: form.get("payee") ?? "",
      memo: form.get("memo") ?? "",
      categoryId: form.get("category_id") || null,
    });
    if (toList) return redirect(result.ok ? listBack : `${listBack}${listJoin}error=${result.error}`);
    return redirect(`/accounts/${accountId}${result.ok ? "" : `?error=${result.error}`}`);
  }
  const categoryPost = path.match(/^\/transactions\/([^/]+)\/category$/);
  if (request.method === "POST" && categoryPost) {
    const denied = mustWrite(actor);
    if (denied) return denied;
    const form = await fields(request);
    const id = decodeURIComponent(categoryPost[1]);
    const tx = await first<{ account_id: string }>(env.DB, "SELECT account_id FROM transactions WHERE id = ?", id);
    const result = await categorize(env.DB, actor.id, id, form.get("category_id") || null);
    const next = form.get("next");
    const back = next === "review" || next === "transactions"
      ? transactionListPath(form.get("return"))
      : `/accounts/${tx?.account_id ?? ""}`;
    const joiner = back.includes("?") ? "&" : "?";
    return redirect(`${back}${result.ok ? "" : `${joiner}error=not_found`}`);
  }
  const editPost = path.match(/^\/transactions\/([^/]+)\/edit$/);
  if (request.method === "POST" && editPost) {
    const denied = mustWrite(actor);
    if (denied) return denied;
    const form = await fields(request);
    const id = decodeURIComponent(editPost[1]);
    const tx = await first<{ account_id: string }>(env.DB, "SELECT account_id FROM transactions WHERE id = ?", id);
    const back = `/accounts/${encodeURIComponent(tx?.account_id ?? "")}`;
    const magnitude = parseMoney(form.get("amount") ?? "");
    if (magnitude === null) return redirect(`${back}?error=bad_amount`);
    const result = await updateManual(env.DB, actor.id, id, {
      date: form.get("date") ?? "",
      amountCents: form.get("direction") === "in" ? Math.abs(magnitude) : -Math.abs(magnitude),
      payee: form.get("payee") ?? "",
      memo: form.get("memo") ?? "",
      categoryId: form.get("category_id") || null,
    });
    return redirect(`${back}${result.ok ? "" : `?error=${result.error}`}`);
  }
  const deletePost = path.match(/^\/transactions\/([^/]+)\/delete$/);
  if (request.method === "POST" && deletePost) {
    const denied = mustWrite(actor);
    if (denied) return denied;
    const id = decodeURIComponent(deletePost[1]);
    const tx = await first<{ account_id: string }>(env.DB, "SELECT account_id FROM transactions WHERE id = ?", id);
    const result = await deleteManual(env.DB, actor.id, id);
    return redirect(`/accounts/${tx?.account_id ?? ""}${result.ok ? "" : `?error=${result.error}`}`);
  }
  if (request.method === "POST" && path === "/transfers") {
    const denied = mustWrite(actor);
    if (denied) return denied;
    const form = await fields(request);
    const amount = parseMoney(form.get("amount") ?? "");
    const fromId = form.get("from_id") ?? "";
    if (amount === null) return redirect(`/accounts/${fromId}?error=bad_amount`);
    const result = await createTransfer(env.DB, actor.id, {
      fromId,
      toId: form.get("to_id") ?? "",
      amountCents: Math.abs(amount),
      date: form.get("date") ?? "",
      payee: form.get("payee") ?? "",
      categoryId: form.get("category_id") || null,
    });
    return redirect(`/accounts/${fromId}${result.ok ? "" : `?error=${result.error}`}`);
  }
  if (request.method === "GET" && path === "/bills") {
    const days = Number(url.searchParams.get("days") || settings.displayDays);
    const showDays = days === 45 ? 45 : settings.displayDays;
    const views = await projections(env.DB, today, showDays);
    const bills = await billRows(env.DB);
    const accounts = await all<{ id: string; label: string }>(env.DB, "SELECT id, label FROM accounts WHERE hidden = 0 ORDER BY name");
    const categories = await all<{ id: string; name: string }>(env.DB, "SELECT id, name FROM categories WHERE hidden = 0 ORDER BY name");
    const alerts = await all<{ id: string; kind: string; body: string; created_at: string }>(
      env.DB,
      "SELECT id, kind, body, created_at FROM alerts WHERE resolved_at IS NULL ORDER BY created_at DESC",
    );
    return html(billsPage({
      views: views.map((view) => ({ ...view, days: view.days.slice(0, showDays) })),
      bills,
      accounts,
      categories,
      alerts,
      showDays,
      notice: note,
      timeZone: settings.timezone,
      vapid,
    }));
  }
  if (request.method === "POST" && path === "/bills") {
    const denied = mustWrite(actor);
    if (denied) return denied;
    const form = await fields(request);
    const amount = parseMoney(form.get("amount") ?? "");
    if (amount === null) return redirect("/bills?error=bad_amount");
    const result = await createBill(env.DB, actor.id, billFromForm(form, Math.abs(amount)));
    if (result.ok) await rebuildForecast(env.DB);
    return redirect(result.ok ? "/bills" : `/bills?error=${result.error}`);
  }
  const skip = path.match(/^\/occurrences\/([^/]+)\/skip$/);
  if (request.method === "POST" && skip) {
    const denied = mustWrite(actor);
    if (denied) return denied;
    const result = await skipOccurrence(env.DB, actor.id, decodeURIComponent(skip[1]));
    return redirect(result.ok ? "/bills" : "/bills?error=not_found");
  }
  if (request.method === "GET" && path === "/review") return redirect(`/transactions${url.search}`);
  if (request.method === "GET" && path === "/transactions") {
    return html(await renderTransactions(env, url, today, note, vapid, settings.timezone));
  }
  if (request.method === "POST" && path === "/review/match") {
    const denied = mustWrite(actor);
    if (denied) return denied;
    const form = await fields(request);
    const result = await matchStaged(env.DB, actor.id, form.get("manual_id") ?? "", form.get("simplefin_id") ?? "");
    return redirect(result.ok ? "/transactions" : `/transactions?error=${result.error}`);
  }
  if (request.method === "POST" && path === "/review/keep") {
    const denied = mustWrite(actor);
    if (denied) return denied;
    const form = await fields(request);
    const result = await keepBoth(env.DB, actor.id, form.get("manual_id") ?? "", form.get("simplefin_id") ?? "");
    return redirect(result.ok ? "/transactions" : `/transactions?error=${result.error}`);
  }
  if (request.method === "POST" && path === "/review/account") {
    const denied = mustWrite(actor);
    if (denied) return denied;
    const form = await fields(request);
    const result = await decideNewAccount(env.DB, actor.id, form.get("account_id") ?? "", form.get("kind") ?? "");
    return redirect(result.ok ? "/transactions" : `/transactions?error=${result.error}`);
  }
  if (request.method === "POST" && path === "/review/link") {
    const denied = mustWrite(actor);
    if (denied) return denied;
    const form = await fields(request);
    const result = await linkTransfer(env.DB, actor.id, form.get("outflow_id") ?? "", form.get("inflow_id") ?? "", form.get("category_id") || null);
    return redirect(result.ok ? "/transactions" : `/transactions?error=${result.error}`);
  }
  if (request.method === "POST" && path === "/review/bill-paid") {
    const denied = mustWrite(actor);
    if (denied) return denied;
    const form = await fields(request);
    const result = await markBillPaid(env.DB, actor.id, form.get("occurrence_id") ?? "", form.get("transaction_id") ?? "", today);
    return redirect(result.ok ? "/transactions" : `/transactions?error=${result.error}`);
  }
  if (request.method === "POST" && path === "/review/dismiss") {
    const denied = mustWrite(actor);
    if (denied) return denied;
    const form = await fields(request);
    await dismissReview(env.DB, actor.id, form.get("kind") ?? "", form.get("target_id") ?? "");
    return redirect("/transactions");
  }
  if (request.method === "GET" && path === "/settings") {
    return html(await renderSettings(env, settings, note, vapid, null));
  }
  if (request.method === "POST" && path === "/settings") {
    const denied = mustWrite(actor);
    if (denied) return denied;
    const form = await fields(request);
    const cushion = parseMoney(form.get("cushion") ?? "");
    if (cushion === null || cushion < 0) return redirect("/settings?error=bad_settings");
    const saved = await saveSettings(env.DB, {
      cushion_cents: cushion,
      match_window_days: clamp(form.get("match_window_days"), 1, 14, 3),
      flex_days: clamp(form.get("flex_days"), 0, 10, 2),
      alert_hour: clamp(form.get("alert_hour"), 0, 23, 16),
      reminder_hour: clamp(form.get("reminder_hour"), 0, 23, 8),
      quiet_hour: clamp(form.get("quiet_hour"), 0, 23, 2),
      timezone: (form.get("timezone") ?? "").trim() || "America/Chicago",
      sync_enabled: form.get("sync_enabled") === "on",
    });
    if (saved.ok) await rebuildForecast(env.DB);
    return redirect(saved.ok ? "/settings" : "/settings?error=bad_settings");
  }
  if (request.method === "POST" && path === "/sync") {
    const denied = mustWrite(actor);
    if (denied) return denied;
    const result = await runSimpleFinSync(env, "manual");
    if (result.ok) await rebuildForecast(env.DB);
    return redirect(`/settings${result.ok ? "" : `?error=${result.error ?? "network"}`}`);
  }
  if (request.method === "POST" && path === "/tokens") {
    const denied = mustWrite(actor);
    if (denied) return denied;
    const form = await fields(request);
    const name = (form.get("name") ?? "").trim();
    if (!name) return redirect("/settings?error=bad_name");
    const role = form.get("role") === "write" ? "write" : "read";
    const token = await issueToken(env.DB, name, role);
    return html(await renderSettings(env, await loadSettings(env.DB), null, vapid, token), 200);
  }
  const tokenDelete = path.match(/^\/tokens\/([^/]+)\/delete$/);
  if (request.method === "POST" && tokenDelete) {
    const denied = mustWrite(actor);
    if (denied) return denied;
    await exec(env.DB, "DELETE FROM api_tokens WHERE id = ?", decodeURIComponent(tokenDelete[1]));
    return redirect("/settings");
  }
  const pushDelete = path.match(/^\/push\/([^/]+)\/delete$/);
  if (request.method === "POST" && pushDelete) {
    const denied = mustWrite(actor);
    if (denied) return denied;
    await deleteSubscription(env.DB, actor.id, decodeURIComponent(pushDelete[1]));
    return redirect("/settings");
  }
  if (request.method === "POST" && path === "/alerts/test") {
    const denied = mustWrite(actor);
    if (denied) return denied;
    await sendTestAlert(env);
    return redirect("/settings");
  }
  if (request.method === "POST" && path === "/alerts/resolve") {
    const denied = mustWrite(actor);
    if (denied) return denied;
    const form = await fields(request);
    await resolveAlertGroup(env.DB, actor.id, form.get("kind") ?? "", form.get("body") ?? "");
    return redirect("/bills");
  }
  const resolve = path.match(/^\/alerts\/([^/]+)\/resolve$/);
  if (request.method === "POST" && resolve) {
    const denied = mustWrite(actor);
    if (denied) return denied;
    await resolveAlert(env.DB, actor.id, decodeURIComponent(resolve[1]));
    return redirect("/bills");
  }
  return html(budgetPage({
    budget: await computeBudget(env.DB, today.slice(0, 7), today),
    attentionCount: 0,
    stale: null,
    moveAmount: "",
    moveOpen: false,
    notice: "That page is not here.",
    fromId: "",
    toId: "",
    timeZone: settings.timezone,
    vapid,
  }), 404);
}

async function api(request: Request, env: AppEnv, actor: Actor, url: URL): Promise<Response> {
  const settings = await loadSettings(env.DB);
  const today = todayIn(settings.timezone);
  const path = url.pathname;
  if (request.method === "GET" && path === "/api/health") return json({ ok: true });
  if (request.method === "GET" && path === "/api/budget") {
    const month = url.searchParams.get("month") || today.slice(0, 7);
    if (!isCalendarMonth(month)) return json({ error: "bad_date" }, 400);
    return json(await computeBudget(env.DB, month, today));
  }
  if (request.method === "GET" && path === "/api/parity") {
    const month = url.searchParams.get("month") || today.slice(0, 7);
    if (!isCalendarMonth(month)) return json({ error: "bad_date" }, 400);
    const budget = await computeBudget(env.DB, month, today);
    const info = await balances(env.DB, settings);
    return json({
      month,
      ready_to_assign_cents: budget.readyToAssignCents,
      window_start: (await first<{ d: string | null }>(
        env.DB,
        "SELECT MIN(posted_on) AS d FROM transactions WHERE source = 'bank' AND status IN ('pending', 'posted')",
      ))?.d ?? null,
      accounts: info.accounts.map((account) => ({
        id: account.id,
        name: account.name,
        label: account.label,
        kind: account.kind,
        balance_cents: info.balance.get(account.id) ?? 0,
      })),
      categories: budget.groups.flatMap((group) => group.categories.map((cat) => ({
        group: group.name,
        name: cat.name,
        assigned_cents: cat.assignedCents,
        available_cents: cat.availableCents,
      }))),
    });
  }
  if (request.method === "POST" && path === "/api/budget/assign") {
    const denied = mustWrite(actor);
    if (denied) return denied;
    const body = await readJson<{ category_id?: string; month?: string; assigned_cents?: unknown }>(request);
    if (!requireCents(body.assigned_cents)) return json({ error: "bad_amount" }, 400);
    const result = await setAssignment(env.DB, actor.id, body.category_id ?? "", body.month ?? "", body.assigned_cents, today);
    return result.ok ? json({ ok: true }) : json({ error: result.error }, 400);
  }
  if (request.method === "POST" && path === "/api/budget/move") {
    const denied = mustWrite(actor);
    if (denied) return denied;
    const body = await readJson<{ from_category_id?: string; to_category_id?: string; month?: string; amount_cents?: unknown }>(request);
    if (!requireCents(body.amount_cents)) return json({ error: "bad_amount" }, 400);
    const result = await moveMoney(env.DB, actor.id, body.from_category_id ?? "", body.to_category_id ?? "", body.month ?? "", body.amount_cents, today);
    return result.ok ? json({ ok: true }) : json({ error: result.error }, 400);
  }
  if (request.method === "GET" && path === "/api/accounts") {
    const info = await balances(env.DB, settings);
    return json(info.accounts.map((account) => ({ ...account, working_cents: info.balance.get(account.id) ?? 0, pending_count: info.pending.get(account.id) ?? 0 })));
  }
  if (request.method === "POST" && path === "/api/accounts") {
    const denied = mustWrite(actor);
    if (denied) return denied;
    const body = await readJson<{ name?: string; label?: string; owner_name?: string; kind?: string }>(request);
    const result = await createAccount(env.DB, actor.id, {
      name: body.name ?? "",
      label: body.label || body.name || "",
      ownerName: body.owner_name ?? "",
      kind: body.kind === "tracking" ? "tracking" : "on_budget",
    });
    return result.ok ? json({ ok: true }) : json({ error: result.error }, 400);
  }
  const accountTx = path.match(/^\/api\/accounts\/([^/]+)\/transactions$/);
  if (request.method === "GET" && accountTx) {
    const rows = await all(env.DB, "SELECT * FROM transactions WHERE account_id = ? AND status != 'merged' ORDER BY posted_on DESC LIMIT 300", decodeURIComponent(accountTx[1]));
    return json(rows);
  }
  const accountBalance = path.match(/^\/api\/accounts\/([^/]+)\/balance$/);
  if (request.method === "POST" && accountBalance) {
    const denied = mustWrite(actor);
    if (denied) return denied;
    const body = await readJson<{ balance_cents?: unknown }>(request);
    if (!requireCents(body.balance_cents)) return json({ error: "bad_amount" }, 400);
    const result = await adjustBalance(env.DB, actor.id, decodeURIComponent(accountBalance[1]), body.balance_cents, today);
    return result.ok ? json({ ok: true }) : json({ error: result.error }, 400);
  }
  const accountLink = path.match(/^\/api\/accounts\/([^/]+)\/link$/);
  if (request.method === "POST" && accountLink) {
    const denied = mustWrite(actor);
    if (denied) return denied;
    const body = await readJson<{ target_id?: string }>(request);
    const result = await linkAccounts(env.DB, actor.id, decodeURIComponent(accountLink[1]), body.target_id ?? "");
    return result.ok ? json({ ok: true }) : json({ error: result.error }, 400);
  }
  const accountPatch = path.match(/^\/api\/accounts\/([^/]+)$/);
  if (request.method === "PATCH" && accountPatch) {
    const denied = mustWrite(actor);
    if (denied) return denied;
    const current = await first<AccountRow>(env.DB, "SELECT * FROM accounts WHERE id = ?", decodeURIComponent(accountPatch[1]));
    if (!current) return json({ error: "not_found" }, 404);
    const body = await readJson<{ name?: string; label?: string; owner_name?: string; kind?: string; simplefin_id?: string; hidden?: boolean }>(request);
    const result = await updateAccount(env.DB, actor.id, current.id, {
      name: body.name ?? current.name,
      label: body.label ?? current.label,
      ownerName: body.owner_name ?? current.owner_name,
      kind: body.kind === "tracking" || body.kind === "on_budget" ? body.kind : current.kind,
      simplefinId: body.simplefin_id ?? current.simplefin_id ?? "",
      hidden: body.hidden ?? current.hidden === 1,
    });
    return result.ok ? json({ ok: true }) : json({ error: result.error }, 400);
  }
  if (request.method === "POST" && path === "/api/transactions") {
    const denied = mustWrite(actor);
    if (denied) return denied;
    const body = await readJson<{ account_id?: string; date?: string; amount_cents?: unknown; payee?: string; memo?: string; category_id?: string | null }>(request);
    if (!requireCents(body.amount_cents)) return json({ error: "bad_amount" }, 400);
    const result = await createTransaction(env.DB, actor.id, {
      accountId: body.account_id ?? "",
      date: body.date ?? "",
      amountCents: body.amount_cents,
      payee: body.payee ?? "",
      memo: body.memo ?? "",
      categoryId: body.category_id ?? null,
    });
    return result.ok ? json({ ok: true }) : json({ error: result.error }, 400);
  }
  const txCategory = path.match(/^\/api\/transactions\/([^/]+)$/);
  if (request.method === "POST" && txCategory) {
    const denied = mustWrite(actor);
    if (denied) return denied;
    const body = await readJson<{ category_id?: string | null }>(request);
    const result = await categorize(env.DB, actor.id, decodeURIComponent(txCategory[1]), body.category_id ?? null);
    return result.ok ? json({ ok: true }) : json({ error: result.error }, 400);
  }
  if (request.method === "PATCH" && txCategory) {
    const denied = mustWrite(actor);
    if (denied) return denied;
    const body = await readJson<{ date?: unknown; amount_cents?: unknown; payee?: unknown; memo?: unknown; category_id?: unknown }>(request);
    const edit: ManualEdit = {};
    if (body.amount_cents !== undefined) {
      if (!requireCents(body.amount_cents)) return json({ error: "bad_amount" }, 400);
      edit.amountCents = body.amount_cents;
    }
    for (const key of ["date", "payee", "memo"] as const) {
      if (body[key] === undefined) continue;
      if (typeof body[key] !== "string") return json({ error: key === "date" ? "bad_date" : "bad_name" }, 400);
      edit[key] = body[key] as string;
    }
    if (body.category_id !== undefined) {
      if (body.category_id !== null && typeof body.category_id !== "string") return json({ error: "not_found" }, 400);
      edit.categoryId = (body.category_id as string | null) || null;
    }
    const result = await updateManual(env.DB, actor.id, decodeURIComponent(txCategory[1]), edit);
    return result.ok ? json({ ok: true }) : json({ error: result.error }, result.error === "not_found" ? 404 : 400);
  }
  if (request.method === "DELETE" && txCategory) {
    const denied = mustWrite(actor);
    if (denied) return denied;
    const result = await deleteManual(env.DB, actor.id, decodeURIComponent(txCategory[1]));
    return result.ok ? json({ ok: true }) : json({ error: result.error }, 400);
  }
  if (request.method === "POST" && path === "/api/transfers") {
    const denied = mustWrite(actor);
    if (denied) return denied;
    const body = await readJson<{ from_account_id?: string; to_account_id?: string; amount_cents?: unknown; date?: string; payee?: string; category_id?: string | null; outflow_id?: string; inflow_id?: string }>(request);
    if (!body.outflow_id && !requireCents(body.amount_cents)) return json({ error: "bad_amount" }, 400);
    const result = body.outflow_id
      ? await linkTransfer(env.DB, actor.id, body.outflow_id, body.inflow_id ?? "", body.category_id ?? null)
      : await createTransfer(env.DB, actor.id, {
          fromId: body.from_account_id ?? "",
          toId: body.to_account_id ?? "",
          amountCents: body.amount_cents as number,
          date: body.date ?? today,
          payee: body.payee ?? "Transfer",
          categoryId: body.category_id ?? null,
        });
    return result.ok ? json({ ok: true }) : json({ error: result.error }, 400);
  }
  if (request.method === "GET" && path === "/api/bills") return json(await all(env.DB, "SELECT * FROM bills ORDER BY name"));
  if (request.method === "POST" && path === "/api/bills") {
    const denied = mustWrite(actor);
    if (denied) return denied;
    const body = await readJson<Record<string, unknown>>(request);
    if (body.amount_cents !== undefined && !requireCents(body.amount_cents)) return json({ error: "bad_amount" }, 400);
    const result = await createBill(env.DB, actor.id, billFromJson(body, { ...NEW_BILL, flexDays: settings.flexDays }));
    if (result.ok) await rebuildForecast(env.DB);
    return result.ok ? json({ ok: true }) : json({ error: result.error }, 400);
  }
  const billPatch = path.match(/^\/api\/bills\/([^/]+)$/);
  if (request.method === "PATCH" && billPatch) {
    const denied = mustWrite(actor);
    if (denied) return denied;
    const current = await first<BillRow>(env.DB, "SELECT * FROM bills WHERE id = ?", decodeURIComponent(billPatch[1]));
    if (!current) return json({ error: "not_found" }, 404);
    const body = await readJson<Record<string, unknown>>(request);
    if (body.amount_cents !== undefined && !requireCents(body.amount_cents)) return json({ error: "bad_amount" }, 400);
    const result = await updateBill(env.DB, actor.id, current.id, billFromJson(body, billFromRow(current)));
    if (result.ok) await rebuildForecast(env.DB);
    return result.ok ? json({ ok: true }) : json({ error: result.error }, result.error === "not_found" ? 404 : 400);
  }
  if (request.method === "GET" && path === "/api/forecast") {
    const raw = url.searchParams.get("days");
    const days = raw === null || raw === "" ? settings.forecastDays : Number(raw);
    if (!Number.isInteger(days) || days < 1 || days > settings.forecastDays) return json({ error: "bad_days", max: settings.forecastDays }, 400);
    return json(await projections(env.DB, today, days));
  }
  if (request.method === "GET" && path === "/api/review") return json(await reviewItems(env.DB, today));
  if (request.method === "POST" && path === "/api/review/match") {
    const denied = mustWrite(actor);
    if (denied) return denied;
    const body = await readJson<{ manual_id?: string; simplefin_id?: string }>(request);
    const result = await matchStaged(env.DB, actor.id, body.manual_id ?? "", body.simplefin_id ?? "");
    return result.ok ? json({ ok: true }) : json({ error: result.error }, 400);
  }
  if (request.method === "POST" && path === "/api/review/keep-both") {
    const denied = mustWrite(actor);
    if (denied) return denied;
    const body = await readJson<{ manual_id?: string; simplefin_id?: string }>(request);
    const result = await keepBoth(env.DB, actor.id, body.manual_id ?? "", body.simplefin_id ?? "");
    return result.ok ? json({ ok: true }) : json({ error: result.error }, 400);
  }
  if (request.method === "POST" && path === "/api/review/new-account") {
    const denied = mustWrite(actor);
    if (denied) return denied;
    const body = await readJson<{ account_id?: string; kind?: string }>(request);
    const result = await decideNewAccount(env.DB, actor.id, body.account_id ?? "", body.kind ?? "");
    return result.ok ? json({ ok: true }) : json({ error: result.error }, 400);
  }
  if (request.method === "POST" && path === "/api/review/bill-paid") {
    const denied = mustWrite(actor);
    if (denied) return denied;
    const body = await readJson<{ occurrence_id?: string; transaction_id?: string }>(request);
    const result = await markBillPaid(env.DB, actor.id, body.occurrence_id ?? "", body.transaction_id ?? "", today);
    return result.ok ? json({ ok: true }) : json({ error: result.error }, 400);
  }
  if (request.method === "POST" && path === "/api/review/dismiss") {
    const denied = mustWrite(actor);
    if (denied) return denied;
    const body = await readJson<{ kind?: string; target_id?: string }>(request);
    await dismissReview(env.DB, actor.id, body.kind ?? "", body.target_id ?? "");
    return json({ ok: true });
  }
  if (request.method === "GET" && path === "/api/alerts") {
    return json(await all(env.DB, "SELECT id, kind, amount_cents, account_id, body, push_body, created_at, resolved_at, email_status, push_status FROM alerts ORDER BY created_at DESC LIMIT 50"));
  }
  const alertResolve = path.match(/^\/api\/alerts\/([^/]+)\/resolve$/);
  if (request.method === "POST" && alertResolve) {
    const denied = mustWrite(actor);
    if (denied) return denied;
    const result = await resolveAlert(env.DB, actor.id, decodeURIComponent(alertResolve[1]));
    return result.ok ? json({ ok: true }) : json({ error: result.error }, 404);
  }
  if (request.method === "GET" && path === "/api/settings") return json(settings);
  if (request.method === "PATCH" && path === "/api/settings") {
    const denied = mustWrite(actor);
    if (denied) return denied;
    const body = await readJson<unknown>(request);
    if (body === null || typeof body !== "object" || Array.isArray(body)) return json({ error: "bad_settings" }, 400);
    const saved = await saveSettings(env.DB, body as Record<string, unknown>);
    if (!saved.ok) return json({ error: saved.error, key: saved.key }, 400);
    await rebuildForecast(env.DB);
    return json(await loadSettings(env.DB));
  }
  if (request.method === "POST" && path === "/api/sync") {
    const denied = mustWrite(actor);
    if (denied) return denied;
    const result = await runSimpleFinSync(env, "manual");
    if (result.ok) await rebuildForecast(env.DB);
    return json(result, result.ok ? 200 : result.error === "busy" ? 409 : 429);
  }
  if (request.method === "GET" && path === "/api/sync/runs") {
    return json(await all(env.DB, "SELECT id, started_at, finished_at, ok, error_code, rows_seen, rows_new, simplefin_request FROM sync_runs ORDER BY started_at DESC LIMIT 40"));
  }
  if (request.method === "GET" && path === "/api/push/public-key") return json({ publicKey: env.VAPID_PUBLIC_KEY ?? null });
  if (request.method === "POST" && path === "/api/push/subscribe") {
    const denied = mustWrite(actor);
    if (denied) return denied;
    const body = await readJson<{ endpoint?: string; keys?: { p256dh?: string; auth?: string }; deviceLabel?: string }>(request);
    const result = await saveSubscription(env.DB, actor.id, {
      endpoint: body.endpoint ?? "",
      p256dh: body.keys?.p256dh ?? "",
      auth: body.keys?.auth ?? "",
      deviceLabel: body.deviceLabel ?? "",
    });
    return result.ok ? json({ ok: true }) : json({ error: result.error }, 400);
  }
  if (request.method === "POST" && path === "/api/push/unsubscribe") {
    const denied = mustWrite(actor);
    if (denied) return denied;
    const body = await readJson<{ id?: string }>(request);
    const result = await deleteSubscription(env.DB, actor.id, body.id ?? "");
    return result.ok ? json({ ok: true }) : json({ error: result.error }, 404);
  }
  if (request.method === "GET" && path === "/api/tokens") {
    return json(await all(env.DB, "SELECT id, name, role, created_at, last_used_at FROM api_tokens ORDER BY created_at DESC"));
  }
  if (request.method === "POST" && path === "/api/tokens") {
    const denied = mustWrite(actor);
    if (denied) return denied;
    const body = await readJson<{ name?: string; role?: string }>(request);
    const token = await issueToken(env.DB, body.name ?? "", body.role === "write" ? "write" : "read");
    return json({ token });
  }
  const tokenDelete = path.match(/^\/api\/tokens\/([^/]+)$/);
  if (request.method === "DELETE" && tokenDelete) {
    const denied = mustWrite(actor);
    if (denied) return denied;
    await exec(env.DB, "DELETE FROM api_tokens WHERE id = ?", decodeURIComponent(tokenDelete[1]));
    return json({ ok: true });
  }
  if (request.method === "GET" && path === "/api/export") {
    const denied = mustWrite(actor);
    if (denied) return denied;
    const dump: Record<string, unknown> = {};
    for (const table of ["accounts", "category_groups", "categories", "opening_balances", "app_meta", "transactions", "transfers", "monthly_assignments", "bills", "bill_occurrences", "staged_bank", "match_decisions", "review_dismissals", "alerts", "sync_runs", "audit_log", "push_subscriptions", "settings"]) {
      dump[table] = await all(env.DB, `SELECT * FROM ${table}`);
    }
    dump.api_tokens = await all(env.DB, "SELECT id, name, role, created_at, last_used_at FROM api_tokens");
    return new Response(JSON.stringify(dump), {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "content-disposition": "attachment; filename=penny-backup.json",
        "cache-control": "no-store",
      },
    });
  }
  if (request.method === "POST" && path === "/api/import/ynab") {
    const denied = mustWrite(actor);
    if (denied) return denied;
    const body = await readJson<Parameters<typeof importYnab>[2]>(request);
    if (body === null || typeof body !== "object") return json({ error: "bad_import" }, 400);
    const result = await importYnab(env.DB, actor.id, body);
    return result.ok ? json({ ok: true, dry_run: body.dry_run === true, summary: result.summary }) : json({ error: result.error }, result.error === "already_imported" ? 409 : 400);
  }
  if (request.method === "POST" && path === "/api/import/ynab/assignments") {
    const denied = mustWrite(actor);
    if (denied) return denied;
    const body = await readJson<Parameters<typeof importAssignments>[2]>(request);
    if (body === null || typeof body !== "object") return json({ error: "bad_import" }, 400);
    const result = await importAssignments(env.DB, actor.id, body, today);
    return result.ok ? json({ ok: true }) : json({ error: result.error }, 400);
  }
  if (request.method === "GET" && path === "/api/audit") {
    return json(await all(env.DB, "SELECT id, at, actor, action, entity, entity_id FROM audit_log ORDER BY at DESC LIMIT 50"));
  }
  if (request.method === "POST" && path === "/api/alerts/test") {
    const denied = mustWrite(actor);
    if (denied) return denied;
    await sendTestAlert(env);
    return json({ ok: true });
  }
  return json({ error: "not_found" }, 404);
}

async function renderAccount(env: AppEnv, id: string, note: string | null, timeZone: string, vapid: string | null): Promise<string> {
  const settings = await loadSettings(env.DB);
  const info = await balances(env.DB, settings);
  const account = info.accounts.find((row) => row.id === id);
  if (!account) return budgetPage({ budget: await computeBudget(env.DB, todayIn(settings.timezone).slice(0, 7), todayIn(settings.timezone)), attentionCount: 0, stale: null, moveAmount: "", moveOpen: false, notice: "That account is not here.", fromId: "", toId: "", timeZone, vapid });
  const transactions = await all<{ id: string; posted_on: string; payee: string; memo: string; amount_cents: number; status: string; category_id: string | null; source: string }>(
    env.DB,
    "SELECT id, posted_on, payee, memo, amount_cents, status, category_id, source FROM transactions WHERE account_id = ? AND status != 'merged' ORDER BY posted_on DESC, created_at DESC LIMIT 200",
    id,
  );
  const categories = await all<{ id: string; name: string }>(env.DB, "SELECT id, name FROM categories WHERE hidden = 0 ORDER BY name");
  return accountPage({
    account: {
      id: account.id,
      name: account.name,
      label: account.label,
      ownerName: account.owner_name,
      kind: account.kind,
      source: account.source,
      simplefinId: account.simplefin_id ?? "",
      hidden: account.hidden === 1,
      balance: info.balance.get(account.id) ?? 0,
    },
    transactions: transactions.map((tx) => ({
      id: tx.id,
      date: tx.posted_on,
      payee: tx.payee,
      memo: tx.memo,
      amountCents: tx.amount_cents,
      status: tx.status,
      categoryId: tx.category_id,
      source: tx.source,
    })),
    categories,
    others: info.accounts.filter((row) => row.id !== id).map((row) => ({ id: row.id, label: row.label })),
    notice: note,
    timeZone,
    vapid,
  });
}

async function renderSettings(env: AppEnv, settings: Awaited<ReturnType<typeof loadSettings>>, note: string | null, vapid: string | null, freshToken: string | null): Promise<string> {
  const runs = await all<{ started_at: string; ok: number; error_code: string | null; rows_seen: number; rows_new: number; simplefin_request: number }>(
    env.DB,
    "SELECT started_at, ok, error_code, rows_seen, rows_new, simplefin_request FROM sync_runs ORDER BY started_at DESC LIMIT 20",
  );
  const tokens = await all<{ id: string; name: string; role: string; created_at: string; last_used_at: string | null }>(
    env.DB,
    "SELECT id, name, role, created_at, last_used_at FROM api_tokens ORDER BY created_at DESC",
  );
  const devices = await all<{ id: string; device_label: string; created_at: string }>(
    env.DB,
    "SELECT id, device_label, created_at FROM push_subscriptions ORDER BY created_at DESC",
  );
  const used = await requestsSince(env.DB, new Date(Date.now() - 86_400_000).toISOString());
  return settingsPage({
    cushion: moneyInputValue(settings.cushionCents),
    matchWindow: settings.matchWindowDays,
    syncEnabled: settings.syncEnabled,
    timezone: settings.timezone,
    alertHour: settings.alertHour,
    reminderHour: settings.reminderHour,
    quietHour: settings.quietHour,
    flexDays: settings.flexDays,
    used,
    runs: runs.map((run) => ({
      started: run.started_at,
      ok: run.ok === 1,
      code: run.error_code ?? "",
      seen: run.rows_seen,
      created: run.rows_new,
      counted: run.simplefin_request === 1,
    })),
    tokens: tokens.map((token) => ({
      id: token.id,
      name: token.name,
      role: token.role,
      created: token.created_at,
      lastUsed: token.last_used_at ?? "",
    })),
    devices: devices.map((device) => ({ id: device.id, label: device.device_label, created: device.created_at })),
    freshToken,
    vapidReady: Boolean(env.VAPID_PUBLIC_KEY),
    notice: note,
    vapid,
  });
}

async function billRows(db: D1Database): Promise<{ id: string; name: string; amountCents: number; direction: string; accountLabel: string; certainty: string; schedule: string; pattern: string; active: boolean }[]> {
  const rows = await all<{
    id: string; name: string; amount_cents: number; direction: string; account_id: string | null; date_certainty: string;
    schedule_kind: string; schedule_day: number | null; payee_pattern: string; active: number; label: string | null;
  }>(
    db,
    `SELECT b.id, b.name, b.amount_cents, b.direction, b.account_id, b.date_certainty, b.schedule_kind, b.schedule_day, b.payee_pattern, b.active, a.label
     FROM bills b LEFT JOIN accounts a ON a.id = b.account_id ORDER BY b.name`,
  );
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    amountCents: row.amount_cents,
    direction: row.direction,
    accountLabel: row.label ?? "Unassigned",
    certainty: row.date_certainty,
    schedule: `${row.schedule_kind}${row.schedule_day != null ? ` ${row.schedule_day}` : ""}`,
    pattern: row.payee_pattern,
    active: row.active === 1,
  }));
}

interface BillRow {
  id: string;
  name: string;
  amount_cents: number;
  amount_rule: BillInput["amountRule"];
  schedule_kind: BillInput["scheduleKind"];
  schedule_day: number | null;
  schedule_month: number | null;
  schedule_date: string | null;
  direction: BillInput["direction"];
  account_id: string | null;
  autopay: number;
  payee_pattern: string;
  category_id: string | null;
  date_certainty: BillInput["dateCertainty"];
  flex_days: number;
  active: number;
}

const NEW_BILL: BillInput = {
  name: "",
  amountCents: 0,
  amountRule: "fixed",
  scheduleKind: "monthly",
  scheduleDay: null,
  scheduleMonth: null,
  scheduleDate: null,
  direction: "outflow",
  accountId: null,
  autopay: true,
  payeePattern: "",
  categoryId: null,
  dateCertainty: "confirmed",
  flexDays: 2,
  active: true,
};

function billFromRow(row: BillRow): BillInput {
  return {
    name: row.name,
    amountCents: row.amount_cents,
    amountRule: row.amount_rule,
    scheduleKind: row.schedule_kind,
    scheduleDay: row.schedule_day,
    scheduleMonth: row.schedule_month,
    scheduleDate: row.schedule_date,
    direction: row.direction,
    accountId: row.account_id,
    autopay: row.autopay === 1,
    payeePattern: row.payee_pattern,
    categoryId: row.category_id,
    dateCertainty: row.date_certainty,
    flexDays: row.flex_days,
    active: row.active === 1,
  };
}

/**
 * A JSON bill body over a base (a new bill's defaults, or the stored bill for PATCH). Fields left
 * out keep the base value. Values are passed through as sent; validateBill checks their types.
 */
function billFromJson(body: Record<string, unknown>, base: BillInput): BillInput {
  const pick = <K extends keyof BillInput>(key: K, sent: unknown): BillInput[K] => (sent === undefined ? base[key] : (sent as BillInput[K]));
  return {
    name: pick("name", body.name),
    amountCents: pick("amountCents", body.amount_cents),
    amountRule: pick("amountRule", body.amountRule),
    scheduleKind: pick("scheduleKind", body.scheduleKind),
    scheduleDay: pick("scheduleDay", body.scheduleDay),
    scheduleMonth: pick("scheduleMonth", body.scheduleMonth),
    scheduleDate: pick("scheduleDate", body.scheduleDate),
    direction: pick("direction", body.direction),
    accountId: pick("accountId", body.accountId),
    autopay: pick("autopay", body.autopay),
    payeePattern: pick("payeePattern", body.payeePattern),
    categoryId: pick("categoryId", body.categoryId),
    dateCertainty: pick("dateCertainty", body.dateCertainty),
    flexDays: pick("flexDays", body.flexDays),
    active: pick("active", body.active),
  };
}

function billFromForm(form: URLSearchParams, amountCents: number): BillInput {
  const day = form.get("schedule_day");
  const month = form.get("schedule_month");
  const kind = form.get("schedule_kind");
  return {
    name: form.get("name") ?? "",
    amountCents,
    amountRule: form.get("amount_rule") === "highest_of_last_3" ? "highest_of_last_3" : "fixed",
    scheduleKind: kind === "weekly" || kind === "yearly" || kind === "once" ? kind : "monthly",
    scheduleDay: day ? Number(day) : null,
    scheduleMonth: month ? Number(month) : null,
    scheduleDate: form.get("schedule_date") || null,
    direction: form.get("direction") === "income" ? "income" : "outflow",
    accountId: form.get("account_id") || null,
    autopay: true,
    payeePattern: form.get("payee_pattern") ?? "",
    categoryId: form.get("category_id") || null,
    dateCertainty: form.get("date_certainty") === "about" ? "about" : "confirmed",
    flexDays: Number(form.get("flex_days") || 2),
    active: true,
  };
}

function mustWrite(actor: Actor): Response | null {
  if (actor.role !== "write") return json({ error: "read_only" }, 403);
  return null;
}

function clamp(value: string | null, min: number, max: number, fallback: number): number {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(number)));
}

async function fields(request: Request): Promise<URLSearchParams> {
  return new URLSearchParams(await readBody(request, FORM_BODY_LIMIT));
}

/**
 * Reads at most `limit` bytes. A declared `content-length` over the limit is refused before
 * anything is read, and a body without one (chunked) is cut off as soon as it passes the limit.
 */
async function readBody(request: Request, limit: number): Promise<string> {
  const declared = request.headers.get("content-length");
  if (declared !== null && Number(declared) > limit) throw new BadRequest("body_too_large", 413);
  if (!request.body) return "";
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      throw new BadRequest("body_too_large", 413);
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

/** An empty body is `{}`. Malformed JSON, or JSON that is not an object or array, is 400 `bad_json`. */
async function readJson<T>(request: Request): Promise<T> {
  const text = await readBody(request, JSON_BODY_LIMIT);
  if (!text.trim()) return {} as T;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new BadRequest("bad_json", 400);
  }
  if (value === null || typeof value !== "object") throw new BadRequest("bad_json", 400);
  return value as T;
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex" },
  });
}

function html(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-robots-tag": "noindex",
      "referrer-policy": "same-origin",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      "content-security-policy": "default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self'; manifest-src 'self'; connect-src 'self'",
    },
  });
}

function redirect(location: string): Response {
  return new Response(null, { status: 303, headers: { location } });
}
