import { all, exec, first, nid, nowIso } from "./db";
import { isEditableMonth } from "./domain/money";
import { computeBudget } from "./read";
import { loadSettings } from "./settings";

export type Op = { ok: true } | { ok: false; error: string };

async function audit(
  db: D1Database,
  actor: string,
  action: string,
  entity: string,
  entityId: string | null,
  before: unknown,
  after: unknown,
): Promise<void> {
  await exec(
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

function monthOk(month: string): boolean {
  return /^\d{4}-\d{2}$/.test(month);
}

function dateOk(date: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(date);
}

export async function setAssignment(
  db: D1Database,
  actor: string,
  categoryId: string,
  month: string,
  assignedCents: number,
  today: string,
): Promise<Op> {
  if (!monthOk(month) || !isEditableMonth(month, today.slice(0, 7))) return { ok: false, error: "month_locked" };
  const category = await first<{ id: string }>(db, "SELECT id FROM categories WHERE id = ?", categoryId);
  if (!category) return { ok: false, error: "not_found" };
  const before = await first<{ assigned_cents: number }>(
    db,
    "SELECT assigned_cents FROM monthly_assignments WHERE category_id = ? AND month = ?",
    categoryId,
    month,
  );
  await exec(
    db,
    `INSERT INTO monthly_assignments (category_id, month, assigned_cents) VALUES (?, ?, ?)
     ON CONFLICT(category_id, month) DO UPDATE SET assigned_cents = excluded.assigned_cents`,
    categoryId,
    month,
    assignedCents,
  );
  await audit(db, actor, "assign", "category", categoryId, before, { month, assignedCents });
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
  if (amountCents <= 0) return { ok: false, error: "bad_amount" };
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
  await setAssignment(db, actor, fromId, month, fromAssigned, today);
  await setAssignment(db, actor, toId, month, toAssigned, today);
  await audit(db, actor, "move", "category", fromId, { toId, month }, { amountCents });
  return { ok: true };
}

export async function createGroup(db: D1Database, actor: string, name: string): Promise<Op> {
  const trimmed = name.trim();
  if (!trimmed) return { ok: false, error: "bad_name" };
  const row = await first<{ n: number }>(db, "SELECT COALESCE(MAX(sort_order), 0) AS n FROM category_groups");
  const id = nid();
  await exec(db, "INSERT INTO category_groups (id, name, sort_order, hidden) VALUES (?, ?, ?, 0)", id, trimmed, (row?.n ?? 0) + 1);
  await audit(db, actor, "create", "category_group", id, null, { name: trimmed });
  return { ok: true };
}

export async function createCategory(db: D1Database, actor: string, groupId: string, name: string): Promise<Op> {
  const trimmed = name.trim();
  if (!trimmed) return { ok: false, error: "bad_name" };
  const group = await first<{ id: string }>(db, "SELECT id FROM category_groups WHERE id = ?", groupId);
  if (!group) return { ok: false, error: "not_found" };
  const row = await first<{ n: number }>(db, "SELECT COALESCE(MAX(sort_order), 0) AS n FROM categories WHERE group_id = ?", groupId);
  const id = nid();
  await exec(
    db,
    "INSERT INTO categories (id, group_id, name, sort_order, hidden, target_note, created_at) VALUES (?, ?, ?, ?, 0, '', ?)",
    id,
    groupId,
    trimmed,
    (row?.n ?? 0) + 1,
    nowIso(),
  );
  await audit(db, actor, "create", "category", id, null, { name: trimmed, groupId });
  return { ok: true };
}

export async function createAccount(
  db: D1Database,
  actor: string,
  input: { name: string; label: string; ownerName: string; kind: "on_budget" | "tracking" },
): Promise<Op> {
  if (!input.name.trim() || !input.label.trim()) return { ok: false, error: "bad_name" };
  const id = nid();
  await exec(
    db,
    `INSERT INTO accounts (id, name, label, owner_name, kind, source, balance_cents, hidden, created_at)
     VALUES (?, ?, ?, ?, ?, 'manual', 0, 0, ?)`,
    id,
    input.name.trim(),
    input.label.trim(),
    input.ownerName.trim(),
    input.kind,
    nowIso(),
  );
  await audit(db, actor, "create", "account", id, null, { name: input.name.trim(), kind: input.kind });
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
  await exec(
    db,
    `UPDATE accounts SET name = ?, label = ?, owner_name = ?, kind = ?, simplefin_id = ?, source = ?, hidden = ? WHERE id = ?`,
    input.name.trim(),
    input.label.trim(),
    input.ownerName.trim(),
    input.kind,
    simplefinId || null,
    source,
    input.hidden ? 1 : 0,
    id,
  );
  await audit(db, actor, "update", "account", id, null, { kind: input.kind, source });
  return { ok: true };
}

export async function adjustBalance(db: D1Database, actor: string, accountId: string, nextCents: number, today: string): Promise<Op> {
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
  const id = nid();
  const stamp = nowIso();
  await exec(
    db,
    `INSERT INTO transactions (id, account_id, posted_on, amount_cents, payee, memo, category_id, status, source, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'Balance adjustment', '', NULL, 'posted', 'adjustment', ?, ?)`,
    id,
    accountId,
    today,
    delta,
    stamp,
    stamp,
  );
  await exec(db, "UPDATE accounts SET balance_cents = ? WHERE id = ?", nextCents, accountId);
  await audit(db, actor, "adjust_balance", "account", accountId, { previous: row?.cents ?? 0 }, { nextCents });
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
  await exec(db, "UPDATE accounts SET simplefin_id = NULL WHERE id = ?", feedAccountId);
  await exec(
    db,
    `UPDATE accounts SET simplefin_id = ?, source = 'simplefin', available_cents = ?, balance_cents = ?, balance_at = ? WHERE id = ?`,
    feed.simplefin_id,
    feed.available_cents,
    feed.balance_cents,
    feed.balance_at,
    targetId,
  );
  await exec(
    db,
    `UPDATE transactions SET account_id = ? WHERE account_id = ? AND simplefin_id IS NOT NULL
     AND simplefin_id NOT IN (SELECT simplefin_id FROM transactions WHERE account_id = ? AND simplefin_id IS NOT NULL)`,
    targetId,
    feedAccountId,
    targetId,
  );
  await exec(db, "UPDATE accounts SET hidden = 1, source = 'manual' WHERE id = ?", feedAccountId);
  await audit(db, actor, "link", "account", targetId, { feedAccountId }, { simplefin: true });
  return { ok: true };
}

export async function createTransaction(
  db: D1Database,
  actor: string,
  input: { accountId: string; date: string; amountCents: number; payee: string; memo: string; categoryId: string | null },
): Promise<Op> {
  if (!dateOk(input.date) || input.amountCents === 0) return { ok: false, error: "bad_amount" };
  const account = await first<{ source: string }>(db, "SELECT source FROM accounts WHERE id = ?", input.accountId);
  if (!account) return { ok: false, error: "not_found" };
  if (input.categoryId) {
    const category = await first<{ id: string }>(db, "SELECT id FROM categories WHERE id = ?", input.categoryId);
    if (!category) return { ok: false, error: "not_found" };
  }
  const id = nid();
  const stamp = nowIso();
  const status = account.source === "manual" ? "posted" : "pending";
  await exec(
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
  );
  await audit(db, actor, "create", "transaction", id, null, { status, accountId: input.accountId });
  return { ok: true };
}

export async function categorize(db: D1Database, actor: string, id: string, categoryId: string | null): Promise<Op> {
  const tx = await first<{ id: string; category_id: string | null }>(db, "SELECT id, category_id FROM transactions WHERE id = ?", id);
  if (!tx) return { ok: false, error: "not_found" };
  if (categoryId) {
    const category = await first(db, "SELECT id FROM categories WHERE id = ?", categoryId);
    if (!category) return { ok: false, error: "not_found" };
  }
  await exec(db, "UPDATE transactions SET category_id = ?, updated_at = ? WHERE id = ?", categoryId, nowIso(), id);
  await audit(db, actor, "categorize", "transaction", id, { categoryId: tx.category_id }, { categoryId });
  return { ok: true };
}

export async function deleteManual(db: D1Database, actor: string, id: string): Promise<Op> {
  const tx = await first<{ source: string; status: string }>(db, "SELECT source, status FROM transactions WHERE id = ?", id);
  if (!tx || tx.source !== "manual" || tx.status !== "pending") return { ok: false, error: "not_found" };
  await exec(db, "DELETE FROM transfers WHERE outflow_id = ? OR inflow_id = ?", id, id);
  await exec(db, "DELETE FROM transactions WHERE id = ?", id);
  await audit(db, actor, "delete", "transaction", id, null, null);
  return { ok: true };
}

export async function createTransfer(
  db: D1Database,
  actor: string,
  input: { fromId: string; toId: string; amountCents: number; date: string; payee: string; categoryId: string | null },
): Promise<Op> {
  if (input.fromId === input.toId || input.amountCents <= 0 || !dateOk(input.date)) return { ok: false, error: "bad_amount" };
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
  await exec(
    db,
    `INSERT INTO transactions (id, account_id, posted_on, amount_cents, payee, memo, category_id, status, source, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, '', ?, ?, 'manual', ?, ?)`,
    outId,
    input.fromId,
    input.date,
    -input.amountCents,
    input.payee.trim() || "Transfer",
    categoryOnOut,
    outStatus,
    stamp,
    stamp,
  );
  await exec(
    db,
    `INSERT INTO transactions (id, account_id, posted_on, amount_cents, payee, memo, category_id, status, source, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, '', ?, ?, 'manual', ?, ?)`,
    inId,
    input.toId,
    input.date,
    input.amountCents,
    input.payee.trim() || "Transfer",
    categoryOnIn,
    inStatus,
    stamp,
    stamp,
  );
  await exec(db, "INSERT INTO transfers (id, outflow_id, inflow_id, created_at) VALUES (?, ?, ?, ?)", nid(), outId, inId, stamp);
  await audit(db, actor, "transfer", "transfer", outId, null, { inflow: inId });
  return { ok: true };
}

export async function linkTransfer(db: D1Database, actor: string, outflowId: string, inflowId: string): Promise<Op> {
  const out = await first<{ amount_cents: number }>(db, "SELECT amount_cents FROM transactions WHERE id = ?", outflowId);
  const inn = await first<{ amount_cents: number }>(db, "SELECT amount_cents FROM transactions WHERE id = ?", inflowId);
  if (!out || !inn || out.amount_cents !== -inn.amount_cents) return { ok: false, error: "not_found" };
  await exec(db, "UPDATE transactions SET category_id = NULL, updated_at = ? WHERE id IN (?, ?)", nowIso(), outflowId, inflowId);
  await exec(db, "INSERT INTO transfers (id, outflow_id, inflow_id, created_at) VALUES (?, ?, ?, ?)", nid(), outflowId, inflowId, nowIso());
  await audit(db, actor, "link_transfer", "transfer", outflowId, null, { inflowId });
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

export async function createBill(db: D1Database, actor: string, input: BillInput): Promise<Op> {
  if (!input.name.trim() || input.amountCents < 0) return { ok: false, error: "bad_amount" };
  const id = nid();
  await writeBill(db, id, input, true);
  await audit(db, actor, "create", "bill", id, null, { name: input.name.trim() });
  return { ok: true };
}

export async function updateBill(db: D1Database, actor: string, id: string, input: BillInput): Promise<Op> {
  const current = await first(db, "SELECT id FROM bills WHERE id = ?", id);
  if (!current) return { ok: false, error: "not_found" };
  await writeBill(db, id, input, false);
  await audit(db, actor, "update", "bill", id, null, { name: input.name.trim() });
  return { ok: true };
}

async function writeBill(db: D1Database, id: string, input: BillInput, insert: boolean): Promise<void> {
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
    await exec(
      db,
      `INSERT INTO bills (
        id, name, amount_cents, amount_rule, schedule_kind, schedule_day, schedule_month, schedule_date,
        direction, account_id, autopay, payee_pattern, category_id, date_certainty, flex_days, active, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      ...binds,
      nowIso(),
    );
    return;
  }
  await exec(
    db,
    `UPDATE bills SET name = ?, amount_cents = ?, amount_rule = ?, schedule_kind = ?, schedule_day = ?, schedule_month = ?,
      schedule_date = ?, direction = ?, account_id = ?, autopay = ?, payee_pattern = ?, category_id = ?, date_certainty = ?,
      flex_days = ?, active = ? WHERE id = ?`,
    ...binds,
    id,
  );
}

export async function skipOccurrence(db: D1Database, actor: string, id: string): Promise<Op> {
  const changes = await exec(db, "UPDATE bill_occurrences SET status = 'skipped' WHERE id = ? AND status IN ('expected', 'late')", id);
  if (!changes) return { ok: false, error: "not_found" };
  await audit(db, actor, "skip", "bill_occurrence", id, null, { status: "skipped" });
  return { ok: true };
}

export async function matchStaged(db: D1Database, actor: string, manualId: string, simplefinId: string): Promise<Op> {
  const staged = await first<{ account_id: string; posted_on: string; amount_cents: number }>(
    db,
    "SELECT account_id, posted_on, amount_cents FROM staged_bank WHERE simplefin_id = ?",
    simplefinId,
  );
  const manual = await first<{ account_id: string; amount_cents: number; source: string; status: string }>(
    db,
    "SELECT account_id, amount_cents, source, status FROM transactions WHERE id = ?",
    manualId,
  );
  if (!staged || !manual || manual.source !== "manual" || manual.status !== "pending") return { ok: false, error: "not_found" };
  if (staged.account_id !== manual.account_id || staged.amount_cents !== manual.amount_cents) return { ok: false, error: "not_found" };
  await exec(
    db,
    "UPDATE transactions SET status = 'posted', posted_on = ?, simplefin_id = ?, updated_at = ? WHERE id = ?",
    staged.posted_on,
    simplefinId,
    nowIso(),
    manualId,
  );
  await exec(db, "DELETE FROM staged_bank WHERE simplefin_id = ?", simplefinId);
  await audit(db, actor, "match", "transaction", manualId, null, { simplefinId });
  return { ok: true };
}

export async function keepBoth(db: D1Database, actor: string, manualId: string, simplefinId: string): Promise<Op> {
  const staged = await first<{ account_id: string; posted_on: string; amount_cents: number; payee: string }>(
    db,
    "SELECT account_id, posted_on, amount_cents, payee FROM staged_bank WHERE simplefin_id = ?",
    simplefinId,
  );
  if (!staged) return { ok: false, error: "not_found" };
  const stamp = nowIso();
  await exec(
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
  );
  await exec(
    db,
    "INSERT INTO match_decisions (manual_id, simplefin_id, decision, created_at) VALUES (?, ?, 'keep_both', ?)",
    manualId,
    simplefinId,
    stamp,
  );
  await exec(db, "DELETE FROM staged_bank WHERE simplefin_id = ?", simplefinId);
  await audit(db, actor, "keep_both", "transaction", manualId, null, { simplefinId });
  return { ok: true };
}

export async function dismissReview(db: D1Database, actor: string, kind: string, targetId: string): Promise<Op> {
  await exec(
    db,
    "INSERT INTO review_dismissals (target_id, kind, created_at) VALUES (?, ?, ?) ON CONFLICT(target_id, kind) DO NOTHING",
    targetId,
    kind,
    nowIso(),
  );
  await audit(db, actor, "dismiss", "review", targetId, null, { kind });
  return { ok: true };
}

export async function resolveAlert(db: D1Database, actor: string, id: string): Promise<Op> {
  const changes = await exec(db, "UPDATE alerts SET resolved_at = ? WHERE id = ? AND resolved_at IS NULL", nowIso(), id);
  if (!changes) return { ok: false, error: "not_found" };
  await audit(db, actor, "resolve", "alert", id, null, null);
  return { ok: true };
}

export async function saveSubscription(
  db: D1Database,
  actor: string,
  input: { endpoint: string; p256dh: string; auth: string; deviceLabel: string },
): Promise<Op> {
  if (!input.endpoint.startsWith("https://") || !input.p256dh || !input.auth) return { ok: false, error: "bad_subscription" };
  await exec(
    db,
    `INSERT INTO push_subscriptions (id, endpoint, p256dh, auth, device_label, created_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, device_label = excluded.device_label`,
    nid(),
    input.endpoint,
    input.p256dh,
    input.auth,
    input.deviceLabel.slice(0, 80),
    nowIso(),
  );
  await audit(db, actor, "subscribe", "push", null, null, { device: input.deviceLabel.slice(0, 80) });
  return { ok: true };
}

export async function deleteSubscription(db: D1Database, actor: string, id: string): Promise<Op> {
  const changes = await exec(db, "DELETE FROM push_subscriptions WHERE id = ?", id);
  if (!changes) return { ok: false, error: "not_found" };
  await audit(db, actor, "unsubscribe", "push", id, null, null);
  return { ok: true };
}

export interface ImportAccount {
  name: string;
  label?: string;
  owner_name?: string;
  kind: "on_budget" | "tracking";
  balance_cents: number;
}
export interface ImportGroup {
  name: string;
  sort_order: number;
  hidden: boolean;
  categories: {
    name: string;
    sort_order: number;
    hidden: boolean;
    target_note?: string;
    available_cents: number;
    assigned_cents: number;
  }[];
}

export async function importYnab(
  db: D1Database,
  actor: string,
  input: { cutover_on: string; month: string; accounts: ImportAccount[]; groups: ImportGroup[] },
): Promise<Op> {
  if (!dateOk(input.cutover_on) || !monthOk(input.month)) return { ok: false, error: "bad_date" };
  const existing = await first<{ n: number }>(db, "SELECT COUNT(*) AS n FROM categories");
  if ((existing?.n ?? 0) > 0) return { ok: false, error: "already_imported" };
  const stamp = nowIso();
  let groupOrder = 0;
  for (const group of input.groups) {
    const groupId = nid();
    await exec(
      db,
      "INSERT INTO category_groups (id, name, sort_order, hidden) VALUES (?, ?, ?, ?)",
      groupId,
      group.name,
      group.sort_order || ++groupOrder,
      group.hidden ? 1 : 0,
    );
    for (const category of group.categories) {
      const categoryId = nid();
      await exec(
        db,
        "INSERT INTO categories (id, group_id, name, sort_order, hidden, target_note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        categoryId,
        groupId,
        category.name,
        category.sort_order,
        category.hidden ? 1 : 0,
        category.target_note ?? "",
        stamp,
      );
      await exec(
        db,
        "INSERT INTO opening_balances (category_id, available_cents, imported_assigned_cents) VALUES (?, ?, ?)",
        categoryId,
        category.available_cents,
        category.assigned_cents,
      );
      await exec(
        db,
        "INSERT INTO monthly_assignments (category_id, month, assigned_cents) VALUES (?, ?, ?)",
        categoryId,
        input.month,
        category.assigned_cents,
      );
    }
  }
  for (const account of input.accounts) {
    const accountId = nid();
    await exec(
      db,
      `INSERT INTO accounts (id, name, label, owner_name, kind, source, balance_cents, hidden, created_at)
       VALUES (?, ?, ?, ?, ?, 'manual', ?, 0, ?)`,
      accountId,
      account.name,
      (account.label || account.name).slice(0, 40),
      account.owner_name ?? "",
      account.kind,
      account.balance_cents,
      stamp,
    );
    await exec(
      db,
      `INSERT INTO transactions (id, account_id, posted_on, amount_cents, payee, memo, category_id, status, source, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'Opening balance', '', NULL, 'posted', 'opening', ?, ?)`,
      nid(),
      accountId,
      input.cutover_on,
      account.balance_cents,
      stamp,
      stamp,
    );
  }
  await exec(db, "UPDATE app_meta SET cutover_on = ?, cutover_month = ? WHERE id = 1", input.cutover_on, input.month);
  await audit(db, actor, "import", "budget", input.month, null, {
    accounts: input.accounts.length,
    groups: input.groups.length,
  });
  return { ok: true };
}

export async function importAssignments(
  db: D1Database,
  actor: string,
  input: { month: string; assignments: { group_name: string; category_name: string; assigned_cents: number }[] },
  today: string,
): Promise<Op> {
  if (!monthOk(input.month) || !isEditableMonth(input.month, today.slice(0, 7))) return { ok: false, error: "month_locked" };
  const categories = await all<{ id: string; name: string; group_name: string }>(
    db,
    `SELECT c.id, c.name, g.name AS group_name FROM categories c JOIN category_groups g ON g.id = c.group_id`,
  );
  for (const assignment of input.assignments) {
    const match = categories.find((cat) => cat.name === assignment.category_name && cat.group_name === assignment.group_name);
    if (!match) return { ok: false, error: "not_found" };
    const result = await setAssignment(db, actor, match.id, input.month, assignment.assigned_cents, today);
    if (!result.ok) return result;
  }
  await audit(db, actor, "import_assignments", "budget", input.month, null, { count: input.assignments.length });
  return { ok: true };
}

export async function settingsSnapshot(db: D1Database): Promise<{ syncEnabled: boolean; cushionCents: number }> {
  const settings = await loadSettings(db);
  return { syncEnabled: settings.syncEnabled, cushionCents: settings.cushionCents };
}
