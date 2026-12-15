import { describe, expect, it } from "vitest";
import worker from "../src/index";
import { reviewItems } from "../src/read";
import { HOST, TODAY, addAccount, addCategory, addTx, envFor, formPost, freshDb } from "./helpers/seed";

describe("transactions page", () => {
  it("redirects /review and keeps the query", async () => {
    const response = await worker.fetch(new Request(`${HOST}/review?error=bad_pair`), envFor(freshDb()));
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/transactions?error=bad_pair");
  });

  it("filters by account and by lines that still need a category", async () => {
    const db = freshDb();
    addAccount(db, "checking", { name: "Everyday Checking" });
    addAccount(db, "savings", { name: "Rainy Day" });
    addAccount(db, "loan", { kind: "tracking", name: "Car Loan" });
    addAccount(db, "old", { name: "Closed" });
    db.run("UPDATE accounts SET hidden = 1 WHERE id = 'old'");
    addCategory(db, "groceries");
    addTx(db, "shop", "checking", -2500, { payee: "Corner Market", status: "pending" });
    addTx(db, "rent", "checking", -90000, { payee: "Landlord", categoryId: "groceries" });
    addTx(db, "save", "savings", -1000, { payee: "Transfer out" });
    addTx(db, "saved", "savings", 1000, { payee: "Transfer in" });
    db.run("INSERT INTO transfers (id, outflow_id, inflow_id, created_at) VALUES ('pair', 'save', 'saved', '2026-12-01T00:00:00.000Z')");
    addTx(db, "loan-pay", "loan", -4000, { payee: "Loan payment" });
    addTx(db, "gone", "old", -100, { payee: "Old charge" });

    const env = envFor(db);
    const allPage = await (await worker.fetch(new Request(`${HOST}/transactions`), env)).text();
    expect(allPage).toContain("Corner Market");
    expect(allPage).toContain("Landlord");
    expect(allPage).toContain("Loan payment");
    expect(allPage).toContain("Pending");
    expect(allPage).toContain("Everyday Checking");
    expect(allPage).not.toContain('value="old"');
    expect(allPage).toContain("Needs attention");
    expect(allPage).not.toContain(">Review<");

    const checking = await (await worker.fetch(new Request(`${HOST}/transactions?account=savings`), env)).text();
    expect(checking).toContain('action="/transactions/save/category"');
    expect(checking).not.toContain('action="/transactions/shop/category"');

    const needs = await (await worker.fetch(new Request(`${HOST}/transactions?needs=category`), env)).text();
    expect(needs).toContain('action="/transactions/shop/category"');
    expect(needs).not.toContain('action="/transactions/rent/category"');
    expect(needs).not.toContain('action="/transactions/save/category"');
    expect(needs).not.toContain('action="/transactions/loan-pay/category"');
    expect(needs).not.toContain('action="/transactions/gone/category"');

    const hidden = await (await worker.fetch(new Request(`${HOST}/transactions?account=old`), env)).text();
    expect(hidden).toContain("Corner Market");
    expect(hidden).toContain("Loan payment");

    const saved = await formPost(env, "/transactions/shop/category", {
      next: "transactions",
      return: "?needs=category",
      category_id: "groceries",
    });
    expect(saved.status).toBe(303);
    expect(saved.headers.get("location")).toBe("/transactions?needs=category");
    expect(db.rows("SELECT category_id FROM transactions WHERE id = 'shop'")).toEqual([{ category_id: "groceries" }]);
  });

  it("limits a page to 50 lines", async () => {
    const db = freshDb();
    addAccount(db, "checking");
    for (let i = 0; i < 51; i += 1) {
      const day = String((i % 28) + 1).padStart(2, "0");
      addTx(db, `row-${i}`, "checking", -100, { date: `2026-11-${day}`, payee: `Payee ${i}` });
    }
    const page = await (await worker.fetch(new Request(`${HOST}/transactions`), envFor(db))).text();
    expect(page).toContain("51 transactions");
    expect(page).toContain("Page 1 of 2");
    expect(page).toContain("Next");
    const next = await (await worker.fetch(new Request(`${HOST}/transactions?page=2`), envFor(db))).text();
    expect(next).toContain("Page 2 of 2");
    expect(next).toContain("Previous");
    expect((next.match(/class="payee"/g) ?? []).length).toBe(1);
  });

  it("shows one sync failure and drops it after a later success", async () => {
    const db = freshDb();
    db.run(
      "INSERT INTO sync_runs (id, started_at, finished_at, ok, error_code, simplefin_request) VALUES ('old', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:01.000Z', 0, 'http_403', 1)",
    );
    db.run(
      "INSERT INTO sync_runs (id, started_at, finished_at, ok, error_code, simplefin_request) VALUES ('again', '2026-12-02T00:00:00.000Z', '2026-12-02T00:00:01.000Z', 0, 'network', 1)",
    );
    const failed = await reviewItems(db, TODAY);
    expect(failed.filter((item) => item.kind === "sync")).toHaveLength(1);
    expect(failed.find((item) => item.kind === "sync")?.detail).toContain("network");

    db.run(
      "INSERT INTO sync_runs (id, started_at, finished_at, ok, simplefin_request) VALUES ('ok', '2026-12-03T00:00:00.000Z', '2026-12-03T00:00:01.000Z', 1, 1)",
    );
    expect((await reviewItems(db, TODAY)).some((item) => item.kind === "sync")).toBe(false);
  });
});
