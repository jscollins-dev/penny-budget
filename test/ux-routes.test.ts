import { describe, expect, it } from "vitest";
import worker from "../src/index";
import { todayIn } from "../src/read";
import { HOST, addAccount, addCategory, addTx, envFor, formPost, freshDb } from "./helpers/seed";

const NOW = todayIn("America/Chicago");
const MONTH = NOW.slice(0, 7);

async function get(env: ReturnType<typeof envFor>, path: string): Promise<string> {
  return (await worker.fetch(new Request(`${HOST}${path}`), env)).text();
}

function twoCategories() {
  const db = freshDb();
  addAccount(db, "checking");
  addTx(db, "open", "checking", 100_000, { source: "opening", date: "2026-09-01" });
  addCategory(db, "rent");
  addCategory(db, "food");
  db.run("UPDATE categories SET sort_order = 2, name = 'Food' WHERE id = 'food'");
  db.run("UPDATE categories SET name = 'Rent' WHERE id = 'rent'");
  return db;
}

describe("category management", () => {
  it("renames a category and a group, and refuses an empty name", async () => {
    const db = twoCategories();
    const env = envFor(db);
    expect((await formPost(env, "/categories/rent/rename", { name: "  Housing " })).headers.get("location")).toBe("/categories");
    expect(db.rows("SELECT name FROM categories WHERE id = 'rent'")).toEqual([{ name: "Housing" }]);
    const bad = await formPost(env, "/categories/rent/rename", { name: "  " });
    expect(bad.headers.get("location")).toBe("/categories?error=bad_name");
    expect(db.rows("SELECT name FROM categories WHERE id = 'rent'")).toEqual([{ name: "Housing" }]);
    await formPost(env, "/groups/g1/rename", { name: "Fixed" });
    expect(db.rows("SELECT name FROM category_groups WHERE id = 'g1'")).toEqual([{ name: "Fixed" }]);
    const missing = await formPost(env, "/categories/nope/rename", { name: "X" });
    expect(missing.headers.get("location")).toBe("/categories?error=not_found");
    expect(db.rows("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'rename'")).toEqual([{ n: 2 }]);
  });

  it("hides and shows a category; a hidden one with no money leaves the budget", async () => {
    const db = twoCategories();
    const env = envFor(db);
    await formPost(env, "/categories/food/hide", {});
    expect(db.rows("SELECT hidden FROM categories WHERE id = 'food'")).toEqual([{ hidden: 1 }]);
    expect(await get(env, `/?month=${MONTH}`)).not.toContain('id="assigned-food"');
    expect(await get(env, "/categories")).toContain("/categories/food/unhide");
    await formPost(env, "/categories/food/unhide", {});
    expect(db.rows("SELECT hidden FROM categories WHERE id = 'food'")).toEqual([{ hidden: 0 }]);
  });

  it("reorders categories and groups one step at a time", async () => {
    const db = twoCategories();
    const env = envFor(db);
    const order = () => db.rows<{ id: string }>("SELECT id FROM categories ORDER BY sort_order, name").map((row) => row.id);
    expect(order()).toEqual(["rent", "food"]);
    await formPost(env, "/categories/food/up", {});
    expect(order()).toEqual(["food", "rent"]);
    await formPost(env, "/categories/food/up", {});
    expect(order()).toEqual(["food", "rent"]);
    await formPost(env, "/categories/food/down", {});
    expect(order()).toEqual(["rent", "food"]);
    db.run("INSERT INTO category_groups (id, name, sort_order, hidden) VALUES ('g2', 'Second', 2, 0)");
    await formPost(env, "/groups/g2/up", {});
    expect(db.rows("SELECT id FROM category_groups ORDER BY sort_order")).toEqual([{ id: "g2" }, { id: "g1" }]);
  });
});

describe("budget inline assign and cover", () => {
  it("saves an assigned amount from the row form and returns to the month", async () => {
    const db = twoCategories();
    const env = envFor(db);
    const response = await formPost(env, "/budget/assign", { category_id: "rent", month: MONTH, assigned: "250.50" });
    expect(response.headers.get("location")).toBe(`/?month=${MONTH}`);
    expect(db.rows("SELECT assigned_cents FROM monthly_assignments WHERE category_id = 'rent'")).toEqual([{ assigned_cents: 25_050 }]);
    const page = await get(env, `/?month=${MONTH}`);
    expect(page).toContain("data-inline");
    expect(page).toContain('value="250.50"');
    expect(page).not.toContain(">Save<button");
    const bad = await formPost(env, "/budget/assign", { category_id: "rent", month: MONTH, assigned: "abc" });
    expect(bad.headers.get("location")).toBe(`/?month=${MONTH}&error=bad_amount`);
  });

  it("shows an overspent chip, a Cover form prefilled with the shortfall, and a negative Ready to Assign notice", async () => {
    const db = twoCategories();
    const env = envFor(db);
    await formPost(env, "/budget/assign", { category_id: "rent", month: MONTH, assigned: "500.00" });
    addTx(db, "big", "checking", -12_000, { date: `${MONTH}-02`, categoryId: "food" });
    const page = await get(env, `/?month=${MONTH}`);
    expect(page).toContain("Overspent");
    expect(page).toContain('action="/budget/cover"');
    expect(page).toContain('name="amount" value="120.00"');
    expect(page).toContain("Cover $120.00");
    expect(page).toContain(">from Rent</span>");
    await formPost(env, "/budget/assign", { category_id: "rent", month: MONTH, assigned: "5000.00" });
    expect(await get(env, `/?month=${MONTH}`)).toContain("more than the cash you have");
  });

  it("covers the shortfall in one post, with or without an amount", async () => {
    const db = twoCategories();
    const env = envFor(db);
    await formPost(env, "/budget/assign", { category_id: "rent", month: MONTH, assigned: "500.00" });
    addTx(db, "big", "checking", -12_000, { date: `${MONTH}-02`, categoryId: "food" });
    const covered = await formPost(env, "/budget/cover", { month: MONTH, to_id: "food", from_id: "rent", amount: "120.00" });
    expect(covered.headers.get("location")).toBe(`/?month=${MONTH}`);
    expect(db.rows("SELECT category_id, assigned_cents FROM monthly_assignments ORDER BY category_id")).toEqual([
      { category_id: "food", assigned_cents: 12_000 },
      { category_id: "rent", assigned_cents: 38_000 },
    ]);
    addTx(db, "more", "checking", -3_000, { date: `${MONTH}-03`, categoryId: "food" });
    await formPost(env, "/budget/cover", { month: MONTH, to_id: "food", from_id: "rent" });
    expect(db.rows("SELECT assigned_cents FROM monthly_assignments WHERE category_id = 'food'")).toEqual([{ assigned_cents: 15_000 }]);
    const tooMuch = await formPost(env, "/budget/cover", { month: MONTH, to_id: "food", from_id: "rent", amount: "99999" });
    expect(tooMuch.headers.get("location")).toBe(`/?month=${MONTH}&error=not_enough`);
    const same = await formPost(env, "/budget/cover", { month: MONTH, to_id: "food", from_id: "food", amount: "1.00" });
    expect(same.headers.get("location")).toBe(`/?month=${MONTH}&error=same_category`);
  });

  it("opens the Move money dialog prefilled from the query", async () => {
    const env = envFor(twoCategories());
    const page = await get(env, `/?month=${MONTH}&move=1&to=food&amount=12.00`);
    expect(page).toContain('<dialog id="move-dialog" class="dialog" open>');
    expect(page).toContain('value="12.00"');
    expect(page).toContain('<option value="food" selected>');
  });
});

describe("stale bank data banner", () => {
  it("shows only when the last sync is more than about a day old", async () => {
    const db = twoCategories();
    const env = envFor(db);
    db.run("UPDATE accounts SET source = 'simplefin', simplefin_id = 'feed' WHERE id = 'checking'");
    db.run("UPDATE accounts SET balance_at = ? WHERE id = 'checking'", new Date().toISOString());
    expect(await get(env, "/")).not.toContain("balances may be a little behind");
    db.run("UPDATE accounts SET balance_at = ? WHERE id = 'checking'", new Date(Date.now() - 30 * 3600 * 1000).toISOString());
    expect(await get(env, "/")).toContain("balances may be a little behind");
  });
});

describe("transactions: add, filter, save and bulk", () => {
  it("adds a transaction from the Transactions page and returns to the list", async () => {
    const db = twoCategories();
    const env = envFor(db);
    const response = await formPost(env, "/transactions", {
      next: "transactions", return: "?q=tea", account_id: "checking", date: "2026-12-10", amount: "4.25", direction: "out", payee: "Tea House", category_id: "food",
    });
    expect(response.headers.get("location")).toBe("/transactions?q=tea");
    expect(db.rows("SELECT amount_cents, payee, category_id FROM transactions WHERE payee = 'Tea House'")).toEqual([
      { amount_cents: -425, payee: "Tea House", category_id: "food" },
    ]);
    const bad = await formPost(env, "/transactions", { next: "transactions", account_id: "checking", date: "2026-12-10", amount: "x", direction: "out" });
    expect(bad.headers.get("location")).toBe("/transactions?error=bad_amount");
    const missing = await formPost(env, "/transactions", { next: "transactions", account_id: "nope", date: "2026-12-10", amount: "1", direction: "out" });
    expect(missing.headers.get("location")).toBe("/transactions?error=not_found");
  });

  it("filters by search text, category, uncategorized and date range", async () => {
    const db = twoCategories();
    addTx(db, "a", "checking", -500, { date: "2026-11-02", payee: "Alpha Cafe", categoryId: "food" });
    addTx(db, "b", "checking", -700, { date: "2026-11-20", payee: "Beta Books" });
    addTx(db, "c", "checking", -900, { date: "2026-12-05", payee: "Gamma 100% Gas", categoryId: "rent" });
    const env = envFor(db);
    const has = (html: string, id: string) => html.includes(`action="/transactions/${id}/category"`);
    const search = await get(env, "/transactions?q=cafe");
    expect([has(search, "a"), has(search, "b"), has(search, "c")]).toEqual([true, false, false]);
    const literal = await get(env, "/transactions?q=100%25");
    expect([has(literal, "a"), has(literal, "c")]).toEqual([false, true]);
    const byCat = await get(env, "/transactions?category=food");
    expect([has(byCat, "a"), has(byCat, "b")]).toEqual([true, false]);
    const none = await get(env, "/transactions?category=none");
    expect([has(none, "a"), has(none, "b"), has(none, "c")]).toEqual([false, true, false]);
    const range = await get(env, "/transactions?from=2026-11-10&to=2026-11-30");
    expect([has(range, "a"), has(range, "b"), has(range, "c")]).toEqual([false, true, false]);
    expect(await get(env, "/transactions?q=zzz")).toContain("No transactions match.");
  });

  it("keeps every filter when a category save sends you back", async () => {
    const db = twoCategories();
    addTx(db, "a", "checking", -500, { payee: "Alpha Cafe" });
    const env = envFor(db);
    const saved = await formPost(env, "/transactions/a/category", {
      next: "transactions", return: "?q=alpha&account=checking&category=none&from=2026-12-01&to=2026-12-31&needs=category&page=2", category_id: "food",
    });
    expect(saved.headers.get("location")).toBe("/transactions?q=alpha&account=checking&category=none&from=2026-12-01&to=2026-12-31&needs=category&page=2");
    expect(db.rows("SELECT category_id FROM transactions WHERE id = 'a'")).toEqual([{ category_id: "food" }]);
    const page = await get(env, "/transactions");
    expect(page).toContain("data-autosubmit");
  });

  it("categorizes several transactions at once, and clears with no category", async () => {
    const db = twoCategories();
    addTx(db, "a", "checking", -500);
    addTx(db, "b", "checking", -600);
    addTx(db, "c", "checking", -700);
    const env = envFor(db);
    const body = new URLSearchParams([["id", "a"], ["id", "b"], ["id", "ghost"], ["category_id", "food"], ["return", "?needs=category"]]).toString();
    const response = await worker.fetch(new Request(`${HOST}/transactions/bulk`, {
      method: "POST",
      headers: { origin: HOST, "content-type": "application/x-www-form-urlencoded" },
      body,
    }), env);
    expect(response.headers.get("location")).toBe("/transactions?needs=category");
    expect(db.rows("SELECT id, category_id FROM transactions WHERE source = 'manual' ORDER BY id")).toEqual([
      { id: "a", category_id: "food" }, { id: "b", category_id: "food" }, { id: "c", category_id: null },
    ]);
    expect(db.rows("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'categorize'")).toEqual([{ n: 2 }]);
    const none = await formPost(env, "/transactions/bulk", { return: "", category_id: "food" });
    expect(none.headers.get("location")).toBe("/transactions?error=not_found");
    const unknown = await formPost(env, "/transactions/bulk", { id: "c", category_id: "nope" });
    expect(unknown.headers.get("location")).toBe("/transactions?error=not_found");
    await formPost(env, "/transactions/bulk", { id: "a", category_id: "" });
    expect(db.rows("SELECT category_id FROM transactions WHERE id = 'a'")).toEqual([{ category_id: null }]);
  });
});

describe("navigation and bills forecast", () => {
  it("renders a sidebar nav with every page and no hidden Menu button", async () => {
    const page = await get(envFor(twoCategories()), "/accounts");
    for (const href of ['href="/"', 'href="/transactions"', 'href="/bills"', 'href="/accounts"', 'href="/settings"']) expect(page).toContain(href);
    expect(page).not.toContain("nav-toggle");
    expect(page).toContain('aria-current="page"');
  });

  it("collapses repeated balances and marks the lowest day on the bills page", async () => {
    const db = twoCategories();
    const env = envFor(db);
    const page = await get(env, "/bills");
    expect(page).toContain("quiet-day");
    expect(page).toContain("Lowest");
  });
});
