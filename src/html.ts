import { formatMoney, moneyInput } from "./domain/cents";
import { nextMonth, zonedParts } from "./domain/dates";
import type { BudgetModel, ProjectionView, ReviewItem } from "./read";

const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

function prevMonth(month: string): string {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y, m - 2, 1)).toISOString().slice(0, 7);
}

function monthLabel(month: string): string {
  const [y, m] = month.split("-").map(Number);
  return `${MONTH_NAMES[m - 1] ?? month} ${y}`;
}

function moneyCell(cents: number): string {
  return `<span class="money${cents < 0 ? " out" : ""}">${esc(formatMoney(cents))}</span>`;
}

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

const ICONS: Record<string, string> = {
  budget: '<path d="M4 7h16M4 12h16M4 17h10"/>',
  transactions: '<path d="M7 4v14m0 0l-3-3m3 3l3-3M17 20V6m0 0l-3 3m3-3l3 3"/>',
  bills: '<rect x="5" y="3" width="14" height="18" rx="2"/><path d="M9 8h6M9 12h6M9 16h3"/>',
  accounts: '<rect x="3" y="6" width="18" height="12" rx="2"/><path d="M3 10h18"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M18.4 5.6l-2.1 2.1M7.7 16.3l-2.1 2.1"/>',
};

function shell(title: string, active: string, body: string, vapid: string | null): string {
  const link = (href: string, id: string, label: string) =>
    `<a href="${href}"${active === id ? ' aria-current="page"' : ""}><svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${ICONS[id] ?? ""}</svg><span>${label}</span></a>`;
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="theme-color" content="#0f6b4c">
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
  <div class="app">
    <nav id="site-nav" aria-label="Pages">
      <div class="nav-inner">
      <a class="brand" href="/">Penny</a>
      ${link("/", "budget", "Budget")}
      ${link("/transactions", "transactions", "Transactions")}
      ${link("/bills", "bills", "Bills")}
      ${link("/accounts", "accounts", "Accounts")}
      ${link("/settings", "settings", "Settings")}
      </div>
    </nav>
    <div class="content">
      <main id="main">${body}</main>
      <footer>Every dollar gets a job.</footer>
    </div>
  </div>
  <script src="/app.js" defer></script>
</body>
</html>`;
}

function shortDate(date: string): string {
  const [, m, d] = date.split("-").map(Number);
  return `${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][m - 1] ?? ""} ${d}`;
}

function notice(text: string | null): string {
  return text ? `<p class="note">${esc(text)}</p>` : "";
}

export function budgetPage(input: {
  budget: BudgetModel;
  attentionCount: number;
  stale: { asOf: string | null } | null;
  moveAmount: string;
  moveOpen: boolean;
  notice: string | null;
  fromId: string;
  toId: string;
  timeZone: string;
  vapid: string | null;
}): string {
  const month = input.budget.month;
  const editable = input.budget.editable;
  const all = input.budget.groups.flatMap((group) => group.categories);
  const rta = input.budget.readyToAssignCents;
  const groups = input.budget.groups.map((group) => {
    const sum = (pick: (cat: (typeof all)[number]) => number) => group.categories.reduce((total, cat) => total + pick(cat), 0);
    const rows = group.categories.map((cat) => {
      const over = cat.availableCents < 0;
      const assigned = editable
        ? `<form method="post" action="/budget/assign" class="assign-form" data-inline>
            <input type="hidden" name="category_id" value="${esc(cat.id)}">
            <input type="hidden" name="month" value="${esc(month)}">
            <label class="sr" for="assigned-${esc(cat.id)}">Assigned for ${esc(cat.name)}</label>
            <input id="assigned-${esc(cat.id)}" name="assigned" inputmode="decimal" autocomplete="off" value="${esc(moneyInput(cat.assignedCents))}" data-initial="${esc(moneyInput(cat.assignedCents))}">
            <button class="sr" type="submit">Save</button>
          </form>`
        : moneyCell(cat.assignedCents);
      const source = cat.suggestions.find((item) => all.find((c) => c.id === item.id && c.availableCents >= -cat.availableCents));
      const cover = over && editable
        ? `<div class="cover">
            ${source ? `<form method="post" action="/budget/cover">
              <input type="hidden" name="month" value="${esc(month)}">
              <input type="hidden" name="to_id" value="${esc(cat.id)}">
              <input type="hidden" name="from_id" value="${esc(source.id)}">
              <input type="hidden" name="amount" value="${esc(moneyInput(-cat.availableCents))}">
              <button class="chip-button" type="submit">Cover ${esc(formatMoney(-cat.availableCents))}<span class="from-long">from ${esc(source.name)}</span></button>
            </form>` : ""}
            <a class="quiet-link" href="/?month=${esc(month)}&amp;move=1&amp;to=${esc(cat.id)}&amp;amount=${esc(moneyInput(-cat.availableCents))}" data-open="move-dialog" data-to="${esc(cat.id)}" data-amount="${esc(moneyInput(-cat.availableCents))}" aria-label="Cover from another category">${source ? "Other…" : "Cover from…"}</a>
          </div>`
        : "";
      return `<div class="brow${over ? " over" : ""}" role="row">
        <div class="bname" role="cell"><span class="nm">${esc(cat.name)}</span>${over ? `<span class="chip soft">Overspent</span>` : ""}${cat.targetNote ? `<span class="quiet note-line">${esc(cat.targetNote)}</span>` : ""}${cover}</div>
        <div class="bassigned" role="cell" data-label="Assigned">${assigned}</div>
        <div class="bactivity num" role="cell" data-label="Activity">${moneyCell(cat.activityCents)}</div>
        <div class="bavail num" role="cell" data-label="Available"><span class="avail ${over ? "neg" : cat.availableCents > 0 ? "pos" : "zero"}">${esc(formatMoney(cat.availableCents))}</span></div>
      </div>`;
    }).join("");
    return `<details class="bgroup" open>
      <summary class="brow ghead" role="row"><span class="bname"><span class="caret" aria-hidden="true"></span>${esc(group.name)}</span>
        <span class="bassigned num">${esc(formatMoney(sum((c) => c.assignedCents)))}</span>
        <span class="bactivity num">${esc(formatMoney(sum((c) => c.activityCents)))}</span>
        <span class="bavail num">${esc(formatMoney(sum((c) => c.availableCents)))}</span></summary>
      ${rows}
    </details>`;
  }).join("");
  const opts = (selected: string) => `<option value="">Choose…</option>` + all
    .map((cat) => `<option value="${esc(cat.id)}" ${cat.id === selected ? "selected" : ""}>${esc(cat.name)} (${esc(formatMoney(cat.availableCents))})</option>`)
    .join("");
  const empty = input.budget.groups.length === 0
    ? `<p class="note">No categories yet. Add a group below, or import from YNAB.</p>`
    : "";
  const staleBanner = input.stale
    ? `<p class="note stale" role="status">Bank data was last updated ${esc(formatAsOf(input.stale.asOf, input.timeZone))}, so balances may be a little behind. <a href="/settings">Refresh in Settings</a></p>`
    : "";
  const rtaClass = rta === null ? "" : rta < 0 ? " neg" : rta > 0 ? " pos" : " zero";
  const body = `${notice(input.notice)}${staleBanner}
    <div class="budget-bar">
      <nav class="month-nav" aria-label="Month">
        <a href="/?month=${esc(prevMonth(month))}" aria-label="Previous month">←</a>
        <strong>${esc(monthLabel(month))}</strong>
        <a href="/?month=${esc(nextMonth(month))}" aria-label="Next month">→</a>
      </nav>
      ${rta === null
        ? `<p class="rta-pill">Ready to Assign is shown for this month and next only. <a href="/">Back to this month</a></p>`
        : `<div class="rta-pill${rtaClass}"><span class="eyebrow">Ready to Assign</span><p class="figure">${esc(formatMoney(rta))}</p></div>`}
      <div class="bar-actions">
        ${editable ? `<a class="button ghost" href="/?month=${esc(month)}&amp;move=1" data-open="move-dialog">Move money</a>` : ""}
        <a class="button ghost" href="/categories">Edit categories</a>
      </div>
    </div>
    ${rta !== null && rta < 0 ? `<p class="note soft-neg" role="status">You have assigned ${esc(formatMoney(-rta))} more than the cash you have. Lower a category below, or move money from one that has extra, to bring Ready to Assign back to zero.</p>` : ""}
    ${input.attentionCount > 0 ? `<p class="note"><a href="/transactions">Needs attention (${input.attentionCount})</a> · a few things are waiting for a quick look.</p>` : ""}
    ${empty}
    <div class="budget" data-budget role="table" aria-label="Budget for ${esc(monthLabel(month))}">
      <div class="brow bhead" role="row"><span class="bname" role="columnheader">Category</span><span class="bassigned" role="columnheader">Assigned</span><span class="bactivity num" role="columnheader">Activity</span><span class="bavail num" role="columnheader">Available</span></div>
      ${groups}
    </div>
    ${editable && all.length ? `<dialog id="move-dialog" class="dialog"${input.moveOpen ? " open" : ""}>
      <form method="post" action="/budget/move" class="stack-form">
        <h2>Move money</h2>
        <input type="hidden" name="month" value="${esc(month)}">
        <label>From <select name="from_id" required>${opts(input.fromId)}</select></label>
        <label>To <select name="to_id" required>${opts(input.toId)}</select></label>
        <label>Amount <input name="amount" inputmode="decimal" placeholder="0.00" value="${esc(input.moveAmount)}" required></label>
        <div class="dialog-actions"><a class="button ghost" href="/?month=${esc(month)}" data-close>Cancel</a><button type="submit">Move</button></div>
      </form>
    </dialog>` : ""}`;
  return shell("Budget", "budget", body, input.vapid);
}

export function categoriesPage(input: {
  groups: { id: string; name: string; categories: { id: string; name: string; hidden: boolean }[] }[];
  notice: string | null;
  timeZone: string;
  vapid: string | null;
}): string {
  const arrows = (base: string) => `<form method="post" action="${base}/up" class="mini"><button class="ghost tiny" type="submit" aria-label="Move up">↑</button></form>
      <form method="post" action="${base}/down" class="mini"><button class="ghost tiny" type="submit" aria-label="Move down">↓</button></form>`;
  const groups = input.groups.map((group) => `<section class="panel cat-group">
      <div class="cat-head">
        <form method="post" action="/groups/${esc(group.id)}/rename" class="rename">
          <label class="sr" for="g-${esc(group.id)}">Group name</label>
          <input id="g-${esc(group.id)}" name="name" value="${esc(group.name)}" required>
          <button class="ghost tiny" type="submit">Rename</button>
        </form>
        ${arrows(`/groups/${esc(group.id)}`)}
      </div>
      ${group.categories.map((cat) => `<div class="cat-row${cat.hidden ? " is-hidden" : ""}">
        <form method="post" action="/categories/${esc(cat.id)}/rename" class="rename">
          <label class="sr" for="c-${esc(cat.id)}">Category name</label>
          <input id="c-${esc(cat.id)}" name="name" value="${esc(cat.name)}" required>
          <button class="ghost tiny" type="submit">Rename</button>
        </form>
        ${arrows(`/categories/${esc(cat.id)}`)}
        <form method="post" action="/categories/${esc(cat.id)}/${cat.hidden ? "unhide" : "hide"}" class="mini"><button class="ghost tiny" type="submit">${cat.hidden ? "Show" : "Hide"}</button></form>
      </div>`).join("") || `<p class="quiet pad">No categories in this group yet.</p>`}
    </section>`).join("");
  const options = input.groups.map((group) => `<option value="${esc(group.id)}">${esc(group.name)}</option>`).join("");
  const body = `${notice(input.notice)}
    <div class="page-head"><h1>Categories</h1><a class="button ghost" href="/">Back to budget</a></div>
    <p class="quiet">Rename, reorder or hide categories. A hidden category leaves the budget once it is at zero, and its history stays.</p>
    ${groups}
    <section class="section panel pad">
      <h2>Add</h2>
      <form method="post" action="/groups" class="inline">
        <label>New group <input name="name" required></label>
        <button type="submit">Add group</button>
      </form>
      ${options ? `<form method="post" action="/categories" class="inline">
        <label>Group <select name="group_id">${options}</select></label>
        <label>New category <input name="name" required></label>
        <button type="submit">Add category</button>
      </form>` : ""}
    </section>`;
  return shell("Categories", "budget", body, input.vapid);
}

export function accountsPage(input: {
  accounts: { id: string; label: string; name: string; kind: string; source: string; balance: number; pending: number; asOf: string | null; hidden: boolean }[];
  notice: string | null;
  timeZone: string;
  vapid: string | null;
}): string {
  const rows = input.accounts.filter((account) => !account.hidden).map((account) => `<tr>
      <td><a href="/accounts/${esc(account.id)}">${esc(account.label)}</a>${account.pending ? `<div class="quiet">${account.pending} pending</div>` : ""}</td>
      <td>${esc(account.kind === "on_budget" ? "On budget" : "Tracking")}</td>
      <td class="num">${moneyCell(account.balance)}</td>
      <td>${esc(formatAsOf(account.asOf, input.timeZone))}</td>
    </tr>`).join("");
  const body = `${notice(input.notice)}
    <h1>Accounts</h1>
    ${rows ? `<div class="table-wrap"><table class="sheet"><thead><tr><th>Account</th><th>Kind</th><th class="num">Balance</th><th>Last sync</th></tr></thead><tbody>${rows}</tbody></table></div>` : `<p class="note">Nothing needs you here yet. Add a manual account, or run a bank sync.</p>`}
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
      <td class="num">${moneyCell(tx.amountCents)}</td>
      <td>
        <form method="post" action="/transactions/${esc(tx.id)}/category" class="inline">
          <label class="sr" for="acct-cat-${esc(tx.id)}">Category</label>
          <select id="acct-cat-${esc(tx.id)}" name="category_id" data-autosubmit>
            <option value="">Ready to Assign</option>
            ${input.categories.map((cat) => `<option value="${esc(cat.id)}" ${cat.id === tx.categoryId ? "selected" : ""}>${esc(cat.name)}</option>`).join("")}
          </select>
          <noscript><button class="ghost" type="submit">Save</button></noscript>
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
  alerts: { id: string; kind: string; body: string; created_at: string }[];
  showDays: number;
  notice: string | null;
  timeZone: string;
  vapid: string | null;
}): string {
  const strips = input.views.map((view) => {
    const tiles: string[] = [];
    let run: { from: string; to: string; end: number } | null = null;
    const flush = () => {
      if (!run) return;
      const range = run.from === run.to ? shortDate(run.from) : `${shortDate(run.from)} – ${shortDate(run.to)}`;
      tiles.push(`<article class="day quiet-day"><span class="quiet">${esc(range)}</span><strong>${esc(formatMoney(run.end))}</strong><span class="dot">no change</span></article>`);
      run = null;
    };
    for (const day of view.days) {
      const isLow = day.date === view.lowestDate;
      if (day.events.length === 0 && !isLow) {
        if (run && run.end === day.endCents) run.to = day.date;
        else {
          flush();
          run = { from: day.date, to: day.date, end: day.endCents };
        }
        continue;
      }
      flush();
      const dots = day.events.map((event) => `<span class="dot ${esc(event.status)}">${esc(event.name)} ${esc(formatMoney(event.direction === "income" ? event.amountCents : -event.amountCents))}</span>`).join("");
      const short = isLow && view.moveCents > 0;
      tiles.push(`<article class="day${isLow ? (short ? " low short" : " low") : ""}"><span class="quiet">${esc(shortDate(day.date))}</span><strong class="${day.endCents < 0 ? "neg" : ""}">${esc(formatMoney(day.endCents))}</strong>${isLow ? `<span class="chip ${short ? "soft" : "calm"}">Lowest</span>` : ""}${dots}</article>`);
    }
    flush();
    const callout = view.moveCents > 0
      ? `<div class="callout"><strong>Move ${esc(formatMoney(view.moveCents))} into ${esc(view.label)} by ${esc(shortDate(view.lowestDate))}.</strong> <span>That keeps it from dipping to ${esc(formatMoney(view.lowestCents))}${view.billName ? `, when ${esc(view.billName)} comes out` : ""}.</span> <a href="/?move=1" class="quiet-link">Open budget</a></div>`
      : `<p class="note ok">${esc(view.label)} stays above its cushion. Lowest point is ${esc(formatMoney(view.lowestCents))} on ${esc(shortDate(view.lowestDate))}.</p>`;
    return `<section class="section"><h2>${esc(view.label)}</h2><p class="quiet">As of ${esc(formatAsOf(view.asOf, input.timeZone))} · starting ${esc(formatMoney(view.startCents))}</p>${callout}<div class="strip">${tiles.join("")}</div></section>`;
  }).join("");
  const grouped = new Map<string, { kind: string; body: string; count: number; latest: string }>();
  for (const alert of input.alerts) {
    const key = `${alert.kind}\n${alert.body}`;
    const current = grouped.get(key);
    if (!current) grouped.set(key, { kind: alert.kind, body: alert.body, count: 1, latest: alert.created_at });
    else {
      current.count += 1;
      if (alert.created_at > current.latest) current.latest = alert.created_at;
    }
  }
  const alerts = [...grouped.values()].map((alert) => `<li><form method="post" action="/alerts/resolve" class="inline">
      <input type="hidden" name="kind" value="${esc(alert.kind)}">
      <input type="hidden" name="body" value="${esc(alert.body)}">
      <span>${esc(alert.body)}${alert.count > 1 ? ` · ${alert.count} times` : ""} · ${esc(formatAsOf(alert.latest, input.timeZone))}</span>
      <button class="ghost tiny" type="submit">Resolve</button>
    </form></li>`).join("");
  const accountOptions = input.accounts.map((account) => `<option value="${esc(account.id)}">${esc(account.label)}</option>`).join("");
  const categoryOptions = input.categories.map((cat) => `<option value="${esc(cat.id)}">${esc(cat.name)}</option>`).join("");
  const table = input.bills.map((bill) => `<tr>
      <td data-label="Name">${esc(bill.name)}</td><td class="num" data-label="Amount">${moneyCell(bill.direction === "income" ? bill.amountCents : -bill.amountCents)}</td>
      <td data-label="Account">${esc(bill.accountLabel)}</td><td data-label="Schedule">${esc(bill.schedule)}</td><td data-label="Date">${esc(bill.certainty)}</td><td data-label="Payee">${esc(bill.pattern)}</td>
    </tr>`).join("");
  const body = `${notice(input.notice)}
    <div class="banner"><p class="eyebrow">Bills and forecast</p><h1>${input.showDays > 14 ? "The next 45 days" : "The next two weeks"}</h1>
      <p class="quiet"><a href="/bills?days=14">14 days</a> · <a href="/bills?days=45">45 days</a></p>
    </div>
    ${alerts ? `<section class="panel section"><h2>Alerts</h2><ul>${alerts}</ul></section>` : ""}
    ${strips || `<p class="note">Nothing needs you. Add a bill and it will show up on the account that pays it.</p>`}
    <h2 class="section">Bills</h2>
    ${table ? `<div class="table-wrap"><table class="sheet stack"><thead><tr><th>Name</th><th class="num">Amount</th><th>Account</th><th>Schedule</th><th>Date</th><th>Payee</th></tr></thead><tbody>${table}</tbody></table></div>` : ""}
    <form method="post" action="/bills" class="bill-form panel section">
      <h2>Add a bill or deposit</h2>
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
        <div class="full"><button type="submit">Add bill</button></div>
    </form>`;
  return shell("Bills", "bills", body, input.vapid);
}

export interface TransactionRow {
  id: string;
  date: string;
  payee: string;
  accountLabel: string;
  categoryId: string | null;
  amountCents: number;
  status: string;
}

export function transactionsPage(input: {
  rows: TransactionRow[];
  accounts: { id: string; label: string }[];
  categories: { id: string; name: string }[];
  attention: ReviewItem[];
  filter: { accountId: string; needsCategory: boolean; categoryId: string; q: string; from: string; to: string };
  uncategorizedCount: number;
  page: number;
  pageCount: number;
  total: number;
  pageQuery: (page: number) => string;
  returnQuery: string;
  today: string;
  notice: string | null;
  timeZone: string;
  vapid: string | null;
}): string {
  const f = input.filter;
  const categoryOptions = (selected: string | null) =>
    input.categories.map((cat) => `<option value="${esc(cat.id)}" ${cat.id === selected ? "selected" : ""}>${esc(cat.name)}</option>`).join("");
  const accountOptions = (selected: string) => input.accounts
    .map((account) => `<option value="${esc(account.id)}" ${account.id === selected ? "selected" : ""}>${esc(account.label)}</option>`)
    .join("");
  const attention = input.attention.map((item) => `<article class="item">
      <h3>${esc(item.title)}</h3>
      <p>${esc(item.detail)}</p>
      ${item.amountCents !== null ? `<p>${moneyCell(item.amountCents)}</p>` : ""}
      <div class="actions">
        ${item.forms.map((form) => `<form method="post" action="${esc(form.action)}">${Object.entries(form.fields).map(([key, value]) => `<input type="hidden" name="${esc(key)}" value="${esc(value)}">`).join("")}<button class="ghost tiny" type="submit">${esc(form.label)}</button></form>`).join("")}
      </div>
    </article>`).join("");
  const rows = input.rows.map((tx) => `<tr class="${tx.categoryId ? "" : "uncat"}">
      <td class="pick" data-label=""><input type="checkbox" name="id" value="${esc(tx.id)}" form="bulk" aria-label="Select ${esc(tx.payee || "transaction")}"></td>
      <td class="date" data-label="Date">${esc(shortDate(tx.date))}</td>
      <td class="payee" data-label="Payee">${esc(tx.payee || "No payee")}${tx.status === "pending" ? ` <span class="pill pending">Pending</span>` : ""}<div class="quiet acct"><span class="d">${esc(shortDate(tx.date))} · </span>${esc(tx.accountLabel)}</div></td>
      <td class="cat" data-label="Category">
        <form method="post" action="/transactions/${esc(tx.id)}/category" class="cat-form" data-inline>
          <input type="hidden" name="next" value="transactions">
          <input type="hidden" name="return" value="${esc(input.returnQuery)}">
          <label class="sr" for="category-${esc(tx.id)}">Category</label>
          <select id="category-${esc(tx.id)}" name="category_id" data-autosubmit>
            <option value="">Needs a category</option>
            ${categoryOptions(tx.categoryId)}
          </select>
          <noscript><button class="tiny" type="submit">Save</button></noscript>
        </form>
      </td>
      <td class="num amt" data-label="Amount">${moneyCell(tx.amountCents)}</td>
    </tr>`).join("");
  const filtered = Boolean(f.q || f.accountId || f.categoryId || f.from || f.to || f.needsCategory);
  const body = `${notice(input.notice)}
    <div class="page-head"><h1>Transactions</h1>
      ${input.uncategorizedCount > 0 && !f.needsCategory ? `<a class="chip soft big" href="/transactions?needs=category">${input.uncategorizedCount} need${input.uncategorizedCount === 1 ? "s" : ""} a category</a>` : ""}
    </div>
    ${input.attention.length
      ? `<details class="attention panel" open>
      <summary>Needs attention <span class="count">${input.attention.length}</span></summary>
      ${attention}
    </details>`
      : `<p class="note ok"><strong>Needs attention</strong> · nothing is waiting right now.</p>`}
    <details class="panel add-tx" open>
      <summary>Add a transaction</summary>
      <form method="post" action="/transactions" class="add-grid">
        <input type="hidden" name="next" value="transactions">
        <input type="hidden" name="return" value="${esc(input.returnQuery)}">
        <label>Account <select name="account_id" required>${accountOptions(f.accountId)}</select></label>
        <label>Date <input type="date" name="date" value="${esc(input.today)}" required></label>
        <label>Payee <input name="payee" autocomplete="off"></label>
        <label>Amount <input name="amount" inputmode="decimal" placeholder="12.34" required></label>
        <label>Direction <select name="direction"><option value="out">Out</option><option value="in">In</option></select></label>
        <label>Category <select name="category_id"><option value="">None yet</option>${categoryOptions(null)}</select></label>
        <button type="submit">Add</button>
      </form>
    </details>
    <form method="get" action="/transactions" class="filters panel">
      <label class="grow">Search <input type="search" name="q" value="${esc(f.q)}" placeholder="Payee or memo"></label>
      <label>Account <select name="account"><option value="">All</option>${accountOptions(f.accountId)}</select></label>
      <label>Category <select name="category"><option value="">All</option><option value="none" ${f.categoryId === "none" ? "selected" : ""}>Uncategorized</option>${categoryOptions(f.categoryId)}</select></label>
      <label>From <input type="date" name="from" value="${esc(f.from)}"></label>
      <label>To <input type="date" name="to" value="${esc(f.to)}"></label>
      <label class="check"><input type="checkbox" name="needs" value="category" ${f.needsCategory ? "checked" : ""}> Needs a category</label>
      <button type="submit">Filter</button>
      ${filtered ? `<a class="button ghost" href="/transactions">Clear</a>` : ""}
    </form>
    <p class="quiet count-line">${input.total} ${input.total === 1 ? "transaction" : "transactions"}</p>
    ${rows ? `<form id="bulk" method="post" action="/transactions/bulk" class="bulkbar">
      <input type="hidden" name="return" value="${esc(input.returnQuery)}">
      <label class="check"><input type="checkbox" data-select-all> Select all</label>
      <label class="sr" for="bulk-cat">Category for selected</label>
      <select id="bulk-cat" name="category_id"><option value="">Clear category</option>${categoryOptions(null)}</select>
      <button class="ghost" type="submit">Categorize selected</button>
    </form>` : ""}
    ${rows
      ? `<div class="table-wrap"><table class="sheet stack txs"><thead><tr><th class="pick"><span class="sr">Select</span></th><th>Date</th><th>Payee</th><th>Category</th><th class="num">Amount</th></tr></thead><tbody>${rows}</tbody></table></div>`
      : `<p class="note">No transactions match.</p>`}
    <nav class="pager" aria-label="Pages">
      ${input.page > 1 ? `<a href="/transactions${esc(input.pageQuery(input.page - 1))}">Previous</a>` : ""}
      <span>Page ${input.page} of ${input.pageCount}</span>
      ${input.page < input.pageCount ? `<a href="/transactions${esc(input.pageQuery(input.page + 1))}">Next</a>` : ""}
    </nav>`;
  return shell("Transactions", "transactions", body, input.vapid);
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
  const runs = input.runs.map((run) => `<tr><td>${esc(formatAsOf(run.started, input.timezone))}</td><td>${run.ok ? "ok" : esc(run.code || "error")}</td><td>${run.seen}</td><td>${run.created}</td><td>${run.counted ? "yes" : ""}</td></tr>`).join("");
  const tokens = input.tokens.map((token) => `<tr><td>${esc(token.name)}</td><td>${esc(token.role)}</td><td>${esc(token.created)}</td><td>${esc(token.lastUsed)}</td>
      <td><form method="post" action="/tokens/${esc(token.id)}/delete"><button class="ghost" type="submit">Remove</button></form></td></tr>`).join("");
  const devices = input.devices.map((device) => `<li>${esc(device.label || "This device")} · ${esc(device.created)}
      <form method="post" action="/push/${esc(device.id)}/delete"><button class="ghost" type="submit">Turn off</button></form></li>`).join("");
  const body = `${notice(input.notice)}
    ${input.freshToken ? `<p class="note">Copy this token now. Penny will not show it again.<br><strong>${esc(input.freshToken)}</strong></p>` : ""}
    <h1>Settings</h1>
    <form method="post" action="/settings" class="settings panel">
      <div class="field">
        <label for="cushion">Cushion</label>
        <input id="cushion" name="cushion" inputmode="decimal" value="${esc(input.cushion)}">
        <p class="help">Extra cash to keep in an account before Penny calls it short.</p>
      </div>
      <div class="field">
        <label for="match_window_days">Match window, days</label>
        <input id="match_window_days" name="match_window_days" value="${input.matchWindow}">
        <p class="help">How many days apart a bank line and a manual entry can be and still match.</p>
      </div>
      <div class="field">
        <label for="flex_days">About-date flex</label>
        <input id="flex_days" name="flex_days" value="${input.flexDays}">
        <p class="help">How many days an "about" bill can move and still count as on time. 0 to 10.</p>
      </div>
      <div class="field">
        <label for="alert_hour">Alert hour</label>
        <input id="alert_hour" name="alert_hour" value="${input.alertHour}">
        <p class="help">Local hour for the afternoon shortfall alert. 0 to 23.</p>
      </div>
      <div class="field">
        <label for="reminder_hour">Reminder hour</label>
        <input id="reminder_hour" name="reminder_hour" value="${input.reminderHour}">
        <p class="help">Local hour for the morning reminder. 0 to 23.</p>
      </div>
      <div class="field">
        <label for="quiet_hour">Quiet hour</label>
        <input id="quiet_hour" name="quiet_hour" value="${input.quietHour}">
        <p class="help">Local hour when Penny skips the bank pull. 0 to 23.</p>
      </div>
      <div class="field">
        <label for="timezone">Timezone</label>
        <input id="timezone" name="timezone" value="${esc(input.timezone)}">
        <p class="help">A zone name such as America/New_York. Penny checks once an hour, about 17 minutes past.</p>
      </div>
      <label class="check" for="sync_enabled"><input id="sync_enabled" type="checkbox" name="sync_enabled" ${input.syncEnabled ? "checked" : ""}> Sync on</label>
      <div class="field"><button type="submit">Save</button></div>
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
      <form method="get" action="/api/export"><button type="submit">Download backup</button></form>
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
