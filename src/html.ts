import { formatMoney, moneyInput } from "./domain/cents";
import { zonedParts } from "./domain/dates";
import type { BudgetModel, ProjectionView, ReviewItem } from "./read";

export function moneyInputValue(cents: number): string {
  return moneyInput(cents);
}

export function formatAsOf(iso: string | null, timeZone: string): string {
  if (!iso) return "no bank sync yet";
  const parts = zonedParts(new Date(iso), timeZone);
  const hour = parts.hour % 12 || 12;
  const month = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][parts.month - 1];
  return `${month} ${parts.day}, ${hour}:${String(parts.minute).padStart(2, "0")} ${parts.hour < 12 ? "AM" : "PM"}`;
}

export function esc(value: string | number | null | undefined): string {
  return String(value ?? "").replace(/[&<>"']/g, (ch) =>
    ch === "&" ? "&amp;" : ch === "<" ? "&lt;" : ch === ">" ? "&gt;" : ch === '"' ? "&quot;" : "&#39;",
  );
}

function shell(title: string, active: string, body: string, vapid: string | null): string {
  const link = (href: string, id: string, label: string) =>
    `<a href="${href}"${active === id ? ' aria-current="page"' : ""}>${label}</a>`;
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="theme-color" content="#1e4636">
  <meta name="robots" content="noindex">
  <meta name="apple-mobile-web-app-capable" content="yes">
  <title>${esc(title)} · Penny</title>
  <link rel="manifest" href="/manifest.webmanifest">
  <link rel="apple-touch-icon" href="/icons/icon-180.png">
  <link rel="icon" href="/icons/icon-192.png">
  <link rel="stylesheet" href="/app.css">
  ${vapid ? `<meta name="vapid-key" content="${esc(vapid)}">` : ""}
</head>
<body>
  <a class="skip" href="#main">Skip to content</a>
  <header class="top">
    <a class="brand" href="/">Penny</a>
    <nav>
      ${link("/", "budget", "Budget")}
      ${link("/accounts", "accounts", "Accounts")}
      ${link("/bills", "bills", "Bills")}
      ${link("/review", "review", "Review")}
      ${link("/settings", "settings", "Settings")}
    </nav>
  </header>
  <main id="main">${body}</main>
  <footer>Every dollar gets a job.</footer>
  <script src="/app.js" defer></script>
</body>
</html>`;
}

function notice(text: string | null): string {
  return text ? `<p class="note">${esc(text)}</p>` : "";
}

export function budgetPage(input: {
  budget: BudgetModel;
  waiting: boolean;
  notice: string | null;
  fromId: string;
  toId: string;
  timeZone: string;
  vapid: string | null;
}): string {
  const groups = input.budget.groups.map((group) => {
    const rows = group.categories.map((cat) => {
      const over = cat.availableCents < 0;
      const chip = over && cat.suggestions[0]
        ? `<a class="chip" href="/?month=${esc(input.budget.month)}&from=${esc(cat.suggestions[0].id)}&to=${esc(cat.id)}">Cover from ${esc(cat.suggestions[0].name)}</a>`
        : "";
      const assigned = input.budget.editable
        ? `<form method="post" action="/budget/assign" class="inline">
            <input type="hidden" name="category_id" value="${esc(cat.id)}">
            <input type="hidden" name="month" value="${esc(input.budget.month)}">
            <label>Assigned <input name="assigned" inputmode="decimal" value="${esc(moneyInput(cat.assignedCents))}"></label>
            <button type="submit">Save</button>
          </form>`
        : `<div><span>Assigned</span><strong>${esc(formatMoney(cat.assignedCents))}</strong></div>`;
      return `<article class="cat${over ? " short" : ""}">
        <div class="cat-top"><h3>${esc(cat.name)}</h3>${cat.targetNote ? `<span class="quiet">${esc(cat.targetNote)}</span>` : ""}</div>
        ${chip}
        <div class="metrics">
          ${assigned}
          <div><span>Activity</span><strong>${esc(formatMoney(cat.activityCents))}</strong></div>
          <div><span>Available</span><strong>${esc(formatMoney(cat.availableCents))}</strong></div>
        </div>
      </article>`;
    }).join("");
    return `<section class="group"><h2>${esc(group.name)}</h2>${rows}</section>`;
  }).join("");
  const options = input.budget.groups.flatMap((group) => group.categories)
    .map((cat) => `<option value="${esc(cat.id)}" ${cat.id === input.fromId ? "selected" : ""}>${esc(cat.name)}</option>`)
    .join("");
  const optionsTo = input.budget.groups.flatMap((group) => group.categories)
    .map((cat) => `<option value="${esc(cat.id)}" ${cat.id === input.toId ? "selected" : ""}>${esc(cat.name)}</option>`)
    .join("");
  const empty = input.budget.groups.length === 0
    ? `<p class="note">No categories yet. Import from YNAB, or add a group below.</p>`
    : "";
  const body = `${notice(input.notice)}
    <section class="banner">
      <p class="eyebrow">Ready to Assign</p>
      ${input.budget.readyToAssignCents === null
        ? `<p class="note">Shown for this month and next only. It uses today's account balances, so it has no meaning for ${esc(input.budget.month)}. <a href="/">Back to this month</a></p>`
        : `<p class="figure">${esc(formatMoney(input.budget.readyToAssignCents))}</p>`}
      <p class="asof">Bank data as of ${esc(formatAsOf(input.budget.asOf, input.timeZone))}</p>
      <form method="get" action="/" class="inline">
        <label>Month <input name="month" value="${esc(input.budget.month)}" pattern="\\d{4}-\\d{2}"></label>
        <button class="ghost" type="submit">Show</button>
      </form>
    </section>
    ${input.waiting ? `<p class="note">Something is waiting in Review.</p>` : ""}
    ${empty}
    ${groups}
    ${input.budget.editable && options ? `<section class="section card" style="padding:1rem">
      <h2>Move money</h2>
      <form method="post" action="/budget/move" class="inline">
        <input type="hidden" name="month" value="${esc(input.budget.month)}">
        <label>From <select name="from_id">${options}</select></label>
        <label>To <select name="to_id">${optionsTo}</select></label>
        <label>Amount <input name="amount" inputmode="decimal" placeholder="0.00"></label>
        <button type="submit">Move</button>
      </form>
    </section>` : ""}
    <section class="section">
      <h2>Add</h2>
      <form method="post" action="/groups" class="inline">
        <label>New group <input name="name" required></label>
        <button type="submit">Add group</button>
      </form>
      <form method="post" action="/categories" class="inline">
        <label>Group <select name="group_id">${input.budget.groups.map((group) => `<option value="${esc(group.id)}">${esc(group.name)}</option>`).join("")}</select></label>
        <label>New category <input name="name"></label>
        <button type="submit">Add category</button>
      </form>
    </section>`;
  return shell("Budget", "budget", body, input.vapid);
}

export function accountsPage(input: {
  accounts: { id: string; label: string; name: string; kind: string; source: string; balance: number; pending: number; asOf: string | null; hidden: boolean }[];
  notice: string | null;
  timeZone: string;
  vapid: string | null;
}): string {
  const cards = input.accounts.filter((account) => !account.hidden).map((account) => `<article class="account-card card">
      <a href="/accounts/${esc(account.id)}"><strong>${esc(account.label)}</strong></a>
      <p class="money">${esc(formatMoney(account.balance))}</p>
      <p class="quiet">${esc(account.kind === "on_budget" ? "On budget" : "Tracking")} · ${esc(account.source === "simplefin" ? "Bank feed" : "Manual")} · ${account.pending} pending</p>
      <p class="quiet">As of ${esc(formatAsOf(account.asOf, input.timeZone))}</p>
    </article>`).join("");
  const body = `${notice(input.notice)}
    <h1>Accounts</h1>
    <div class="accounts">${cards || `<p class="note">Nothing needs you here yet. Add a manual account, or run a bank sync.</p>`}</div>
    <section class="section card" style="padding:1rem">
      <h2>Add a manual account</h2>
      <form method="post" action="/accounts" class="inline">
        <label>Name <input name="name" required></label>
        <label>Label <input name="label" required></label>
        <label>Whose <input name="owner_name"></label>
        <label>Kind <select name="kind"><option value="on_budget">On budget</option><option value="tracking">Tracking</option></select></label>
        <button type="submit">Add</button>
      </form>
    </section>`;
  return shell("Accounts", "accounts", body, input.vapid);
}

export function accountPage(input: {
  account: { id: string; name: string; label: string; ownerName: string; kind: string; source: string; simplefinId: string; hidden: boolean; balance: number };
  transactions: { id: string; date: string; payee: string; memo: string; amountCents: number; status: string; categoryId: string | null; source: string }[];
  categories: { id: string; name: string }[];
  others: { id: string; label: string }[];
  notice: string | null;
  timeZone: string;
  vapid: string | null;
}): string {
  const cats = input.categories.map((cat) => `<option value="${esc(cat.id)}">${esc(cat.name)}</option>`).join("");
  const rows = input.transactions.map((tx) => `<tr>
      <td>${esc(tx.date)}</td>
      <td>${esc(tx.payee)}${tx.memo ? `<div class="quiet">${esc(tx.memo)}</div>` : ""}</td>
      <td><span class="pill ${esc(tx.status)}">${esc(tx.status)}</span></td>
      <td class="money ${tx.amountCents > 0 ? "in" : ""}">${esc(formatMoney(tx.amountCents))}</td>
      <td>
        <form method="post" action="/transactions/${esc(tx.id)}/category" class="inline">
          <select name="category_id">
            <option value="">Ready to Assign</option>
            ${input.categories.map((cat) => `<option value="${esc(cat.id)}" ${cat.id === tx.categoryId ? "selected" : ""}>${esc(cat.name)}</option>`).join("")}
          </select>
          <button class="ghost" type="submit">Save</button>
        </form>
        ${tx.source === "manual" && (tx.status === "pending" || (tx.status === "posted" && input.account.source === "manual")) ? `<form method="post" action="/transactions/${esc(tx.id)}/delete"><button class="ghost" type="submit">Delete</button></form>` : ""}
        ${tx.source === "manual" && input.account.source === "manual" && (tx.status === "pending" || tx.status === "posted") ? `<details><summary>Edit</summary>
          <form method="post" action="/transactions/${esc(tx.id)}/edit" class="inline">
            <label>Date <input type="date" name="date" value="${esc(tx.date)}" required></label>
            <label>Amount <input name="amount" inputmode="decimal" value="${esc(moneyInput(Math.abs(tx.amountCents)))}" required></label>
            <label>Direction <select name="direction"><option value="out" ${tx.amountCents < 0 ? "selected" : ""}>Out</option><option value="in" ${tx.amountCents > 0 ? "selected" : ""}>In</option></select></label>
            <label>Payee <input name="payee" value="${esc(tx.payee)}"></label>
            <label>Memo <input name="memo" value="${esc(tx.memo)}"></label>
            <label>Category <select name="category_id"><option value="">None</option>${input.categories.map((cat) => `<option value="${esc(cat.id)}" ${cat.id === tx.categoryId ? "selected" : ""}>${esc(cat.name)}</option>`).join("")}</select></label>
            <button type="submit">Save changes</button>
          </form>
        </details>` : ""}
      </td>
    </tr>`).join("");
  const body = `${notice(input.notice)}
    <p class="eyebrow"><a href="/accounts">Accounts</a></p>
    <h1>${esc(input.account.label)}</h1>
    <p class="figure">${esc(formatMoney(input.account.balance))}</p>
    <form method="post" action="/accounts/${esc(input.account.id)}" class="card section" style="padding:1rem">
      <div class="inline">
        <label>Name <input name="name" value="${esc(input.account.name)}"></label>
        <label>Label <input name="label" value="${esc(input.account.label)}"></label>
        <label>Whose <input name="owner_name" value="${esc(input.account.ownerName)}"></label>
        <label>Kind <select name="kind">
          <option value="on_budget" ${input.account.kind === "on_budget" ? "selected" : ""}>On budget</option>
          <option value="tracking" ${input.account.kind === "tracking" ? "selected" : ""}>Tracking</option>
        </select></label>
        <label>SimpleFIN id <input name="simplefin_id" value="${esc(input.account.simplefinId)}"></label>
        <label>Hidden <input type="checkbox" name="hidden" ${input.account.hidden ? "checked" : ""}></label>
        <button type="submit">Save account</button>
      </div>
    </form>
    ${input.account.source === "manual" ? `<form method="post" action="/accounts/${esc(input.account.id)}/balance" class="inline section">
      <label>Update balance <input name="balance" inputmode="decimal" value="${esc(moneyInput(input.account.balance))}"></label>
      <button type="submit">Set balance</button>
    </form>` : ""}
    ${input.others.length ? `<form method="post" action="/accounts/${esc(input.account.id)}/link" class="inline">
      <label>Move this feed onto <select name="target_id">${input.others.map((account) => `<option value="${esc(account.id)}">${esc(account.label)}</option>`).join("")}</select></label>
      <button class="ghost" type="submit">Link</button>
    </form>` : ""}
    <h2 class="section">Add an entry</h2>
    <form method="post" action="/transactions" class="inline">
      <input type="hidden" name="account_id" value="${esc(input.account.id)}">
      <label>Date <input type="date" name="date" required></label>
      <label>Amount <input name="amount" inputmode="decimal" required placeholder="12.34"></label>
      <label>Direction <select name="direction"><option value="out">Out</option><option value="in">In</option></select></label>
      <label>Payee <input name="payee"></label>
      <label>Memo <input name="memo"></label>
      <label>Category <select name="category_id"><option value="">None</option>${cats}</select></label>
      <button type="submit">Add</button>
    </form>
    <h2 class="section">Transfer</h2>
    <form method="post" action="/transfers" class="inline">
      <input type="hidden" name="from_id" value="${esc(input.account.id)}">
      <label>To <select name="to_id">${input.others.map((account) => `<option value="${esc(account.id)}">${esc(account.label)}</option>`).join("")}</select></label>
      <label>Amount <input name="amount" inputmode="decimal" required></label>
      <label>Date <input type="date" name="date" required></label>
      <label>Payee <input name="payee" value="Transfer"></label>
      <label>Category, if it leaves the budget <select name="category_id"><option value="">None</option>${cats}</select></label>
      <button type="submit">Record transfer</button>
    </form>
    <h2>Transactions</h2>
    ${rows ? `<table><thead><tr><th>Date</th><th>Payee</th><th>Status</th><th>Amount</th><th>Category</th></tr></thead><tbody>${rows}</tbody></table>` : `<p class="note">Nothing needs you. No transactions yet.</p>`}`;
  return shell(input.account.label, "accounts", body, input.vapid);
}

export function billsPage(input: {
  views: ProjectionView[];
  bills: {
    id: string; name: string; amountCents: number; direction: string; accountLabel: string; certainty: string;
    schedule: string; pattern: string; active: boolean;
  }[];
  accounts: { id: string; label: string }[];
  categories: { id: string; name: string }[];
  alerts: { id: string; body: string }[];
  showDays: number;
  notice: string | null;
  timeZone: string;
  vapid: string | null;
}): string {
  const strips = input.views.map((view) => {
    const days = view.days.slice(0, input.showDays).map((day) => {
      const dots = day.events.map((event) => `<span class="dot ${esc(event.status)}">${esc(event.name)} ${esc(formatMoney(event.direction === "income" ? event.amountCents : -event.amountCents))}</span>`).join("");
      const low = day.date === view.lowestDate && view.moveCents > 0 ? " low" : "";
      return `<article class="day${low}"><span class="quiet">${esc(day.date.slice(5))}</span><strong>${esc(formatMoney(day.endCents))}</strong>${dots}</article>`;
    }).join("");
    const callout = view.moveCents > 0
      ? `<p class="note short">Move ${esc(formatMoney(view.moveCents))} into ${esc(view.label)}. Lowest ${esc(formatMoney(view.lowestCents))} on ${esc(view.lowestDate)}.</p>`
      : "";
    return `<section class="section"><h2>${esc(view.label)}</h2><p class="quiet">As of ${esc(formatAsOf(view.asOf, input.timeZone))} · starting ${esc(formatMoney(view.startCents))}</p>${callout}<div class="strip">${days}</div></section>`;
  }).join("");
  const alerts = input.alerts.map((alert) => `<form method="post" action="/alerts/${esc(alert.id)}/resolve" class="item"><p>${esc(alert.body)}</p><button class="ghost" type="submit">Resolve</button></form>`).join("");
  const accountOptions = input.accounts.map((account) => `<option value="${esc(account.id)}">${esc(account.label)}</option>`).join("");
  const categoryOptions = input.categories.map((cat) => `<option value="${esc(cat.id)}">${esc(cat.name)}</option>`).join("");
  const table = input.bills.map((bill) => `<tr>
      <td>${esc(bill.name)}</td><td>${esc(formatMoney(bill.direction === "income" ? bill.amountCents : -bill.amountCents))}</td>
      <td>${esc(bill.accountLabel)}</td><td>${esc(bill.schedule)}</td><td>${esc(bill.certainty)}</td><td>${esc(bill.pattern)}</td>
    </tr>`).join("");
  const body = `${notice(input.notice)}
    <div class="banner"><p class="eyebrow">Bills and forecast</p><h1 style="margin:0.2rem 0">${input.showDays > 14 ? "The next 45 days" : "The next two weeks"}</h1>
      <p class="quiet"><a href="/bills?days=45">Show 45 days</a> · <a href="/bills?days=14">Show 14 days</a></p>
    </div>
    ${alerts}
    ${strips || `<p class="note">Nothing needs you. Add a bill and it will show up on the account that pays it.</p>`}
    <h2 class="section">Bills</h2>
    ${table ? `<table><thead><tr><th>Name</th><th>Amount</th><th>Account</th><th>Schedule</th><th>Date</th><th>Payee</th></tr></thead><tbody>${table}</tbody></table>` : ""}
    <form method="post" action="/bills" class="card section" style="padding:1rem">
      <h2>Add a bill or deposit</h2>
      <div class="inline">
        <label>Name <input name="name" required></label>
        <label>Amount <input name="amount" inputmode="decimal" required></label>
        <label>Direction <select name="direction"><option value="outflow">Bill</option><option value="income">Income</option></select></label>
        <label>Account <select name="account_id"><option value="">Choose</option>${accountOptions}</select></label>
        <label>Category <select name="category_id"><option value="">None</option>${categoryOptions}</select></label>
        <label>Schedule <select name="schedule_kind"><option value="monthly">Monthly</option><option value="weekly">Weekly</option><option value="yearly">Yearly</option><option value="once">Once</option></select></label>
        <label>Day <input name="schedule_day" inputmode="numeric" placeholder="15 or weekday 0-6"></label>
        <label>Month <input name="schedule_month" inputmode="numeric" placeholder="1-12"></label>
        <label>Once date <input type="date" name="schedule_date"></label>
        <label>Amount rule <select name="amount_rule"><option value="fixed">Fixed</option><option value="highest_of_last_3">Highest of last 3</option></select></label>
        <label>Date <select name="date_certainty"><option value="confirmed">Confirmed</option><option value="about">About</option></select></label>
        <label>Flex days <input name="flex_days" value="2"></label>
        <label>Payee contains <input name="payee_pattern" placeholder="city power"></label>
        <button type="submit">Add bill</button>
      </div>
    </form>`;
  return shell("Bills", "bills", body, input.vapid);
}

export function reviewPage(input: {
  items: ReviewItem[];
  categories: { id: string; name: string }[];
  notice: string | null;
  vapid: string | null;
}): string {
  const categoryOptions = input.categories.map((cat) => `<option value="${esc(cat.id)}">${esc(cat.name)}</option>`).join("");
  const cards = input.items.map((item) => {
    const categorize = item.kind === "uncategorized" && item.targetId && item.amountCents !== null && item.amountCents < 0
      ? `<form method="post" action="/transactions/${esc(item.targetId)}/category" class="inline">
          <input type="hidden" name="next" value="review">
          <label>Category <select name="category_id" required><option value="">Choose</option>${categoryOptions}</select></label>
          <button type="submit">Give it a job</button>
        </form>`
      : "";
    return `<article class="item">
      <h3>${esc(item.title)}</h3>
      <p>${esc(item.detail)}</p>
      ${item.amountCents !== null ? `<p class="money">${esc(formatMoney(item.amountCents))}</p>` : ""}
      ${categorize}
      <div class="actions">
        ${item.forms.map((form) => `<form method="post" action="${esc(form.action)}">${Object.entries(form.fields).map(([key, value]) => `<input type="hidden" name="${esc(key)}" value="${esc(value)}">`).join("")}<button type="submit">${esc(form.label)}</button></form>`).join("")}
      </div>
    </article>`;
  }).join("");
  const body = `${notice(input.notice)}
    <h1>Review</h1>
    ${cards || `<p class="note">Nothing needs you.</p>`}`;
  return shell("Review", "review", body, input.vapid);
}

export function settingsPage(input: {
  cushion: string;
  matchWindow: number;
  syncEnabled: boolean;
  timezone: string;
  alertHour: number;
  reminderHour: number;
  quietHour: number;
  flexDays: number;
  used: number;
  runs: { started: string; ok: boolean; code: string; seen: number; created: number; counted: boolean }[];
  tokens: { id: string; name: string; role: string; created: string; lastUsed: string }[];
  devices: { id: string; label: string; created: string }[];
  freshToken: string | null;
  vapidReady: boolean;
  notice: string | null;
  vapid: string | null;
}): string {
  const runs = input.runs.map((run) => `<tr><td>${esc(run.started)}</td><td>${run.ok ? "ok" : esc(run.code || "error")}</td><td>${run.seen}</td><td>${run.created}</td><td>${run.counted ? "yes" : ""}</td></tr>`).join("");
  const tokens = input.tokens.map((token) => `<tr><td>${esc(token.name)}</td><td>${esc(token.role)}</td><td>${esc(token.created)}</td><td>${esc(token.lastUsed)}</td>
      <td><form method="post" action="/tokens/${esc(token.id)}/delete"><button class="ghost" type="submit">Remove</button></form></td></tr>`).join("");
  const devices = input.devices.map((device) => `<li>${esc(device.label || "This device")} · ${esc(device.created)}
      <form method="post" action="/push/${esc(device.id)}/delete"><button class="ghost" type="submit">Turn off</button></form></li>`).join("");
  const body = `${notice(input.notice)}
    ${input.freshToken ? `<p class="note">Copy this token now. Penny will not show it again.<br><strong>${esc(input.freshToken)}</strong></p>` : ""}
    <h1>Settings</h1>
    <form method="post" action="/settings" class="card" style="padding:1rem">
      <div class="inline">
        <label>Cushion <input name="cushion" inputmode="decimal" value="${esc(input.cushion)}"></label>
        <label>Match window, days <input name="match_window_days" value="${input.matchWindow}"></label>
        <label>About-date flex <input name="flex_days" value="${input.flexDays}"></label>
        <label>Alert hour <input name="alert_hour" value="${input.alertHour}"></label>
        <label>Reminder hour <input name="reminder_hour" value="${input.reminderHour}"></label>
        <label>Quiet hour <input name="quiet_hour" value="${input.quietHour}"></label>
        <label>Timezone <input name="timezone" value="${esc(input.timezone)}"></label>
        <label>Sync on <input type="checkbox" name="sync_enabled" ${input.syncEnabled ? "checked" : ""}></label>
        <button type="submit">Save</button>
      </div>
      <p class="quiet">Hours are 0 to 23 in the timezone above, such as America/New_York. Penny checks once an hour, at about 17 minutes past, so a 16 alert hour sends around 4:17 PM.</p>
    </form>
    <section class="section">
      <h2>Bank pulls</h2>
      <p>${input.used} of 23 SimpleFIN requests in the last 24 hours.</p>
      <form method="post" action="/sync"><button type="submit">Refresh now</button></form>
      ${runs ? `<table><thead><tr><th>Started</th><th>Result</th><th>Seen</th><th>New</th><th>Counted</th></tr></thead><tbody>${runs}</tbody></table>` : `<p class="quiet">No pulls yet.</p>`}
    </section>
    <section class="section">
      <h2>Alerts</h2>
      ${input.vapidReady ? `<button id="enable-push" type="button">Turn on alerts</button>` : `<p class="quiet">Add the VAPID secrets before this device can subscribe.</p>`}
      <ul>${devices || "<li>No devices yet.</li>"}</ul>
      <form method="post" action="/alerts/test"><button class="ghost" type="submit">Send a test alert</button></form>
    </section>
    <section class="section">
      <h2>API tokens</h2>
      <p class="quiet">Names only. The secret is shown once, when you create it.</p>
      <form method="post" action="/tokens" class="inline">
        <label>Name <input name="name" required placeholder="assistant"></label>
        <label>Role <select name="role"><option value="read">Read</option><option value="write">Read and write</option></select></label>
        <button type="submit">Create token</button>
      </form>
      ${tokens ? `<table><thead><tr><th>Name</th><th>Role</th><th>Created</th><th>Last used</th><th></th></tr></thead><tbody>${tokens}</tbody></table>` : ""}
    </section>
    <section class="section">
      <p><a class="button" href="/api/export">Download backup</a></p>
    </section>`;
  return shell("Settings", "settings", body, input.vapid);
}

export const ERROR_TEXT: Record<string, string> = {
  not_found: "That item is not here.",
  read_only: "This token can read but not change anything.",
  bad_amount: "Enter an amount like 12.34.",
  bad_import: "That import file is not in the expected shape.",
  bad_kind: "Choose on budget or tracking.",
  month_locked: "Only this month and next month can be edited.",
  same_category: "Choose two different categories.",
  not_enough: "That category does not have enough available to move.",
  bad_name: "Enter a name.",
  feed_account: "A bank-linked account takes its balance from the feed.",
  needs_category: "A transfer out of the budget needs a category.",
  bad_pair: "Those two lines are not one outflow and its matching inflow.",
  same_account: "Choose two different accounts.",
  already_linked: "One of those lines is already part of a transfer.",
  bad_bill: "Check the bill: a weekly day is 0-6 (Sunday is 0), a monthly day is 1-31, a month is 1-12, a one-off bill needs a date, and flex days are 0-10.",
  in_transfer: "This line is one side of a transfer. Its date and amount cannot change on their own, and it cannot be deleted while the other side is a line from your bank.",
  already_imported: "Categories already exist. A newer import updates them by YNAB id instead of stopping here.",
  cap: "The SimpleFIN daily request cap is reached.",
  killed: "Sync is turned off.",
  not_configured: "SimpleFIN is not configured.",
  backoff: "SimpleFIN asked Penny to wait before the next pull.",
  busy: "A bank pull is already running. Try again in a few minutes.",
  bad_subscription: "That push subscription was not valid.",
  bad_date: "Enter a real date (YYYY-MM-DD) or month (YYYY-MM).",
  bad_settings: "Check those settings and try again.",
  unauthorized: "Sign in required.",
  network: "The bank pull did not connect.",
};
