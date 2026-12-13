import { addDays, daysBetween, monthlyDates, weeklyDates, yearlyDates } from "./dates";

export type Direction = "outflow" | "income";
export type ScheduleKind = "monthly" | "weekly" | "yearly" | "once";
export type Certainty = "confirmed" | "about";
export type AmountRule = "fixed" | "highest_of_last_3";

export interface BillSpec {
  scheduleKind: ScheduleKind;
  scheduleDay: number | null;
  scheduleMonth: number | null;
  scheduleDate: string | null;
  direction: Direction;
  dateCertainty: Certainty;
  flexDays: number;
  amountRule: AmountRule;
  amountCents: number;
}

/**
 * The day an occurrence is planned on, worked out when the forecast is read. Occurrences are stored by
 * their nominal date (the bill's own date); only the plan moves.
 * - A confirmed date is planned on its nominal date.
 * - An "about" outflow is planned `flexDays` early, and never before today. Once its nominal date has
 *   passed it is late (see lastDueDate) and the forecast puts it on today.
 * - "About" income is planned `flexDays` late, so a late deposit cannot hide a shortfall.
 */
export function plannedDate(nominal: string, direction: Direction, certainty: Certainty, flexDays: number, today: string): string {
  if (certainty === "confirmed") return nominal;
  if (direction === "income") return addDays(nominal, flexDays);
  const early = addDays(nominal, -flexDays);
  return early < today ? today : early;
}

/** The last day an occurrence is on time. From the day after, an unpaid occurrence is late. */
export function lastDueDate(nominal: string, direction: Direction, certainty: Certainty, flexDays: number): string {
  return certainty === "about" && direction === "income" ? addDays(nominal, flexDays) : nominal;
}

/** The nominal dates a bill's schedule gives from `from` through `end`, both included. */
export function scheduleDates(bill: Pick<BillSpec, "scheduleKind" | "scheduleDay" | "scheduleMonth" | "scheduleDate">, from: string, end: string): string[] {
  if (bill.scheduleKind === "once") return bill.scheduleDate && bill.scheduleDate >= from && bill.scheduleDate <= end ? [bill.scheduleDate] : [];
  if (bill.scheduleKind === "weekly") return weeklyDates(bill.scheduleDay ?? 0, from, end);
  if (bill.scheduleKind === "monthly") return monthlyDates(bill.scheduleDay ?? 1, from, end);
  return yearlyDates(bill.scheduleMonth ?? 1, bill.scheduleDay ?? 1, from, end);
}

/**
 * The nominal date of an occurrence stored before migration 0007, when rows held the planned date.
 * An "about" outflow was planned on or before its nominal date, so the nominal date is the first
 * schedule date on or after the stored one; income was planned on or after it, so it is the last
 * schedule date on or before. A confirmed row's stored date is already nominal. When the schedule
 * has changed and nothing is near, the stored date is kept.
 */
export function legacyNominalDate(bill: Pick<BillSpec, "scheduleKind" | "scheduleDay" | "scheduleMonth" | "scheduleDate" | "direction">, stored: string): string {
  const near = scheduleDates(bill, addDays(stored, -MAX_FLEX_DAYS), addDays(stored, MAX_FLEX_DAYS));
  if (near.includes(stored)) return stored;
  if (bill.direction === "outflow") return near.find((date) => date > stored) ?? stored;
  return [...near].reverse().find((date) => date < stored) ?? stored;
}

/** The largest flex Settings and bills accept. */
export const MAX_FLEX_DAYS = 10;

export function resolvedAmount(rule: AmountRule, fixedCents: number, recentPaidCents: number[]): number {
  if (rule === "highest_of_last_3" && recentPaidCents.length > 0) {
    const last = recentPaidCents.slice(-3);
    return Math.max(...last);
  }
  return fixedCents;
}

/** The occurrences to plan: every nominal date from `from` for `dayCount` days, with its planned date. */
export function expandBill(
  bill: BillSpec,
  from: string,
  dayCount: number,
  recentPaidCents: number[],
): { nominal: string; forecast: string; amountCents: number }[] {
  const end = addDays(from, dayCount - 1);
  const amountCents = resolvedAmount(bill.amountRule, bill.amountCents, recentPaidCents);
  return scheduleDates(bill, from, end).map((nominal) => ({
    nominal,
    forecast: plannedDate(nominal, bill.direction, bill.dateCertainty, bill.flexDays, from),
    amountCents,
  }));
}

export interface ForecastEvent {
  date: string;
  name: string;
  amountCents: number;
  direction: Direction;
  /** `covered`: still open, but its charge is pending at the bank, so the balance already has it. */
  status: "expected" | "paid" | "skipped" | "late" | "covered";
}

export interface ProjectionDay {
  date: string;
  endCents: number;
  lowCents: number;
  events: ForecastEvent[];
}

export interface Projection {
  days: ProjectionDay[];
  lowestCents: number;
  lowestDate: string;
}

/**
 * Walk forward a day at a time. On each day, outflows apply before income so
 * a same-day deposit cannot hide the low. Paid and skipped events do not move
 * the balance; they are already in the starting balance, or they will not happen.
 */
export function projectBalance(startCents: number, from: string, dayCount: number, events: ForecastEvent[]): Projection {
  const days: ProjectionDay[] = [];
  let balance = startCents;
  let lowest = startCents;
  let lowestDate = from;
  for (let i = 0; i < dayCount; i++) {
    const date = addDays(from, i);
    const todays = events.filter((event) => event.date === date);
    const active = todays.filter((event) => event.status === "expected" || event.status === "late");
    for (const event of active) {
      if (event.direction === "outflow") balance -= event.amountCents;
    }
    const afterOutflows = balance;
    for (const event of active) {
      if (event.direction === "income") balance += event.amountCents;
    }
    const low = Math.min(afterOutflows, balance);
    if (low < lowest) {
      lowest = low;
      lowestDate = date;
    }
    days.push({ date, endCents: balance, lowCents: low, events: todays });
  }
  return { days, lowestCents: lowest, lowestDate };
}

export function windowLowest(projection: Projection, today: string, throughDays: number): { lowestCents: number; lowestDate: string } {
  const end = addDays(today, throughDays);
  let lowest = Number.POSITIVE_INFINITY;
  let lowestDate = today;
  let any = false;
  for (const day of projection.days) {
    if (day.date < today || day.date > end) continue;
    if (!any || day.lowCents < lowest) {
      lowest = day.lowCents;
      lowestDate = day.date;
      any = true;
    }
  }
  if (!any) return { lowestCents: projection.lowestCents, lowestDate: projection.lowestDate };
  return { lowestCents: lowest, lowestDate };
}

/** Cents to move so the low point reaches the cushion, rounded up to the next dollar. */
export function shortfallCents(lowestCents: number, cushionCents: number): number {
  if (lowestCents >= cushionCents) return 0;
  const gap = cushionCents - lowestCents;
  return Math.floor((gap + 99) / 100) * 100;
}

export function payeeMatches(payee: string, pattern: string): boolean {
  const needle = pattern.trim().toLowerCase();
  if (!needle) return false;
  if (needle.includes("*")) {
    const escaped = needle.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
    return new RegExp(`^${escaped}$`, "i").test(payee.trim());
  }
  return payee.toLowerCase().includes(needle);
}

const RETURN_RE = /\b(nsf|non-sufficient|nonsufficient|insufficient funds|returned item|returned payment|reversal|overdraft|chargeback)\b|\bfee\b|\breturn\b/i;

export function isReturnOrFee(payee: string): boolean {
  return RETURN_RE.test(payee);
}

/** A bank line can pay an occurrence dated up to this many days before or after it. */
export const PAY_MATCH_DAYS = 5;

/** The match window for a bill: PAY_MATCH_DAYS, or its flex days when its date is "about" and the flex is wider. */
export function payWindowDays(certainty: Certainty, flexDays: number): number {
  return certainty === "about" ? Math.max(PAY_MATCH_DAYS, flexDays) : PAY_MATCH_DAYS;
}

/**
 * Whether a payment is close enough to the expected amount to mark the bill paid on its own.
 * A fixed bill allows 10% or $1 either way, whichever is more. For "highest of the last 3" the
 * expected amount is a ceiling, so anything from half of it up to the same 10% or $1 over fits.
 */
export function amountFits(rule: AmountRule, expectedCents: number, actualCents: number): boolean {
  const expected = Math.abs(expectedCents);
  const actual = Math.abs(actualCents);
  const slack = Math.max(100, Math.round(expected / 10));
  if (rule === "highest_of_last_3") return actual <= expected + slack && actual * 2 >= expected;
  return Math.abs(actual - expected) <= slack;
}

export interface PaymentMatch {
  occurrenceId: string;
  billId: string;
  txId: string;
}

/**
 * Pairs posted bank lines with open (expected or late) bill occurrences.
 * - A line must match the bill's payee pattern, direction and account (when the bill has one),
 *   and fall within the bill's window (`windowDays`, default PAY_MATCH_DAYS) of the occurrence's
 *   nominal date, counted in real days.
 * - A line already recorded as paying an occurrence (`usedTxIds`) is not used again, and each
 *   occurrence and line is used at most once per run.
 * - The nearest occurrence wins. A tie between two different bills is left alone.
 * - If the amount fits (see amountFits) the pair is `paid`. Otherwise it goes to `review`.
 */
export function matchBillPayments(input: {
  txs: { id: string; accountId: string; date: string; amountCents: number; payee: string }[];
  bills: { id: string; accountId: string | null; payeePattern: string; direction: Direction; amountRule: AmountRule; windowDays?: number }[];
  occurrences: { id: string; billId: string; date: string; amountCents: number }[];
  usedTxIds: Set<string>;
}): { paid: PaymentMatch[]; review: PaymentMatch[] } {
  const paid: PaymentMatch[] = [];
  const review: PaymentMatch[] = [];
  const takenOccurrences = new Set<string>();
  const txs = [...input.txs].sort((a, b) => (a.date === b.date ? a.id.localeCompare(b.id) : a.date.localeCompare(b.date)));
  for (const tx of txs) {
    if (input.usedTxIds.has(tx.id) || tx.amountCents === 0) continue;
    const direction: Direction = tx.amountCents < 0 ? "outflow" : "income";
    const candidates: { occurrence: (typeof input.occurrences)[number]; bill: (typeof input.bills)[number]; days: number }[] = [];
    for (const bill of input.bills) {
      if (bill.direction !== direction) continue;
      if (bill.accountId && bill.accountId !== tx.accountId) continue;
      if (!payeeMatches(tx.payee, bill.payeePattern)) continue;
      for (const occurrence of input.occurrences) {
        if (occurrence.billId !== bill.id || takenOccurrences.has(occurrence.id)) continue;
        const days = Math.abs(daysBetween(occurrence.date, tx.date));
        if (days > (bill.windowDays ?? PAY_MATCH_DAYS)) continue;
        candidates.push({ occurrence, bill, days });
      }
    }
    if (candidates.length === 0) continue;
    candidates.sort((a, b) => a.days - b.days || a.occurrence.date.localeCompare(b.occurrence.date));
    const best = candidates[0];
    if (candidates.some((other) => other.days === best.days && other.bill.id !== best.bill.id)) continue;
    const match = { occurrenceId: best.occurrence.id, billId: best.bill.id, txId: tx.id };
    if (amountFits(best.bill.amountRule, best.occurrence.amountCents, tx.amountCents)) {
      paid.push(match);
      takenOccurrences.add(best.occurrence.id);
    } else {
      review.push(match);
    }
  }
  return { paid, review };
}
