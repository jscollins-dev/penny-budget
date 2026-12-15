import { addDays, daysBetween, zonedParts } from "./domain/dates";
import { categoryAvailable, coverSuggestions, isEditableMonth, readyToAssign, type CategoryMath } from "./domain/money";
import { planTransfers, staleManualIds, uncoveredManualCents, workingBalanceCents, type LedgerTx } from "./domain/sync";
import {
  MAX_FLEX_DAYS,
  lastDueDate,
  matchBillPayments,
  payWindowDays,
  plannedDate,
  projectBalance,
  shortfallCents,
  windowLowest,
  type AmountRule,
  type Certainty,
  type ForecastEvent,
  type PaymentMatch,
} from "./domain/forecast";
import { shortfallKind } from "./domain/alerts";
import { formatMoney } from "./domain/cents";
import { all, first } from "./db";
import { loadSettings, type Settings } from "./settings";

export interface AccountRow {
  id: string;
  name: string;
  label: string;
  owner_name: string;
  kind: "on_budget" | "tracking";
  source: "simplefin" | "manual";
  simplefin_id: string | null;
  balance_cents: number;
  available_cents: number | null;
  balance_at: string | null;
  last_sync_at: string | null;
  hidden: number;
  needs_review: number;
}

interface TxRow {
  id: string;
  account_id: string;
  posted_on: string;
  amount_cents: number;
  payee: string;
  memo: string;
  category_id: string | null;
  status: LedgerTx["status"];
  source: LedgerTx["source"];
  simplefin_id: string | null;
}

export interface BalanceInfo {
  accounts: AccountRow[];
  balance: Map<string, number>;
  pending: Map<string, number>;
  asOf: string | null;
}

export async function balances(db: D1Database, settings: Settings): Promise<BalanceInfo> {
  const accounts = await all<AccountRow>(db, "SELECT * FROM accounts ORDER BY created_at");
  const ledgers = await all<{ account_id: string; cents: number }>(
    db,
    "SELECT account_id, SUM(amount_cents) AS cents FROM transactions WHERE status IN ('pending', 'posted') GROUP BY account_id",
  );
  const manuals = await all<{ id: string; account_id: string; posted_on: string; amount_cents: number }>(
    db,
    // A pending manual entry that carries a bank id is already in the bank's balance.
    "SELECT id, account_id, posted_on, amount_cents FROM transactions WHERE source = 'manual' AND status = 'pending' AND simplefin_id IS NULL",
  );
  const bankLike = await all<{ account_id: string; posted_on: string; amount_cents: number }>(
    db,
    `SELECT account_id, posted_on, amount_cents FROM transactions WHERE source = 'bank' AND status IN ('pending', 'posted')
     UNION ALL SELECT account_id, posted_on, amount_cents FROM staged_bank`,
  );
  const kept = await all<{ manual_id: string }>(db, "SELECT manual_id FROM match_decisions");
  const pendingRows = await all<{ account_id: string; n: number }>(
    db,
    "SELECT account_id, COUNT(*) AS n FROM transactions WHERE status = 'pending' GROUP BY account_id",
  );
  const ledger = new Map(ledgers.map((row) => [row.account_id, row.cents]));
  const keepBoth = new Set(kept.map((row) => row.manual_id));
  const balance = new Map<string, number>();
  for (const account of accounts) {
    const pendingManuals = manuals.filter((row) => row.account_id === account.id);
    const extra = uncoveredManualCents(
      pendingManuals.map((row) => ({
        id: row.id,
        accountId: row.account_id,
        amountCents: row.amount_cents,
        date: row.posted_on,
      })),
      bankLike
        .filter((row) => row.account_id === account.id)
        .map((row) => ({ accountId: row.account_id, amountCents: row.amount_cents, date: row.posted_on })),
      settings.matchWindowDays,
      keepBoth,
    );
    balance.set(
      account.id,
      workingBalanceCents({
        source: account.source,
        availableCents: account.available_cents,
        balanceCents: account.balance_cents,
        ledgerCents: ledger.get(account.id) ?? 0,
        pendingManualCents: extra,
      }),
    );
  }
  const stamps = accounts
    .filter((account) => account.kind === "on_budget" && account.source === "simplefin" && account.balance_at)
    .map((account) => account.balance_at as string)
    .sort();
  return {
    accounts,
    balance,
    pending: new Map(pendingRows.map((row) => [row.account_id, row.n])),
    asOf: stamps[0] ?? null,
  };
}

export interface CategoryView {
  id: string;
  groupId: string;
  group: string;
  name: string;
  hidden: boolean;
  targetNote: string;
  assignedCents: number;
  activityCents: number;
  availableCents: number;
}

export interface BudgetModel {
  month: string;
  todayMonth: string;
  editable: boolean;
  /**
   * On-budget cash today minus every category's available in `month`. It is only meaningful for
   * this month and next, the months you can still budget, so for any other month it is null.
   */
  readyToAssignCents: number | null;
  asOf: string | null;
  groups: {
    id: string;
    name: string;
    categories: (CategoryView & { suggestions: { id: string; name: string }[] })[];
  }[];
  onBudgetCents: number;
}

export async function computeBudget(db: D1Database, month: string, today: string): Promise<BudgetModel> {
  const settings = await loadSettings(db);
  const meta = await first<{ cutover_on: string | null; cutover_month: string | null }>(
    db,
    "SELECT cutover_on, cutover_month FROM app_meta WHERE id = 1",
  );
  const info = await balances(db, settings);
  const categories = await all<{
    id: string;
    group_id: string;
    name: string;
    sort_order: number;
    hidden: number;
    target_note: string;
    group_name: string;
    group_sort: number;
    group_hidden: number;
    opening_cents: number | null;
    imported_assigned_cents: number | null;
  }>(
    db,
    `SELECT c.id, c.group_id, c.name, c.sort_order, c.hidden, c.target_note,
            g.name AS group_name, g.sort_order AS group_sort, g.hidden AS group_hidden,
            o.available_cents AS opening_cents, o.imported_assigned_cents
     FROM categories c
     JOIN category_groups g ON g.id = c.group_id
     LEFT JOIN opening_balances o ON o.category_id = c.id
     ORDER BY g.sort_order, c.sort_order, c.name`,
  );
  const assignmentRows = await all<{ category_id: string; month: string; assigned_cents: number }>(
    db,
    "SELECT category_id, month, assigned_cents FROM monthly_assignments",
  );
  const activityRows = await all<{ category_id: string; month: string; cents: number }>(
    db,
    `SELECT t.category_id, substr(t.posted_on, 1, 7) AS month, SUM(t.amount_cents) AS cents
     FROM transactions t
     JOIN accounts a ON a.id = t.account_id
     WHERE t.category_id IS NOT NULL AND t.status IN ('pending', 'posted') AND t.posted_on >= ?
       AND a.kind = 'on_budget'
     GROUP BY t.category_id, substr(t.posted_on, 1, 7)`,
    meta?.cutover_on ?? "0000-01-01",
  );
  const views: CategoryView[] = categories.map((row) => {
    const math: CategoryMath = {
      openingCents: row.opening_cents ?? 0,
      importedAssignedCents: row.imported_assigned_cents ?? 0,
      openingMonth: row.opening_cents === null ? null : meta?.cutover_month ?? null,
      assignments: {},
      activity: {},
    };
    for (const assignment of assignmentRows) {
      if (assignment.category_id === row.id) math.assignments[assignment.month] = assignment.assigned_cents;
    }
    for (const activity of activityRows) {
      if (activity.category_id === row.id) math.activity[activity.month] = activity.cents;
    }
    return {
      id: row.id,
      groupId: row.group_id,
      group: row.group_name,
      name: row.name,
      hidden: row.hidden === 1 || row.group_hidden === 1,
      targetNote: row.target_note,
      assignedCents: math.assignments[month] ?? 0,
      activityCents: math.activity[month] ?? 0,
      availableCents: categoryAvailable(math, month),
    };
  });
  let onBudget = 0;
  for (const account of info.accounts) {
    if (account.kind === "on_budget") onBudget += info.balance.get(account.id) ?? 0;
  }
  const suggestions = views.map((cat) => ({ id: cat.id, name: cat.name, availableCents: cat.availableCents }));
  const groups: BudgetModel["groups"] = [];
  for (const cat of views) {
    if (cat.hidden && cat.availableCents === 0 && cat.assignedCents === 0 && cat.activityCents === 0) continue;
    let group = groups.find((item) => item.id === cat.groupId);
    if (!group) {
      group = { id: cat.groupId, name: cat.group, categories: [] };
      groups.push(group);
    }
    group.categories.push({
      ...cat,
      suggestions: coverSuggestions(suggestions, cat.id).map((item) => ({ id: item.id, name: item.name })),
    });
  }
  const editable = isEditableMonth(month, today.slice(0, 7));
  return {
    month,
    todayMonth: today.slice(0, 7),
    editable,
    // Today's balances against another month's categories add up to nothing real.
    readyToAssignCents: editable ? readyToAssign(onBudget, views.map((cat) => cat.availableCents)) : null,
    asOf: info.asOf,
    groups,
    onBudgetCents: onBudget,
  };
}

export interface ReviewItem {
  kind: "new_account" | "uncategorized" | "match" | "stale" | "transfer" | "dropped" | "sync" | "bill_payment" | "migration";
  title: string;
  detail: string;
  amountCents: number | null;
  targetId?: string | null;
  forms: { action: string; label: string; fields: Record<string, string> }[];
}

export async function reviewItems(db: D1Database, today: string): Promise<ReviewItem[]> {
  const settings = await loadSettings(db);
  const accounts = await all<AccountRow>(db, "SELECT * FROM accounts");
  const label = new Map(accounts.map((account) => [account.id, account.label]));
  const txs = await all<TxRow>(
    db,
    "SELECT id, account_id, posted_on, amount_cents, payee, memo, category_id, status, source, simplefin_id FROM transactions",
  );
  const staged = await all<{ account_id: string; simplefin_id: string; posted_on: string; amount_cents: number; payee: string }>(
    db,
    "SELECT account_id, simplefin_id, posted_on, amount_cents, payee FROM staged_bank",
  );
  const decisions = await all<{ manual_id: string; simplefin_id: string }>(
    db,
    "SELECT manual_id, simplefin_id FROM match_decisions",
  );
  const dismissed = await all<{ target_id: string; kind: string }>(db, "SELECT target_id, kind FROM review_dismissals");
  const links = await all<{ outflow_id: string; inflow_id: string }>(db, "SELECT outflow_id, inflow_id FROM transfers");
  const linked = new Set<string>();
  for (const link of links) {
    linked.add(link.outflow_id);
    linked.add(link.inflow_id);
  }
  const dismissedKey = new Set(dismissed.map((row) => `${row.kind}|${row.target_id}`));
  const accountById = new Map(accounts.map((account) => [account.id, account]));
  const items: ReviewItem[] = [];

  for (const account of accounts) {
    if (account.needs_review !== 1) continue;
    items.push({
      kind: "new_account",
      title: "New bank account: put it on budget?",
      detail: `${account.name} · bank balance ${formatMoney(account.balance_cents)} · Penny is tracking it off budget and hidden until you choose. If it is an account you already have, open it from Accounts and link the feed instead.`,
      amountCents: account.balance_cents,
      targetId: account.id,
      forms: [
        { action: "/review/account", label: "Put it on budget", fields: { account_id: account.id, kind: "on_budget" } },
        { action: "/review/account", label: "Keep it as tracking", fields: { account_id: account.id, kind: "tracking" } },
      ],
    });
  }

  for (const tx of txs) {
    if (tx.category_id || linked.has(tx.id)) continue;
    if (tx.source !== "bank" && tx.source !== "manual") continue;
    if (tx.status !== "pending" && tx.status !== "posted") continue;
    if (dismissedKey.has(`uncategorized|${tx.id}`)) continue;
    // Tracking accounts do not use categories. A hidden account is out of the way until it is shown.
    const account = accountById.get(tx.account_id);
    if (!account || account.kind !== "on_budget" || account.hidden === 1) continue;
    const inflow = tx.amount_cents > 0;
    items.push({
      kind: "uncategorized",
      title: inflow ? "Income is in Ready to Assign" : "This outflow has no category",
      detail: `${tx.posted_on} · ${tx.payee || "No payee"} · ${label.get(tx.account_id) ?? "Account"}`,
      amountCents: tx.amount_cents,
      targetId: tx.id,
      forms: inflow
        ? [{ action: "/review/dismiss", label: "Leave in Ready to Assign", fields: { kind: "uncategorized", target_id: tx.id } }]
        : [{ action: "/review/dismiss", label: "Hide for now", fields: { kind: "uncategorized", target_id: tx.id } }],
    });
  }

  for (const row of staged) {
    const manuals = txs.filter(
      (tx) =>
        tx.source === "manual" &&
        tx.status === "pending" &&
        tx.simplefin_id === null &&
        tx.account_id === row.account_id &&
        tx.amount_cents === row.amount_cents &&
        Math.abs(daysBetween(tx.posted_on, row.posted_on)) <= settings.matchWindowDays &&
        !decisions.some((decision) => decision.manual_id === tx.id && decision.simplefin_id === row.simplefin_id),
    );
    if (manuals.length === 0) continue;
    items.push({
      kind: "match",
      title: "A bank line matches more than one entry",
      detail: `${row.posted_on} · ${row.payee} · ${label.get(row.account_id) ?? "Account"}`,
      amountCents: row.amount_cents,
      forms: manuals.flatMap((manual) => [
        {
          action: "/review/match",
          label: `Match ${manual.posted_on} ${manual.payee || "entry"}`,
          fields: { manual_id: manual.id, simplefin_id: row.simplefin_id },
        },
        {
          action: "/review/keep",
          label: `Keep ${manual.posted_on} as its own entry`,
          fields: { manual_id: manual.id, simplefin_id: row.simplefin_id },
        },
      ]),
    });
  }

  const ledger: LedgerTx[] = txs.map((tx) => ({
    id: tx.id,
    accountId: tx.account_id,
    date: tx.posted_on,
    amountCents: tx.amount_cents,
    payee: tx.payee,
    status: tx.status,
    source: tx.source,
    simplefinId: tx.simplefin_id,
    categoryId: tx.category_id,
  }));
  for (const id of staleManualIds(ledger, today, settings.staleManualDays, new Set())) {
    if (dismissedKey.has(`stale|${id}`)) continue;
    const tx = txs.find((row) => row.id === id);
    if (!tx) continue;
    items.push({
      kind: "stale",
      title: "A manual entry has not matched",
      detail: `${tx.posted_on} · ${tx.payee || "No payee"} · ${label.get(tx.account_id) ?? "Account"}`,
      amountCents: tx.amount_cents,
      forms: [{ action: "/review/dismiss", label: "Leave it pending", fields: { kind: "stale", target_id: id } }],
    });
  }

  for (const tx of txs) {
    if (tx.status !== "dropped" || dismissedKey.has(`dropped|${tx.id}`)) continue;
    items.push({
      kind: "dropped",
      title: "A pending bank line disappeared",
      detail: `${tx.posted_on} · ${tx.payee || "No payee"} · ${label.get(tx.account_id) ?? "Account"}`,
      amountCents: tx.amount_cents,
      forms: [{ action: "/review/dismiss", label: "Noted", fields: { kind: "dropped", target_id: tx.id } }],
    });
  }

  const onBudget = new Set(accounts.filter((account) => account.kind === "on_budget").map((account) => account.id));
  const pool = ledger.filter((tx) => !tx.categoryId && (tx.status === "pending" || tx.status === "posted") && !linked.has(tx.id));
  const transfers = planTransfers({
    freshIds: pool.filter((tx) => tx.amountCents < 0).map((tx) => tx.id),
    pool,
    onBudget,
    linked,
    windowDays: 3,
  });
  for (const suggestion of transfers.review) {
    if (dismissedKey.has(`transfer|${suggestion.id}`)) continue;
    const tx = txs.find((row) => row.id === suggestion.id);
    if (!tx) continue;
    items.push({
      kind: "transfer",
      title: "This might be a transfer",
      detail: `${tx.posted_on} · ${tx.payee || "No payee"} · ${label.get(tx.account_id) ?? "Account"}`,
      amountCents: tx.amount_cents,
      forms: [
        ...suggestion.candidateIds.map((candidateId) => {
          const other = txs.find((row) => row.id === candidateId);
          const outflow = tx.amount_cents < 0 ? tx.id : candidateId;
          const inflow = tx.amount_cents < 0 ? candidateId : tx.id;
          return {
            action: "/review/link",
            label: `Link with ${other?.posted_on ?? "the other side"} ${other?.payee || ""}`.trim(),
            fields: { outflow_id: outflow, inflow_id: inflow },
          };
        }),
        { action: "/review/dismiss", label: "Not a transfer", fields: { kind: "transfer", target_id: tx.id } },
      ],
    });
  }
  for (const pair of transfers.auto) {
    const outflow = txs.find((row) => row.id === pair[0]);
    const inflow = txs.find((row) => row.id === pair[1]);
    if (!outflow || !inflow) continue;
    const key = outflow.amount_cents < 0 ? outflow.id : inflow.id;
    if (dismissedKey.has(`transfer|${key}`)) continue;
    items.push({
      kind: "transfer",
      title: "These two lines look like one transfer",
      detail: `${label.get(outflow.account_id) ?? "Account"} and ${label.get(inflow.account_id) ?? "Account"}`,
      amountCents: outflow.amount_cents,
      forms: [
        {
          action: "/review/link",
          label: "Link them",
          fields: {
            outflow_id: outflow.amount_cents < 0 ? outflow.id : inflow.id,
            inflow_id: outflow.amount_cents < 0 ? inflow.id : outflow.id,
          },
        },
        { action: "/review/dismiss", label: "Not a transfer", fields: { kind: "transfer", target_id: key } },
      ],
    });
  }

  const payments = await billPaymentPlan(db, today);
  for (const match of payments.review) {
    const key = `${match.occurrenceId}:${match.txId}`;
    if (dismissedKey.has(`bill_payment|${key}`)) continue;
    const tx = payments.txs.get(match.txId);
    const bill = payments.bills.get(match.billId);
    const occurrence = payments.occurrences.get(match.occurrenceId);
    if (!tx || !bill || !occurrence) continue;
    items.push({
      kind: "bill_payment",
      title: `Did this pay ${bill.name}?`,
      detail: `${tx.date} · ${tx.payee || "No payee"} · ${label.get(tx.accountId) ?? "Account"}. ${bill.name} expected ${formatMoney(Math.abs(occurrence.amountCents))} around ${occurrence.date}, so Penny did not mark it paid on its own.`,
      amountCents: tx.amountCents,
      targetId: match.txId,
      forms: [
        { action: "/review/bill-paid", label: `Mark ${bill.name} paid`, fields: { occurrence_id: match.occurrenceId, transaction_id: match.txId } },
        { action: "/review/dismiss", label: "Not this bill", fields: { kind: "bill_payment", target_id: key } },
      ],
    });
  }

  const removed = await all<{ id: string; at: string; action: string; entity: string; entity_id: string | null; before_json: string | null }>(
    db,
    `SELECT id, at, action, entity, entity_id, before_json FROM audit_log WHERE actor = 'migration'
     ORDER BY substr(at, 1, 10), entity != 'transfer', entity, entity_id, id`,
  );
  for (const row of removed) {
    if (dismissedKey.has(`migration|${row.id}`)) continue;
    items.push(migrationItem(row, txs, linked, label));
  }

  const failed = await first<{ id: string; error_code: string | null; started_at: string; ok: number }>(
    db,
    "SELECT id, error_code, started_at, ok FROM sync_runs WHERE simplefin_request = 1 AND finished_at IS NOT NULL ORDER BY started_at DESC LIMIT 1",
  );
  if (failed && failed.ok === 0 && !dismissedKey.has(`sync|${failed.id}`)) {
    items.push({
      kind: "sync",
      title: "The last bank pull did not finish",
      detail: `${failed.started_at} · ${failed.error_code ?? "error"}`,
      amountCents: null,
      forms: [{ action: "/review/dismiss", label: "Noted", fields: { kind: "sync", target_id: failed.id } }],
    });
  }
  return items;
}

/** Review rows other than uncategorized lines. The Budget banner and Transactions use this same list. */
export function needsAttention(items: ReviewItem[]): ReviewItem[] {
  return items.filter((item) => item.kind !== "uncategorized");
}

function parseJson(text: string | null): Record<string, unknown> {
  try {
    const value = text ? JSON.parse(text) : null;
    return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * A row an upgrade migration removed (audit_log actor 'migration'), shown once in Review until it is
 * dismissed. A removed transfer link matters most: its lines lost their categories when they were
 * linked, so they are back in Review as uncategorized, and the link that was kept may not be the
 * one that was meant.
 */
function migrationItem(
  row: { id: string; at: string; action: string; entity: string; entity_id: string | null; before_json: string | null },
  txs: TxRow[],
  linked: Set<string>,
  label: Map<string, string>,
): ReviewItem {
  const before = parseJson(row.before_json);
  const dismiss = { action: "/review/dismiss", label: "Noted", fields: { kind: "migration", target_id: row.id } };
  const when = row.at.slice(0, 10);
  if (row.entity === "transfer") {
    const line = (id: unknown) => txs.find((tx) => tx.id === id);
    const describe = (tx: TxRow | undefined) =>
      tx ? `${tx.posted_on} ${tx.payee || "No payee"} ${formatMoney(tx.amount_cents)} in ${label.get(tx.account_id) ?? "an account"}` : "a line that no longer exists";
    const out = line(before.outflow_id);
    const inn = line(before.inflow_id);
    const forms: ReviewItem["forms"] = [];
    if (out && inn && !linked.has(out.id) && !linked.has(inn.id)) {
      forms.push({ action: "/review/link", label: "Link these two again", fields: { outflow_id: out.id, inflow_id: inn.id } });
    }
    forms.push(dismiss);
    const why = row.action === "drop_duplicate" ? "A line can be in only one transfer now, and this was its second link" : "One of its lines no longer exists";
    return {
      kind: "migration",
      title: "An upgrade removed a transfer link",
      detail: `${why}. Removed on ${when}: ${describe(out)} and ${describe(inn)}. If these lines show up above as uncategorized, give them a category or link them again.`,
      amountCents: out?.amount_cents ?? null,
      targetId: row.id,
      forms,
    };
  }
  const what: Record<string, string> = {
    monthly_assignment: `an assignment of ${formatMoney(Number(before.assigned_cents ?? 0))} in ${String(before.month ?? "a month")} for a category that no longer exists`,
    opening_balance: `an opening balance of ${formatMoney(Number(before.available_cents ?? 0))} for a category that no longer exists`,
    bill_occurrence: `a ${String(before.status ?? "")} occurrence on ${String(before.occurs_on ?? "a date")} of a bill that no longer exists`,
  };
  return {
    kind: "migration",
    title: "An upgrade removed a record",
    detail: `Removed on ${when}: ${what[row.entity] ?? `a ${row.entity} row`}. A copy is in the audit log.`,
    amountCents: null,
    targetId: row.id,
    forms: [dismiss],
  };
}

export interface ProjectionView {
  accountId: string;
  label: string;
  startCents: number;
  asOf: string | null;
  days: { date: string; endCents: number; lowCents: number; events: ForecastEvent[] }[];
  lowestCents: number;
  lowestDate: string;
  moveCents: number;
  kind: ReturnType<typeof shortfallKind>;
  billName: string | null;
  billAmountCents: number | null;
}

export async function projections(db: D1Database, today: string, dayCount: number): Promise<ProjectionView[]> {
  const settings = await loadSettings(db);
  const info = await balances(db, settings);
  const rows = await forecastEvents(db, today, dayCount, settings);
  const views: ProjectionView[] = [];
  for (const account of info.accounts) {
    if (account.kind !== "on_budget") continue;
    const events = rows.filter((row) => row.accountId === account.id);
    const projection = projectBalance(info.balance.get(account.id) ?? 0, today, dayCount, events);
    const window = windowLowest(projection, today, dayCount - 1);
    const move = shortfallCents(window.lowestCents, settings.cushionCents);
    const lowDay = projection.days.find((day) => day.date === window.lowestDate);
    const bill = lowDay?.events
      .filter((event) => event.direction === "outflow" && (event.status === "expected" || event.status === "late"))
      .sort((a, b) => b.amountCents - a.amountCents)[0];
    views.push({
      accountId: account.id,
      label: account.label,
      startCents: info.balance.get(account.id) ?? 0,
      asOf: account.balance_at,
      days: projection.days,
      lowestCents: window.lowestCents,
      lowestDate: window.lowestDate,
      moveCents: move,
      kind: move > 0 ? shortfallKind(today, window.lowestDate, settings.headsUpDays) : null,
      billName: bill?.name ?? null,
      billAmountCents: bill?.amountCents ?? null,
    });
  }
  return views;
}

export interface BillPaymentPlan {
  paid: PaymentMatch[];
  review: PaymentMatch[];
  txs: Map<string, { id: string; accountId: string; date: string; amountCents: number; payee: string }>;
  bills: Map<string, { id: string; name: string; amountRule: AmountRule }>;
  occurrences: Map<string, { id: string; billId: string; date: string; amountCents: number }>;
}

/** Posted lines from the recent past against open bill occurrences, by nominal date. See matchBillPayments for the rules. */
export async function billPaymentPlan(db: D1Database, today: string, loaded?: Settings): Promise<BillPaymentPlan> {
  const settings = loaded ?? (await loadSettings(db));
  const txs = await all<{ id: string; accountId: string; date: string; amountCents: number; payee: string }>(
    db,
    `SELECT id, account_id AS accountId, posted_on AS date, amount_cents AS amountCents, payee
     FROM transactions WHERE status = 'posted' AND posted_on >= ?`,
    addDays(today, -(LATE_LOOKBACK_DAYS + MAX_FLEX_DAYS)),
  );
  const billRows = await all<{
    id: string;
    name: string;
    accountId: string | null;
    payeePattern: string;
    direction: "outflow" | "income";
    amountRule: AmountRule;
    certainty: Certainty;
    flexDays: number;
  }>(
    db,
    `SELECT id, name, account_id AS accountId, payee_pattern AS payeePattern, direction, amount_rule AS amountRule,
            date_certainty AS certainty, flex_days AS flexDays
     FROM bills WHERE active = 1 AND payee_pattern != ''`,
  );
  const bills = billRows.map((bill) => ({ ...bill, windowDays: payWindowDays(bill.certainty, bill.flexDays || settings.flexDays) }));
  const occurrences = await all<{ id: string; billId: string; date: string; amountCents: number }>(
    db,
    `SELECT id, bill_id AS billId, nominal_on AS date, amount_cents AS amountCents FROM bill_occurrences
     WHERE status IN ('expected', 'late') AND nominal_on IS NOT NULL`,
  );
  const used = await all<{ transaction_id: string }>(db, "SELECT transaction_id FROM bill_occurrences WHERE transaction_id IS NOT NULL");
  const plan = matchBillPayments({ txs, bills, occurrences, usedTxIds: new Set(used.map((row) => row.transaction_id)) });
  return {
    ...plan,
    txs: new Map(txs.map((tx) => [tx.id, tx])),
    bills: new Map(bills.map((bill) => [bill.id, bill])),
    occurrences: new Map(occurrences.map((occurrence) => [occurrence.id, occurrence])),
  };
}

/** How far back an unpaid bill still counts against today's balance. */
export const LATE_LOOKBACK_DAYS = 7;

/**
 * The bill events for a projection from `today`. Occurrences are stored by nominal date; the date an
 * event is planned on is worked out here (plannedDate): an "about" outflow early but never before
 * today, "about" income late.
 * - An occurrence still on time appears on its planned day.
 * - An outflow whose day has passed without a bank line marking it paid (late) from the last
 *   LATE_LOOKBACK_DAYS days is put on today, so an autopay bill that has not cleared yet still
 *   counts against the balance. Only bills with a payee pattern take part: without one Penny cannot
 *   see the payment, and a bill that was paid would be counted twice. Skip the occurrence on Bills
 *   to drop it from the forecast.
 * - Late income is never counted: a paycheck that has not arrived must not hide a shortfall.
 * - An open outflow whose charge is already pending at the bank is `covered` and does not move the
 *   balance again (see pendingCovered).
 */
export async function forecastEvents(
  db: D1Database,
  today: string,
  dayCount: number,
  loaded?: Settings,
): Promise<(ForecastEvent & { accountId: string | null })[]> {
  const settings = loaded ?? (await loadSettings(db));
  const end = addDays(today, dayCount - 1);
  const rows = await all<{
    id: string;
    bill_id: string;
    nominal_on: string;
    amount_cents: number;
    status: ForecastEvent["status"];
    name: string;
    direction: "outflow" | "income";
    account_id: string | null;
    date_certainty: Certainty;
    flex_days: number;
    payee_pattern: string;
    amount_rule: AmountRule;
    active: number;
  }>(
    db,
    `SELECT o.id, o.bill_id, o.nominal_on, o.amount_cents, o.status, b.name, b.direction, b.account_id, b.date_certainty,
            b.flex_days, b.payee_pattern, b.amount_rule, b.active
     FROM bill_occurrences o JOIN bills b ON b.id = o.bill_id
     WHERE o.nominal_on >= ? AND o.nominal_on <= ?
     ORDER BY o.nominal_on`,
    addDays(today, -Math.max(LATE_LOOKBACK_DAYS, MAX_FLEX_DAYS)),
    addDays(end, MAX_FLEX_DAYS),
  );
  const counted: { row: (typeof rows)[number]; date: string; status: ForecastEvent["status"] }[] = [];
  for (const row of rows) {
    const flex = row.flex_days || settings.flexDays;
    const planned = plannedDate(row.nominal_on, row.direction, row.date_certainty, flex, today);
    const onTime = lastDueDate(row.nominal_on, row.direction, row.date_certainty, flex) >= today;
    const open = row.status === "expected" || row.status === "late";
    if (onTime) {
      if (planned >= today && planned <= end) counted.push({ row, date: planned, status: row.status });
    } else if (
      open &&
      row.direction === "outflow" &&
      row.nominal_on >= addDays(today, -LATE_LOOKBACK_DAYS) &&
      row.payee_pattern !== "" &&
      row.active === 1
    ) {
      counted.push({ row, date: today, status: "late" });
    }
  }
  const covered = await pendingCovered(
    db,
    today,
    settings,
    counted.filter((item) => item.status === "expected" || item.status === "late").map((item) => item.row),
  );
  return counted
    .map(({ row, date, status }) => ({
      date,
      name: row.name,
      amountCents: row.amount_cents,
      direction: row.direction,
      status: covered.has(row.id) ? ("covered" as const) : status,
      accountId: row.account_id,
    }))
    .sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * Open outflow occurrences whose charge is already pending at the bank. The working balance already
 * includes a pending charge, so counting the bill as well would take it off twice. A pending bank
 * line covers an occurrence when it is in the bill's account and matches the payee pattern, the
 * direction and the amount (amountFits) within the bill's payment window of the due date, by the
 * same rules as a posted line (matchBillPayments). Nothing is stored: if the pending line
 * disappears, the occurrence counts again on the next read.
 */
async function pendingCovered(
  db: D1Database,
  today: string,
  settings: Settings,
  open: { id: string; bill_id: string; nominal_on: string; amount_cents: number; direction: "outflow" | "income"; account_id: string | null; payee_pattern: string; amount_rule: AmountRule; date_certainty: Certainty; flex_days: number }[],
): Promise<Set<string>> {
  const candidates = open.filter((row) => row.direction === "outflow" && row.account_id !== null && row.payee_pattern !== "");
  if (candidates.length === 0) return new Set();
  // Lines the bank shows as pending: its own, and typed entries it has attached a pending id to.
  const txs = await all<{ id: string; accountId: string; date: string; amountCents: number; payee: string }>(
    db,
    `SELECT id, account_id AS accountId, posted_on AS date, amount_cents AS amountCents, payee FROM transactions
     WHERE status = 'pending' AND (source = 'bank' OR simplefin_id IS NOT NULL) AND amount_cents < 0 AND posted_on >= ?`,
    addDays(today, -(LATE_LOOKBACK_DAYS + MAX_FLEX_DAYS)),
  );
  if (txs.length === 0) return new Set();
  const bills = new Map(
    candidates.map((row) => [
      row.bill_id,
      {
        id: row.bill_id,
        accountId: row.account_id,
        payeePattern: row.payee_pattern,
        direction: row.direction,
        amountRule: row.amount_rule,
        windowDays: payWindowDays(row.date_certainty, row.flex_days || settings.flexDays),
      },
    ]),
  );
  const plan = matchBillPayments({
    txs,
    bills: [...bills.values()],
    occurrences: candidates.map((row) => ({ id: row.id, billId: row.bill_id, date: row.nominal_on, amountCents: row.amount_cents })),
    usedTxIds: new Set(),
  });
  return new Set(plan.paid.map((match) => match.occurrenceId));
}

export function todayIn(timeZone: string, now = new Date()): string {
  return zonedParts(now, timeZone).date;
}

export async function requestsSince(db: D1Database, iso: string): Promise<number> {
  const row = await first<{ n: number }>(
    db,
    "SELECT COUNT(*) AS n FROM sync_runs WHERE simplefin_request = 1 AND started_at > ?",
    iso,
  );
  return row?.n ?? 0;
}

/** Every group and category, hidden ones included, for the Categories page. */
export async function manageCategories(db: D1Database): Promise<{
  id: string; name: string; categories: { id: string; name: string; hidden: boolean }[];
}[]> {
  const rows = await all<{ gid: string; gname: string; cid: string | null; cname: string | null; chidden: number | null }>(
    db,
    `SELECT g.id AS gid, g.name AS gname, c.id AS cid, c.name AS cname, c.hidden AS chidden
     FROM category_groups g LEFT JOIN categories c ON c.group_id = g.id
     ORDER BY g.sort_order, g.name, c.sort_order, c.name`,
  );
  const groups: { id: string; name: string; categories: { id: string; name: string; hidden: boolean }[] }[] = [];
  for (const row of rows) {
    let group = groups.find((item) => item.id === row.gid);
    if (!group) {
      group = { id: row.gid, name: row.gname, categories: [] };
      groups.push(group);
    }
    if (row.cid) group.categories.push({ id: row.cid, name: row.cname ?? "", hidden: row.chidden === 1 });
  }
  return groups;
}
