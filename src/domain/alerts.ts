import { daysBetween } from "./dates";
import { formatMoney } from "./cents";

export type ShortfallKind = "today" | "tomorrow" | "heads_up";

export function shortfallKind(today: string, lowestDate: string, headsUpDays: number): ShortfallKind | null {
  const days = daysBetween(today, lowestDate);
  if (days <= 0) return "today";
  if (days === 1) return "tomorrow";
  if (days <= headsUpDays) return "heads_up";
  return null;
}

export function shouldSendShortfall(kind: ShortfallKind, reason: "sync" | "afternoon" | "morning"): boolean {
  if (reason === "sync") return kind === "today";
  if (reason === "afternoon") return kind === "tomorrow" || kind === "heads_up";
  if (reason === "morning") return kind === "today";
  return false;
}

export function coverAccount(
  accounts: { id: string; label: string; lowestCents: number }[],
  shortId: string,
  moveCents: number,
  cushionCents: number,
): { id: string; label: string } | null {
  const options = accounts
    .filter((account) => account.id !== shortId && account.lowestCents - moveCents >= cushionCents)
    .sort((a, b) => b.lowestCents - a.lowestCents);
  return options[0] ? { id: options[0].id, label: options[0].label } : null;
}

export function shortfallCopy(input: {
  moveCents: number;
  billName: string | null;
  billAmountCents: number | null;
  whenLabel: string;
  balanceCents: number;
  asOfLabel: string;
  accountLabel: string;
  coverLabel: string | null;
  stale: boolean;
  kind: ShortfallKind;
}): { dashboard: string; email: string; push: string } {
  const move = formatMoney(input.moveCents);
  const timing = input.kind === "tomorrow" ? "tonight" : input.kind === "today" ? "today" : "soon";
  const bill = input.billName
    ? `${input.billName}${input.billAmountCents != null ? ` (${formatMoney(input.billAmountCents)})` : ""}`
    : "A bill";
  const cover = input.coverLabel ? ` ${input.coverLabel} has room.` : "";
  const stale = input.stale ? "I can't confirm the bank data is current. " : "";
  const dashboard =
    `${stale}Move ${move} into ${input.accountLabel} ${timing}. ` +
    `${bill} drafts ${input.whenLabel} and the account will be about ${move} short of the cushion. ` +
    `${input.accountLabel} shows ${formatMoney(input.balanceCents)} as of ${input.asOfLabel}.${cover}`;
  const pushBill = input.billName ?? "A bill";
  const push = `${stale}Move ${move} ${timing}. ${pushBill} drafts ${input.whenLabel} and the balance will be about ${move} short of the cushion.`;
  return { dashboard, email: dashboard, push };
}

export function isStale(input: { lastOkAt: string | null; now: Date; consecutiveFailures: number }): { stale: boolean; reason: "age" | "failures" | null } {
  if (input.consecutiveFailures >= 2) return { stale: true, reason: "failures" };
  if (!input.lastOkAt) return { stale: false, reason: null };
  const age = input.now.getTime() - Date.parse(input.lastOkAt);
  if (age > 30 * 60 * 60 * 1000) return { stale: true, reason: "age" };
  return { stale: false, reason: null };
}
