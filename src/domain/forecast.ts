import { addDays, monthlyDates, weeklyDates, yearlyDates } from "./dates";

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

/** Outflows land on the earliest plausible day. Income lands on the latest, so a late deposit cannot hide a shortfall. */
export function resolveForecastDate(
  nominal: string,
  direction: Direction,
  certainty: Certainty,
  flexDays: number,
  from: string,
): string | null {
  if (certainty === "confirmed") return nominal;
  const shifted = direction === "income" ? addDays(nominal, flexDays) : addDays(nominal, -flexDays);
  if (direction === "outflow" && shifted < from && nominal >= from) return from;
  return shifted;
}

export function resolvedAmount(rule: AmountRule, fixedCents: number, recentPaidCents: number[]): number {
  if (rule === "highest_of_last_3" && recentPaidCents.length > 0) {
    const last = recentPaidCents.slice(-3);
    return Math.max(...last);
  }
  return fixedCents;
}

export function expandBill(
  bill: BillSpec,
  from: string,
  dayCount: number,
  recentPaidCents: number[],
): { nominal: string; forecast: string; amountCents: number }[] {
  const end = addDays(from, dayCount - 1);
  let nominals: string[] = [];
  if (bill.scheduleKind === "once") {
    if (bill.scheduleDate) nominals = [bill.scheduleDate];
  } else if (bill.scheduleKind === "weekly") {
    nominals = weeklyDates(bill.scheduleDay ?? 0, from, end);
  } else if (bill.scheduleKind === "monthly") {
    nominals = monthlyDates(bill.scheduleDay ?? 1, from, end);
  } else {
    nominals = yearlyDates(bill.scheduleMonth ?? 1, bill.scheduleDay ?? 1, from, end);
  }
  const amountCents = resolvedAmount(bill.amountRule, bill.amountCents, recentPaidCents);
  const out: { nominal: string; forecast: string; amountCents: number }[] = [];
  for (const nominal of nominals) {
    if (nominal < from || nominal > end) continue;
    const forecast = resolveForecastDate(nominal, bill.direction, bill.dateCertainty, bill.flexDays, from);
    if (!forecast || forecast < from || forecast > end) continue;
    out.push({ nominal, forecast, amountCents });
  }
  return out;
}

export interface ForecastEvent {
  date: string;
  name: string;
  amountCents: number;
  direction: Direction;
  status: "expected" | "paid" | "skipped" | "late";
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
