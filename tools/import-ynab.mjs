// Import the current YNAB plan into Penny: categories, this month's assignments,
// available balances, one allowlisted manual account, and categories for SimpleFIN
// lines that match a YNAB line.
//
//   YNAB_TOKEN=... node tools/import-ynab.mjs \
//     --api http://localhost:8787 \
//     --budget-id b3d0529f-... \
//     --map-file tools/ynab-map.example.json \
//     --dry-run
//
// --budget-id is required. The script never picks the first budget.
// --map-file is a JSON object { "accounts": { "YNAB name": "Penny name or label" }, "create": ["YNAB name"] }.
// Mapped accounts are not created and get no opening balance and no balance adjustment.
// Only names in "create" become new manual accounts, and those get an opening balance, not history.
// A split YNAB transaction is left uncategorized and listed in the summary.
//
// Behind Cloudflare Access, also give an Access service token. Prefer the environment:
//
//   CF_ACCESS_CLIENT_ID=... CF_ACCESS_CLIENT_SECRET=... YNAB_TOKEN=... node tools/import-ynab.mjs ...
//
// --penny-token is optional. Without it, Penny must be local with REQUIRE_ACCESS=false.
// The script sends Origin so that local mode accepts the write. Tokens are never printed.

import { readFileSync } from "node:fs";
import { planAccounts, milliunitsToCents } from "../src/domain/ynab-match.ts";

const args = process.argv.slice(2);
function flag(name) {
  const index = args.indexOf(name);
  if (index === -1) return null;
  return args[index + 1] ?? "";
}
const assignmentsOnly = args.includes("--assignments-only");
const dryRun = args.includes("--dry-run");
const api = flag("--api");
const pennyToken = flag("--penny-token") || "";
const budgetId = flag("--budget-id") || process.env.YNAB_BUDGET_ID || "";
const monthFlag = flag("--month");
const sinceFlag = flag("--since");
const mapFile = flag("--map-file");
const accessClientId = flag("--access-client-id") || process.env.CF_ACCESS_CLIENT_ID || "";
const accessClientSecret = flag("--access-client-secret") || process.env.CF_ACCESS_CLIENT_SECRET || "";

function usage() {
  console.error("Usage: YNAB_TOKEN=... node tools/import-ynab.mjs --api http://localhost:8787 --budget-id <id> --map-file tools/ynab-map.example.json");
  console.error("Optional: --penny-token, --month YYYY-MM, --since YYYY-MM-DD, --dry-run, --assignments-only");
  console.error("--budget-id is required. Penny will not guess, including when the first budget is an old archive.");
  console.error("The 2026 budget id starts with b3d0529f.");
  console.error("Behind Cloudflare Access: CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET.");
  process.exit(1);
}

if (monthFlag && !/^\d{4}-(0[1-9]|1[0-2])$/.test(monthFlag)) {
  console.error("--month must be a real month, YYYY-MM (01 to 12).");
  process.exit(1);
}
if (sinceFlag && !/^\d{4}-\d{2}-\d{2}$/.test(sinceFlag)) {
  console.error("--since must be a date, YYYY-MM-DD.");
  process.exit(1);
}
if (!process.env.YNAB_TOKEN || !api || !budgetId || !mapFile) usage();
if (Boolean(accessClientId) !== Boolean(accessClientSecret)) {
  console.error("Give both the Access client id and the Access client secret, or neither.");
  process.exit(1);
}

let map;
try {
  map = JSON.parse(readFileSync(mapFile, "utf8"));
} catch (error) {
  console.error(`Could not read --map-file (${error instanceof Error ? error.name : "error"}).`);
  process.exit(1);
}
const links = map && typeof map.accounts === "object" && map.accounts && !Array.isArray(map.accounts) ? map.accounts : null;
const allow = Array.isArray(map?.create) ? map.create.filter((name) => typeof name === "string") : null;
if (!links || !allow) {
  console.error('--map-file must be { "accounts": { "YNAB name": "Penny name" }, "create": ["YNAB name"] }.');
  process.exit(1);
}

const accessHeaders = accessClientId ? { "CF-Access-Client-Id": accessClientId, "CF-Access-Client-Secret": accessClientSecret } : {};
const ynabToken = process.env.YNAB_TOKEN;
const origin = new URL(api).origin;

function monthNow() {
  if (monthFlag) return monthFlag;
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
}

async function ynab(path) {
  const response = await fetch(`https://api.ynab.com/v1${path}`, {
    headers: { Authorization: `Bearer ${ynabToken}`, Accept: "application/json" },
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`YNAB ${path} failed with status ${response.status}: ${text.replaceAll(ynabToken, "[token]").slice(0, 180)}`);
  }
  return JSON.parse(text);
}

async function penny(path, options = {}) {
  const response = await fetch(`${api.replace(/\/$/, "")}${path}`, {
    ...options,
    headers: {
      ...accessHeaders,
      Accept: "application/json",
      Origin: origin,
      ...(pennyToken ? { Authorization: `Bearer ${pennyToken}` } : {}),
      ...(options.body ? { "content-type": "application/json" } : {}),
      ...(options.headers ?? {}),
    },
  });
  const text = await response.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text.slice(0, 180);
  }
  if (!response.ok) {
    const hint = response.status === 401 || response.status === 403 ? " (check REQUIRE_ACCESS, the Penny token, and, behind Access, the Access service token)" : "";
    throw new Error(`Penny ${path} failed with status ${response.status}${hint}`);
  }
  return body;
}

function money(cents) {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  return `${sign}$${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
}

const list = await ynab("/budgets").catch(async (error) => {
  if (!String(error.message).includes("status 404")) throw error;
  return ynab("/plans");
});
const plans = list.data?.budgets ?? list.data?.plans ?? [];
const plan = plans.find((item) => item.id === budgetId);
if (!plan) {
  console.error(`No YNAB budget with id ${budgetId}. Refusing to use a different budget.`);
  const names = plans.map((item) => `${item.name ?? "(unnamed)"} ${item.id}`).join("; ");
  if (names) console.error(`Budgets this token can see: ${names}`);
  process.exit(1);
}
const root = list.data?.budgets ? "budgets" : "plans";
const month = monthNow();
console.error(`Budget: ${plan.name ?? "(unnamed)"} (${plan.id})${dryRun ? " · dry run" : ""}`);

if (assignmentsOnly) {
  const monthBody = await ynab(`/${root}/${plan.id}/months/${month}-01`);
  const categories = monthBody.data?.month?.categories ?? [];
  const payload = {
    month,
    assignments: categories
      .filter((category) => !category.deleted)
      .map((category) => ({
        group_name: category.category_group_name ?? "",
        category_name: category.name,
        assigned_cents: milliunitsToCents(category.budgeted ?? 0),
      })),
  };
  if (dryRun) {
    console.error(`Dry run: ${payload.assignments.length} assignments for ${month}. Nothing written.`);
    process.exit(0);
  }
  await penny("/api/import/ynab/assignments", { method: "POST", body: JSON.stringify(payload) });
  console.error(`Updated ${payload.assignments.length} assignments for ${month}. Balances were not changed.`);
  process.exit(0);
}

const parity = await penny(`/api/parity?month=${month}`);
const [accountBody, categoryBody, monthBody] = await Promise.all([
  ynab(`/${root}/${plan.id}/accounts`),
  ynab(`/${root}/${plan.id}/categories`),
  ynab(`/${root}/${plan.id}/months/${month}-01`),
]);
const ynabAccounts = (accountBody.data?.accounts ?? []).map((account) => ({
  id: account.id,
  name: account.name,
  closed: Boolean(account.closed),
  deleted: Boolean(account.deleted),
  onBudget: Boolean(account.on_budget),
  balanceCents: milliunitsToCents(account.balance ?? 0),
}));
const pennyAccounts = (parity.accounts ?? []).map((account) => ({
  id: account.id,
  name: account.name,
  label: account.label ?? account.name,
  kind: account.kind,
  balanceCents: account.balance_cents,
}));
const accountPlan = planAccounts(ynabAccounts, pennyAccounts, links, allow);
if (accountPlan.errors.length) {
  console.error("Account map needs a fix. Nothing was written.");
  for (const line of accountPlan.errors) console.error(`- ${line}`);
  process.exit(1);
}

console.error("Accounts");
for (const account of accountPlan.mapped) console.error(`  mapped: ${account.ynabName} -> ${account.pennyLabel} (${account.pennyKind}, unchanged)`);
for (const account of accountPlan.create) {
  console.error(`  ${account.alreadyThere ? "already in Penny, left unchanged" : "create"}: ${account.ynabName} (${account.kind}, opening ${money(account.balanceCents)})`);
}
for (const account of accountPlan.skipped) console.error(`  skipped: ${account.ynabName} (${account.reason})`);
const warnings = accountPlan.mapped.filter((account) => account.balanceMismatch);
if (warnings.length) {
  console.error("Balance warnings (not a failure, no adjustment written)");
  for (const account of warnings) {
    console.error(`  ${account.pennyLabel}: YNAB ${money(account.ynabBalanceCents)}, Penny ${money(account.pennyBalanceCents)}`);
  }
}

const monthCategories = new Map((monthBody.data?.month?.categories ?? []).map((category) => [category.id, category]));
const groups = (categoryBody.data?.category_groups ?? [])
  .filter((group) => !group.deleted && group.name !== "Internal Master Category")
  .map((group) => ({
    name: group.name,
    ynab_id: group.id,
    sort_order: 0,
    hidden: Boolean(group.hidden),
    categories: (group.categories ?? [])
      .filter((category) => !category.deleted)
      .map((category) => {
        const current = monthCategories.get(category.id);
        return {
          name: category.name,
          ynab_id: category.id,
          sort_order: 0,
          hidden: Boolean(category.hidden),
          target_note: category.note ?? "",
          available_cents: milliunitsToCents(current?.balance ?? 0),
          assigned_cents: milliunitsToCents(current?.budgeted ?? 0),
        };
      }),
  }));

let transactions = [];
if (accountPlan.mapped.length) {
  const since = sinceFlag || parity.window_start;
  if (!since) {
    console.error("Penny has no bank lines to date the window. Pass --since YYYY-MM-DD. Nothing was written.");
    process.exit(1);
  }
  const txBody = await ynab(`/${root}/${plan.id}/transactions?since_date=${since}`);
  const mappedIds = new Map(accountPlan.mapped.map((account) => [account.ynabId, account.pennyId]));
  transactions = (txBody.data?.transactions ?? [])
    .filter((tx) => !tx.deleted && mappedIds.has(tx.account_id))
    .map((tx) => ({
      penny_account_id: mappedIds.get(tx.account_id),
      ynab_id: tx.id,
      date: tx.date,
      amount_cents: milliunitsToCents(tx.amount ?? 0),
      payee: tx.payee_name ?? "",
      memo: tx.memo ?? "",
      category_ynab_id: tx.category_id ?? null,
      split: Array.isArray(tx.subtransactions) && tx.subtransactions.length > 0,
    }));
  console.error(`YNAB lines since ${since}: ${transactions.length}`);
}

const accounts = accountPlan.create
  .filter((account) => !account.alreadyThere)
  .map((account) => ({
    name: account.ynabName,
    label: account.ynabName,
    kind: account.kind,
    balance_cents: account.balanceCents,
    ynab_id: account.ynabId,
  }));

const result = await penny("/api/import/ynab", {
  method: "POST",
  body: JSON.stringify({
    cutover_on: new Date().toISOString().slice(0, 10),
    month,
    accounts,
    groups,
    transactions,
    dry_run: dryRun,
  }),
});
const summary = result.summary ?? {};
console.error(
  `Categories: ${summary.categories_created ?? 0} created, ${summary.categories_updated ?? 0} updated. Groups: ${summary.groups_created ?? 0} created, ${summary.groups_updated ?? 0} updated.`,
);
console.error(
  `Transactions: ${summary.matched ?? 0} matched, ${summary.ambiguous ?? 0} ambiguous, ${summary.unmatched ?? 0} unmatched, ${summary.splits ?? 0} splits left uncategorized.`,
);
const sample = summary.sample ?? { matched: [], ambiguous: [], unmatched: [] };
for (const row of sample.matched ?? []) console.error(`  matched ${row.date} ${row.payee} ${money(row.amount_cents)} -> ${row.category}`);
for (const row of sample.ambiguous ?? []) console.error(`  ambiguous ${row.date} ${row.payee} ${money(row.amount_cents)} (${(row.penny_ids ?? []).length} Penny rows)`);
for (const row of sample.unmatched ?? []) console.error(`  unmatched ${row.date} ${row.payee} ${money(row.amount_cents)} (${row.reason})`);
if (dryRun) {
  console.error("Dry run: nothing written.");
  process.exit(0);
}

const after = await penny(`/api/parity?month=${month}`);
const ynabRta = milliunitsToCents(monthBody.data?.month?.to_be_budgeted ?? 0);
if (after.ready_to_assign_cents !== ynabRta) {
  console.error(`Warning: Ready to Assign differs by ${after.ready_to_assign_cents - ynabRta} cents. Import was not rolled back.`);
}
for (const group of groups) {
  for (const category of group.categories) {
    const found = (after.categories ?? []).find((item) => item.group === group.name && item.name === category.name);
    if (!found || found.available_cents !== category.available_cents || found.assigned_cents !== category.assigned_cents) {
      console.error(`Warning: ${group.name} / ${category.name} does not match YNAB. Import was not rolled back.`);
    }
  }
}
console.error(`Import finished for ${month}. Mapped accounts were not adjusted.`);
