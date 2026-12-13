import { daysBetween } from "./dates";

export type TxStatus = "pending" | "posted" | "dropped" | "merged";
export type TxSource = "bank" | "manual" | "opening" | "adjustment";

export interface LedgerTx {
  id: string;
  accountId: string;
  date: string;
  amountCents: number;
  payee: string;
  status: TxStatus;
  source: TxSource;
  simplefinId: string | null;
  categoryId: string | null;
}

export interface BankRow {
  simplefinId: string;
  accountId: string;
  date: string;
  amountCents: number;
  payee: string;
  pending: boolean;
}

export interface SyncPlan {
  inserts: Omit<LedgerTx, "id">[];
  patches: {
    id: string;
    set: Partial<Pick<LedgerTx, "status" | "date" | "payee" | "simplefinId" | "amountCents" | "categoryId">>;
  }[];
  /** Posted rows with more than one manual candidate. Not inserted until Review decides. */
  staged: BankRow[];
  review: { manualIds: string[]; simplefinId: string }[];
  droppedIds: string[];
}

/**
 * Plans one account's sync.
 *
 * A manual entry is the surviving row whenever the bank shows the same charge:
 * - A bank row, pending or posted, that matches exactly one unmatched manual entry attaches
 *   its id to that entry instead of being inserted. A pending match stays pending.
 * - When a pending bank id that is attached to a manual entry posts under a new id, the
 *   manual entry takes the new id and is posted, so its id and category carry forward.
 * - If an attached pending id disappears without posting, the manual entry is detached and
 *   waits for a match again.
 */
export function planSync(input: {
  existing: LedgerTx[];
  incoming: BankRow[];
  cutoverOn: string | null;
  matchWindowDays: number;
  pendingLinkDays: number;
  windowStart: string;
  keepBoth: Set<string>;
  /** Transaction ids that are one side of a transfer. A linked bank row is never merged away. */
  linkedIds?: Set<string>;
}): SyncPlan {
  const incoming = input.incoming.filter((row) => !input.cutoverOn || row.date >= input.cutoverOn);
  const incomingIds = new Set(incoming.map((row) => row.simplefinId));
  const linked = input.linkedIds ?? new Set<string>();
  const byKey = new Map<string, LedgerTx>();
  for (const tx of input.existing) {
    if (tx.simplefinId) byKey.set(`${tx.accountId}:${tx.simplefinId}`, tx);
  }

  const inserts: Omit<LedgerTx, "id">[] = [];
  const patches: SyncPlan["patches"] = [];
  const staged: BankRow[] = [];
  const review: SyncPlan["review"] = [];
  const consumedManual = new Set<string>();
  const consumedPending = new Set<string>();

  const manualCandidates = (row: BankRow) =>
    input.existing.filter(
      (tx) =>
        tx.source === "manual" &&
        tx.status === "pending" &&
        tx.simplefinId === null &&
        tx.accountId === row.accountId &&
        tx.amountCents === row.amountCents &&
        Math.abs(daysBetween(tx.date, row.date)) <= input.matchWindowDays &&
        !consumedManual.has(tx.id) &&
        !input.keepBoth.has(`${tx.id}|${row.simplefinId}`),
    );

  for (const row of incoming) {
    const known = byKey.get(`${row.accountId}:${row.simplefinId}`);
    if (known) {
      if (known.source === "bank") {
        patches.push({
          id: known.id,
          set: {
            status: row.pending ? "pending" : "posted",
            date: row.date,
            payee: row.payee,
            amountCents: row.amountCents,
          },
        });
      } else if (!row.pending && known.status !== "posted") {
        patches.push({ id: known.id, set: { status: "posted", date: row.date } });
      }
      continue;
    }

    if (row.pending) {
      const manuals = manualCandidates(row);
      if (manuals.length === 1) {
        consumedManual.add(manuals[0].id);
        patches.push({ id: manuals[0].id, set: { simplefinId: row.simplefinId } });
        continue;
      }
    } else {
      const twins = input.existing.filter(
        (tx) =>
          (tx.source === "bank" || tx.source === "manual") &&
          tx.status === "pending" &&
          tx.accountId === row.accountId &&
          tx.amountCents === row.amountCents &&
          tx.simplefinId !== null &&
          !incomingIds.has(tx.simplefinId) &&
          Math.abs(daysBetween(tx.date, row.date)) <= input.pendingLinkDays &&
          !consumedPending.has(tx.id),
      );
      if (twins.length === 1) {
        const twin = twins[0];
        consumedPending.add(twin.id);
        if (twin.source === "manual") {
          // The manual entry already carries the pending id. It survives with its id and category.
          patches.push({ id: twin.id, set: { status: "posted", date: row.date, simplefinId: row.simplefinId } });
          continue;
        }
        const manuals = linked.has(twin.id) ? [] : manualCandidates(row);
        if (manuals.length === 1) {
          // A bank-pending row from before manual entries matched pending rows. The manual entry
          // survives; the bank row is merged into it and its category is kept if the manual has none.
          const manual = manuals[0];
          consumedManual.add(manual.id);
          patches.push({ id: twin.id, set: { status: "merged" } });
          patches.push({
            id: manual.id,
            set: {
              status: "posted",
              date: row.date,
              simplefinId: row.simplefinId,
              ...(manual.categoryId === null && twin.categoryId !== null ? { categoryId: twin.categoryId } : {}),
            },
          });
          continue;
        }
        patches.push({
          id: twin.id,
          set: {
            status: "posted",
            date: row.date,
            payee: row.payee,
            simplefinId: row.simplefinId,
            amountCents: row.amountCents,
          },
        });
        continue;
      }

      const manuals = manualCandidates(row);
      if (manuals.length === 1) {
        consumedManual.add(manuals[0].id);
        patches.push({
          id: manuals[0].id,
          set: { status: "posted", date: row.date, simplefinId: row.simplefinId },
        });
        continue;
      }
      if (manuals.length > 1) {
        staged.push(row);
        review.push({ manualIds: manuals.map((tx) => tx.id), simplefinId: row.simplefinId });
        continue;
      }
    }

    inserts.push({
      accountId: row.accountId,
      date: row.date,
      amountCents: row.amountCents,
      payee: row.payee,
      status: row.pending ? "pending" : "posted",
      source: "bank",
      simplefinId: row.simplefinId,
      categoryId: null,
    });
  }

  const droppedIds: string[] = [];
  for (const tx of input.existing) {
    if (tx.status !== "pending" || !tx.simplefinId) continue;
    if (tx.source !== "bank" && tx.source !== "manual") continue;
    if (tx.date < input.windowStart) continue;
    if (incomingIds.has(tx.simplefinId)) continue;
    if (consumedPending.has(tx.id)) continue;
    if (tx.source === "manual") {
      // The bank stopped showing the pending charge. Keep the person's entry and let it match again.
      patches.push({ id: tx.id, set: { simplefinId: null } });
      continue;
    }
    droppedIds.push(tx.id);
  }

  return { inserts, patches, staged, review, droppedIds };
}

export function staleManualIds(
  txs: LedgerTx[],
  today: string,
  staleDays: number,
  dismissed: Set<string>,
): string[] {
  return txs
    .filter(
      (tx) =>
        tx.source === "manual" &&
        tx.status === "pending" &&
        tx.simplefinId === null &&
        daysBetween(tx.date, today) > staleDays &&
        !dismissed.has(tx.id),
    )
    .map((tx) => tx.id);
}

export interface TransferPlan {
  auto: [string, string][];
  review: { id: string; candidateIds: string[] }[];
}

/** Opposite amount, other on-budget account, within a few days, no category. One candidate links; more go to Review. */
export function planTransfers(input: {
  freshIds: string[];
  pool: LedgerTx[];
  onBudget: Set<string>;
  linked: Set<string>;
  windowDays: number;
}): TransferPlan {
  const auto: [string, string][] = [];
  const review: TransferPlan["review"] = [];
  const seen = new Set<string>();
  const fresh = new Set(input.freshIds);
  for (const tx of input.pool) {
    if (!fresh.has(tx.id)) continue;
    if (tx.categoryId || input.linked.has(tx.id) || !input.onBudget.has(tx.accountId)) continue;
    const candidates = input.pool.filter(
      (other) =>
        other.id !== tx.id &&
        !other.categoryId &&
        !input.linked.has(other.id) &&
        input.onBudget.has(other.accountId) &&
        other.accountId !== tx.accountId &&
        other.amountCents === -tx.amountCents &&
        Math.abs(daysBetween(tx.date, other.date)) <= input.windowDays,
    );
    if (candidates.length === 1) {
      const pair = [tx.id, candidates[0].id].sort().join("|");
      if (!seen.has(pair)) {
        seen.add(pair);
        auto.push([tx.id, candidates[0].id]);
      }
    } else if (candidates.length > 1) {
      review.push({ id: tx.id, candidateIds: candidates.map((other) => other.id) });
    }
  }
  return { auto, review };
}

/**
 * Feed accounts use the bank's balance (see workingBalanceCents). Pending manual entries the
 * bank has not shown are added. A manual entry that matches a bank or staged
 * row is not added again, unless Review said to keep both.
 */
export function uncoveredManualCents(
  manuals: { id: string; accountId: string; amountCents: number; date: string }[],
  bankLike: { accountId: string; amountCents: number; date: string }[],
  windowDays: number,
  keepBothManualIds: Set<string>,
): number {
  let sum = 0;
  for (const manual of manuals) {
    if (keepBothManualIds.has(manual.id)) {
      sum += manual.amountCents;
      continue;
    }
    const covered = bankLike.some(
      (bank) =>
        bank.accountId === manual.accountId &&
        bank.amountCents === manual.amountCents &&
        Math.abs(daysBetween(bank.date, manual.date)) <= windowDays,
    );
    if (!covered) sum += manual.amountCents;
  }
  return sum;
}

/**
 * A feed account's working balance. SimpleFIN's available-balance is whatever the bank reports.
 * On a checking account it is the balance less holds, so it is at most the balance and is the
 * better number. On many credit cards it is the available credit, a large positive number, so
 * it is used only when it is at most the balance. Otherwise the bank's balance is used.
 * Before the first pull (no available-balance yet) the ledger is used, as for manual accounts.
 */
export function workingBalanceCents(input: {
  source: "simplefin" | "manual";
  availableCents: number | null;
  balanceCents: number;
  ledgerCents: number;
  pendingManualCents: number;
}): number {
  if (input.source === "simplefin" && input.availableCents !== null) {
    const base = input.availableCents <= input.balanceCents ? input.availableCents : input.balanceCents;
    return base + input.pendingManualCents;
  }
  return input.ledgerCents;
}

export const SIMPLEFIN_DAILY_CAP = 23;
const DAY_MS = 86_400_000;

/** Requests strictly newer than now-24h count. One exactly 24h old has fallen out. */
export function requestsInWindow(stamps: string[], now: Date): number {
  const cutoff = now.getTime() - DAY_MS;
  return stamps.filter((stamp) => Date.parse(stamp) > cutoff).length;
}

export function canRequestSimpleFin(stamps: string[], now: Date, cap = SIMPLEFIN_DAILY_CAP): boolean {
  return requestsInWindow(stamps, now) < cap;
}

export function shouldRunScheduledSync(centralHour: number, quietHour: number): boolean {
  return centralHour !== quietHour;
}

/** Start of the SimpleFIN window: last good sync minus 5 days, not before cutover, at most 90 days. */
export function syncStartUnix(lastOkAt: string | null, cutoverOn: string | null, now: Date): number {
  const nowSec = Math.floor(now.getTime() / 1000);
  let start = nowSec - 30 * 86_400;
  if (lastOkAt) start = Math.floor(Date.parse(lastOkAt) / 1000) - 5 * 86_400;
  if (cutoverOn) {
    const cut = Math.floor(Date.parse(`${cutoverOn}T00:00:00Z`) / 1000);
    if (cut > start) start = cut;
  }
  const oldest = nowSec - 90 * 86_400;
  if (start < oldest) start = oldest;
  return start;
}
