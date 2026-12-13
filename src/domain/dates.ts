/** Calendar helpers. Dates are YYYY-MM-DD. Months are YYYY-MM. Math is UTC so a zone offset cannot shift a day. */

/** A real calendar date in YYYY-MM-DD form, from 1900 through 2999: 2026-02-29 and 2026-13-45 are not. */
export function isCalendarDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^(19|2\d)\d{2}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

/** A real month in YYYY-MM form (01 to 12), from 1900 through 2999. */
export function isCalendarMonth(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}$/.test(value) && isCalendarDate(`${value}-01`);
}

export function nextMonth(month: string): string {
  const [y, m] = month.split("-").map(Number);
  const d = new Date(Date.UTC(y, m, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

export function monthsInclusive(start: string, end: string): string[] {
  if (end < start) return [];
  const out: string[] = [];
  let cursor = start;
  while (cursor <= end && out.length < 240) {
    out.push(cursor);
    cursor = nextMonth(cursor);
  }
  return out;
}

export function addDays(iso: string, days: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

export function daysBetween(a: string, b: string): number {
  const ms = Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`);
  return Math.round(ms / 86_400_000);
}

export function weekdayUtc(iso: string): number {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

/** `month` is 1-12. Day 31 in a short month becomes the last day of that month. */
export function clampDay(year: number, month: number, day: number): string {
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const d = Math.min(Math.max(day, 1), last);
  return `${year}-${String(month).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

export function monthlyDates(day: number, from: string, end: string): string[] {
  const out: string[] = [];
  let ym = from.slice(0, 7);
  const endYm = end.slice(0, 7);
  while (ym <= endYm) {
    const [y, m] = ym.split("-").map(Number);
    const date = clampDay(y, m, day);
    if (date >= from && date <= end) out.push(date);
    ym = nextMonth(ym);
  }
  return out;
}

export function yearlyDates(month: number, day: number, from: string, end: string): string[] {
  const out: string[] = [];
  for (let year = Number(from.slice(0, 4)); year <= Number(end.slice(0, 4)); year++) {
    const date = clampDay(year, month, day);
    if (date >= from && date <= end) out.push(date);
  }
  return out;
}

export function weeklyDates(weekday: number, from: string, end: string): string[] {
  const out: string[] = [];
  let cursor = from;
  while (weekdayUtc(cursor) !== weekday) cursor = addDays(cursor, 1);
  for (; cursor <= end; cursor = addDays(cursor, 7)) out.push(cursor);
  return out;
}

export interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  date: string;
}

export function zonedParts(date: Date, timeZone: string): ZonedParts {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const map: Record<string, string> = {};
  for (const part of fmt.formatToParts(date)) {
    if (part.type !== "literal") map[part.type] = part.value;
  }
  let hour = Number(map.hour);
  if (hour === 24) hour = 0;
  const year = map.year;
  const month = map.month;
  const day = map.day;
  return {
    year: Number(year),
    month: Number(month),
    day: Number(day),
    hour,
    minute: Number(map.minute),
    date: `${year}-${month}-${day}`,
  };
}

export function unixToZonedDate(unixSeconds: number, timeZone: string): string {
  return zonedParts(new Date(unixSeconds * 1000), timeZone).date;
}

export function formatWhen(today: string, date: string): string {
  const days = daysBetween(today, date);
  if (days <= 0) return "today";
  if (days === 1) return "tomorrow";
  return `in ${days} days`;
}
