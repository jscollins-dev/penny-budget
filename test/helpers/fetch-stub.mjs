// Preloaded with `node --import` by test/import-script.test.ts. Replaces fetch with made-up YNAB
// and Penny answers, and writes the headers of each request to STUB_CAPTURE_FILE. Nothing leaves the machine.
import { appendFileSync } from "node:fs";

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === "string" ? input : input.url);
  const headers = Object.fromEntries(new Headers(init.headers ?? {}).entries());
  appendFileSync(process.env.STUB_CAPTURE_FILE, `${JSON.stringify({ host: url.host, path: url.pathname, method: init.method ?? "GET", headers })}\n`);
  if (url.host === "api.ynab.com") {
    if (url.pathname === "/v1/budgets") return json({ data: { budgets: [{ id: "plan-1" }] } });
    if (url.pathname.endsWith("/accounts")) return json({ data: { accounts: [{ name: "Everyday Checking", on_budget: true, balance: 100000 }] } });
    if (url.pathname.endsWith("/categories")) {
      return json({ data: { category_groups: [{ name: "Bills", categories: [{ id: "cat-1", name: "Rent" }] }] } });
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
      accounts: [{ name: "Everyday Checking", balance_cents: 10000 }],
      categories: [{ group: "Bills", name: "Rent", available_cents: 5000, assigned_cents: 5000 }],
    });
  }
  return json({ error: "not stubbed" }, 404);
};
