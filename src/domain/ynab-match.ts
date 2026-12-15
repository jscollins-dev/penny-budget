/** How far a YNAB date may sit from a Penny date and still be the same line. */
export const MATCH_WINDOW_DAYS = 3;

function daysBetween(a: string, b: string): number {
  const ms = Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`);
  return Math.round(ms / 86_400_000);
}

export function milliunitsToCents(milliunits: number): number {
  if (!Number.isFinite(milliunits)) return 0;
  const sign = milliunits < 0 ? -1 : 1;
  return sign * Math.floor((Math.abs(milliunits) + 5) / 10);
}

export interface YnabAccountInput {
  id: string;
  name: string;
  closed?: boolean;
  deleted?: boolean;
  onBudget: boolean;
  balanceCents: number;
}

export interface PennyAccountInput {
  id: string;
  name: string;
  label: string;
  kind: string;
  balanceCents: number;
}

export interface AccountPlan {
  mapped: {
    ynabId: string;
    ynabName: string;
    pennyId: string;
    pennyLabel: string;
    pennyKind: string;
    ynabBalanceCents: number;
    pennyBalanceCents: number;
    balanceMismatch: boolean;
  }[];
  create: { ynabId: string; ynabName: string; kind: "on_budget" | "tracking"; balanceCents: number; alreadyThere: boolean }[];
  skipped: { ynabId: string; ynabName: string; reason: string }[];
  errors: string[];
}

/**
 * Maps YNAB accounts onto Penny. `links` is YNAB name → Penny name or label.
 * `allow` is the only names that may become new manual accounts.
 * Existing Penny accounts are never given a new kind.
 */
export function planAccounts(
  ynabAccounts: YnabAccountInput[],
  pennyAccounts: PennyAccountInput[],
  links: Record<string, string>,
  allow: string[],
): AccountPlan {
  const plan: AccountPlan = { mapped: [], create: [], skipped: [], errors: [] };
  const ynabByName = new Map(ynabAccounts.filter((account) => !account.deleted).map((account) => [account.name, account]));
  const claimed = new Set<string>();

  for (const [ynabName, pennyName] of Object.entries(links)) {
    const ynab = ynabByName.get(ynabName);
    if (!ynab) {
      plan.errors.push(`The map names ${ynabName}, which is not an open YNAB account.`);
      continue;
    }
    const matches = pennyAccounts.filter((account) => account.name === pennyName || account.label === pennyName);
    if (matches.length === 0) {
      plan.errors.push(`The map sends ${ynabName} to ${pennyName}, and Penny has no account with that name or label.`);
      continue;
    }
    if (matches.length > 1) {
      plan.errors.push(`The map sends ${ynabName} to ${pennyName}, and more than one Penny account has that name or label.`);
      continue;
    }
    const penny = matches[0];
    claimed.add(ynab.id);
    plan.mapped.push({
      ynabId: ynab.id,
      ynabName: ynab.name,
      pennyId: penny.id,
      pennyLabel: penny.label || penny.name,
      pennyKind: penny.kind,
      ynabBalanceCents: ynab.balanceCents,
      pennyBalanceCents: penny.balanceCents,
      balanceMismatch: ynab.balanceCents !== penny.balanceCents,
    });
  }

  for (const name of allow) {
    const ynab = ynabByName.get(name);
    if (!ynab) {
      plan.errors.push(`The allowlist names ${name}, which is not an open YNAB account.`);
      continue;
    }
    if (claimed.has(ynab.id)) {
      plan.errors.push(`${name} is both mapped and allowlisted.`);
      continue;
    }
    claimed.add(ynab.id);
    const existing = pennyAccounts.find((account) => account.name === name || account.label === name);
    plan.create.push({
      ynabId: ynab.id,
      ynabName: ynab.name,
      kind: ynab.onBudget ? "on_budget" : "tracking",
      balanceCents: ynab.balanceCents,
      alreadyThere: Boolean(existing),
    });
  }

  for (const account of ynabAccounts) {
    if (account.deleted || claimed.has(account.id)) continue;
    plan.skipped.push({
      ynabId: account.id,
      ynabName: account.name,
      reason: account.closed ? "closed" : "not mapped or allowlisted",
    });
  }
  return plan;
}

export interface MatchPenny {
  id: string;
  accountId: string;
  amountCents: number;
  date: string;
  payee: string;
  memo: string;
}

export interface MatchYnab {
  id: string;
  accountId: string;
  amountCents: number;
  date: string;
  payee: string;
  memo: string;
  categoryYnabId: string | null;
  /** A split is not matched. The Penny row stays uncategorized and the split is reported. */
  split: boolean;
}

export interface MatchPlan {
  matched: { ynabId: string; pennyId: string; categoryYnabId: string }[];
  ambiguous: { ynabId: string; pennyIds: string[] }[];
  unmatched: { ynabId: string; reason: "none" | "split" | "no_category" }[];
}

function norm(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

/** Higher is a closer payee or memo. 0 means the words do not agree. */
function similarity(ynab: MatchYnab, penny: MatchPenny): number {
  const payee = norm(ynab.payee);
  const memo = norm(ynab.memo);
  const pennyPayee = norm(penny.payee);
  const pennyMemo = norm(penny.memo);
  let score = 0;
  if (payee && payee === pennyPayee) score += 4;
  if (memo && (memo === pennyMemo || memo === pennyPayee)) score += 2;
  if (payee && pennyMemo && payee === pennyMemo) score += 2;
  if (score === 0 && payee.length >= 4 && pennyPayee.length >= 4 && (pennyPayee.includes(payee) || payee.includes(pennyPayee))) score += 1;
  return score;
}

function candidates(tx: MatchYnab, penny: MatchPenny[], used: Set<string>): MatchPenny[] {
  return penny.filter(
    (row) =>
      !used.has(row.id) &&
      row.accountId === tx.accountId &&
      row.amountCents === tx.amountCents &&
      Math.abs(daysBetween(row.date, tx.date)) <= MATCH_WINDOW_DAYS,
  );
}

/**
 * Match YNAB lines onto uncategorized Penny lines.
 * Same account, exact cents, date within ±3 days.
 * One Penny row is used at most once (earlier YNAB date, then id, wins).
 * When several Penny rows tie on payee/memo score and date distance, the YNAB line is ambiguous and is not written.
 * Splits are reported and left uncategorized.
 */
export function matchTransactions(ynab: MatchYnab[], penny: MatchPenny[]): MatchPlan {
  const matched: MatchPlan["matched"] = [];
  const unmatched: MatchPlan["unmatched"] = [];
  const pending: MatchYnab[] = [];
  for (const tx of ynab) {
    if (tx.split) unmatched.push({ ynabId: tx.id, reason: "split" });
    else if (!tx.categoryYnabId) unmatched.push({ ynabId: tx.id, reason: "no_category" });
    else pending.push(tx);
  }
  pending.sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
  const used = new Set<string>();
  const open = new Set(pending.map((tx) => tx.id));
  let progress = true;
  while (progress) {
    progress = false;
    for (const tx of pending) {
      if (!open.has(tx.id)) continue;
      const options = candidates(tx, penny, used);
      if (options.length === 0) {
        unmatched.push({ ynabId: tx.id, reason: "none" });
        open.delete(tx.id);
        progress = true;
        continue;
      }
      const scored = options.map((row) => ({
        row,
        score: similarity(tx, row),
        gap: Math.abs(daysBetween(row.date, tx.date)),
      }));
      scored.sort((a, b) => b.score - a.score || a.gap - b.gap || a.row.id.localeCompare(b.row.id));
      const best = scored[0];
      const tied = scored.filter((item) => item.score === best.score && item.gap === best.gap);
      if (tied.length === 1 && tx.categoryYnabId) {
        used.add(best.row.id);
        matched.push({ ynabId: tx.id, pennyId: best.row.id, categoryYnabId: tx.categoryYnabId });
        open.delete(tx.id);
        progress = true;
      }
    }
  }
  const ambiguous = pending
    .filter((tx) => open.has(tx.id))
    .map((tx) => ({ ynabId: tx.id, pennyIds: candidates(tx, penny, used).map((row) => row.id).sort() }));
  return { matched, ambiguous, unmatched };
}
