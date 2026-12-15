import { describe, expect, it } from "vitest";
import worker from "../src/index";
import { addDays } from "../src/domain/dates";
import { rebuildForecast } from "../src/jobs";
import { todayIn } from "../src/read";
import { HOST, MONTH, envFor, freshDb } from "./helpers/seed";

// Hostile text a bank feed or a typo could put in a payee or a name.
const PAYEE = `<script>alert("payee")</script>`;
const CATEGORY = `"><img src=x onerror=alert(1)>`;
const GROUP = `</h2><iframe src="https://evil.example">`;
const ACCOUNT = `<b onmouseover='alert(2)'>Wallet</b>`;
const BILL = `<svg onload=alert(3)>`;
const MEMO = `' autofocus onfocus='alert(4)`;
const TOKEN = `<img src=x onerror=alert(5)>`;
const DEVICE = `<script src=//evil.example/x.js></script>`;

async function hostileDb() {
  const db = freshDb();
  const stamp = "2026-12-01T00:00:00Z";
  const today = todayIn("America/Chicago");
  db.run("INSERT INTO accounts (id, name, label, owner_name, kind, source, balance_cents, hidden, created_at) VALUES ('acct', ?, ?, ?, 'on_budget', 'manual', 0, 0, ?)", ACCOUNT, ACCOUNT, ACCOUNT, stamp);
  db.run("INSERT INTO category_groups (id, name, sort_order, hidden) VALUES ('grp', ?, 1, 0)", GROUP);
  db.run("INSERT INTO categories (id, group_id, name, sort_order, hidden, target_note, created_at) VALUES ('cat', 'grp', ?, 1, 0, ?, ?)", CATEGORY, CATEGORY, stamp);
  db.run("INSERT INTO monthly_assignments (category_id, month, assigned_cents) VALUES ('cat', ?, 100)", MONTH);
  db.run(
    `INSERT INTO transactions (id, account_id, posted_on, amount_cents, payee, memo, category_id, status, source, created_at, updated_at)
     VALUES ('tx1', 'acct', ?, -500, ?, ?, NULL, 'posted', 'manual', ?, ?), ('tx2', 'acct', ?, -700, ?, '', 'cat', 'posted', 'manual', ?, ?)`,
    today, PAYEE, MEMO, stamp, stamp, today, PAYEE, stamp, stamp,
  );
  db.run(
    `INSERT INTO bills (id, name, amount_cents, amount_rule, schedule_kind, schedule_date, direction, account_id, payee_pattern, date_certainty, created_at)
     VALUES ('bill', ?, 900, 'fixed', 'once', ?, 'outflow', 'acct', ?, 'confirmed', ?)`,
    BILL, addDays(today, 2), BILL, stamp,
  );
  db.run("INSERT INTO alerts (id, kind, dedup_key, amount_cents, body, push_body, created_at) VALUES ('al', 'test', 'k', 0, ?, ?, ?)", BILL, BILL, stamp);
  db.run("INSERT INTO api_tokens (id, name, token_hash, role, created_at) VALUES ('tok', ?, 'hash', 'read', ?)", TOKEN, stamp);
  db.run("INSERT INTO push_subscriptions (id, endpoint, p256dh, auth, device_label, created_at) VALUES ('sub', 'https://push.example.test/s', 'a', 'b', ?, ?)", DEVICE, stamp);
  await rebuildForecast(db);
  return db;
}

const escape = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

describe("HTML escaping of names from the bank and from you", () => {
  it("every page escapes hostile payees, categories, groups, accounts, bills, tokens and devices", async () => {
    const db = await hostileDb();
    const pages: Record<string, string[]> = {
      "/": [CATEGORY, GROUP],
      "/accounts": [ACCOUNT],
      "/accounts/acct": [ACCOUNT, PAYEE, MEMO, CATEGORY],
      "/transactions": [PAYEE, ACCOUNT, CATEGORY],
      "/bills": [BILL, ACCOUNT, CATEGORY],
      "/settings": [TOKEN, DEVICE],
    };
    for (const [path, values] of Object.entries(pages)) {
      const response = await worker.fetch(new Request(`${HOST}${path}`), envFor(db));
      expect(response.status, path).toBe(200);
      const html = await response.text();
      for (const value of [PAYEE, CATEGORY, GROUP, ACCOUNT, BILL, MEMO, TOKEN, DEVICE]) {
        expect(html.includes(value), `${path} contains raw ${value}`).toBe(false);
      }
      for (const value of values) expect(html, `${path} shows ${value}`).toContain(escape(value));
      expect(html).not.toMatch(/<script>alert|<img src=x|<svg onload|<iframe/);
    }
  });

  it("pages send a strict content security policy", async () => {
    const response = await worker.fetch(new Request(`${HOST}/`), envFor(await hostileDb()));
    expect(response.headers.get("content-security-policy")).toContain("script-src 'self'");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  });
});
