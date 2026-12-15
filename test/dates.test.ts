import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isCalendarDate, isCalendarMonth } from "../src/domain/dates";
import { todayIn } from "../src/read";
import { createBill, createTransaction, createTransfer, importAssignments, importYnab, moveMoney, setAssignment, updateManual, validateImport } from "../src/write";
import { addAccount, addCategory, addTx, api, count, envFor, freshDb } from "./helpers/seed";

const today = () => todayIn("America/Chicago");
const IMPOSSIBLE_DATES = ["2026-13-45", "2026-02-29", "2026-04-31", "2026-00-10", "2026-12-00", "2026-1-01", "20261201", "0000-01-01", " 2026-12-01"];
const IMPOSSIBLE_MONTHS = ["2026-13", "2026-00", "2026-1", "202612", "2026-12-01", "9999-99"];

describe("calendar checks", () => {
  it("accepts real dates and months only", () => {
    for (const ok of ["2026-12-13", "2028-02-29", "2026-02-28", "2027-01-01", "2026-12-31"]) expect(isCalendarDate(ok), ok).toBe(true);
    for (const bad of [...IMPOSSIBLE_DATES, null, 20261213, undefined]) expect(isCalendarDate(bad), String(bad)).toBe(false);
    for (const ok of ["2026-12", "2027-01", "2026-01"]) expect(isCalendarMonth(ok), ok).toBe(true);
    for (const bad of [...IMPOSSIBLE_MONTHS, null, 202612]) expect(isCalendarMonth(bad), String(bad)).toBe(false);
  });
});

function wallet() {
  const db = freshDb();
  addAccount(db, "cash", { name: "Cash Wallet" });
  addAccount(db, "jar", { name: "Coin Jar" });
  addCategory(db, "food");
  addCategory(db, "fun");
  addTx(db, "open", "cash", 20_000, { source: "opening" });
  addTx(db, "lunch", "cash", -1_500, { categoryId: "food", date: today() });
  return db;
}

describe("impossible dates are refused everywhere", () => {
  it("POST /api/transactions with 2026-13-45 is refused and writes nothing", async () => {
    const db = wallet();
    const before = count(db, "transactions");
    const response = await api(envFor(db), "POST", "/api/transactions", { account_id: "cash", date: "2026-13-45", amount_cents: -5_000, category_id: "food" });
    expect(response).toEqual({ status: 400, body: { error: "bad_date" } });
    expect(count(db, "transactions")).toBe(before);
  });

  it("transactions, transfers, edits and bills", async () => {
    const db = wallet();
    for (const date of IMPOSSIBLE_DATES) {
      expect(await createTransaction(db, "t", { accountId: "cash", date, amountCents: -100, payee: "", memo: "", categoryId: null }), date).toEqual({ ok: false, error: "bad_date" });
      expect(await createTransfer(db, "t", { fromId: "cash", toId: "jar", amountCents: 100, date, payee: "", categoryId: null }), date).toEqual({ ok: false, error: "bad_date" });
      expect(await updateManual(db, "t", "lunch", { date }), date).toEqual({ ok: false, error: "bad_date" });
      expect(
        await createBill(db, "t", {
          name: "Gym",
          amountCents: 1_000,
          amountRule: "fixed",
          scheduleKind: "once",
          scheduleDay: null,
          scheduleMonth: null,
          scheduleDate: date,
          direction: "outflow",
          accountId: "cash",
          autopay: false,
          payeePattern: "",
          categoryId: null,
          dateCertainty: "confirmed",
          flexDays: 0,
          active: true,
        }),
        date,
      ).toEqual({ ok: false, error: "bad_bill" });
    }
    expect(count(db, "transactions")).toBe(2);
    expect(count(db, "transfers")).toBe(0);
    expect(count(db, "bills")).toBe(0);
    expect(db.rows("SELECT posted_on FROM transactions WHERE id = 'lunch'")).toEqual([{ posted_on: today() }]);
    // A real date still works.
    expect(await createTransaction(db, "t", { accountId: "cash", date: today(), amountCents: -100, payee: "", memo: "", categoryId: null })).toEqual({ ok: true });
  });

  it("assignments and moves with an impossible month write nothing", async () => {
    const db = wallet();
    for (const month of IMPOSSIBLE_MONTHS) {
      expect((await setAssignment(db, "t", "food", month, 1_000, today())).ok, month).toBe(false);
      expect((await moveMoney(db, "t", "food", "fun", month, 100, today())).ok, month).toBe(false);
      expect((await importAssignments(db, "t", { month, assignments: [{ group_name: "Bills", category_name: "Category food", assigned_cents: 100 }] }, today())).ok, month).toBe(false);
    }
    expect(count(db, "monthly_assignments")).toBe(0);
  });

  it("a YNAB import with a bad month or cutover date is refused before writing", async () => {
    const good = () => ({
      cutover_on: "2026-12-01",
      month: "2026-12",
      accounts: [{ name: "Everyday Checking", kind: "on_budget", balance_cents: 100_000 }],
      groups: [{ name: "Bills", sort_order: 0, hidden: false, categories: [{ name: "Rent", sort_order: 0, hidden: false, target_note: "", available_cents: 5_000, assigned_cents: 5_000 }] }],
    });
    expect(validateImport(good())).toBeNull();
    for (const month of IMPOSSIBLE_MONTHS) {
      const db = freshDb();
      expect(await importYnab(db, "t", { ...good(), month } as never), month).toEqual({ ok: false, error: "bad_date" });
      expect(count(db, "categories") + count(db, "accounts") + count(db, "opening_balances")).toBe(0);
    }
    for (const cutover_on of IMPOSSIBLE_DATES) expect(validateImport({ ...good(), cutover_on }), cutover_on).toBe("bad_date");
    const db = freshDb();
    expect(await api(envFor(db), "POST", "/api/import/ynab", { ...good(), month: "2026-13" })).toEqual({ status: 400, body: { error: "bad_date" } });
    expect(count(db, "categories")).toBe(0);
  });

  it("the import script refuses a bad --month before any request", () => {
    const root = join(__dirname, "..");
    const result = spawnSync(
      process.execPath,
      ["--experimental-strip-types", join(root, "tools/import-ynab.mjs"), "--api", "https://penny.example.test", "--penny-token", "penny_test_token", "--month", "2026-13"],
      { env: { PATH: process.env.PATH ?? "", YNAB_TOKEN: "ynab-test-token" } as unknown as NodeJS.ProcessEnv, encoding: "utf8" },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("--month must be a real month");
  });

  it("API month parameters are checked", async () => {
    const db = wallet();
    for (const month of ["2026-13", "2026-00", "nope"]) {
      expect(await api(envFor(db), "GET", `/api/budget?month=${month}`), month).toEqual({ status: 400, body: { error: "bad_date" } });
      expect(await api(envFor(db), "GET", `/api/parity?month=${month}`), month).toEqual({ status: 400, body: { error: "bad_date" } });
    }
    expect((await api(envFor(db), "GET", "/api/budget?month=2026-12")).status).toBe(200);
    const { default: worker } = await import("../src/index");
    const page = await worker.fetch(new Request("https://penny.example.test/?month=2026-13"), envFor(db));
    expect(page.headers.get("location")).toContain("error=bad_date");
  });
});

describe("migration 0008 date triggers", () => {
  it("refuse impossible dates written straight to the database, and keep rows already stored", async () => {
    const { createTestDb } = await import("./helpers/d1.mjs");
    const old = createTestDb("0007_occurrence_nominal_dates.sql");
    addAccount(old, "cash");
    addTx(old, "legacy", "cash", -100, { date: "2026-13-45" });
    old.applyMigration("0008_date_checks.sql");
    expect(count(old, "transactions", "id = 'legacy'")).toBe(1);

    const db = wallet();
    for (const date of ["2026-13-45", "2026-02-30", "2026-12-1", "nope"]) {
      expect(() => addTx(db, `bad-${date}`, "cash", -100, { date }), date).toThrow(/not a real date/);
      expect(() => db.run("UPDATE transactions SET posted_on = ? WHERE id = 'lunch'", date), date).toThrow(/not a real date/);
      expect(() => db.run("UPDATE app_meta SET cutover_on = ?", date), date).toThrow(/not a real date/);
    }
    for (const month of ["2026-13", "2026-1", "2026-12-01"]) {
      expect(() => db.run("INSERT INTO monthly_assignments (category_id, month, assigned_cents) VALUES ('food', ?, 1)", month), month).toThrow(/not a real month/);
    }
    expect(() =>
      db.run(
        `INSERT INTO bills (id, name, amount_cents, amount_rule, schedule_kind, schedule_date, direction, date_certainty, created_at)
         VALUES ('b', 'Gym', 100, 'fixed', 'once', '2026-02-30', 'outflow', 'confirmed', '2026-12-01T00:00:00Z')`,
      ),
    ).toThrow(/not a real date/);
    addTx(db, "fine", "cash", -100, { date: "2028-02-29" });
    db.run("INSERT INTO monthly_assignments (category_id, month, assigned_cents) VALUES ('food', '2027-01', 1)");
    db.run("UPDATE app_meta SET cutover_on = '2026-12-01', cutover_month = '2026-12'");
    expect(count(db, "transactions", "id = 'fine'")).toBe(1);
  });
});
