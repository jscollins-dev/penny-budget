/** Integer cents. Dollar strings are parsed without binary floating point. */

export function moneyInput(cents: number): string {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(Math.trunc(cents));
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
}

export function formatMoney(cents: number): string {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(Math.trunc(cents));
  const dollars = Math.floor(abs / 100);
  const rem = abs % 100;
  const withCommas = dollars.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${sign}$${withCommas}.${String(rem).padStart(2, "0")}`;
}

/**
 * "12.34" -> 1234, "12" -> 1200, "$1,234.50" -> 123450, "-0.01" -> -1.
 * A third decimal digit of 5 or more rounds away from zero.
 */
export function parseMoney(input: string): number | null {
  const cleaned = input.trim().replace(/[$,\s]/g, "");
  if (!cleaned || cleaned === "-" || cleaned === ".") return null;
  const neg = cleaned.startsWith("-");
  const body = neg ? cleaned.slice(1) : cleaned;
  if (!/^\d+(\.\d+)?$/.test(body)) return null;
  const [whole, frac = ""] = body.split(".");
  const frac2 = (frac + "00").slice(0, 2);
  const third = frac[2] ?? "0";
  let cents = Number(whole) * 100 + Number(frac2);
  if (third >= "5") cents += 1;
  if (!Number.isSafeInteger(cents)) return null;
  return neg ? -cents : cents;
}

/** YNAB milliunits are thousandths of a unit. Cents are milliunits / 10, half away from zero. */
export function milliunitsToCents(milliunits: number): number {
  if (!Number.isSafeInteger(milliunits)) {
    throw new Error("milliunits_not_integer");
  }
  const sign = milliunits < 0 ? -1 : 1;
  const abs = Math.abs(milliunits);
  return sign * Math.floor((abs + 5) / 10);
}

/** Largest amount Penny accepts anywhere: $1,000,000,000.00. */
export const MAX_ABS_CENTS = 100_000_000_000;

/** True only for a whole number of cents, as a JSON number, within ±MAX_ABS_CENTS. Rejects 12.5, "1e3", NaN and strings. */
export function requireCents(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && Math.abs(value) <= MAX_ABS_CENTS;
}
