import { describe, expect, it } from "vitest";
import {
  canRequestSimpleFin,
  planSync,
  planTransfers,
  requestsInWindow,
  shouldRunScheduledSync,
  staleManualIds,
  syncStartUnix,
  uncoveredManualCents,
  type LedgerTx,
} from "../src/domain/sync";

function tx(partial: Partial<LedgerTx> & Pick<LedgerTx, "id" | "source" | "status">): LedgerTx {
  return {
    accountId: "acct",
    date: "2026-12-10",
    amountCents: -2_500,
    payee: "Store",
    simplefinId: null,
    categoryId: "groceries",
    ...partial,
  };
}

describe("manual matching", () => {
  const manual = tx({ id: "m1", source: "manual", status: "pending", date: "2026-12-10", categoryId: "groceries" });

  it("auto-matches the only candidate and keeps it as the surviving row", () => {
    const plan = planSync({
      existing: [manual],
      incoming: [
        {
          simplefinId: "bank-1",
          accountId: "acct",
          date: "2026-12-12",
          amountCents: -2_500,
          payee: "STORE 123",
          pending: false,
        },
      ],
      cutoverOn: "2026-12-01",
      matchWindowDays: 3,
      pendingLinkDays: 5,
      windowStart: "2026-12-01",
      keepBoth: new Set(),
    });
    expect(plan.inserts).toHaveLength(0);
    expect(plan.staged).toHaveLength(0);
    expect(plan.patches).toEqual([
      { id: "m1", set: { status: "posted", date: "2026-12-12", simplefinId: "bank-1" } },
    ]);
  });

  it("stages the bank row when two manuals match", () => {
    const plan = planSync({
      existing: [manual, tx({ id: "m2", source: "manual", status: "pending", date: "2026-12-11" })],
      incoming: [
        {
          simplefinId: "bank-1",
          accountId: "acct",
          date: "2026-12-12",
          amountCents: -2_500,
          payee: "STORE",
          pending: false,
        },
      ],
      cutoverOn: null,
      matchWindowDays: 3,
      pendingLinkDays: 5,
      windowStart: "2026-12-01",
      keepBoth: new Set(),
    });
    expect(plan.inserts).toHaveLength(0);
    expect(plan.review).toEqual([{ manualIds: ["m1", "m2"], simplefinId: "bank-1" }]);
    expect(plan.staged).toHaveLength(1);
  });

  it("inserts the bank row when nothing matches", () => {
    const plan = planSync({
      existing: [tx({ id: "m1", source: "manual", status: "pending", amountCents: -99 })],
      incoming: [
        {
          simplefinId: "bank-9",
          accountId: "acct",
          date: "2026-12-12",
          amountCents: -2_500,
          payee: "STORE",
          pending: false,
        },
      ],
      cutoverOn: null,
      matchWindowDays: 3,
      pendingLinkDays: 5,
      windowStart: "2026-12-01",
      keepBoth: new Set(),
    });
    expect(plan.inserts.map((row) => row.simplefinId)).toEqual(["bank-9"]);
    expect(plan.patches).toHaveLength(0);
  });

  it("does not match outside the date window", () => {
    const plan = planSync({
      existing: [tx({ id: "m1", source: "manual", status: "pending", date: "2026-12-01" })],
      incoming: [
        {
          simplefinId: "bank-1",
          accountId: "acct",
          date: "2026-12-10",
          amountCents: -2_500,
          payee: "STORE",
          pending: false,
        },
      ],
      cutoverOn: null,
      matchWindowDays: 3,
      pendingLinkDays: 5,
      windowStart: "2026-12-01",
      keepBoth: new Set(),
    });
    expect(plan.inserts).toHaveLength(1);
    expect(plan.patches).toHaveLength(0);
  });

  it("does not auto-match a pair Review already kept", () => {
    const plan = planSync({
      existing: [manual],
      incoming: [
        {
          simplefinId: "bank-1",
          accountId: "acct",
          date: "2026-12-11",
          amountCents: -2_500,
          payee: "STORE",
          pending: false,
        },
      ],
      cutoverOn: null,
      matchWindowDays: 3,
      pendingLinkDays: 5,
      windowStart: "2026-12-01",
      keepBoth: new Set(["m1|bank-1"]),
    });
    expect(plan.inserts.map((row) => row.simplefinId)).toEqual(["bank-1"]);
    expect(plan.patches).toHaveLength(0);
  });

  it("ignores bank rows before the cutover date", () => {
    const plan = planSync({
      existing: [],
      incoming: [
        {
          simplefinId: "old",
          accountId: "acct",
          date: "2026-11-30",
          amountCents: -100,
          payee: "OLD",
          pending: false,
        },
      ],
      cutoverOn: "2026-12-01",
      matchWindowDays: 3,
      pendingLinkDays: 5,
      windowStart: "2026-12-01",
      keepBoth: new Set(),
    });
    expect(plan.inserts).toHaveLength(0);
  });

  it("links a pending bank row to the posted row when the bank changes the id", () => {
    const plan = planSync({
      existing: [
        tx({
          id: "p1",
          source: "bank",
          status: "pending",
          simplefinId: "pend-1",
          categoryId: null,
          date: "2026-12-08",
        }),
      ],
      incoming: [
        {
          simplefinId: "post-1",
          accountId: "acct",
          date: "2026-12-12",
          amountCents: -2_500,
          payee: "STORE",
          pending: false,
        },
      ],
      cutoverOn: null,
      matchWindowDays: 3,
      pendingLinkDays: 5,
      windowStart: "2026-12-01",
      keepBoth: new Set(),
    });
    expect(plan.inserts).toHaveLength(0);
    expect(plan.patches[0]).toMatchObject({
      id: "p1",
      set: { status: "posted", simplefinId: "post-1", date: "2026-12-12" },
    });
  });

  it("marks a pending bank row dropped when it vanishes inside the window", () => {
    const plan = planSync({
      existing: [
        tx({
          id: "p1",
          source: "bank",
          status: "pending",
          simplefinId: "pend-1",
          categoryId: null,
          date: "2026-12-10",
        }),
      ],
      incoming: [],
      cutoverOn: null,
      matchWindowDays: 3,
      pendingLinkDays: 5,
      windowStart: "2026-12-01",
      keepBoth: new Set(),
    });
    expect(plan.droppedIds).toEqual(["p1"]);
  });

  it("writes a repeated bank id only once", () => {
    const existing = tx({
      id: "b1",
      source: "bank",
      status: "posted",
      simplefinId: "bank-1",
      categoryId: null,
    });
    const plan = planSync({
      existing: [existing],
      incoming: [
        {
          simplefinId: "bank-1",
          accountId: "acct",
          date: "2026-12-10",
          amountCents: -2_500,
          payee: "STORE",
          pending: false,
        },
      ],
      cutoverOn: null,
      matchWindowDays: 3,
      pendingLinkDays: 5,
      windowStart: "2026-12-01",
      keepBoth: new Set(),
    });
    expect(plan.inserts).toHaveLength(0);
    expect(plan.patches).toHaveLength(1);
  });

  it("sends a manual entry older than 10 days to Review", () => {
    const ids = staleManualIds(
      [tx({ id: "old", source: "manual", status: "pending", date: "2026-12-01" })],
      "2026-12-13",
      10,
      new Set(),
    );
    expect(ids).toEqual(["old"]);
    expect(
      staleManualIds(
        [tx({ id: "old", source: "manual", status: "pending", date: "2026-12-01" })],
        "2026-12-13",
        10,
        new Set(["old"]),
      ),
    ).toEqual([]);
  });
});

describe("transfer detection", () => {
  const left: LedgerTx = {
    id: "out",
    accountId: "a",
    date: "2026-12-10",
    amountCents: -7_500,
    payee: "Transfer",
    status: "posted",
    source: "bank",
    simplefinId: "1",
    categoryId: null,
  };
  const right: LedgerTx = {
    ...left,
    id: "in",
    accountId: "b",
    amountCents: 7_500,
    simplefinId: "2",
  };

  it("links the only opposite row", () => {
    const plan = planTransfers({
      freshIds: ["out"],
      pool: [left, right],
      onBudget: new Set(["a", "b"]),
      linked: new Set(),
      windowDays: 3,
    });
    expect(plan.auto).toEqual([["out", "in"]]);
    expect(plan.review).toHaveLength(0);
  });

  it("does not link a categorized row or an off-budget account", () => {
    const categorized = { ...right, categoryId: "savings" };
    expect(
      planTransfers({
        freshIds: ["out"],
        pool: [left, categorized],
        onBudget: new Set(["a", "b"]),
        linked: new Set(),
        windowDays: 3,
      }).auto,
    ).toHaveLength(0);
    expect(
      planTransfers({
        freshIds: ["out"],
        pool: [left, right],
        onBudget: new Set(["a"]),
        linked: new Set(),
        windowDays: 3,
      }).auto,
    ).toHaveLength(0);
  });

  it("sends two candidates to Review", () => {
    const other = { ...right, id: "in2", date: "2026-12-11", simplefinId: "3" };
    const plan = planTransfers({
      freshIds: ["out"],
      pool: [left, right, other],
      onBudget: new Set(["a", "b"]),
      linked: new Set(),
      windowDays: 3,
    });
    expect(plan.auto).toHaveLength(0);
    expect(plan.review[0]?.candidateIds).toEqual(["in", "in2"]);
  });
});

describe("SimpleFIN cap", () => {
  const now = new Date("2026-12-13T18:17:00Z");

  it("allows 23 requests and refuses the 24th inside 24 hours", () => {
    const stamps = Array.from({ length: 23 }, (_, i) => new Date(now.getTime() - i * 60_000).toISOString());
    expect(requestsInWindow(stamps, now)).toBe(23);
    expect(canRequestSimpleFin(stamps, now)).toBe(false);
    expect(canRequestSimpleFin(stamps.slice(0, 22), now)).toBe(true);
  });

  it("lets a request fall out of the rolling window", () => {
    const old = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
    const stamps = [old, ...Array.from({ length: 22 }, (_, i) => new Date(now.getTime() - i * 60_000).toISOString())];
    expect(requestsInWindow(stamps, now)).toBe(22);
    expect(canRequestSimpleFin(stamps, now)).toBe(true);
  });

  it("skips the quiet Central hour and overlaps the fetch by five days", () => {
    expect(shouldRunScheduledSync(2, 2)).toBe(false);
    expect(shouldRunScheduledSync(15, 2)).toBe(true);
    const start = syncStartUnix("2026-12-13T15:17:00Z", "2026-12-01", now);
    expect(start).toBe(Math.floor(Date.parse("2026-12-13T15:17:00Z") / 1000) - 5 * 86_400);
  });
});

describe("uncovered manuals", () => {
  it("does not add a manual that matches a staged bank row", () => {
    const cents = uncoveredManualCents(
      [{ id: "m1", accountId: "a", amountCents: -500, date: "2026-12-10" }],
      [{ accountId: "a", amountCents: -500, date: "2026-12-11" }],
      3,
      new Set(),
    );
    expect(cents).toBe(0);
  });

  it("adds a manual Review chose to keep", () => {
    const cents = uncoveredManualCents(
      [{ id: "m1", accountId: "a", amountCents: -500, date: "2026-12-10" }],
      [{ accountId: "a", amountCents: -500, date: "2026-12-11" }],
      3,
      new Set(["m1"]),
    );
    expect(cents).toBe(-500);
  });
});
