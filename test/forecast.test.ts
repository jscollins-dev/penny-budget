import { describe, expect, it } from "vitest";
import { coverAccount, isStale, shortfallCopy, shortfallKind, shouldSendShortfall } from "../src/domain/alerts";
import { expandBill, isReturnOrFee, payeeMatches, projectBalance, resolvedAmount, shortfallCents, windowLowest } from "../src/domain/forecast";

describe("forecast and shortfall", () => {
  it("places about-dates early for bills and late for income", () => {
    const bill = expandBill(
      {
        scheduleKind: "monthly",
        scheduleDay: 16,
        scheduleMonth: null,
        scheduleDate: null,
        direction: "outflow",
        dateCertainty: "about",
        flexDays: 2,
        amountRule: "fixed",
        amountCents: 4_500,
      },
      "2026-12-13",
      14,
      [],
    );
    expect(bill).toEqual([{ nominal: "2026-12-16", forecast: "2026-12-14", amountCents: 4_500 }]);

    const income = expandBill(
      {
        scheduleKind: "monthly",
        scheduleDay: 14,
        scheduleMonth: null,
        scheduleDate: null,
        direction: "income",
        dateCertainty: "about",
        flexDays: 2,
        amountRule: "fixed",
        amountCents: 50_000,
      },
      "2026-12-13",
      14,
      [],
    );
    expect(income[0]?.forecast).toBe("2026-12-16");
  });

  it("uses the highest of the last three paid amounts", () => {
    expect(resolvedAmount("highest_of_last_3", 1_000, [4_000, 5_000, 4_500, 3_000])).toBe(5_000);
    expect(resolvedAmount("highest_of_last_3", 1_000, [])).toBe(1_000);
    expect(resolvedAmount("fixed", 1_000, [9_000])).toBe(1_000);
  });

  it("does not let same-day income hide a shortfall", () => {
    const projection = projectBalance(10_000, "2026-12-13", 5, [
      { date: "2026-12-14", name: "Rent", amountCents: 9_000, direction: "outflow", status: "expected" },
      { date: "2026-12-16", name: "Pay", amountCents: 5_000, direction: "income", status: "expected" },
    ]);
    expect(projection.lowestCents).toBe(1_000);
    expect(projection.lowestDate).toBe("2026-12-14");
    expect(projection.days[3]?.endCents).toBe(6_000);
  });

  it("rounds the cushion gap up to the next dollar", () => {
    expect(shortfallCents(5_100, 2_500)).toBe(0);
    expect(shortfallCents(2_500, 2_500)).toBe(0);
    expect(shortfallCents(2_499, 2_500)).toBe(100);
    expect(shortfallCents(1_250, 2_500)).toBe(1_300);
    expect(shortfallCents(1_000, 2_500)).toBe(1_500);
    // 5100 - 8900 = -3800. Gap back to a 2500 cushion is 6300 cents, already a whole dollar.
    expect(shortfallCents(-3_800, 2_500)).toBe(6_300);
  });

  it("alerts inside three days and waits on a later dip", () => {
    expect(shortfallKind("2026-12-13", "2026-12-13", 3)).toBe("today");
    expect(shortfallKind("2026-12-13", "2026-12-14", 3)).toBe("tomorrow");
    expect(shortfallKind("2026-12-13", "2026-12-16", 3)).toBe("heads_up");
    expect(shortfallKind("2026-12-13", "2026-12-20", 3)).toBeNull();
    expect(shouldSendShortfall("today", "sync")).toBe(true);
    expect(shouldSendShortfall("tomorrow", "sync")).toBe(false);
    expect(shouldSendShortfall("tomorrow", "afternoon")).toBe(true);
    expect(shouldSendShortfall("heads_up", "afternoon")).toBe(true);
    expect(shouldSendShortfall("today", "morning")).toBe(true);
  });

  it("uses the low point inside the alert window, not a dip after it", () => {
    const projection = projectBalance(50_000, "2026-12-13", 14, [
      { date: "2026-12-20", name: "Later", amountCents: 49_000, direction: "outflow", status: "expected" },
    ]);
    const soon = windowLowest(projection, "2026-12-13", 3);
    expect(soon.lowestCents).toBe(50_000);
    expect(shortfallCents(soon.lowestCents, 2_500)).toBe(0);
    expect(projection.lowestCents).toBe(1_000);
  });

  it("names a cover account on the dashboard and leaves it off the push", () => {
    const cover = coverAccount(
      [
        { id: "short", label: "ACCT-LABEL-9", lowestCents: 1_000 },
        { id: "other", label: "OTHER-LABEL-9", lowestCents: 80_000 },
      ],
      "short",
      1_500,
      2_500,
    );
    expect(cover?.label).toBe("OTHER-LABEL-9");
    const copy = shortfallCopy({
      moveCents: 1_500,
      billName: "Water",
      billAmountCents: 41_000,
      whenLabel: "in 2 days",
      balanceCents: 42_000,
      asOfLabel: "3:17 PM",
      accountLabel: "ACCT-LABEL-9",
      coverLabel: cover?.label ?? null,
      stale: false,
      kind: "heads_up",
    });
    expect(copy.dashboard).toContain("ACCT-LABEL-9");
    expect(copy.dashboard).toContain("Move $15.00");
    expect(copy.email).toBe(copy.dashboard);
    expect(copy.push).not.toContain("ACCT-LABEL-9");
    expect(copy.push).not.toContain("OTHER-LABEL-9");
    expect(copy.push).toContain("Water");
    expect(copy.push).toContain("Move $15.00");
  });

  it("matches payees and return language", () => {
    expect(payeeMatches("CITY POWER 9912", "city power")).toBe(true);
    expect(payeeMatches("CITY POWER", "city*")).toBe(true);
    expect(payeeMatches("Corner market", "city power")).toBe(false);
    expect(isReturnOrFee("OVERDRAFT FEE")).toBe(true);
    expect(isReturnOrFee("Returned payment")).toBe(true);
    expect(isReturnOrFee("Coffee shop")).toBe(false);
    expect(isReturnOrFee("Corner market")).toBe(false);
  });

  it("calls data stale after 30 hours or two failed pulls", () => {
    const now = new Date("2026-12-13T22:00:00Z");
    expect(isStale({ lastOkAt: "2026-12-13T10:00:00Z", now, consecutiveFailures: 0 }).stale).toBe(false);
    expect(isStale({ lastOkAt: "2026-12-12T10:00:00Z", now, consecutiveFailures: 0 })).toEqual({
      stale: true,
      reason: "age",
    });
    expect(isStale({ lastOkAt: "2026-12-13T21:00:00Z", now, consecutiveFailures: 2 })).toEqual({
      stale: true,
      reason: "failures",
    });
  });
});

describe("planned and nominal dates", () => {
  it("plans from the nominal date, and only marks late after the last due day", async () => {
    const { plannedDate, lastDueDate, legacyNominalDate, payWindowDays } = await import("../src/domain/forecast");
    expect(plannedDate("2026-12-15", "outflow", "about", 2, "2026-12-11")).toBe("2026-12-13");
    expect(plannedDate("2026-12-15", "outflow", "about", 2, "2026-12-14")).toBe("2026-12-14");
    expect(plannedDate("2026-12-15", "outflow", "about", 2, "2026-12-15")).toBe("2026-12-15");
    expect(plannedDate("2026-12-15", "income", "about", 2, "2026-12-11")).toBe("2026-12-17");
    expect(plannedDate("2026-12-15", "outflow", "confirmed", 2, "2026-12-11")).toBe("2026-12-15");
    expect(lastDueDate("2026-12-15", "outflow", "about", 2)).toBe("2026-12-15");
    expect(lastDueDate("2026-12-15", "income", "about", 2)).toBe("2026-12-17");
    expect(lastDueDate("2026-12-15", "income", "confirmed", 2)).toBe("2026-12-15");
    const monthly = { scheduleKind: "monthly" as const, scheduleDay: 15, scheduleMonth: null, scheduleDate: null };
    expect(legacyNominalDate({ ...monthly, direction: "outflow" }, "2026-12-13")).toBe("2026-12-15");
    expect(legacyNominalDate({ ...monthly, direction: "outflow" }, "2026-12-15")).toBe("2026-12-15");
    expect(legacyNominalDate({ ...monthly, direction: "income" }, "2026-12-17")).toBe("2026-12-15");
    expect(legacyNominalDate({ ...monthly, scheduleDay: 1, direction: "outflow" }, "2026-12-29")).toBe("2027-01-01");
    expect(payWindowDays("about", 8)).toBe(8);
    expect(payWindowDays("about", 2)).toBe(5);
    expect(payWindowDays("confirmed", 8)).toBe(5);
  });
});
