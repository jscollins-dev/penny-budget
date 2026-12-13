export type Bind = string | number | null;

export async function all<T>(db: D1Database, sql: string, ...binds: Bind[]): Promise<T[]> {
  const statement = binds.length === 0 ? db.prepare(sql) : db.prepare(sql).bind(...binds);
  const result = await statement.all<T>();
  return result.results;
}

export async function first<T>(db: D1Database, sql: string, ...binds: Bind[]): Promise<T | null> {
  const rows = await all<T>(db, sql, ...binds);
  return rows[0] ?? null;
}

export async function exec(db: D1Database, sql: string, ...binds: Bind[]): Promise<number> {
  const statement = binds.length === 0 ? db.prepare(sql) : db.prepare(sql).bind(...binds);
  const result = await statement.run();
  return result.meta.changes ?? 0;
}

/** A prepared statement for a later batch(). Nothing runs until the batch does. */
export function stmt(db: D1Database, sql: string, ...binds: Bind[]): D1PreparedStatement {
  return binds.length === 0 ? db.prepare(sql) : db.prepare(sql).bind(...binds);
}

/**
 * Runs every statement in one D1 batch. D1 runs a batch as a single transaction:
 * if any statement fails, none of them is applied. Returns the changes count of each.
 */
export async function runBatch(db: D1Database, statements: D1PreparedStatement[]): Promise<number[]> {
  if (statements.length === 0) return [];
  const results = await db.batch(statements);
  return results.map((result) => result.meta?.changes ?? 0);
}

/**
 * The most statements Penny sends in one batch. D1 documents no statement count limit for a batch,
 * but each batch is one transaction, and a smaller one keeps each well inside the per-query
 * duration limit. A batch counts as one query against the per-invocation limit.
 */
export const BATCH_LIMIT = 100;

/**
 * Runs statements in batches of at most BATCH_LIMIT. Each batch is atomic on its own; use this only
 * where a partial run is safe to repeat (the forecast rebuild, bill payment marks).
 */
export async function runChunked(db: D1Database, statements: D1PreparedStatement[]): Promise<number[]> {
  const changes: number[] = [];
  for (let i = 0; i < statements.length; i += BATCH_LIMIT) {
    changes.push(...(await runBatch(db, statements.slice(i, i + BATCH_LIMIT))));
  }
  return changes;
}

export function nid(): string {
  return crypto.randomUUID();
}

export function nowIso(): string {
  return new Date().toISOString();
}
