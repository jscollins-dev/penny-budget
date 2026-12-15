import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import worker from "../src/index";
import { issueToken } from "../src/auth";
import { HOST, MONTH, addAccount, addCategory, addTx, envFor, freshDb } from "./helpers/seed";

type Route = { method: string; path: string; body?: Record<string, unknown> };

/** Form routes (POST, form-encoded). Bodies are valid, so only the role check can stop them. */
const FORM_ROUTES: Route[] = [
  { method: "POST", path: "/budget/assign", body: { category_id: "rent", month: MONTH, assigned: "10.00" } },
  { method: "POST", path: "/budget/move", body: { from_id: "rent", to_id: "food", month: MONTH, amount: "1.00" } },
  { method: "POST", path: "/budget/cover", body: { to_id: "rent", from_id: "food", month: MONTH } },
  { method: "POST", path: "/categories/rent/rename", body: { name: "Renamed" } },
  { method: "POST", path: "/categories/rent/hide" },
  { method: "POST", path: "/groups/g1/rename", body: { name: "Renamed" } },
  { method: "POST", path: "/transactions/bulk", body: { id: "line", category_id: "food" } },
  { method: "POST", path: "/groups", body: { name: "New group" } },
  { method: "POST", path: "/categories", body: { group_id: "g1", name: "New category" } },
  { method: "POST", path: "/accounts", body: { name: "Wallet", label: "Wallet" } },
  { method: "POST", path: "/accounts/cash", body: { name: "Renamed", label: "Renamed" } },
  { method: "POST", path: "/accounts/cash/balance", body: { balance: "5.00" } },
  { method: "POST", path: "/accounts/feed/link", body: { target_id: "cash" } },
  { method: "POST", path: "/transactions", body: { account_id: "cash", date: "2026-12-10", amount: "1.00", direction: "out" } },
  { method: "POST", path: "/transactions/line/category", body: { category_id: "food" } },
  { method: "POST", path: "/transactions/line/edit", body: { date: "2026-12-10", amount: "2.00", direction: "out" } },
  { method: "POST", path: "/transactions/line/delete" },
  { method: "POST", path: "/transfers", body: { from_id: "cash", to_id: "feed", amount: "1.00", date: "2026-12-10" } },
  { method: "POST", path: "/bills", body: { name: "Rent", amount: "10.00", schedule_kind: "monthly", schedule_day: "1" } },
  { method: "POST", path: "/occurrences/occ/skip" },
  { method: "POST", path: "/review/match", body: { manual_id: "line", simplefin_id: "b1" } },
  { method: "POST", path: "/review/keep", body: { manual_id: "line", simplefin_id: "b1" } },
  { method: "POST", path: "/review/account", body: { account_id: "feed", kind: "on_budget" } },
  { method: "POST", path: "/review/link", body: { outflow_id: "line", inflow_id: "other" } },
  { method: "POST", path: "/review/bill-paid", body: { occurrence_id: "occ", transaction_id: "line" } },
  { method: "POST", path: "/review/dismiss", body: { kind: "stale", target_id: "line" } },
  { method: "POST", path: "/settings", body: { cushion: "30.00", timezone: "America/Denver" } },
  { method: "POST", path: "/sync" },
  { method: "POST", path: "/tokens", body: { name: "Another", role: "write" } },
  { method: "POST", path: "/tokens/TOKEN_ID/delete" },
  { method: "POST", path: "/push/sub/delete" },
  { method: "POST", path: "/alerts/test" },
  { method: "POST", path: "/alerts/resolve", body: { kind: "stale_data", body: "Two pulls in a row failed." } },
  { method: "POST", path: "/alerts/alert/resolve" },
];

/** JSON API routes that change something. */
const API_ROUTES: Route[] = [
  { method: "POST", path: "/api/budget/assign", body: { category_id: "rent", month: MONTH, assigned_cents: 1_000 } },
  { method: "POST", path: "/api/budget/move", body: { from_category_id: "rent", to_category_id: "food", month: MONTH, amount_cents: 100 } },
  { method: "POST", path: "/api/accounts", body: { name: "Wallet" } },
  { method: "PATCH", path: "/api/accounts/cash", body: { name: "Renamed" } },
  { method: "POST", path: "/api/accounts/cash/balance", body: { balance_cents: 500 } },
  { method: "POST", path: "/api/accounts/feed/link", body: { target_id: "cash" } },
  { method: "POST", path: "/api/transactions", body: { account_id: "cash", date: "2026-12-10", amount_cents: -100 } },
  { method: "POST", path: "/api/transactions/line", body: { category_id: "food" } },
  { method: "PATCH", path: "/api/transactions/line", body: { memo: "changed" } },
  { method: "DELETE", path: "/api/transactions/line" },
  { method: "POST", path: "/api/transfers", body: { from_account_id: "cash", to_account_id: "feed", amount_cents: 100 } },
  { method: "POST", path: "/api/bills", body: { name: "Rent", amount_cents: 1_000, scheduleDay: 1 } },
  { method: "PATCH", path: "/api/bills/bill", body: { amount_cents: 2_000 } },
  { method: "POST", path: "/api/review/match", body: { manual_id: "line", simplefin_id: "b1" } },
  { method: "POST", path: "/api/review/keep-both", body: { manual_id: "line", simplefin_id: "b1" } },
  { method: "POST", path: "/api/review/new-account", body: { account_id: "feed", kind: "on_budget" } },
  { method: "POST", path: "/api/review/bill-paid", body: { occurrence_id: "occ", transaction_id: "line" } },
  { method: "POST", path: "/api/review/dismiss", body: { kind: "stale", target_id: "line" } },
  { method: "POST", path: "/api/alerts/alert/resolve" },
  { method: "PATCH", path: "/api/settings", body: { cushion_cents: 3_000 } },
  { method: "POST", path: "/api/sync" },
  { method: "POST", path: "/api/push/subscribe", body: { endpoint: "https://push.example.test/x", keys: { p256dh: "a", auth: "b" } } },
  { method: "POST", path: "/api/push/unsubscribe", body: { id: "sub" } },
  { method: "POST", path: "/api/tokens", body: { name: "Another", role: "write" } },
  { method: "DELETE", path: "/api/tokens/TOKEN_ID" },
  { method: "GET", path: "/api/export" },
  { method: "POST", path: "/api/import/ynab", body: { cutover_on: "2026-12-01", month: MONTH, accounts: [], groups: [] } },
  { method: "POST", path: "/api/import/ynab/assignments", body: { month: MONTH, assignments: [] } },
  { method: "POST", path: "/api/alerts/test" },
];

async function seeded() {
  const db = freshDb();
  addAccount(db, "cash", { name: "Cash Wallet" });
  addAccount(db, "feed", { name: "Bank Feed", source: "simplefin", simplefinId: "sf-1" });
  db.run("UPDATE accounts SET needs_review = 1 WHERE id = 'feed'");
  addCategory(db, "rent");
  addCategory(db, "food");
  addTx(db, "open", "cash", 50_000, { source: "opening" });
  addTx(db, "line", "cash", -1_000);
  addTx(db, "other", "feed", 1_000, { source: "bank", simplefinId: "b9" });
  db.run(
    `INSERT INTO bills (id, name, amount_cents, amount_rule, schedule_kind, direction, account_id, date_certainty, created_at)
     VALUES ('bill', 'Rent', 1000, 'fixed', 'monthly', 'outflow', 'cash', 'confirmed', '2026-12-01T00:00:00Z')`,
  );
  db.run("INSERT INTO bill_occurrences (id, bill_id, nominal_on, amount_cents, status) VALUES ('occ', 'bill', '2026-12-20', 1000, 'expected')");
  db.run("INSERT INTO alerts (id, kind, dedup_key, amount_cents, body, push_body, created_at) VALUES ('alert', 'test', 'k', 0, 'b', 'p', '2026-12-01T00:00:00Z')");
  db.run("INSERT INTO push_subscriptions (id, endpoint, p256dh, auth, created_at) VALUES ('sub', 'https://push.example.test/s', 'a', 'b', '2026-12-01T00:00:00Z')");
  const token = await issueToken(db, "reader", "read");
  const tokenId = db.rows<{ id: string }>("SELECT id FROM api_tokens")[0].id;
  return { db, token, tokenId };
}

function dump(db: ReturnType<typeof freshDb>) {
  const tables = db.rows<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name != 'api_tokens' ORDER BY name");
  return Object.fromEntries(tables.map((t) => [t.name, db.rows(`SELECT * FROM ${t.name} ORDER BY rowid`)]));
}

async function send(route: Route, token: string, tokenId: string, env: ReturnType<typeof envFor>, form: boolean) {
  const path = route.path.replace("TOKEN_ID", tokenId);
  const headers: Record<string, string> = { authorization: `Bearer ${token}` };
  let body: string | undefined;
  if (route.method !== "GET" && route.method !== "DELETE") {
    headers["content-type"] = form ? "application/x-www-form-urlencoded" : "application/json";
    body = form ? new URLSearchParams((route.body ?? {}) as Record<string, string>).toString() : JSON.stringify(route.body ?? {});
  }
  return worker.fetch(new Request(`${HOST}${path}`, { method: route.method, headers, body }), env);
}

describe("a read token on every write route", () => {
  it("lists every route the router guards with mustWrite", () => {
    const source = readFileSync(join(__dirname, "../src/router.ts"), "utf8");
    const guarded = source.match(/mustWrite\(actor\)/g)?.length ?? 0;
    // POST /accounts/:id serves three routes (update, /balance, /link) behind one check; category and group edits share one check each (+1 more).
    expect(FORM_ROUTES.length + API_ROUTES.length).toBe(guarded + 3);
  });

  it("gets 403 read_only on every form route and changes nothing", async () => {
    const { db, token, tokenId } = await seeded();
    const env = envFor(db, { SIMPLEFIN_ACCESS_URL: "https://bridge.example.test/simplefin" });
    const before = dump(db);
    for (const route of FORM_ROUTES) {
      const response = await send(route, token, tokenId, env, true);
      expect(response.status, route.path).toBe(403);
      expect(await response.json(), route.path).toEqual({ error: "read_only" });
    }
    expect(dump(db)).toEqual(before);
    expect(db.rows("SELECT name FROM api_tokens")).toEqual([{ name: "reader" }]);
  });

  it("gets 403 read_only on every API write route and changes nothing", async () => {
    const { db, token, tokenId } = await seeded();
    const env = envFor(db, { SIMPLEFIN_ACCESS_URL: "https://bridge.example.test/simplefin" });
    const before = dump(db);
    for (const route of API_ROUTES) {
      const response = await send(route, token, tokenId, env, false);
      expect(response.status, `${route.method} ${route.path}`).toBe(403);
      expect(await response.json(), route.path).toEqual({ error: "read_only" });
    }
    expect(dump(db)).toEqual(before);
    expect(db.rows("SELECT name FROM api_tokens")).toEqual([{ name: "reader" }]);
  });

  it("the same requests with a write token are not refused for their role", async () => {
    const { db, tokenId } = await seeded();
    const writer = await issueToken(db, "writer", "write");
    const env = envFor(db);
    for (const route of [...FORM_ROUTES.slice(0, 3), ...API_ROUTES.slice(0, 3)]) {
      const response = await send(route, writer, tokenId, env, FORM_ROUTES.includes(route));
      expect(response.status, route.path).not.toBe(403);
    }
  });
});
