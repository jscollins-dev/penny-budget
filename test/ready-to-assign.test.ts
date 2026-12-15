import { describe, expect, it } from "vitest";
import worker from "../src/index";
import { computeBudget, todayIn } from "../src/read";
import { setAssignment } from "../src/write";
import { HOST, TODAY, addAccount, addCategory, addTx, api, envFor, freshDb } from "./helpers/seed";

function shiftMonth(month: string, by: number): string {
  const [y, m] = month.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1 + by, 1));
  return date.toISOString().slice(0, 7);
}

async function budgetDb() {
  const db = freshDb();
  addAccount(db, "checking");
  addCategory(db, "rent");
  addTx(db, "open", "checking", 100_000, { source: "opening", date: "2026-09-01" });
  expect(await setAssignment(db, "t", "rent", "2026-12", 40_000, TODAY)).toEqual({ ok: true });
  return db;
}

describe("Ready to Assign by month", () => {
  it("is a figure for this month and next, and null for any other month", async () => {
    const db = await budgetDb();
    expect((await computeBudget(db, "2026-12", TODAY)).readyToAssignCents).toBe(60_000);
    expect((await computeBudget(db, "2027-01", TODAY)).readyToAssignCents).toBe(60_000);
    expect((await computeBudget(db, "2026-11", TODAY)).readyToAssignCents).toBeNull();
    expect((await computeBudget(db, "2027-02", TODAY)).readyToAssignCents).toBeNull();
  });

  it("the budget page explains instead of showing a figure for a past month", async () => {
    const db = await budgetDb();
    const now = todayIn("America/Chicago").slice(0, 7);
    const past = await (await worker.fetch(new Request(`${HOST}/?month=${shiftMonth(now, -2)}`), envFor(db))).text();
    expect(past).toContain("shown for this month and next only");
    expect(past).not.toContain('<p class="figure">');
    const current = await (await worker.fetch(new Request(`${HOST}/?month=${now}`), envFor(db))).text();
    expect(current).toContain('<p class="figure">');
    expect(current).not.toContain("shown for this month and next only");
  });

  it("the API returns null for a past month", async () => {
    const db = await budgetDb();
    const past = shiftMonth(todayIn("America/Chicago").slice(0, 7), -3);
    expect((await api(envFor(db), "GET", `/api/budget?month=${past}`)).body).toMatchObject({ month: past, readyToAssignCents: null });
    expect((await api(envFor(db), "GET", `/api/parity?month=${past}`)).body).toMatchObject({ ready_to_assign_cents: null });
  });
});
