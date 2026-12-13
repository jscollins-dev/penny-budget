export interface TestD1 extends D1Database {
  statements: string[];
  batches: number;
  rows<T = Record<string, unknown>>(sql: string, ...binds: unknown[]): T[];
  run(sql: string, ...binds: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  failInsertsInto(table: string): void;
  clearFailure(table: string): void;
}

export function createTestDb(): TestD1;
