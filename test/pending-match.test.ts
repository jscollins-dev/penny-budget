import { afterEach, describe, expect, it, vi } from "vitest";
import { planSync, type BankRow, type LedgerTx, type SyncPlan } from "../src/domain/sync";
import { runSimpleFinSync } from "../src/jobs";
import { balances, reviewItems } from "../src/read";
import { loadSettings } from "../src/settings";
import { createTransaction } from "../src/write";
import { FEED_URL, addAccount, addCategory, envFor, freshDb, noonUnix } from "./helpers/seed";

function tx(partial: Partial<LedgerTx> & Pick<LedgerTx, "id" | "source" | "status">): LedgerTx {
  return {
    accountId: "acct",
    date: "2026-12-10",
    amountCents: -2_500,
    payee: "Corner Market",
    simplefinId: null,
    categoryId: "groceries",
    ...partial,
  };
}

function bank(simplefinId: string, pending: boolean, date: string): BankRow {
  return { simplefinId, accountId: "acct", date, amountCents: -2_500, payee: "CORNER MARKET 042", pending };
}

function plan(existing: LedgerTx[], incoming: BankRow[], extra: { linkedIds?: Set<string> } = {}): SyncPlan {
  return planSync({
    existing,
    incoming,
    cutoverOn: "2026-12-01",
    matchWindowDays: 3,
    pendingLinkDays: 5,
    windowStart: "2026-12-05",
    keepBoth: new Set(),
    ...extra,
  });
}

/** Applies a plan's patches to an in-memory ledger, the way applyFeed does in D1. */
function apply(existing: LedgerTx[], result: SyncPlan): LedgerTx[] {
  return existing.map((row) => {
    const sets = result.patches.filter((patch) => patch.id === row.id).map((patch) => patch.set);
    return Object.assign({ ...row }, ...sets);
  });
}

describe("manual entry, then bank pending, then bank posted", () => {
  const manual = tx({ id: "m1", source: "manual", status: "pending", date: "2026-12-10" });

  it("matches the pending row by attaching its id to the manual entry", () => {
    const first = plan([manual], [bank("p1", true, "2026-12-11")]);
    expect(first.inserts).toEqual([]);
    expect(first.patches).toEqual([{ id: "m1", set: { simplefinId: "p1" } }]);
    expect(first.droppedIds).toEqual([]);
  });

  it("posts the manual entry when the bank posts under the same id", () => {
    const afterPending = apply([manual], plan([manual], [bank("p1", true, "2026-12-11")]));
    const second = plan(afterPending, [bank("p1", false, "2026-12-12")]);
    expect(second.inserts).toEqual([]);
    expect(second.patches).toEqual([{ id: "m1", set: { status: "posted", date: "2026-12-12" } }]);
    const final = apply(afterPending, second);
    expect(final).toEqual([{ ...manual, status: "posted", date: "2026-12-12", simplefinId: "p1" }]);
  });

  it("carries the manual id and category forward when the bank posts under a new id", () => {
    const afterPending = apply([manual], plan([manual], [bank("p1", true, "2026-12-11")]));
    const second = plan(afterPending, [bank("posted-9", false, "2026-12-13")]);
    expect(second.inserts).toEqual([]);
    expect(second.droppedIds).toEqual([]);
    expect(second.patches).toEqual([{ id: "m1", set: { status: "posted", date: "2026-12-13", simplefinId: "posted-9" } }]);
    const final = apply(afterPending, second);
    expect(final).toEqual([{ ...manual, status: "posted", date: "2026-12-13", simplefinId: "posted-9", categoryId: "groceries" }]);
  });

  it("detaches the manual entry if the pending charge disappears without posting", () => {
    const afterPending = apply([manual], plan([manual], [bank("p1", true, "2026-12-11")]));
    const second = plan(afterPending, []);
    expect(second.droppedIds).toEqual([]);
    expect(second.patches).toEqual([{ id: "m1", set: { simplefinId: null } }]);
  });

  it("inserts the pending row as before when two manual entries could match", () => {
    const other = tx({ id: "m2", source: "manual", status: "pending", date: "2026-12-11" });
    const result = plan([manual, other], [bank("p1", true, "2026-12-11")]);
    expect(result.patches).toEqual([]);
    expect(result.inserts).toHaveLength(1);
    expect(result.inserts[0]).toMatchObject({ simplefinId: "p1", status: "pending", source: "bank" });
  });

  it("merges an older bank-pending row into the manual entry when it posts", () => {
    const pendingRow = tx({ id: "b1", source: "bank", status: "pending", simplefinId: "p1", categoryId: null, date: "2026-12-11" });
    const result = plan([manual, pendingRow], [bank("posted-9", false, "2026-12-12")]);
    expect(result.inserts).toEqual([]);
    expect(result.patches).toEqual([
      { id: "b1", set: { status: "merged" } },
      { id: "m1", set: { status: "posted", date: "2026-12-12", simplefinId: "posted-9" } },
    ]);
  });

  it("keeps the bank row's category when the manual entry had none", () => {
    const bare = tx({ id: "m1", source: "manual", status: "pending", categoryId: null });
    const pendingRow = tx({ id: "b1", source: "bank", status: "pending", simplefinId: "p1", categoryId: "fuel", date: "2026-12-11" });
    const result = plan([bare, pendingRow], [bank("posted-9", false, "2026-12-12")]);
    expect(result.patches[1]).toEqual({ id: "m1", set: { status: "posted", date: "2026-12-12", simplefinId: "posted-9", categoryId: "fuel" } });
  });

  it("does not merge away a bank row that is one side of a transfer", () => {
    const pendingRow = tx({ id: "b1", source: "bank", status: "pending", simplefinId: "p1", categoryId: null, date: "2026-12-11" });
    const result = plan([manual, pendingRow], [bank("posted-9", false, "2026-12-12")], { linkedIds: new Set(["b1"]) });
    expect(result.patches).toEqual([
      { id: "b1", set: { status: "posted", date: "2026-12-12", payee: "CORNER MARKET 042", simplefinId: "posted-9", amountCents: -2_500 } },
    ]);
  });
});

describe("pending matching through the real sync and D1", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function feed(transactions: { id: string; posted: number; amount: string; description: string; pending?: boolean }[], available: string) {
    return {
      errors: [],
      accounts: [
        { id: "sf-card", name: "Everyday Card", balance: available, "available-balance": available, "balance-date": noonUnix("2026-12-13"), transactions },
      ],
    };
  }

  async function scenario(postedId: string) {
    const db = freshDb();
    addAccount(db, "card", { source: "simplefin", simplefinId: "sf-card", name: "Everyday Card" });
    addCategory(db, "groceries");
    const env = envFor(db, { SIMPLEFIN_ACCESS_URL: FEED_URL });
    const today = new Date().toISOString().slice(0, 10);
    const day = (offset: number) => new Date(Date.parse(`${today}T12:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10);

    // The person records the purchase. On a feed account it starts pending.
    expect(
      await createTransaction(db, "tester", { accountId: "card", date: day(-2), amountCents: -2_500, payee: "Corner Market", memo: "", categoryId: "groceries" }),
    ).toEqual({ ok: true });
    const manualId = db.rows<{ id: string }>("SELECT id FROM transactions")[0].id;

    // Sync 1: the bank shows the charge as pending.
    vi.stubGlobal("fetch", async () =>
      new Response(JSON.stringify(feed([{ id: "p1", posted: noonUnix(day(-1)), amount: "-25.00", description: "CORNER MARKET 042", pending: true }], "975.00"))),
    );
    expect(await runSimpleFinSync(env, "manual")).toEqual({ ok: true, error: null });
    expect(db.rows("SELECT id, status, simplefin_id, category_id FROM transactions")).toEqual([
      { id: manualId, status: "pending", simplefin_id: "p1", category_id: "groceries" },
    ]);
    // The bank's available balance already includes the charge, so it is not subtracted again.
    expect((await balances(db, await loadSettings(db))).balance.get("card")).toBe(97_500);

    // Sync 2: the charge posts, under the same id or a new one.
    vi.stubGlobal("fetch", async () =>
      new Response(JSON.stringify(feed([{ id: postedId, posted: noonUnix(day(0)), amount: "-25.00", description: "CORNER MARKET 042" }], "975.00"))),
    );
    expect(await runSimpleFinSync(env, "manual")).toEqual({ ok: true, error: null });
    expect(db.rows("SELECT id, status, simplefin_id, category_id, posted_on FROM transactions")).toEqual([
      { id: manualId, status: "posted", simplefin_id: postedId, category_id: "groceries", posted_on: day(0) },
    ]);
    expect((await balances(db, await loadSettings(db))).balance.get("card")).toBe(97_500);
    const items = await reviewItems(db, day(30));
    expect(items.filter((item) => item.kind === "uncategorized" || item.kind === "stale" || item.kind === "dropped")).toEqual([]);
  }

  it("ends with one posted, categorized line when the posted id is the same", async () => {
    await scenario("p1");
  });

  it("ends with one posted, categorized line when the posted id is new", async () => {
    await scenario("posted-77");
  });
});
