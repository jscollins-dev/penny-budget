import { describe, expect, it } from "vitest";
import { computeBudget, reviewItems } from "../src/read";
import { MONTH, TODAY, addAccount, addCategory, addTx, freshDb } from "./helpers/seed";

describe("uncategorized review", () => {
  it("asks about an on-budget line and skips tracking and hidden accounts", async () => {
    const db = freshDb();
    addAccount(db, "checking", { name: "Everyday Checking" });
    addAccount(db, "loan", { name: "Car Loan", kind: "tracking" });
    addAccount(db, "old", { name: "Old Checking" });
    db.run("UPDATE accounts SET hidden = 1 WHERE id = 'old'");
    addTx(db, "budget-line", "checking", -2_500, { source: "bank" });
    addTx(db, "pay", "checking", -10_000, { source: "bank" });
    addTx(db, "loan-line", "loan", -40_000, { source: "bank" });
    addTx(db, "loan-in", "loan", 10_000, { source: "bank" });
    addTx(db, "hidden-line", "old", -1_000, { source: "manual" });
    const uncategorized = (await reviewItems(db, TODAY)).filter((item) => item.kind === "uncategorized");
    expect(uncategorized.map((item) => item.targetId).sort()).toEqual(["budget-line", "pay"]);
  });

  it("still asks whether a new tracking feed belongs on the budget", async () => {
    const db = freshDb();
    addAccount(db, "card", { name: "Card", kind: "tracking" });
    db.run("UPDATE accounts SET hidden = 1, needs_review = 1 WHERE id = 'card'");
    addTx(db, "charge", "card", -1_500, { source: "bank" });
    const items = await reviewItems(db, TODAY);
    expect(items.map((item) => item.kind)).toEqual(["new_account"]);
    expect(items[0]?.forms.map((form) => form.fields.kind)).toEqual(["on_budget", "tracking"]);
  });
});

describe("tracking lines and Ready to Assign", () => {
  it("ignores tracking activity and still counts an on-budget line with no category", async () => {
    const db = freshDb();
    addAccount(db, "checking");
    addAccount(db, "loan", { kind: "tracking" });
    addCategory(db, "car");
    addTx(db, "open", "checking", 100_000, { source: "opening", date: "2026-12-01" });
    addTx(db, "loan-plain", "loan", -40_000, { source: "bank", date: "2026-12-10" });
    addTx(db, "loan-cat", "loan", -5_000, { source: "bank", categoryId: "car", date: "2026-12-10" });
    addTx(db, "spend", "checking", -2_000, { source: "bank", date: "2026-12-11" });
    const budget = await computeBudget(db, MONTH, TODAY);
    expect(budget.onBudgetCents).toBe(98_000);
    expect(budget.readyToAssignCents).toBe(98_000);
    expect(budget.groups[0]?.categories[0]?.activityCents).toBe(0);
  });
});
