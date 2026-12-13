// One-time import of the current YNAB plan: categories, current available
// balances, account balances, and this month's assignments. No history.
//
//   YNAB_TOKEN=... node tools/import-ynab.mjs --api https://penny.example --penny-token penny_...
//   YNAB_TOKEN=... node tools/import-ynab.mjs --assignments-only --api https://penny.example --penny-token penny_...
//
// Behind Cloudflare Access, also give an Access service token. Prefer the environment, so the
// secret stays out of shell history and the process list:
//
//   CF_ACCESS_CLIENT_ID=... CF_ACCESS_CLIENT_SECRET=... YNAB_TOKEN=... node tools/import-ynab.mjs --api ... --penny-token ...
//
// --access-client-id and --access-client-secret work too. Tokens are never printed.

const args = process.argv.slice(2);
function flag(name) {
  const index = args.indexOf(name);
  if (index === -1) return null;
  return args[index + 1] ?? "";
}
const assignmentsOnly = args.includes("--assignments-only");
const api = flag("--api");
const pennyToken = flag("--penny-token");
const budgetId = flag("--budget-id") || process.env.YNAB_BUDGET_ID || "";
const monthFlag = flag("--month");
const accessClientId = flag("--access-client-id") || process.env.CF_ACCESS_CLIENT_ID || "";
const accessClientSecret = flag("--access-client-secret") || process.env.CF_ACCESS_CLIENT_SECRET || "";

if (!process.env.YNAB_TOKEN || !api || !pennyToken) {
  console.error("Usage: YNAB_TOKEN=... node tools/import-ynab.mjs --api https://your-penny --penny-token penny_...");
  console.error("Optional: --budget-id, --month YYYY-MM, --assignments-only");
  console.error("Behind Cloudflare Access: CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET (or --access-client-id, --access-client-secret)");
  process.exit(1);
}
if (monthFlag && !/^\d{4}-(0[1-9]|1[0-2])$/.test(monthFlag)) {
  console.error("--month must be a real month, YYYY-MM (01 to 12).");
  process.exit(1);
}
if (Boolean(accessClientId) !== Boolean(accessClientSecret)) {
  console.error("Give both the Access client id and the Access client secret, or neither.");
  process.exit(1);
}

/** Cloudflare Access service-token headers, when they were given. */
const accessHeaders = accessClientId ? { "CF-Access-Client-Id": accessClientId, "CF-Access-Client-Secret": accessClientSecret } : {};

const ynabToken = process.env.YNAB_TOKEN;

function milliunitsToCents(milliunits) {
  const sign = milliunits < 0 ? -1 : 1;
  return sign * Math.floor((Math.abs(milliunits) + 5) / 10);
}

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
      Authorization: `Bearer ${pennyToken}`,
      Accept: "application/json",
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
    const hint = response.status === 401 || response.status === 403 ? " (check the Penny token and, behind Access, the Access service token)" : "";
    throw new Error(`Penny ${path} failed with status ${response.status}${hint}`);
  }
  return body;
}

const list = await ynab("/budgets").catch(async (error) => {
  if (!String(error.message).includes("status 404")) throw error;
  return ynab("/plans");
});
const plans = list.data?.budgets ?? list.data?.plans ?? [];
const plan = budgetId ? plans.find((item) => item.id === budgetId) : plans[0];
if (!plan) {
  console.error("No YNAB plan found.");
  process.exit(1);
}
const root = list.data?.budgets ? "budgets" : "plans";
const month = monthNow();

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
  await penny("/api/import/ynab/assignments", { method: "POST", body: JSON.stringify(payload) });
  console.error(`Updated ${payload.assignments.length} assignments for ${month}. Balances were not changed.`);
  process.exit(0);
}

const [accountBody, categoryBody, monthBody] = await Promise.all([
  ynab(`/${root}/${plan.id}/accounts`),
  ynab(`/${root}/${plan.id}/categories`),
  ynab(`/${root}/${plan.id}/months/${month}-01`),
]);
const monthCategories = new Map((monthBody.data?.month?.categories ?? []).map((category) => [category.id, category]));
const groups = (categoryBody.data?.category_groups ?? [])
  .filter((group) => !group.deleted && group.name !== "Internal Master Category")
  .map((group) => ({
    name: group.name,
    sort_order: 0,
    hidden: Boolean(group.hidden),
    categories: (group.categories ?? [])
      .filter((category) => !category.deleted)
      .map((category) => {
        const current = monthCategories.get(category.id);
        return {
          name: category.name,
          sort_order: 0,
          hidden: Boolean(category.hidden),
          target_note: category.note ?? "",
          available_cents: milliunitsToCents(current?.balance ?? 0),
          assigned_cents: milliunitsToCents(current?.budgeted ?? 0),
        };
      }),
  }));
const accounts = (accountBody.data?.accounts ?? [])
  .filter((account) => !account.closed && !account.deleted)
  .map((account) => ({
    name: account.name,
    label: account.name,
    kind: account.on_budget ? "on_budget" : "tracking",
    balance_cents: milliunitsToCents(account.balance ?? 0),
  }));

await penny("/api/import/ynab", {
  method: "POST",
  body: JSON.stringify({ cutover_on: new Date().toISOString().slice(0, 10), month, accounts, groups }),
});

const parity = await penny(`/api/parity?month=${month}`);
const mismatches = [];
const ynabRta = milliunitsToCents(monthBody.data?.month?.to_be_budgeted ?? 0);
if (parity.ready_to_assign_cents !== ynabRta) {
  mismatches.push(`Ready to Assign differs by ${parity.ready_to_assign_cents - ynabRta} cents`);
}
for (const account of accounts) {
  const found = (parity.accounts ?? []).find((item) => item.name === account.name);
  if (!found || found.balance_cents !== account.balance_cents) {
    mismatches.push(`Account ${account.name} balance differs`);
  }
}
for (const group of groups) {
  for (const category of group.categories) {
    const found = (parity.categories ?? []).find((item) => item.group === group.name && item.name === category.name);
    if (!found || found.available_cents !== category.available_cents || found.assigned_cents !== category.assigned_cents) {
      mismatches.push(`Category ${group.name} / ${category.name} differs`);
    }
  }
}
if (mismatches.length) {
  console.error("Import stopped for review. Penny does not match YNAB:");
  for (const line of mismatches) console.error(`- ${line}`);
  process.exit(1);
}
console.error(`Imported ${accounts.length} accounts and ${groups.reduce((sum, group) => sum + group.categories.length, 0)} categories for ${month}. Current balances match.`);
