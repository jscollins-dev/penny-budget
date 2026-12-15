// Preloaded with `node --import` by test/import-script.test.ts. Replaces fetch with made-up YNAB
// and Penny answers, and writes the headers of each request to STUB_CAPTURE_FILE. Nothing leaves the machine.
import { appendFileSync } from "node:fs";

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === "string" ? input : input.url);
  const headers = Object.fromEntries(new Headers(init.headers ?? {}).entries());
  let body = null;
  if (typeof init.body === "string") {
    try {
      body = JSON.parse(init.body);
    } catch {
      body = init.body.slice(0, 180);
    }
  }
  appendFileSync(process.env.STUB_CAPTURE_FILE, `${JSON.stringify({ host: url.host, path: url.pathname, method: init.method ?? "GET", headers, body })}\n`);
  if (url.host === "api.ynab.com") {
    if (url.pathname === "/v1/budgets") {
      return json({ data: { budgets: [{ id: "plan-old", name: "2024 archive" }, { id: "plan-2026", name: "2026 Budget" }] } });
    }
    if (url.pathname.endsWith("/accounts")) {
      return json({
        data: {
          accounts: [
            { id: "ynab-2528", name: "Jeremy Checking – 2528", on_budget: true, balance: 73430 },
            { id: "ynab-4400", name: "Wilma Checking – 4400", on_budget: true, balance: 100000 },
            { id: "ynab-x", name: "X Money savings", on_budget: true, balance: 50000 },
            { id: "ynab-card", name: "Academy Card (Mom)", on_budget: true, balance: 0 },
            { id: "ynab-novo", name: "Novo", on_budget: false, balance: 0 },
          ],
        },
      });
    }
    if (url.pathname.endsWith("/transactions")) return json({ data: { transactions: [] } });
    if (url.pathname.endsWith("/categories")) {
      return json({ data: { category_groups: [{ id: "grp-1", name: "Bills", categories: [{ id: "cat-1", name: "Rent" }] }] } });
    }
    if (url.pathname.includes("/months/")) {
      return json({ data: { month: { to_be_budgeted: 50000, categories: [{ id: "cat-1", balance: 50000, budgeted: 50000 }] } } });
    }
    return json({ error: "not stubbed" }, 404);
  }
  if (process.env.STUB_ACCESS_REQUIRED === "1" && !headers["cf-access-client-id"]) return json({ error: "unauthorized" }, 401);
  if (url.pathname === "/api/import/ynab") return json({ ok: true });
  if (url.pathname === "/api/parity") {
    return json({
      ready_to_assign_cents: 5000,
      window_start: "2026-11-15",
      accounts: [
        { id: "penny-2528", name: "Everyday Checking", label: "Everyday Checking (2528)", kind: "on_budget", balance_cents: 32108 },
        { id: "penny-4400", name: "Checking 4400", label: "Everyday Checking (4400)", kind: "on_budget", balance_cents: 10000 },
        { id: "penny-novo", name: "Novo", label: "Novo", kind: "tracking", balance_cents: 0 },
      ],
      categories: [{ group: "Bills", name: "Rent", available_cents: 5000, assigned_cents: 5000 }],
    });
  }
  return json({ error: "not stubbed" }, 404);
};
