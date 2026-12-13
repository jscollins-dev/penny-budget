// Made-up fixtures for D1-backed tests. No real people, banks or amounts.
import type { AppEnv } from "../../src/env";
import { createTestDb, type TestD1 } from "./d1.mjs";

export const TODAY = "2026-12-13";
export const MONTH = "2026-12";
export const FEED_URL = "https://bridge.example.test/simplefin";

export function freshDb(): TestD1 {
  return createTestDb();
}

export function envFor(db: TestD1, extra: Partial<AppEnv> = {}): AppEnv {
  return { DB: db, REQUIRE_ACCESS: "false", ...extra } as unknown as AppEnv;
}

export function addAccount(
  db: TestD1,
  id: string,
  options: { kind?: "on_budget" | "tracking"; source?: "manual" | "simplefin"; simplefinId?: string | null; name?: string } = {},
): void {
  db.run(
    `INSERT INTO accounts (id, name, label, owner_name, kind, source, simplefin_id, balance_cents, hidden, created_at)
     VALUES (?, ?, ?, '', ?, ?, ?, 0, 0, '2026-12-01T00:00:00.000Z')`,
    id,
    options.name ?? `Account ${id}`,
    options.name ?? `Account ${id}`,
    options.kind ?? "on_budget",
    options.source ?? "manual",
    options.simplefinId ?? null,
  );
}

export function addCategory(db: TestD1, id: string, groupId = "g1"): void {
  db.run("INSERT OR IGNORE INTO category_groups (id, name, sort_order, hidden) VALUES (?, 'Bills', 1, 0)", groupId);
  db.run(
    "INSERT INTO categories (id, group_id, name, sort_order, hidden, target_note, created_at) VALUES (?, ?, ?, 1, 0, '', '2026-12-01T00:00:00.000Z')",
    id,
    groupId,
    `Category ${id}`,
  );
}

export function addTx(
  db: TestD1,
  id: string,
  accountId: string,
  amountCents: number,
  options: { date?: string; status?: string; source?: string; simplefinId?: string | null; categoryId?: string | null; payee?: string } = {},
): void {
  db.run(
    `INSERT INTO transactions (id, account_id, posted_on, amount_cents, payee, memo, category_id, status, source, simplefin_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, '', ?, ?, ?, ?, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`,
    id,
    accountId,
    options.date ?? "2026-12-10",
    amountCents,
    options.payee ?? "Corner Market",
    options.categoryId ?? null,
    options.status ?? "posted",
    options.source ?? "manual",
    options.simplefinId ?? null,
  );
}

export function count(db: TestD1, table: string, where = "1 = 1", ...binds: unknown[]): number {
  return Number(db.rows<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`, ...binds)[0].n);
}

/** Unix seconds at 18:00 UTC on a date (midday in US zones), so the zoned date matches. */
export function noonUnix(date: string): number {
  return Math.floor(Date.parse(`${date}T18:00:00Z`) / 1000);
}

export const HOST = "https://penny.example.test";

/** A browser form post from Penny's own page: same Origin, form encoding. */
export async function formPost(env: AppEnv, path: string, fields: Record<string, string>, headers: Record<string, string> = {}): Promise<Response> {
  const { default: worker } = await import("../../src/index");
  return worker.fetch(
    new Request(`${HOST}${path}`, {
      method: "POST",
      headers: { origin: HOST, "content-type": "application/x-www-form-urlencoded", ...headers },
      body: new URLSearchParams(fields).toString(),
    }),
    env,
  );
}

/** A JSON API call. Writes send Origin and application/json unless the headers override them. */
export async function api(
  env: AppEnv,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: any }> {
  const { default: worker } = await import("../../src/index");
  const write = method !== "GET" && method !== "HEAD";
  const response = await worker.fetch(
    new Request(`${HOST}${path}`, {
      method,
      headers: { ...(write ? { origin: HOST, "content-type": "application/json" } : {}), ...headers },
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    }),
    env,
  );
  const text = await response.text();
  let parsed: unknown = text;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    // HTML or a redirect.
  }
  return { status: response.status, body: parsed };
}
