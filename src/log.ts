/** Structured logs. Callers must not pass amounts, payees, account labels, or secrets. */
export function log(event: string, fields: Record<string, string | number | boolean | null> = {}): void {
  console.log(JSON.stringify({ event, ...fields }));
}
