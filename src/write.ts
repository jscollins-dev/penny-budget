import { all, first, nid, nowIso, runBatch, stmt } from "./db";
import { requireCents } from "./domain/cents";
import { isCalendarDate, isCalendarMonth } from "./domain/dates";
import { matchTransactions, type MatchPenny, type MatchYnab } from "./domain/ynab-match";
import { isEditableMonth } from "./domain/money";
import { computeBudget } from "./read";
import { loadSettings } from "./settings";

export type Op = { ok: true; summary?: YnabImportSummary } | { ok: false; error: string };

/**
 * Every function here runs its validation reads first, then sends all of its
 * writes, including the audit row, to D1 in one batch. D1 runs a batch as one
 * transaction, so a failure part way leaves nothing half-written.
 */
function auditStmt(
  db: D1Database,
  actor: string,
  action: string,
  entity: string,
  entityId: string | null,
  before: unknown,
  after: unknown,
): D1PreparedStatement {
  return stmt(
    db,
    "INSERT INTO audit_log (id, at, actor, action, entity, entity_id, before_json, after_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    nid(),
    nowIso(),
    actor,
    action,
    entity,
    entityId,
    before === undefined ? null : JSON.stringify(before),
    after === undefined ? null : JSON.stringify(after),
  );
}

/** A real month (YYYY-MM, 01-12). Shape alone is not enough: month 2026-13 would never be visited by the budget math. */
function monthOk(month: unknown): month is string {
  return isCalendarMonth(month);
}

/** A real calendar date (YYYY-MM-DD). 2026-13-45 is refused: its spending would fall out of every category. */
function dateOk(date: unknown): date is string {
  return isCalendarDate(date);
}

function assignStmt(db: D1Database, categoryId: string, month: string, assignedCents: number): D1PreparedStatement {
  return stmt(
    db,
    `INSERT INTO monthly_assignments (category_id, month, assigned_cents) VALUES (?, ?, ?)
     ON CONFLICT(category_id, month) DO UPDATE SET assigned_cents = excluded.assigned_cents`,
    categoryId,
    month,
    assignedCents,
  );
}

export async function setAssignment(
  db: D1Database,
  actor: string,
  categoryId: string,
  month: string,
  assignedCents: number,
  today: string,
): Promise<Op> {
  if (!requireCents(assignedCents)) return { ok: false, error: "bad_amount" };
  if (!monthOk(month) || !isEditableMonth(month, today.slice(0, 7))) return { ok: false, error: "month_locked" };
  const category = await first<{ id: string }>(db, "SELECT id FROM categories WHERE id = ?", categoryId);
  if (!category) return { ok: false, error: "not_found" };
  const before = await first<{ assigned_cents: number }>(
    db,
    "SELECT assigned_cents FROM monthly_assignments WHERE category_id = ? AND month = ?",
    categoryId,
    month,
  );
  await runBatch(db, [
    assignStmt(db, categoryId, month, assignedCents),
    auditStmt(db, actor, "assign", "category", categoryId, before, { month, assignedCents }),
  ]);
  return { ok: true };
}

export async function moveMoney(
  db: D1Database,
  actor: string,
  fromId: string,
  toId: string,
  month: string,
  amountCents: number,
  today: string,
): Promise<Op> {
  if (!requireCents(amountCents) || amountCents <= 0) return { ok: false, error: "bad_amount" };
  if (fromId === toId) return { ok: false, error: "same_category" };
  if (!monthOk(month) || !isEditableMonth(month, today.slice(0, 7))) return { ok: false, error: "month_locked" };
  const budget = await computeBudget(db, month, today);
  const categories = budget.groups.flatMap((group) => group.categories);
  const from = categories.find((cat) => cat.id === fromId);
  const to = categories.find((cat) => cat.id === toId);
  if (!from || !to) return { ok: false, error: "not_found" };
  if (from.availableCents < amountCents) return { ok: false, error: "not_enough" };
  const fromAssigned = from.assignedCents - amountCents;
  const toAssigned = to.assignedCents + amountCents;
  await runBatch(db, [
    assignStmt(db, fromId, month, fromAssigned),
    assignStmt(db, toId, month, toAssigned),
    auditStmt(db, actor, "assign", "category", fromId, { assigned_cents: from.assignedCents }, { month, assignedCents: fromAssigned }),
    auditStmt(db, actor, "assign", "category", toId, { assigned_cents: to.assignedCents }, { month, assignedCents: toAssigned }),
    auditStmt(db, actor, "move", "category", fromId, { toId, month }, { amountCents }),
  ]);
  return { ok: true };
}

export async function createGroup(db: D1Database, actor: string, name: string): Promise<Op> {
  const trimmed = name.trim();
  if (!trimmed) return { ok: false, error: "bad_name" };
  const row = await first<{ n: number }>(db, "SELECT COALESCE(MAX(sort_order), 0) AS n FROM category_groups");
  const id = nid();
  await runBatch(db, [
    stmt(db, "INSERT INTO category_groups (id, name, sort_order, hidden) VALUES (?, ?, ?, 0)", id, trimmed, (row?.n ?? 0) + 1),
    auditStmt(db, actor, "create", "category_group", id, null, { name: trimmed }),
  ]);
  return { ok: true };
}

export async function createCategory(db: D1Database, actor: string, groupId: string, name: string): Promise<Op> {
  const trimmed = name.trim();
  if (!trimmed) return { ok: false, error: "bad_name" };
  const group = await first<{ id: string }>(db, "SELECT id FROM category_groups WHERE id = ?", groupId);
  if (!group) return { ok: false, error: "not_found" };
  const row = await first<{ n: number }>(db, "SELECT COALESCE(MAX(sort_order), 0) AS n FROM categories WHERE group_id = ?", groupId);
  const id = nid();
  await runBatch(db, [
    stmt(
      db,
      "INSERT INTO categories (id, group_id, name, sort_order, hidden, target_note, created_at) VALUES (?, ?, ?, ?, 0, '', ?)",
      id,
      groupId,
      trimmed,
      (row?.n ?? 0) + 1,
      nowIso(),
    ),
    auditStmt(db, actor, "create", "category", id, null, { name: trimmed, groupId }),
  ]);
  return { ok: true };
}

export async function renameCategory(db: D1Database, actor: string, id: string, name: string): Promise<Op> {
  const trimmed = name.trim().slice(0, 80);
  if (!trimmed) return { ok: false, error: "bad_name" };
  const cat = await first<{ name: string }>(db, "SELECT name FROM categories WHERE id = ?", id);
  if (!cat) return { ok: false, error: "not_found" };
  await runBatch(db, [
    stmt(db, "UPDATE categories SET name = ? WHERE id = ?", trimmed, id),
    auditStmt(db, actor, "rename", "category", id, { name: cat.name }, { name: trimmed }),
  ]);
  return { ok: true };
}

export async function renameGroup(db: D1Database, actor: string, id: string, name: string): Promise<Op> {
  const trimmed = name.trim().slice(0, 80);
  if (!trimmed) return { ok: false, error: "bad_name" };
  const group = await first<{ name: string }>(db, "SELECT name FROM category_groups WHERE id = ?", id);
  if (!group) return { ok: false, error: "not_found" };
  await runBatch(db, [
    stmt(db, "UPDATE category_groups SET name = ? WHERE id = ?", trimmed, id),
    auditStmt(db, actor, "rename", "category_group", id, { name: group.name }, { name: trimmed }),
  ]);
  return { ok: true };
}

export async function setCategoryHidden(db: D1Database, actor: string, id: string, hidden: boolean): Promise<Op> {
  const cat = await first<{ hidden: number }>(db, "SELECT hidden FROM categories WHERE id = ?", id);
  if (!cat) return { ok: false, error: "not_found" };
  await runBatch(db, [
    stmt(db, "UPDATE categories SET hidden = ? WHERE id = ?", hidden ? 1 : 0, id),
    auditStmt(db, actor, hidden ? "hide" : "unhide", "category", id, { hidden: cat.hidden === 1 }, { hidden }),
  ]);
  return { ok: true };
}

/** Moves a category one step up or down inside its group. Sort orders are renumbered 1..n so ties cannot stick. */
export async function moveCategory(db: D1Database, actor: string, id: string, direction: string): Promise<Op> {
  if (direction !== "up" && direction !== "down") return { ok: false, error: "not_found" };
  const cat = await first<{ group_id: string }>(db, "SELECT group_id FROM categories WHERE id = ?", id);
  if (!cat) return { ok: false, error: "not_found" };
  const siblings = await all<{ id: string }>(db, "SELECT id FROM categories WHERE group_id = ? ORDER BY sort_order, name", cat.group_id);
  const index = siblings.findIndex((item) => item.id === id);
  const swap = direction === "up" ? index - 1 : index + 1;
  if (swap < 0 || swap >= siblings.length) return { ok: true };
  const order = siblings.map((item) => item.id);
  [order[index], order[swap]] = [order[swap], order[index]];
  await runBatch(db, [
    ...order.map((itemId, i) => stmt(db, "UPDATE categories SET sort_order = ? WHERE id = ?", i + 1, itemId)),
    auditStmt(db, actor, "reorder", "category", id, { index }, { index: swap }),
  ]);
  return { ok: true };
}

/** Moves a group one step up or down among the groups. */
export async function moveGroup(db: D1Database, actor: string, id: string, direction: string): Promise<Op> {
  if (direction !== "up" && direction !== "down") return { ok: false, error: "not_found" };
  const groups = await all<{ id: string }>(db, "SELECT id FROM category_groups ORDER BY sort_order, name");
  const index = groups.findIndex((item) => item.id === id);
  if (index < 0) return { ok: false, error: "not_found" };
  const swap = direction === "up" ? index - 1 : index + 1;
  if (swap < 0 || swap >= groups.length) return { ok: true };
  const order = groups.map((item) => item.id);
  [order[index], order[swap]] = [order[swap], order[index]];
  await runBatch(db, [
    ...order.map((itemId, i) => stmt(db, "UPDATE category_groups SET sort_order = ? WHERE id = ?", i + 1, itemId)),
    auditStmt(db, actor, "reorder", "category_group", id, { index }, { index: swap }),
  ]);
  return { ok: true };
}

/** Sets one category on many transactions at once. Unknown ids are skipped; the count that changed comes back. */
export async function bulkCategorize(db: D1Database, actor: string, ids: string[], categoryId: string | null): Promise<Op & { changed?: number }> {
  const unique = [...new Set(ids)].slice(0, 200);
  if (unique.length === 0) return { ok: false, error: "not_found" };
  if (categoryId) {
    const category = await first(db, "SELECT id FROM categories WHERE id = ?", categoryId);
    if (!category) return { ok: false, error: "not_found" };
  }
  const found = await all<{ id: string; category_id: string | null }>(
    db,
    `SELECT id, category_id FROM transactions WHERE id IN (${unique.map(() => "?").join(",")}) AND status != 'merged'`,
    ...unique,
  );
  if (found.length === 0) return { ok: false, error: "not_found" };
  const stamp = nowIso();
  await runBatch(db, [
    ...found.map((tx) => stmt(db, "UPDATE transactions SET category_id = ?, updated_at = ? WHERE id = ?", categoryId, stamp, tx.id)),
    ...found.map((tx) => auditStmt(db, actor, "categorize", "transaction", tx.id, { categoryId: tx.category_id }, { categoryId })),
  ]);
  return { ok: true, changed: found.length };
}

/**
 * Covers an overspent category: moves its shortfall (or `amountCents`, if given) from another
 * category into it. Built on moveMoney so it keeps every one of its checks.
 */
export async function coverOverspent(
  db: D1Database,
  actor: string,
  toId: string,
  fromId: string,
  month: string,
  amountCents: number | null,
  today: string,
): Promise<Op> {
  if (!monthOk(month)) return { ok: false, error: "month_locked" };
  let amount = amountCents;
  if (amount === null) {
    const budget = await computeBudget(db, month, today);
    const target = budget.groups.flatMap((group) => group.categories).find((cat) => cat.id === toId);
    if (!target) return { ok: false, error: "not_found" };
    amount = Math.max(0, -target.availableCents);
  }
  return moveMoney(db, actor, fromId, toId, month, amount, today);
}

export async function createAccount(
  db: D1Database,
  actor: string,
  input: { name: string; label: string; ownerName: string; kind: "on_budget" | "tracking" },
): Promise<Op> {
  if (!input.name.trim() || !input.label.trim()) return { ok: false, error: "bad_name" };
  const id = nid();
  await runBatch(db, [
    stmt(
      db,
      `INSERT INTO accounts (id, name, label, owner_name, kind, source, balance_cents, hidden, created_at)
       VALUES (?, ?, ?, ?, ?, 'manual', 0, 0, ?)`,
      id,
      input.name.trim(),
      input.label.trim(),
      input.ownerName.trim(),
      input.kind,
      nowIso(),
    ),
    auditStmt(db, actor, "create", "account", id, null, { name: input.name.trim(), kind: input.kind }),
  ]);
  return { ok: true };
}

export async function updateAccount(
  db: D1Database,
  actor: string,
  id: string,
  input: { name: string; label: string; ownerName: string; kind: "on_budget" | "tracking"; simplefinId: string; hidden: boolean },
): Promise<Op> {
  const current = await first<{ id: string; source: string }>(db, "SELECT id, source FROM accounts WHERE id = ?", id);
  if (!current) return { ok: false, error: "not_found" };
  const simplefinId = input.simplefinId.trim();
  const source = simplefinId ? "simplefin" : "manual";
  await runBatch(db, [
    stmt(
      db,
      `UPDATE accounts SET name = ?, label = ?, owner_name = ?, kind = ?, simplefin_id = ?, source = ?, hidden = ?, needs_review = 0 WHERE id = ?`,
      input.name.trim(),
      input.label.trim(),
      input.ownerName.trim(),
      input.kind,
      simplefinId || null,
      source,
      input.hidden ? 1 : 0,
      id,
    ),
    auditStmt(db, actor, "update", "account", id, null, { kind: input.kind, source }),
  ]);
  return { ok: true };
}

export async function adjustBalance(db: D1Database, actor: string, accountId: string, nextCents: number, today: string): Promise<Op> {
  if (!requireCents(nextCents)) return { ok: false, error: "bad_amount" };
  const account = await first<{ id: string; source: string }>(db, "SELECT id, source FROM accounts WHERE id = ?", accountId);
  if (!account) return { ok: false, error: "not_found" };
  if (account.source !== "manual") return { ok: false, error: "feed_account" };
  const row = await first<{ cents: number }>(
    db,
    "SELECT COALESCE(SUM(amount_cents), 0) AS cents FROM transactions WHERE account_id = ? AND status IN ('pending', 'posted')",
    accountId,
  );
  const delta = nextCents - (row?.cents ?? 0);
  if (delta === 0) return { ok: true };
  if (!Number.isSafeInteger(delta)) return { ok: false, error: "bad_amount" };
  const id = nid();
  const stamp = nowIso();
  await runBatch(db, [
    stmt(
      db,
      `INSERT INTO transactions (id, account_id, posted_on, amount_cents, payee, memo, category_id, status, source, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'Balance adjustment', '', NULL, 'posted', 'adjustment', ?, ?)`,
      id,
      accountId,
      today,
      delta,
      stamp,
      stamp,
    ),
    stmt(db, "UPDATE accounts SET balance_cents = ? WHERE id = ?", nextCents, accountId),
    auditStmt(db, actor, "adjust_balance", "account", accountId, { previous: row?.cents ?? 0 }, { nextCents }),
  ]);
  return { ok: true };
}

export async function linkAccounts(db: D1Database, actor: string, feedAccountId: string, targetId: string): Promise<Op> {
  if (feedAccountId === targetId) return { ok: false, error: "same_account" };
  const feed = await first<{ simplefin_id: string | null; available_cents: number | null; balance_cents: number; balance_at: string | null }>(
    db,
    "SELECT simplefin_id, available_cents, balance_cents, balance_at FROM accounts WHERE id = ?",
    feedAccountId,
  );
  const target = await first<{ id: string }>(db, "SELECT id FROM accounts WHERE id = ?", targetId);
  if (!feed?.simplefin_id || !target) return { ok: false, error: "not_found" };
  await runBatch(db, [
    stmt(db, "UPDATE accounts SET simplefin_id = NULL WHERE id = ?", feedAccountId),
    stmt(
      db,
      `UPDATE accounts SET simplefin_id = ?, source = 'simplefin', available_cents = ?, balance_cents = ?, balance_at = ? WHERE id = ?`,
      feed.simplefin_id,
      feed.available_cents,
      feed.balance_cents,
      feed.balance_at,
      targetId,
    ),
    stmt(
      db,
      `UPDATE transactions SET account_id = ? WHERE account_id = ? AND simplefin_id IS NOT NULL
       AND simplefin_id NOT IN (SELECT simplefin_id FROM transactions WHERE account_id = ? AND simplefin_id IS NOT NULL)`,
      targetId,
      feedAccountId,
      targetId,
    ),
    stmt(db, "UPDATE accounts SET hidden = 1, source = 'manual', needs_review = 0 WHERE id = ?", feedAccountId),
    auditStmt(db, actor, "link", "account", targetId, { feedAccountId }, { simplefin: true }),
  ]);
  return { ok: true };
}

/** Answers Review's "New bank account: put it on budget?" The account is shown either way. */
export async function decideNewAccount(db: D1Database, actor: string, id: string, kind: string): Promise<Op> {
  if (kind !== "on_budget" && kind !== "tracking") return { ok: false, error: "bad_kind" };
  const account = await first<{ id: string }>(db, "SELECT id FROM accounts WHERE id = ? AND needs_review = 1", id);
  if (!account) return { ok: false, error: "not_found" };
  await runBatch(db, [
    stmt(db, "UPDATE accounts SET kind = ?, hidden = 0, needs_review = 0 WHERE id = ?", kind, id),
    auditStmt(db, actor, "decide_new_account", "account", id, null, { kind }),
  ]);
  return { ok: true };
}

export async function createTransaction(
  db: D1Database,
  actor: string,
  input: { accountId: string; date: string; amountCents: number; payee: string; memo: string; categoryId: string | null },
): Promise<Op> {
  if (!dateOk(input.date)) return { ok: false, error: "bad_date" };
  if (!requireCents(input.amountCents) || input.amountCents === 0) return { ok: false, error: "bad_amount" };
  const account = await first<{ source: string }>(db, "SELECT source FROM accounts WHERE id = ?", input.accountId);
  if (!account) return { ok: false, error: "not_found" };
  if (input.categoryId) {
    const category = await first<{ id: string }>(db, "SELECT id FROM categories WHERE id = ?", input.categoryId);
    if (!category) return { ok: false, error: "not_found" };
  }
  const id = nid();
  const stamp = nowIso();
  const status = account.source === "manual" ? "posted" : "pending";
  await runBatch(db, [
    stmt(
      db,
      `INSERT INTO transactions (id, account_id, posted_on, amount_cents, payee, memo, category_id, status, source, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'manual', ?, ?)`,
      id,
      input.accountId,
      input.date,
      input.amountCents,
      input.payee.trim(),
      input.memo.trim(),
      input.categoryId,
      status,
      stamp,
      stamp,
    ),
    auditStmt(db, actor, "create", "transaction", id, null, { status, accountId: input.accountId }),
  ]);
  return { ok: true };
}

export async function categorize(db: D1Database, actor: string, id: string, categoryId: string | null): Promise<Op> {
  const tx = await first<{ id: string; category_id: string | null }>(db, "SELECT id, category_id FROM transactions WHERE id = ?", id);
  if (!tx) return { ok: false, error: "not_found" };
  if (categoryId) {
    const category = await first(db, "SELECT id FROM categories WHERE id = ?", categoryId);
    if (!category) return { ok: false, error: "not_found" };
  }
  await runBatch(db, [
    stmt(db, "UPDATE transactions SET category_id = ?, updated_at = ? WHERE id = ?", categoryId, nowIso(), id),
    auditStmt(db, actor, "categorize", "transaction", id, { categoryId: tx.category_id }, { categoryId }),
  ]);
  return { ok: true };
}

interface ManualLine {
  id: string;
  account_id: string;
  posted_on: string;
  amount_cents: number;
  payee: string;
  memo: string;
  category_id: string | null;
  status: string;
  source: string;
  account_source: string;
}

async function manualLine(db: D1Database, id: string): Promise<ManualLine | null> {
  return first<ManualLine>(
    db,
    `SELECT t.id, t.account_id, t.posted_on, t.amount_cents, t.payee, t.memo, t.category_id, t.status, t.source, a.source AS account_source
     FROM transactions t JOIN accounts a ON a.id = t.account_id WHERE t.id = ?`,
    id,
  );
}

/** A line you typed: any pending one, or a posted one in an account you keep by hand. Bank lines never. */
function deletable(line: ManualLine): boolean {
  return line.source === "manual" && (line.status === "pending" || (line.status === "posted" && line.account_source === "manual"));
}

/** Lines you typed into an account you keep by hand can be corrected. */
function editable(line: ManualLine): boolean {
  return line.source === "manual" && line.account_source === "manual" && (line.status === "pending" || line.status === "posted");
}

function snapshot(line: ManualLine): Record<string, unknown> {
  return { date: line.posted_on, amountCents: line.amount_cents, payee: line.payee, memo: line.memo, categoryId: line.category_id, accountId: line.account_id };
}

/**
 * Deletes a line you typed (see `deletable`). If it is one side of a transfer, both sides go, so the
 * transfer cannot leave money behind in one account. When the other side cannot be deleted (it is a
 * bank line, or the bank has posted it), nothing is deleted and the answer is `in_transfer`. A bill
 * occurrence it paid goes back to expected.
 */
export async function deleteManual(db: D1Database, actor: string, id: string): Promise<Op> {
  const line = await manualLine(db, id);
  if (!line || !deletable(line)) return { ok: false, error: "not_found" };
  const link = await first<{ outflow_id: string; inflow_id: string }>(
    db,
    "SELECT outflow_id, inflow_id FROM transfers WHERE outflow_id = ? OR inflow_id = ?",
    id,
    id,
  );
  const lines = [line];
  if (link) {
    const other = await manualLine(db, link.outflow_id === id ? link.inflow_id : link.outflow_id);
    // The other side is a bank line, or a typed line the bank has posted. Deleting only this side
    // would leave that money uncategorized in Ready to Assign, so refuse, as updateManual does.
    if (other && !deletable(other)) return { ok: false, error: "in_transfer" };
    if (other) lines.push(other);
  }
  const statements: D1PreparedStatement[] = [stmt(db, "DELETE FROM transfers WHERE outflow_id = ? OR inflow_id = ?", id, id)];
  for (const item of lines) {
    statements.push(
      stmt(db, "UPDATE bill_occurrences SET status = 'expected', transaction_id = NULL WHERE transaction_id = ?", item.id),
      stmt(db, "DELETE FROM match_decisions WHERE manual_id = ?", item.id),
      stmt(db, "DELETE FROM transactions WHERE id = ?", item.id),
      auditStmt(db, actor, "delete", "transaction", item.id, snapshot(item), null),
    );
  }
  await runBatch(db, statements);
  return { ok: true };
}

export interface ManualEdit {
  date?: string;
  amountCents?: number;
  payee?: string;
  memo?: string;
  categoryId?: string | null;
}

/**
 * Corrects a line you typed into a manual account. Fields left out keep their value. One side of
 * a transfer cannot change its date or amount on its own (`in_transfer`); delete the transfer and
 * enter it again.
 */
export async function updateManual(db: D1Database, actor: string, id: string, edit: ManualEdit): Promise<Op> {
  const line = await manualLine(db, id);
  if (!line || !editable(line)) return { ok: false, error: "not_found" };
  const next = {
    date: edit.date ?? line.posted_on,
    amountCents: edit.amountCents ?? line.amount_cents,
    payee: (edit.payee ?? line.payee).trim(),
    memo: (edit.memo ?? line.memo).trim(),
    categoryId: edit.categoryId === undefined ? line.category_id : edit.categoryId,
  };
  if (!dateOk(next.date)) return { ok: false, error: "bad_date" };
  if (!requireCents(next.amountCents) || next.amountCents === 0) return { ok: false, error: "bad_amount" };
  if (next.payee.length > 200 || next.memo.length > 500) return { ok: false, error: "bad_name" };
  if (next.categoryId) {
    const category = await first(db, "SELECT id FROM categories WHERE id = ?", next.categoryId);
    if (!category) return { ok: false, error: "not_found" };
  }
  if (next.date !== line.posted_on || next.amountCents !== line.amount_cents) {
    const link = await first(db, "SELECT id FROM transfers WHERE outflow_id = ? OR inflow_id = ?", id, id);
    if (link) return { ok: false, error: "in_transfer" };
  }
  await runBatch(db, [
    stmt(
      db,
      "UPDATE transactions SET posted_on = ?, amount_cents = ?, payee = ?, memo = ?, category_id = ?, updated_at = ? WHERE id = ?",
      next.date,
      next.amountCents,
      next.payee,
      next.memo,
      next.categoryId,
      nowIso(),
      id,
    ),
    auditStmt(db, actor, "update", "transaction", id, snapshot(line), { ...next, accountId: line.account_id }),
  ]);
  return { ok: true };
}

export async function createTransfer(
  db: D1Database,
  actor: string,
  input: { fromId: string; toId: string; amountCents: number; date: string; payee: string; categoryId: string | null },
): Promise<Op> {
  if (!dateOk(input.date)) return { ok: false, error: "bad_date" };
  if (input.fromId === input.toId || !requireCents(input.amountCents) || input.amountCents <= 0) {
    return { ok: false, error: "bad_amount" };
  }
  const from = await first<{ kind: string; source: string }>(db, "SELECT kind, source FROM accounts WHERE id = ?", input.fromId);
  const to = await first<{ kind: string; source: string }>(db, "SELECT kind, source FROM accounts WHERE id = ?", input.toId);
  if (!from || !to) return { ok: false, error: "not_found" };
  const leavesBudget = from.kind === "on_budget" && to.kind !== "on_budget";
  if (leavesBudget && !input.categoryId) return { ok: false, error: "needs_category" };
  const categoryOnOut = leavesBudget || (from.kind === "on_budget" && to.kind === "on_budget") ? (leavesBudget ? input.categoryId : null) : null;
  const categoryOnIn = from.kind !== "on_budget" && to.kind === "on_budget" ? input.categoryId : null;
  const stamp = nowIso();
  const outId = nid();
  const inId = nid();
  const outStatus = from.source === "manual" ? "posted" : "pending";
  const inStatus = to.source === "manual" ? "posted" : "pending";
  const insertLine = `INSERT INTO transactions (id, account_id, posted_on, amount_cents, payee, memo, category_id, status, source, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, '', ?, ?, 'manual', ?, ?)`;
  await runBatch(db, [
    stmt(db, insertLine, outId, input.fromId, input.date, -input.amountCents, input.payee.trim() || "Transfer", categoryOnOut, outStatus, stamp, stamp),
    stmt(db, insertLine, inId, input.toId, input.date, input.amountCents, input.payee.trim() || "Transfer", categoryOnIn, inStatus, stamp, stamp),
    stmt(db, "INSERT INTO transfers (id, outflow_id, inflow_id, created_at) VALUES (?, ?, ?, ?)", nid(), outId, inId, stamp),
    auditStmt(db, actor, "transfer", "transfer", outId, null, { inflow: inId }),
  ]);
  return { ok: true };
}

/**
 * Links two existing lines as one transfer. The outflow must be negative, the inflow its exact
 * opposite, the lines in different accounts, both live (pending or posted), and neither already linked.
 * Categories follow createTransfer: a transfer that leaves the budget (on-budget to tracking) is
 * spending and keeps the outflow's category, or takes `categoryId`; without either it is refused.
 * A transfer into the budget keeps the inflow's category. Between two on-budget or two tracking
 * accounts, both lines lose their category.
 */
export async function linkTransfer(db: D1Database, actor: string, outflowId: string, inflowId: string, categoryId: string | null = null): Promise<Op> {
  if (!outflowId || !inflowId || outflowId === inflowId) return { ok: false, error: "not_found" };
  const rows = await all<{ id: string; account_id: string; amount_cents: number; category_id: string | null; status: string; kind: string }>(
    db,
    `SELECT t.id, t.account_id, t.amount_cents, t.category_id, t.status, a.kind
     FROM transactions t JOIN accounts a ON a.id = t.account_id WHERE t.id IN (?, ?)`,
    outflowId,
    inflowId,
  );
  const out = rows.find((row) => row.id === outflowId);
  const inn = rows.find((row) => row.id === inflowId);
  if (!out || !inn) return { ok: false, error: "not_found" };
  if (!["pending", "posted"].includes(out.status) || !["pending", "posted"].includes(inn.status)) return { ok: false, error: "not_found" };
  if (out.amount_cents >= 0 || inn.amount_cents !== -out.amount_cents) return { ok: false, error: "bad_pair" };
  if (out.account_id === inn.account_id) return { ok: false, error: "same_account" };
  const linked = await first<{ id: string }>(
    db,
    "SELECT id FROM transfers WHERE outflow_id IN (?, ?) OR inflow_id IN (?, ?) LIMIT 1",
    outflowId,
    inflowId,
    outflowId,
    inflowId,
  );
  if (linked) return { ok: false, error: "already_linked" };
  if (categoryId) {
    const category = await first(db, "SELECT id FROM categories WHERE id = ?", categoryId);
    if (!category) return { ok: false, error: "not_found" };
  }
  const leavesBudget = out.kind === "on_budget" && inn.kind !== "on_budget";
  const entersBudget = out.kind !== "on_budget" && inn.kind === "on_budget";
  const outCategory = leavesBudget ? categoryId ?? out.category_id : null;
  if (leavesBudget && !outCategory) return { ok: false, error: "needs_category" };
  const inCategory = entersBudget ? inn.category_id : null;
  const stamp = nowIso();
  await runBatch(db, [
    stmt(db, "UPDATE transactions SET category_id = ?, updated_at = ? WHERE id = ?", outCategory, stamp, outflowId),
    stmt(db, "UPDATE transactions SET category_id = ?, updated_at = ? WHERE id = ?", inCategory, stamp, inflowId),
    stmt(db, "INSERT INTO transfers (id, outflow_id, inflow_id, created_at) VALUES (?, ?, ?, ?)", nid(), outflowId, inflowId, stamp),
    auditStmt(
      db,
      actor,
      "link_transfer",
      "transfer",
      outflowId,
      { outCategory: out.category_id, inCategory: inn.category_id },
      { inflowId, outCategory, inCategory },
    ),
  ]);
  return { ok: true };
}

export interface BillInput {
  name: string;
  amountCents: number;
  amountRule: "fixed" | "highest_of_last_3";
  scheduleKind: "monthly" | "weekly" | "yearly" | "once";
  scheduleDay: number | null;
  scheduleMonth: number | null;
  scheduleDate: string | null;
  direction: "outflow" | "income";
  accountId: string | null;
  autopay: boolean;
  payeePattern: string;
  categoryId: string | null;
  dateCertainty: "confirmed" | "about";
  flexDays: number;
  active: boolean;
}

function intIn(value: unknown, min: number, max: number): boolean {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

/**
 * Checks a bill before it is stored. Returns an error code, or null when it is valid.
 * A weekly bill's day is 0 (Sunday) to 6; a monthly or yearly bill's day is 1 to 31 (a short
 * month uses its last day); a month is 1 to 12. A missing day or month means the first (Sunday for
 * weekly), as before. A one-off bill needs a date.
 */
export async function validateBill(db: D1Database, input: BillInput): Promise<string | null> {
  if (typeof input.name !== "string" || !input.name.trim() || input.name.length > 200) return "bad_name";
  if (!requireCents(input.amountCents) || input.amountCents < 0) return "bad_amount";
  if (!["fixed", "highest_of_last_3"].includes(input.amountRule)) return "bad_bill";
  if (!["outflow", "income"].includes(input.direction)) return "bad_bill";
  if (!["confirmed", "about"].includes(input.dateCertainty)) return "bad_bill";
  if (typeof input.payeePattern !== "string" || input.payeePattern.length > 200) return "bad_bill";
  if (typeof input.autopay !== "boolean" || typeof input.active !== "boolean") return "bad_bill";
  if (!intIn(input.flexDays, 0, 10)) return "bad_bill";
  const day = input.scheduleDay;
  const month = input.scheduleMonth;
  const date = input.scheduleDate;
  if (month !== null && !intIn(month, 1, 12)) return "bad_bill";
  if (date !== null && (typeof date !== "string" || !dateOk(date))) return "bad_bill";
  if (input.scheduleKind === "weekly") {
    if (day !== null && !intIn(day, 0, 6)) return "bad_bill";
  } else if (input.scheduleKind === "monthly" || input.scheduleKind === "yearly") {
    if (day !== null && !intIn(day, 1, 31)) return "bad_bill";
  } else if (input.scheduleKind === "once") {
    if (date === null) return "bad_bill";
  } else {
    return "bad_bill";
  }
  for (const [table, id] of [["accounts", input.accountId], ["categories", input.categoryId]] as const) {
    if (id === null) continue;
    if (typeof id !== "string") return "bad_bill";
    if (!(await first(db, `SELECT id FROM ${table} WHERE id = ?`, id))) return "not_found";
  }
  return null;
}

export async function createBill(db: D1Database, actor: string, input: BillInput): Promise<Op> {
  const invalid = await validateBill(db, input);
  if (invalid) return { ok: false, error: invalid };
  const id = nid();
  await runBatch(db, [billStmt(db, id, input, true), auditStmt(db, actor, "create", "bill", id, null, { name: input.name.trim() })]);
  return { ok: true };
}

export async function updateBill(db: D1Database, actor: string, id: string, input: BillInput): Promise<Op> {
  const current = await first<Record<string, unknown>>(db, "SELECT * FROM bills WHERE id = ?", id);
  if (!current) return { ok: false, error: "not_found" };
  const invalid = await validateBill(db, input);
  if (invalid) return { ok: false, error: invalid };
  // Occurrences still open are planned again from the new schedule by the next rebuild; paid and skipped ones stay.
  await runBatch(db, [
    billStmt(db, id, input, false),
    stmt(db, "DELETE FROM bill_occurrences WHERE bill_id = ? AND status = 'expected'", id),
    auditStmt(db, actor, "update", "bill", id, current, { ...input, name: input.name.trim() }),
  ]);
  return { ok: true };
}

function billStmt(db: D1Database, id: string, input: BillInput, insert: boolean): D1PreparedStatement {
  const binds = [
    input.name.trim(),
    input.amountCents,
    input.amountRule,
    input.scheduleKind,
    input.scheduleDay,
    input.scheduleMonth,
    input.scheduleDate,
    input.direction,
    input.accountId,
    input.autopay ? 1 : 0,
    input.payeePattern.trim(),
    input.categoryId,
    input.dateCertainty,
    input.flexDays,
    input.active ? 1 : 0,
  ];
  if (insert) {
    return stmt(
      db,
      `INSERT INTO bills (
        id, name, amount_cents, amount_rule, schedule_kind, schedule_day, schedule_month, schedule_date,
        direction, account_id, autopay, payee_pattern, category_id, date_certainty, flex_days, active, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      ...binds,
      nowIso(),
    );
  }
  return stmt(
    db,
    `UPDATE bills SET name = ?, amount_cents = ?, amount_rule = ?, schedule_kind = ?, schedule_day = ?, schedule_month = ?,
      schedule_date = ?, direction = ?, account_id = ?, autopay = ?, payee_pattern = ?, category_id = ?, date_certainty = ?,
      flex_days = ?, active = ? WHERE id = ?`,
    ...binds,
    id,
  );
}

export async function skipOccurrence(db: D1Database, actor: string, id: string): Promise<Op> {
  const current = await first(db, "SELECT id FROM bill_occurrences WHERE id = ? AND status IN ('expected', 'late')", id);
  if (!current) return { ok: false, error: "not_found" };
  await runBatch(db, [
    stmt(db, "UPDATE bill_occurrences SET status = 'skipped' WHERE id = ? AND status IN ('expected', 'late')", id),
    auditStmt(db, actor, "skip", "bill_occurrence", id, null, { status: "skipped" }),
  ]);
  return { ok: true };
}

/** Review's "Mark <bill> paid": records that a posted line paid an open occurrence whose amount did not fit. */
export async function markBillPaid(db: D1Database, actor: string, occurrenceId: string, transactionId: string, today: string): Promise<Op> {
  const occurrence = await first<{ id: string; bill_id: string; direction: string; account_id: string | null }>(
    db,
    `SELECT o.id, o.bill_id, b.direction, b.account_id FROM bill_occurrences o JOIN bills b ON b.id = o.bill_id
     WHERE o.id = ? AND o.status IN ('expected', 'late')`,
    occurrenceId,
  );
  const tx = await first<{ id: string; account_id: string; amount_cents: number; posted_on: string }>(
    db,
    "SELECT id, account_id, amount_cents, posted_on FROM transactions WHERE id = ? AND status = 'posted'",
    transactionId,
  );
  if (!occurrence || !tx) return { ok: false, error: "not_found" };
  if ((tx.amount_cents < 0 ? "outflow" : "income") !== occurrence.direction) return { ok: false, error: "bad_pair" };
  if (occurrence.account_id && occurrence.account_id !== tx.account_id) return { ok: false, error: "bad_pair" };
  const used = await first(db, "SELECT id FROM bill_occurrences WHERE transaction_id = ?", transactionId);
  if (used) return { ok: false, error: "already_linked" };
  await runBatch(db, [
    stmt(db, "UPDATE bill_occurrences SET status = 'paid', transaction_id = ? WHERE id = ?", transactionId, occurrenceId),
    stmt(
      db,
      "UPDATE bills SET last_seen_amount_cents = ?, last_seen_day = ?, last_verified_on = ? WHERE id = ?",
      Math.abs(tx.amount_cents),
      Number(tx.posted_on.slice(8, 10)),
      today,
      occurrence.bill_id,
    ),
    auditStmt(db, actor, "mark_paid", "bill_occurrence", occurrenceId, null, { transactionId }),
  ]);
  return { ok: true };
}

export async function matchStaged(db: D1Database, actor: string, manualId: string, simplefinId: string): Promise<Op> {
  const manual = await first<{ account_id: string; amount_cents: number; source: string; status: string }>(
    db,
    "SELECT account_id, amount_cents, source, status FROM transactions WHERE id = ?",
    manualId,
  );
  if (!manual || manual.source !== "manual" || manual.status !== "pending") return { ok: false, error: "not_found" };
  // A bank id is unique only within its account, so the staged row is looked up in the manual entry's account.
  const staged = await first<{ posted_on: string; amount_cents: number }>(
    db,
    "SELECT posted_on, amount_cents FROM staged_bank WHERE account_id = ? AND simplefin_id = ?",
    manual.account_id,
    simplefinId,
  );
  if (!staged || staged.amount_cents !== manual.amount_cents) return { ok: false, error: "not_found" };
  await runBatch(db, [
    stmt(
      db,
      "UPDATE transactions SET status = 'posted', posted_on = ?, simplefin_id = ?, updated_at = ? WHERE id = ?",
      staged.posted_on,
      simplefinId,
      nowIso(),
      manualId,
    ),
    stmt(db, "DELETE FROM staged_bank WHERE account_id = ? AND simplefin_id = ?", manual.account_id, simplefinId),
    auditStmt(db, actor, "match", "transaction", manualId, null, { simplefinId }),
  ]);
  return { ok: true };
}

export async function keepBoth(db: D1Database, actor: string, manualId: string, simplefinId: string): Promise<Op> {
  const manual = await first<{ account_id: string; source: string }>(db, "SELECT account_id, source FROM transactions WHERE id = ?", manualId);
  if (!manual || manual.source !== "manual") return { ok: false, error: "not_found" };
  const staged = await first<{ account_id: string; posted_on: string; amount_cents: number; payee: string }>(
    db,
    "SELECT account_id, posted_on, amount_cents, payee FROM staged_bank WHERE account_id = ? AND simplefin_id = ?",
    manual.account_id,
    simplefinId,
  );
  if (!staged) return { ok: false, error: "not_found" };
  const stamp = nowIso();
  await runBatch(db, [
    stmt(
      db,
      `INSERT INTO transactions (id, account_id, posted_on, amount_cents, payee, memo, category_id, status, source, simplefin_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, '', NULL, 'posted', 'bank', ?, ?, ?)`,
      nid(),
      staged.account_id,
      staged.posted_on,
      staged.amount_cents,
      staged.payee,
      simplefinId,
      stamp,
      stamp,
    ),
    stmt(
      db,
      "INSERT INTO match_decisions (manual_id, simplefin_id, decision, created_at) VALUES (?, ?, 'keep_both', ?)",
      manualId,
      simplefinId,
      stamp,
    ),
    stmt(db, "DELETE FROM staged_bank WHERE account_id = ? AND simplefin_id = ?", staged.account_id, simplefinId),
    auditStmt(db, actor, "keep_both", "transaction", manualId, null, { simplefinId }),
  ]);
  return { ok: true };
}

export async function dismissReview(db: D1Database, actor: string, kind: string, targetId: string): Promise<Op> {
  await runBatch(db, [
    stmt(
      db,
      "INSERT INTO review_dismissals (target_id, kind, created_at) VALUES (?, ?, ?) ON CONFLICT(target_id, kind) DO NOTHING",
      targetId,
      kind,
      nowIso(),
    ),
    auditStmt(db, actor, "dismiss", "review", targetId, null, { kind }),
  ]);
  return { ok: true };
}

export async function resolveAlert(db: D1Database, actor: string, id: string): Promise<Op> {
  const current = await first(db, "SELECT id FROM alerts WHERE id = ? AND resolved_at IS NULL", id);
  if (!current) return { ok: false, error: "not_found" };
  await runBatch(db, [
    stmt(db, "UPDATE alerts SET resolved_at = ? WHERE id = ? AND resolved_at IS NULL", nowIso(), id),
    auditStmt(db, actor, "resolve", "alert", id, null, null),
  ]);
  return { ok: true };
}

/** Clears every open copy of the same alert, so a repeated bank-pull warning resolves as one row. */
export async function resolveAlertGroup(db: D1Database, actor: string, kind: string, body: string): Promise<Op> {
  const open = await all<{ id: string }>(db, "SELECT id FROM alerts WHERE resolved_at IS NULL AND kind = ? AND body = ?", kind, body);
  if (!open.length) return { ok: false, error: "not_found" };
  const stamp = nowIso();
  await runBatch(db, [
    stmt(db, "UPDATE alerts SET resolved_at = ? WHERE resolved_at IS NULL AND kind = ? AND body = ?", stamp, kind, body),
    auditStmt(db, actor, "resolve", "alert", open[0].id, null, { count: open.length, kind }),
  ]);
  return { ok: true };
}

export async function saveSubscription(
  db: D1Database,
  actor: string,
  input: { endpoint: string; p256dh: string; auth: string; deviceLabel: string },
): Promise<Op> {
  if (!input.endpoint.startsWith("https://") || !input.p256dh || !input.auth) return { ok: false, error: "bad_subscription" };
  await runBatch(db, [
    stmt(
      db,
      `INSERT INTO push_subscriptions (id, endpoint, p256dh, auth, device_label, created_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, device_label = excluded.device_label`,
      nid(),
      input.endpoint,
      input.p256dh,
      input.auth,
      input.deviceLabel.slice(0, 80),
      nowIso(),
    ),
    auditStmt(db, actor, "subscribe", "push", null, null, { device: input.deviceLabel.slice(0, 80) }),
  ]);
  return { ok: true };
}

export async function deleteSubscription(db: D1Database, actor: string, id: string): Promise<Op> {
  const current = await first(db, "SELECT id FROM push_subscriptions WHERE id = ?", id);
  if (!current) return { ok: false, error: "not_found" };
  await runBatch(db, [
    stmt(db, "DELETE FROM push_subscriptions WHERE id = ?", id),
    auditStmt(db, actor, "unsubscribe", "push", id, null, null),
  ]);
  return { ok: true };
}

export interface ImportAccount {
  name: string;
  label?: string;
  owner_name?: string;
  kind: "on_budget" | "tracking";
  balance_cents: number;
  ynab_id?: string;
}
export interface ImportCategory {
  name: string;
  sort_order?: number;
  hidden?: boolean;
  target_note?: string;
  available_cents: number;
  assigned_cents: number;
  ynab_id?: string;
}
export interface ImportGroup {
  name: string;
  sort_order?: number;
  hidden?: boolean;
  ynab_id?: string;
  categories: ImportCategory[];
}

export interface ImportTransaction {
  penny_account_id: string;
  ynab_id: string;
  date: string;
  amount_cents: number;
  payee?: string;
  memo?: string;
  category_ynab_id?: string | null;
  split?: boolean;
}

export interface ImportPayload {
  cutover_on: string;
  month: string;
  accounts: ImportAccount[];
  groups: ImportGroup[];
  transactions?: ImportTransaction[];
  dry_run?: boolean;
}

export interface YnabImportSummary {
  groups_created: number;
  groups_updated: number;
  categories_created: number;
  categories_updated: number;
  accounts_created: number;
  accounts_existing: number;
  matched: number;
  ambiguous: number;
  unmatched: number;
  splits: number;
  sample: {
    matched: { penny_id: string; date: string; payee: string; amount_cents: number; category: string }[];
    ambiguous: { date: string; payee: string; amount_cents: number; penny_ids: string[] }[];
    unmatched: { date: string; payee: string; amount_cents: number; reason: string }[];
  };
}

const IMPORT_NAME_MAX = 200;
const IMPORT_NOTE_MAX = 2_000;
const IMPORT_MAX_ACCOUNTS = 500;
const IMPORT_MAX_GROUPS = 500;
const IMPORT_MAX_CATEGORIES = 2_000;
const IMPORT_MAX_TRANSACTIONS = 5_000;
const SAMPLE = 8;

function optionalId(value: unknown): boolean {
  return value === undefined || value === null || (typeof value === "string" && value.length > 0 && value.length <= 80);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nameOk(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= IMPORT_NAME_MAX;
}

function optionalText(value: unknown, max: number): boolean {
  return value === undefined || value === null || (typeof value === "string" && value.length <= max);
}

function optionalBool(value: unknown): boolean {
  return value === undefined || typeof value === "boolean";
}

function optionalOrder(value: unknown): boolean {
  return value === undefined || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
}

/** Checks the whole YNAB import before anything is written. Returns an error code, or null when it is valid. */
export function validateImport(input: unknown): string | null {
  if (!isRecord(input)) return "bad_import";
  if (typeof input.cutover_on !== "string" || !dateOk(input.cutover_on)) return "bad_date";
  if (typeof input.month !== "string" || !monthOk(input.month)) return "bad_date";
  if (!Array.isArray(input.accounts) || !Array.isArray(input.groups)) return "bad_import";
  if (input.accounts.length > IMPORT_MAX_ACCOUNTS || input.groups.length > IMPORT_MAX_GROUPS) return "bad_import";
  for (const account of input.accounts) {
    if (!isRecord(account) || !nameOk(account.name)) return "bad_import";
    if (!optionalText(account.label, IMPORT_NAME_MAX) || !optionalText(account.owner_name, IMPORT_NAME_MAX)) return "bad_import";
    if (!optionalId(account.ynab_id)) return "bad_import";
    if (account.kind !== "on_budget" && account.kind !== "tracking") return "bad_import";
    if (!requireCents(account.balance_cents)) return "bad_amount";
  }
  if (input.dry_run !== undefined && typeof input.dry_run !== "boolean") return "bad_import";
  if (input.transactions !== undefined) {
    if (!Array.isArray(input.transactions) || input.transactions.length > IMPORT_MAX_TRANSACTIONS) return "bad_import";
    for (const tx of input.transactions) {
      if (!isRecord(tx) || !optionalId(tx.penny_account_id) || !tx.penny_account_id || !optionalId(tx.ynab_id) || !tx.ynab_id) return "bad_import";
      if (!dateOk(tx.date) || !requireCents(tx.amount_cents)) return tx.date && !dateOk(tx.date) ? "bad_date" : !requireCents(tx.amount_cents) ? "bad_amount" : "bad_import";
      if (!optionalText(tx.payee, IMPORT_NAME_MAX) || !optionalText(tx.memo, IMPORT_NOTE_MAX)) return "bad_import";
      if (!optionalId(tx.category_ynab_id)) return "bad_import";
      if (tx.split !== undefined && typeof tx.split !== "boolean") return "bad_import";
    }
  }
  let categoryCount = 0;
  for (const group of input.groups) {
    if (!isRecord(group) || !nameOk(group.name) || !optionalOrder(group.sort_order) || !optionalBool(group.hidden) || !optionalId(group.ynab_id)) return "bad_import";
    if (!Array.isArray(group.categories)) return "bad_import";
    categoryCount += group.categories.length;
    if (categoryCount > IMPORT_MAX_CATEGORIES) return "bad_import";
    for (const category of group.categories) {
      if (!isRecord(category) || !nameOk(category.name) || !optionalOrder(category.sort_order) || !optionalBool(category.hidden) || !optionalId(category.ynab_id)) {
        return "bad_import";
      }
      if (!optionalText(category.target_note, IMPORT_NOTE_MAX)) return "bad_import";
      if (!requireCents(category.available_cents) || !requireCents(category.assigned_cents)) return "bad_amount";
    }
  }
  return null;
}

function emptySummary(): YnabImportSummary {
  return {
    groups_created: 0,
    groups_updated: 0,
    categories_created: 0,
    categories_updated: 0,
    accounts_created: 0,
    accounts_existing: 0,
    matched: 0,
    ambiguous: 0,
    unmatched: 0,
    splits: 0,
    sample: { matched: [], ambiguous: [], unmatched: [] },
  };
}

export async function importYnab(db: D1Database, actor: string, input: ImportPayload): Promise<Op> {
  const invalid = validateImport(input);
  if (invalid) return { ok: false, error: invalid };
  const stamp = nowIso();
  const summary = emptySummary();
  const statements: D1PreparedStatement[] = [];
  const groups = await all<{ id: string; name: string; ynab_id: string | null }>(db, "SELECT id, name, ynab_id FROM category_groups");
  const categories = await all<{ id: string; group_id: string; name: string; ynab_id: string | null }>(
    db,
    "SELECT id, group_id, name, ynab_id FROM categories",
  );
  const accounts = await all<{ id: string; name: string; label: string; ynab_id: string | null }>(
    db,
    "SELECT id, name, label, ynab_id FROM accounts",
  );
  const categoryIdByYnab = new Map<string, string>();
  const categoryNameById = new Map<string, string>();
  let groupOrder = groups.length;
  for (const group of input.groups) {
    const byId = group.ynab_id ? groups.find((row) => row.ynab_id === group.ynab_id) : undefined;
    const byName = groups.find((row) => row.name === group.name.trim() && !row.ynab_id);
    const existing = byId ?? byName;
    const groupId = existing?.id ?? nid();
    if (existing) {
      summary.groups_updated += 1;
      existing.ynab_id = group.ynab_id ?? existing.ynab_id;
      const sort = group.sort_order && group.sort_order > 0 ? group.sort_order : groups.findIndex((row) => row.id === existing.id) + 1;
      if (!input.dry_run) {
        statements.push(
          stmt(
            db,
            "UPDATE category_groups SET name = ?, sort_order = ?, hidden = ?, ynab_id = ? WHERE id = ?",
            group.name.trim(),
            sort,
            group.hidden ? 1 : 0,
            group.ynab_id ?? existing.ynab_id,
            groupId,
          ),
        );
      }
    } else {
      summary.groups_created += 1;
      groups.push({ id: groupId, name: group.name.trim(), ynab_id: group.ynab_id ?? null });
      if (!input.dry_run) {
        statements.push(
          stmt(
            db,
            "INSERT INTO category_groups (id, name, sort_order, hidden, ynab_id) VALUES (?, ?, ?, ?, ?)",
            groupId,
            group.name.trim(),
            group.sort_order || ++groupOrder,
            group.hidden ? 1 : 0,
            group.ynab_id ?? null,
          ),
        );
      }
    }
    for (const category of group.categories) {
      const catById = category.ynab_id ? categories.find((row) => row.ynab_id === category.ynab_id) : undefined;
      const catByName = categories.find((row) => row.group_id === groupId && row.name === category.name.trim() && !row.ynab_id);
      const current = catById ?? catByName;
      const categoryId = current?.id ?? nid();
      if (category.ynab_id) categoryIdByYnab.set(category.ynab_id, categoryId);
      if (current && category.ynab_id) current.ynab_id = category.ynab_id;
      categoryNameById.set(categoryId, category.name.trim());
      if (current) {
        summary.categories_updated += 1;
        if (!input.dry_run) {
          statements.push(
            stmt(
              db,
              "UPDATE categories SET group_id = ?, name = ?, sort_order = ?, hidden = ?, target_note = ?, ynab_id = ? WHERE id = ?",
              groupId,
              category.name.trim(),
              category.sort_order ?? 0,
              category.hidden ? 1 : 0,
              category.target_note ?? "",
              category.ynab_id ?? current.ynab_id,
              categoryId,
            ),
          );
        }
      } else {
        summary.categories_created += 1;
        categories.push({ id: categoryId, group_id: groupId, name: category.name.trim(), ynab_id: category.ynab_id ?? null });
        if (!input.dry_run) {
          statements.push(
            stmt(
              db,
              "INSERT INTO categories (id, group_id, name, sort_order, hidden, target_note, created_at, ynab_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
              categoryId,
              groupId,
              category.name.trim(),
              category.sort_order ?? 0,
              category.hidden ? 1 : 0,
              category.target_note ?? "",
              stamp,
              category.ynab_id ?? null,
            ),
          );
        }
      }
      if (!input.dry_run) {
        statements.push(
          stmt(
            db,
            `INSERT INTO opening_balances (category_id, available_cents, imported_assigned_cents) VALUES (?, ?, ?)
             ON CONFLICT(category_id) DO UPDATE SET available_cents = excluded.available_cents, imported_assigned_cents = excluded.imported_assigned_cents`,
            categoryId,
            category.available_cents,
            category.assigned_cents,
          ),
          assignStmt(db, categoryId, input.month, category.assigned_cents),
        );
      }
    }
  }

  for (const account of input.accounts) {
    const existing = account.ynab_id
      ? accounts.find((row) => row.ynab_id === account.ynab_id)
      : accounts.find((row) => row.name === account.name.trim() || row.label === account.name.trim());
    if (existing) {
      summary.accounts_existing += 1;
      continue;
    }
    summary.accounts_created += 1;
    const accountId = nid();
    accounts.push({ id: accountId, name: account.name.trim(), label: (account.label || account.name).trim().slice(0, 40), ynab_id: account.ynab_id ?? null });
    if (input.dry_run) continue;
    statements.push(
      stmt(
        db,
        `INSERT INTO accounts (id, name, label, owner_name, kind, source, balance_cents, hidden, created_at, ynab_id)
         VALUES (?, ?, ?, ?, ?, 'manual', ?, 0, ?, ?)`,
        accountId,
        account.name.trim(),
        (account.label || account.name).trim().slice(0, 40),
        account.owner_name ?? "",
        account.kind,
        account.balance_cents,
        stamp,
        account.ynab_id ?? null,
      ),
      stmt(
        db,
        `INSERT INTO transactions (id, account_id, posted_on, amount_cents, payee, memo, category_id, status, source, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'Opening balance', '', NULL, 'posted', 'opening', ?, ?)`,
        nid(),
        accountId,
        input.cutover_on,
        account.balance_cents,
        stamp,
        stamp,
      ),
    );
  }

  const incoming = input.transactions ?? [];
  if (incoming.length) {
    const accountIds = [...new Set(incoming.map((tx) => tx.penny_account_id))];
    const placeholders = accountIds.map(() => "?").join(", ");
    const pennyRows = await all<{ id: string; account_id: string; posted_on: string; amount_cents: number; payee: string; memo: string }>(
      db,
      `SELECT id, account_id, posted_on, amount_cents, payee, memo FROM transactions
       WHERE category_id IS NULL AND status IN ('pending', 'posted') AND source IN ('bank', 'manual')
         AND account_id IN (${placeholders})`,
      ...accountIds,
    );
    const plan = matchTransactions(
      incoming.map((tx): MatchYnab => ({
        id: tx.ynab_id,
        accountId: tx.penny_account_id,
        amountCents: tx.amount_cents,
        date: tx.date,
        payee: tx.payee ?? "",
        memo: tx.memo ?? "",
        categoryYnabId: tx.category_ynab_id ?? null,
        split: tx.split === true,
      })),
      pennyRows.map((row): MatchPenny => ({
        id: row.id,
        accountId: row.account_id,
        amountCents: row.amount_cents,
        date: row.posted_on,
        payee: row.payee,
        memo: row.memo,
      })),
    );
    const byYnab = new Map(incoming.map((tx) => [tx.ynab_id, tx]));
    for (const match of plan.matched) {
      const categoryId = categoryIdByYnab.get(match.categoryYnabId);
      const tx = byYnab.get(match.ynabId);
      if (!categoryId || !tx) {
        summary.unmatched += 1;
        if (summary.sample.unmatched.length < SAMPLE && tx) {
          summary.sample.unmatched.push({ date: tx.date, payee: tx.payee ?? "", amount_cents: tx.amount_cents, reason: "unknown_category" });
        }
        continue;
      }
      summary.matched += 1;
      if (summary.sample.matched.length < SAMPLE) {
        summary.sample.matched.push({
          penny_id: match.pennyId,
          date: tx.date,
          payee: tx.payee ?? "",
          amount_cents: tx.amount_cents,
          category: categoryNameById.get(categoryId) ?? "",
        });
      }
      if (!input.dry_run) {
        statements.push(
          stmt(
            db,
            "UPDATE transactions SET category_id = ?, updated_at = ? WHERE id = ? AND category_id IS NULL",
            categoryId,
            stamp,
            match.pennyId,
          ),
        );
      }
    }
    summary.ambiguous = plan.ambiguous.length;
    for (const item of plan.ambiguous) {
      if (summary.sample.ambiguous.length >= SAMPLE) break;
      const tx = byYnab.get(item.ynabId);
      if (!tx) continue;
      summary.sample.ambiguous.push({ date: tx.date, payee: tx.payee ?? "", amount_cents: tx.amount_cents, penny_ids: item.pennyIds });
    }
    for (const item of plan.unmatched) {
      summary.unmatched += item.reason === "split" ? 0 : 1;
      if (item.reason === "split") summary.splits += 1;
      if (summary.sample.unmatched.length >= SAMPLE) continue;
      const tx = byYnab.get(item.ynabId);
      if (!tx) continue;
      summary.sample.unmatched.push({ date: tx.date, payee: tx.payee ?? "", amount_cents: tx.amount_cents, reason: item.reason });
    }
  }

  if (!input.dry_run) {
    statements.push(
      stmt(db, "UPDATE app_meta SET cutover_on = ?, cutover_month = ? WHERE id = 1", input.cutover_on, input.month),
      auditStmt(db, actor, "import", "budget", input.month, null, {
        accounts: summary.accounts_created,
        groups: summary.groups_created + summary.groups_updated,
        matched: summary.matched,
        dry_run: false,
      }),
    );
    await runBatch(db, statements);
  }
  return { ok: true, summary };
}

export async function importAssignments(
  db: D1Database,
  actor: string,
  input: { month: string; assignments: { group_name: string; category_name: string; assigned_cents: number }[] },
  today: string,
): Promise<Op> {
  if (!isRecord(input) || !Array.isArray(input.assignments)) return { ok: false, error: "bad_import" };
  if (typeof input.month !== "string" || !monthOk(input.month) || !isEditableMonth(input.month, today.slice(0, 7))) {
    return { ok: false, error: "month_locked" };
  }
  for (const assignment of input.assignments) {
    if (!isRecord(assignment)) return { ok: false, error: "bad_import" };
    if (!requireCents(assignment.assigned_cents)) return { ok: false, error: "bad_amount" };
  }
  const categories = await all<{ id: string; name: string; group_name: string }>(
    db,
    `SELECT c.id, c.name, g.name AS group_name FROM categories c JOIN category_groups g ON g.id = c.group_id`,
  );
  const statements: D1PreparedStatement[] = [];
  for (const assignment of input.assignments) {
    const match = categories.find((cat) => cat.name === assignment.category_name && cat.group_name === assignment.group_name);
    if (!match) return { ok: false, error: "not_found" };
    statements.push(
      assignStmt(db, match.id, input.month, assignment.assigned_cents),
      auditStmt(db, actor, "assign", "category", match.id, null, { month: input.month, assignedCents: assignment.assigned_cents }),
    );
  }
  statements.push(auditStmt(db, actor, "import_assignments", "budget", input.month, null, { count: input.assignments.length }));
  await runBatch(db, statements);
  return { ok: true };
}

export async function settingsSnapshot(db: D1Database): Promise<{ syncEnabled: boolean; cushionCents: number }> {
  const settings = await loadSettings(db);
  return { syncEnabled: settings.syncEnabled, cushionCents: settings.cushionCents };
}
