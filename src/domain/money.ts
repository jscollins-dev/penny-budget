import { monthsInclusive } from "./dates";

/**
 * Envelope math.
 *
 * Category available for a month is last month's positive balance, plus this
 * month's assignment, plus this month's activity (outflows are negative).
 * A negative available does not carry into the next month. It becomes zero,
 * and Ready to Assign falls by that amount because the cash is already gone
 * while the other categories still claim their money.
 *
 * During the current month Ready to Assign subtracts every available balance,
 * including negatives. Overspending therefore does not change Ready to Assign
 * until the month rolls over. That is the YNAB cash-overspend behaviour.
 *
 * On the cutover month the imported available already includes that month's
 * assignment and activity from before the import. Only the assignment change
 * since import, and activity on or after the cutover date, are added.
 */
export interface CategoryMath {
  openingCents: number;
  importedAssignedCents: number;
  /** Null when the category was created here and has no imported opening balance. */
  openingMonth: string | null;
  assignments: Record<string, number>;
  activity: Record<string, number>;
}

export function categoryAvailable(cat: CategoryMath, month: string): number {
  const earliest = Object.keys({ ...cat.assignments, ...cat.activity })
    .filter((key) => key <= month)
    .sort()[0];
  const start = cat.openingMonth ?? earliest ?? month;
  if (month < start) return 0;
  let available = 0;
  for (const cursor of monthsInclusive(start, month)) {
    const assigned = cat.assignments[cursor] ?? 0;
    const activity = cat.activity[cursor] ?? 0;
    if (cat.openingMonth && cursor === cat.openingMonth) {
      available = cat.openingCents + (assigned - cat.importedAssignedCents) + activity;
    } else if (cursor === start) {
      available = assigned + activity;
    } else {
      const carried = available > 0 ? available : 0;
      available = carried + assigned + activity;
    }
  }
  return available;
}

/** On-budget cash minus every category available, negatives included. */
export function readyToAssign(onBudgetBalanceCents: number, categoryAvailables: number[]): number {
  let claimed = 0;
  for (const available of categoryAvailables) claimed += available;
  return onBudgetBalanceCents - claimed;
}

export function coverSuggestions(
  categories: { id: string; name: string; availableCents: number }[],
  overspentId: string,
  limit = 2,
): { id: string; name: string; availableCents: number }[] {
  return categories
    .filter((cat) => cat.id !== overspentId && cat.availableCents > 0)
    .sort((a, b) => b.availableCents - a.availableCents)
    .slice(0, limit);
}

export function isEditableMonth(month: string, todayMonth: string): boolean {
  return month === todayMonth || month === nextOf(todayMonth);
}

function nextOf(month: string): string {
  const [y, m] = month.split("-").map(Number);
  const d = new Date(Date.UTC(y, m, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}
