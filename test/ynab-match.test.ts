import { describe, expect, it } from "vitest";
import { matchTransactions, milliunitsToCents, planAccounts, type MatchPenny, type MatchYnab, type PennyAccountInput, type YnabAccountInput } from "../src/domain/ynab-match";

const ynabAccounts: YnabAccountInput[] = [
  { id: "ynab-2528", name: "Jeremy Checking – 2528", onBudget: true, balanceCents: 7343 },
  { id: "ynab-4400", name: "Wilma Checking – 4400", onBudget: true, balanceCents: 10000 },
  { id: "ynab-x", name: "X Money savings", onBudget: true, balanceCents: 5000 },
  { id: "ynab-card", name: "Academy Card (Mom)", onBudget: true, balanceCents: 0 },
  { id: "ynab-novo", name: "Novo", onBudget: false, balanceCents: 800 },
];

const pennyAccounts: PennyAccountInput[] = [
  { id: "penny-2528", name: "Everyday Checking", label: "Everyday Checking (2528)", kind: "on_budget", balanceCents: 32108 },
  { id: "penny-4400", name: "Checking 4400", label: "Everyday Checking (4400)", kind: "on_budget", balanceCents: 10000 },
  { id: "penny-novo", name: "Novo", label: "Novo", kind: "tracking", balanceCents: 800 },
];

const links = {
  "Jeremy Checking – 2528": "Everyday Checking (2528)",
  "Wilma Checking – 4400": "Everyday Checking (4400)",
};

describe("YNAB account mapping", () => {
  it("maps the two checking accounts, allowlists savings, and skips everything else", () => {
    const plan = planAccounts(ynabAccounts, pennyAccounts, links, ["X Money savings"]);
    expect(plan.errors).toEqual([]);
    expect(plan.mapped.map((account) => [account.ynabName, account.pennyId, account.pennyKind, account.balanceMismatch])).toEqual([
      ["Jeremy Checking – 2528", "penny-2528", "on_budget", true],
      ["Wilma Checking – 4400", "penny-4400", "on_budget", false],
    ]);
    expect(plan.create).toEqual([{ ynabId: "ynab-x", ynabName: "X Money savings", kind: "on_budget", balanceCents: 5000, alreadyThere: false }]);
    expect(plan.skipped.map((account) => account.ynabName)).toEqual(["Academy Card (Mom)", "Novo"]);
  });

  it("does not plan a new account when the allowlisted name is already in Penny", () => {
    const plan = planAccounts(
      ynabAccounts,
      [...pennyAccounts, { id: "penny-x", name: "X Money savings", label: "X Money savings", kind: "on_budget", balanceCents: 5000 }],
      links,
      ["X Money savings"],
    );
    expect(plan.create[0].alreadyThere).toBe(true);
  });

  it("reports a map whose Penny account is missing", () => {
    const plan = planAccounts(ynabAccounts, pennyAccounts, { "Jeremy Checking – 2528": "Missing" }, []);
    expect(plan.errors[0]).toContain("Missing");
    expect(plan.mapped).toEqual([]);
  });
});

describe("YNAB transaction matcher", () => {
  const penny = (id: string, amount: number, date: string, payee = "Corner Market"): MatchPenny => ({
    id,
    accountId: "penny-2528",
    amountCents: amount,
    date,
    payee,
    memo: "",
  });
  const ynab = (id: string, amount: number, date: string, payee = "Corner Market", extra: Partial<MatchYnab> = {}): MatchYnab => ({
    id,
    accountId: "penny-2528",
    amountCents: amount,
    date,
    payee,
    memo: "",
    categoryYnabId: "cat-groceries",
    split: false,
    ...extra,
  });

  it("matches the same account, exact cents, and a date three days away", () => {
    const plan = matchTransactions([ynab("y1", -2480, "2026-12-14")], [penny("p1", -2480, "2026-12-11")]);
    expect(plan.matched).toEqual([{ ynabId: "y1", pennyId: "p1", categoryYnabId: "cat-groceries" }]);
  });

  it("does not match a date four days away or a different amount", () => {
    const plan = matchTransactions(
      [ynab("far", -2480, "2026-12-14"), ynab("other", -2500, "2026-12-14")],
      [penny("p1", -2480, "2026-12-10")],
    );
    expect(plan.matched).toEqual([]);
    expect(plan.unmatched.map((item) => item.ynabId)).toEqual(["far", "other"]);
  });

  it("leaves a tie ambiguous and uses the payee to pick when the words differ", () => {
    const rows = [penny("p1", -2480, "2026-12-14", "Corner Market"), penny("p2", -2480, "2026-12-14", "Landlord")];
    const tied = matchTransactions([ynab("y1", -2480, "2026-12-14", "Something else")], rows);
    expect(tied.matched).toEqual([]);
    expect(tied.ambiguous).toEqual([{ ynabId: "y1", pennyIds: ["p1", "p2"] }]);

    const picked = matchTransactions([ynab("y1", -2480, "2026-12-14", "Landlord")], rows);
    expect(picked.matched).toEqual([{ ynabId: "y1", pennyId: "p2", categoryYnabId: "cat-groceries" }]);
  });

  it("never uses one Penny row for two YNAB lines", () => {
    const plan = matchTransactions(
      [ynab("y1", -2480, "2026-12-01", "A"), ynab("y2", -2480, "2026-12-02", "B")],
      [penny("p1", -2480, "2026-12-01", "A")],
    );
    expect(plan.matched.map((item) => item.ynabId)).toEqual(["y1"]);
    expect(plan.unmatched).toEqual([{ ynabId: "y2", reason: "none" }]);
  });

  it("reports a split and does not categorize it", () => {
    const plan = matchTransactions([ynab("split", -2480, "2026-12-14", "Store", { split: true })], [penny("p1", -2480, "2026-12-14")]);
    expect(plan.matched).toEqual([]);
    expect(plan.unmatched).toEqual([{ ynabId: "split", reason: "split" }]);
  });

  it("converts YNAB milliunits to cents, half away from zero", () => {
    expect(milliunitsToCents(73430)).toBe(7343);
    expect(milliunitsToCents(-1990)).toBe(-199);
  });
});
