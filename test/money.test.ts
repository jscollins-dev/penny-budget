import { describe, expect, it } from "vitest";
import { formatMoney, milliunitsToCents, parseMoney } from "../src/domain/cents";
import { categoryAvailable, coverSuggestions, readyToAssign, type CategoryMath } from "../src/domain/money";
import { workingBalanceCents } from "../src/domain/sync";

function cat(partial: Partial<CategoryMath> & Pick<CategoryMath, "openingMonth">): CategoryMath {
  return {
    openingCents: 0,
    importedAssignedCents: 0,
    assignments: {},
    activity: {},
    ...partial,
  };
}

describe("cents", () => {
  it("parses dollar strings into cents", () => {
    expect(parseMoney("12.34")).toBe(1234);
    expect(parseMoney("12")).toBe(1200);
    expect(parseMoney("$1,234.50")).toBe(123450);
    expect(parseMoney("-0.01")).toBe(-1);
    expect(parseMoney("1.005")).toBe(101);
    expect(parseMoney("1.004")).toBe(100);
    expect(parseMoney("nope")).toBeNull();
  });

  it("converts YNAB milliunits by dividing by 10", () => {
    expect(milliunitsToCents(1230)).toBe(123);
    expect(milliunitsToCents(1000)).toBe(100);
    expect(milliunitsToCents(-5000)).toBe(-500);
    expect(milliunitsToCents(1234)).toBe(123);
    expect(milliunitsToCents(1235)).toBe(124);
  });

  it("formats without a leading plus", () => {
    expect(formatMoney(18640)).toBe("$186.40");
    expect(formatMoney(-1850)).toBe("-$18.50");
    expect(formatMoney(0)).toBe("$0.00");
  });
});

describe("Ready to Assign", () => {
  const groceries = cat({
    openingMonth: "2026-12",
    openingCents: 80_000,
    importedAssignedCents: 80_000,
    assignments: { "2026-12": 80_000 },
    activity: {},
  });
  const rent = cat({
    openingMonth: "2026-12",
    openingCents: 20_000,
    importedAssignedCents: 20_000,
    assignments: { "2026-12": 20_000 },
  });

  it("is cash minus category availables after import, before new activity", () => {
    expect(categoryAvailable(groceries, "2026-12")).toBe(80_000);
    expect(categoryAvailable(rent, "2026-12")).toBe(20_000);
    expect(readyToAssign(100_000, [80_000, 20_000])).toBe(0);
  });

  it("rises when uncategorized income arrives and falls when that income is assigned", () => {
    expect(readyToAssign(50_000, [0])).toBe(50_000);
    const assigned = cat({ openingMonth: null, assignments: { "2026-12": 50_000 } });
    expect(categoryAvailable(assigned, "2026-12")).toBe(50_000);
    expect(readyToAssign(50_000, [50_000])).toBe(0);
  });

  it("does not change when a categorized purchase lands during the month", () => {
    const spent = cat({
      ...groceries,
      activity: { "2026-12": -90_000 },
    });
    expect(categoryAvailable(spent, "2026-12")).toBe(-10_000);
    expect(categoryAvailable(rent, "2026-12")).toBe(20_000);
    // Cash was 100000 and is now 10000. Negatives stay in the sum, so RTA stays 0.
    expect(readyToAssign(10_000, [-10_000, 20_000])).toBe(0);
  });

  it("drops at rollover by the overspent amount and carries positive balances", () => {
    const spent = cat({ ...groceries, activity: { "2026-12": -90_000 } });
    expect(categoryAvailable(spent, "2027-01")).toBe(0);
    expect(categoryAvailable(rent, "2027-01")).toBe(20_000);
    expect(readyToAssign(10_000, [0, 20_000])).toBe(-10_000);
  });

  it("crosses the year boundary when the previous month was positive", () => {
    const buffer = cat({
      openingMonth: null,
      assignments: { "2026-12": 4_000 },
    });
    expect(categoryAvailable(buffer, "2027-01")).toBe(4_000);
  });

  it("treats a move as two assignment edits", () => {
    const spent = cat({
      ...groceries,
      assignments: { "2026-12": 90_000 },
      activity: { "2026-12": -90_000 },
    });
    const reduced = cat({ ...rent, assignments: { "2026-12": 10_000 } });
    expect(categoryAvailable(spent, "2026-12")).toBe(0);
    expect(categoryAvailable(reduced, "2026-12")).toBe(10_000);
    expect(readyToAssign(10_000, [0, 10_000])).toBe(0);
  });

  it("suggests the largest positive categories to cover overspending", () => {
    const suggestions = coverSuggestions(
      [
        { id: "g", name: "Groceries", availableCents: -1_000 },
        { id: "b", name: "Buffer", availableCents: 8_000 },
        { id: "f", name: "Fun", availableCents: 2_000 },
        { id: "z", name: "Zero", availableCents: 0 },
      ],
      "g",
    );
    expect(suggestions.map((item) => item.id)).toEqual(["b", "f"]);
  });
});

describe("transfers and working balances", () => {
  it("leaves Ready to Assign unchanged when money moves between on-budget accounts", () => {
    const before = readyToAssign(30_000, [30_000]);
    // 7500 leaves one account and enters the other. No category activity.
    const after = readyToAssign(27_500 + 2_500, [30_000]);
    expect(before).toBe(0);
    expect(after).toBe(0);
  });

  it("counts a categorized transfer to a tracking account as spending", () => {
    const savings = cat({
      openingMonth: null,
      assignments: { "2026-12": 10_000 },
      activity: { "2026-12": -5_000 },
    });
    expect(categoryAvailable(savings, "2026-12")).toBe(5_000);
    // On-budget cash fell by 5000 and the category fell by 5000.
    expect(readyToAssign(5_000, [5_000])).toBe(0);
  });

  it("reduces Ready to Assign when a transfer out of the budget has no category", () => {
    expect(readyToAssign(5_000, [10_000])).toBe(-5_000);
  });

  it("uses the feed balance plus only manual entries the bank has not shown", () => {
    expect(
      workingBalanceCents({
        source: "simplefin",
        availableCents: 20_000,
        balanceCents: 21_000,
        ledgerCents: 99_999,
        pendingManualCents: -1_500,
      }),
    ).toBe(18_500);
    expect(
      workingBalanceCents({
        source: "manual",
        availableCents: null,
        balanceCents: 0,
        ledgerCents: 4_000,
        pendingManualCents: 0,
      }),
    ).toBe(4_000);
  });

  it("ignores a card feed's available credit and uses the balance owed", () => {
    expect(
      workingBalanceCents({
        source: "simplefin",
        availableCents: 450_000,
        balanceCents: -50_000,
        ledgerCents: 0,
        pendingManualCents: -1_000,
      }),
    ).toBe(-51_000);
    expect(
      workingBalanceCents({
        source: "simplefin",
        availableCents: 80_000,
        balanceCents: 80_000,
        ledgerCents: 0,
        pendingManualCents: 0,
      }),
    ).toBe(80_000);
  });
});
