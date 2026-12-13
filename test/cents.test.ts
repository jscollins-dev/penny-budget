import { describe, expect, it } from "vitest";
import worker from "../src/index";
import { MAX_ABS_CENTS, requireCents } from "../src/domain/cents";
import {
  adjustBalance,
  createBill,
  createTransaction,
  createTransfer,
  importAssignments,
  importYnab,
  moveMoney,
  setAssignment,
  validateImport,
  type BillInput,
} from "../src/write";
import { todayIn } from "../src/read";
import { createTestDb } from "./helpers/d1.mjs";
import { MONTH, TODAY, addAccount, addCategory, count, envFor, freshDb } from "./helpers/seed";

const bad = [12.5, "1e3", "1000", Number.NaN, Number.POSITIVE_INFINITY, MAX_ABS_CENTS + 1, null, undefined, true, {}];

describe("requireCents", () => {
  it("accepts whole cents in range", () => {
    for (const value of [0, 1, -1, 123_456, MAX_ABS_CENTS, -MAX_ABS_CENTS]) expect(requireCents(value)).toBe(true);
  });
  it("rejects fractions, strings, NaN and out-of-range values", () => {
    for (const value of bad) expect(requireCents(value)).toBe(false);
  });
});

describe("write functions reject amounts that are not whole cents", () => {
  it("returns bad_amount and writes nothing", async () => {
    const db = freshDb();
    addAccount(db, "checking");
    addAccount(db, "savings");
    addCategory(db, "rent");
    addCategory(db, "food");
    const asNumber = (value: unknown) => value as number;
    for (const value of bad) {
      expect(await setAssignment(db, "t", "rent", MONTH, asNumber(value), TODAY)).toEqual({ ok: false, error: "bad_amount" });
      expect(await moveMoney(db, "t", "rent", "food", MONTH, asNumber(value), TODAY)).toEqual({ ok: false, error: "bad_amount" });
      expect(await adjustBalance(db, "t", "checking", asNumber(value), TODAY)).toEqual({ ok: false, error: "bad_amount" });
      expect(
        await createTransaction(db, "t", { accountId: "checking", date: TODAY, amountCents: asNumber(value), payee: "x", memo: "", categoryId: null }),
      ).toEqual({ ok: false, error: "bad_amount" });
      expect(
        await createTransfer(db, "t", { fromId: "checking", toId: "savings", amountCents: asNumber(value), date: TODAY, payee: "", categoryId: null }),
      ).toEqual({ ok: false, error: "bad_amount" });
      const bill: BillInput = {
        name: "City Power",
        amountCents: asNumber(value),
        amountRule: "fixed",
        scheduleKind: "monthly",
        scheduleDay: 5,
        scheduleMonth: null,
        scheduleDate: null,
        direction: "outflow",
        accountId: "checking",
        autopay: true,
        payeePattern: "",
        categoryId: null,
        dateCertainty: "confirmed",
        flexDays: 2,
        active: true,
      };
      expect(await createBill(db, "t", bill)).toEqual({ ok: false, error: "bad_amount" });
    }
    expect(count(db, "monthly_assignments")).toBe(0);
    expect(count(db, "transactions")).toBe(0);
    expect(count(db, "bills")).toBe(0);
    expect(count(db, "audit_log")).toBe(0);
  });

  it("still accepts whole cents", async () => {
    const db = freshDb();
    addCategory(db, "rent");
    expect(await setAssignment(db, "t", "rent", MONTH, 12_345, TODAY)).toEqual({ ok: true });
    expect(db.rows("SELECT assigned_cents, typeof(assigned_cents) AS t FROM monthly_assignments")).toEqual([{ assigned_cents: 12_345, t: "integer" }]);
  });
});

describe("JSON API amount checks", () => {
  async function post(db: ReturnType<typeof freshDb>, path: string, body: unknown) {
    const request = new Request(`https://penny.example.test${path}`, {
      method: "POST",
      headers: { origin: "https://penny.example.test", "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const response = await worker.fetch(request, envFor(db));
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  }

  it("returns 400 bad_amount for fractional, string and missing amounts", async () => {
    const db = freshDb();
    addAccount(db, "checking");
    addAccount(db, "savings");
    addCategory(db, "rent");
    addCategory(db, "food");
    const cases: [string, Record<string, unknown>][] = [
      ["/api/budget/assign", { category_id: "rent", month: MONTH, assigned_cents: 12.5 }],
      ["/api/budget/assign", { category_id: "rent", month: MONTH, assigned_cents: "1e3" }],
      ["/api/budget/assign", { category_id: "rent", month: MONTH }],
      ["/api/budget/move", { from_category_id: "rent", to_category_id: "food", month: MONTH, amount_cents: 0.5 }],
      ["/api/accounts/checking/balance", { balance_cents: "500" }],
      ["/api/transactions", { account_id: "checking", date: TODAY, amount_cents: -2.25, payee: "Cafe" }],
      ["/api/transfers", { from_account_id: "checking", to_account_id: "savings", amount_cents: 1e12, date: TODAY }],
      ["/api/bills", { name: "Phone Co", amount_cents: 45.5 }],
    ];
    for (const [path, body] of cases) {
      expect(await post(db, path, body)).toEqual({ status: 400, body: { error: "bad_amount" } });
    }
    expect(count(db, "monthly_assignments")).toBe(0);
    expect(count(db, "transactions")).toBe(0);
    expect(count(db, "bills")).toBe(0);
  });

  it("accepts an integer amount", async () => {
    const db = freshDb();
    addCategory(db, "rent");
    // The month must be this month or next by the real clock, so it comes from the clock, not a fixed date.
    const month = todayIn("America/Chicago").slice(0, 7);
    expect(await post(db, "/api/budget/assign", { category_id: "rent", month, assigned_cents: 5_000 })).toEqual({
      status: 200,
      body: { ok: true },
    });
  });
});

describe("YNAB import validation", () => {
  const good = () => ({
    cutover_on: "2026-12-01",
    month: MONTH,
    accounts: [{ name: "Everyday Checking", kind: "on_budget", balance_cents: 100_000 }],
    groups: [
      {
        name: "Bills",
        sort_order: 0,
        hidden: false,
        categories: [{ name: "Rent", sort_order: 0, hidden: false, target_note: "", available_cents: 5_000, assigned_cents: 5_000 }],
      },
    ],
  });

  it("accepts the shape the import script sends", () => {
    expect(validateImport(good())).toBeNull();
  });

  it("rejects bad amounts, names, kinds and shapes before writing", async () => {
    const cases: [string, (payload: ReturnType<typeof good>) => unknown][] = [
      ["bad_amount", (p) => ((p.accounts[0] as Record<string, unknown>).balance_cents = 10.5)],
      ["bad_amount", (p) => ((p.groups[0].categories[0] as Record<string, unknown>).available_cents = "50")],
      ["bad_amount", (p) => ((p.groups[0].categories[0] as Record<string, unknown>).assigned_cents = undefined)],
      ["bad_import", (p) => (p.accounts[0].name = "  ")],
      ["bad_import", (p) => (p.groups[0].name = "x".repeat(201))],
      ["bad_import", (p) => (p.accounts[0].kind = "credit")],
      ["bad_import", (p) => ((p as Record<string, unknown>).groups = "nope")],
      ["bad_import", (p) => ((p.groups[0] as Record<string, unknown>).categories = null)],
      ["bad_date", (p) => (p.cutover_on = "12/01/2026")],
    ];
    for (const [error, mutate] of cases) {
      const db = freshDb();
      const payload = good();
      mutate(payload);
      expect(await importYnab(db, "t", payload as never)).toEqual({ ok: false, error });
      expect(count(db, "categories")).toBe(0);
      expect(count(db, "accounts")).toBe(0);
      expect(count(db, "audit_log")).toBe(0);
    }
    expect(validateImport(null)).toBe("bad_import");
    expect(validateImport([])).toBe("bad_import");
  });

  it("checks every assignment before writing any", async () => {
    const db = freshDb();
    addCategory(db, "rent");
    const result = await importAssignments(
      db,
      "t",
      {
        month: MONTH,
        assignments: [
          { group_name: "Bills", category_name: "Category rent", assigned_cents: 100 },
          { group_name: "Bills", category_name: "Category rent", assigned_cents: 1.5 },
        ],
      },
      TODAY,
    );
    expect(result).toEqual({ ok: false, error: "bad_amount" });
    expect(count(db, "monthly_assignments")).toBe(0);
  });
});

describe("integer cents in the schema (0002)", () => {
  it("rejects a REAL in money columns", () => {
    const db = freshDb();
    addAccount(db, "checking");
    addCategory(db, "c");
    expect(() =>
      db.run(
        `INSERT INTO transactions (id, account_id, posted_on, amount_cents, status, source, created_at, updated_at)
         VALUES ('t1', 'checking', '2026-12-10', 12.5, 'posted', 'manual', 'x', 'x')`,
      ),
    ).toThrow(/CHECK constraint failed/);
    expect(() => db.run("INSERT INTO monthly_assignments (category_id, month, assigned_cents) VALUES ('c', '2026-12', 12.5)")).toThrow(
      /CHECK constraint failed/,
    );
    expect(() => db.run("INSERT INTO opening_balances (category_id, available_cents) VALUES ('c', 0.1)")).toThrow(/CHECK constraint failed/);
    expect(() => db.run("UPDATE accounts SET available_cents = 1.5 WHERE id = 'checking'")).toThrow(/CHECK constraint failed/);
    db.run("UPDATE accounts SET available_cents = NULL WHERE id = 'checking'");
    db.run("INSERT INTO monthly_assignments (category_id, month, assigned_cents) VALUES ('c', '2026-12', 1250)");
  });

  it("keeps existing rows and indexes when applied on top of 0001", () => {
    const db = createTestDb("0001_init.sql");
    addAccount(db, "checking", { source: "simplefin", simplefinId: "sf-1" });
    db.run(
      `INSERT INTO transactions (id, account_id, posted_on, amount_cents, status, source, simplefin_id, created_at, updated_at)
       VALUES ('t1', 'checking', '2026-12-10', -2500, 'posted', 'bank', 'b1', 'x', 'x')`,
    );
    db.run("INSERT INTO monthly_assignments (category_id, month, assigned_cents) VALUES ('c', '2026-12', 4000)");
    db.run("INSERT INTO alerts (id, kind, dedup_key, amount_cents, body, push_body, created_at) VALUES ('a1', 'test', 'k', 0, 'b', 'p', 'x')");
    db.applyMigration("0002_integer_cents.sql");
    expect(db.rows("SELECT id, amount_cents FROM transactions")).toEqual([{ id: "t1", amount_cents: -2500 }]);
    expect(db.rows("SELECT assigned_cents FROM monthly_assignments")).toEqual([{ assigned_cents: 4000 }]);
    expect(db.rows("SELECT simplefin_id FROM accounts")).toEqual([{ simplefin_id: "sf-1" }]);
    const indexes = db.rows<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%' ORDER BY name").map((row) => row.name);
    expect(indexes).toEqual(
      expect.arrayContaining(["idx_accounts_simplefin", "idx_alerts_dedup", "idx_tx_account_date", "idx_tx_category", "idx_tx_simplefin"]),
    );
    expect(() =>
      db.run(
        `INSERT INTO transactions (id, account_id, posted_on, amount_cents, status, source, simplefin_id, created_at, updated_at)
         VALUES ('t2', 'checking', '2026-12-11', -100, 'posted', 'bank', 'b1', 'x', 'x')`,
      ),
    ).toThrow(/UNIQUE/);
  });
});
