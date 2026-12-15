import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { runSimpleFinSync } from "../src/jobs";
import { balances, computeBudget, reviewItems } from "../src/read";
import { loadSettings } from "../src/settings";
import { decideNewAccount } from "../src/write";
import { FEED_URL, MONTH, TODAY, addAccount, addTx, envFor, freshDb, noonUnix } from "./helpers/seed";

afterEach(() => {
  vi.unstubAllGlobals();
});

function cardFeed() {
  return {
    errors: [],
    accounts: [
      {
        id: "sf-card",
        name: "Rewards Card",
        balance: "-500.00",
        "available-balance": "4500.00",
        "balance-date": noonUnix(TODAY),
        transactions: [{ id: "c1", posted: noonUnix("2026-12-11"), amount: "-500.00", description: "HARDWARE STORE" }],
      },
    ],
  };
}

function stubFeed(body: unknown) {
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify(body), { status: 200 }));
}

async function readyToAssign(db: ReturnType<typeof freshDb>) {
  return (await computeBudget(db, MONTH, TODAY)).readyToAssignCents;
}

describe("credit-card feeds", () => {
  it("a new card feed cannot inflate Ready to Assign, and Review asks about it", async () => {
    const db = freshDb();
    addAccount(db, "checking");
    addTx(db, "open", "checking", 100_000, { source: "opening" });
    expect(await readyToAssign(db)).toBe(100_000);

    stubFeed(cardFeed());
    const env = envFor(db, { SIMPLEFIN_ACCESS_URL: FEED_URL });
    expect(await runSimpleFinSync(env, "manual")).toEqual({ ok: true, error: null });

    const card = db.rows<{ id: string; kind: string; hidden: number; needs_review: number; balance_cents: number; available_cents: number }>(
      "SELECT id, kind, hidden, needs_review, balance_cents, available_cents FROM accounts WHERE simplefin_id = 'sf-card'",
    )[0];
    expect(card).toMatchObject({ kind: "tracking", hidden: 1, needs_review: 1, balance_cents: -50_000, available_cents: 450_000 });
    expect(await readyToAssign(db)).toBe(100_000);

    const items = await reviewItems(db, TODAY);
    const ask = items.find((item) => item.kind === "new_account");
    expect(ask?.title).toBe("New bank account: put it on budget?");
    expect(ask?.forms.map((form) => form.fields.kind)).toEqual(["on_budget", "tracking"]);

    // Putting it on budget uses the balance owed, not the available credit.
    expect(await decideNewAccount(db, "tester", card.id, "on_budget")).toEqual({ ok: true });
    const info = await balances(db, await loadSettings(db));
    expect(info.balance.get(card.id)).toBe(-50_000);
    expect(await readyToAssign(db)).toBe(50_000);
    expect((await reviewItems(db, TODAY)).some((item) => item.kind === "new_account")).toBe(false);

    // The next pull keeps the decision.
    expect(await runSimpleFinSync(env, "manual")).toEqual({ ok: true, error: null });
    expect(db.rows("SELECT kind, hidden, needs_review FROM accounts WHERE id = ?", card.id)).toEqual([{ kind: "on_budget", hidden: 0, needs_review: 0 }]);
    expect(await readyToAssign(db)).toBe(50_000);
  });

  it("a checking feed still uses available-balance when it is below the balance", async () => {
    const db = freshDb();
    addAccount(db, "checking", { source: "simplefin", simplefinId: "sf-checking", name: "Everyday Checking" });
    stubFeed({
      errors: [],
      accounts: [{ id: "sf-checking", name: "Everyday Checking", balance: "900.00", "available-balance": "850.00", "balance-date": noonUnix(TODAY), transactions: [] }],
    });
    await runSimpleFinSync(envFor(db, { SIMPLEFIN_ACCESS_URL: FEED_URL }), "manual");
    const info = await balances(db, await loadSettings(db));
    expect(info.balance.get("checking")).toBe(85_000);
    expect(db.rows("SELECT kind, needs_review FROM accounts WHERE id = 'checking'")).toEqual([{ kind: "on_budget", needs_review: 0 }]);
  });

  it("the Review form puts a new feed account on budget or keeps it as tracking", async () => {
    const db = freshDb();
    stubFeed(cardFeed());
    await runSimpleFinSync(envFor(db, { SIMPLEFIN_ACCESS_URL: FEED_URL }), "manual");
    const id = db.rows<{ id: string }>("SELECT id FROM accounts WHERE simplefin_id = 'sf-card'")[0].id;
    vi.unstubAllGlobals();
    const response = await worker.fetch(
      new Request("https://penny.example.test/review/account", {
        method: "POST",
        headers: { origin: "https://penny.example.test", "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ account_id: id, kind: "tracking" }).toString(),
      }),
      envFor(db),
    );
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/transactions");
    expect(db.rows("SELECT kind, hidden, needs_review FROM accounts WHERE id = ?", id)).toEqual([{ kind: "tracking", hidden: 0, needs_review: 0 }]);
    expect(await decideNewAccount(db, "tester", id, "on_budget")).toEqual({ ok: false, error: "not_found" });
    expect(await decideNewAccount(db, "tester", id, "credit")).toEqual({ ok: false, error: "bad_kind" });
  });
});
