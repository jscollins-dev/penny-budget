export interface TestD1 extends D1Database {
  statements: string[];
  batches: number;
  /** D1 queries so far: each statement run on its own, plus one per batch. */
  queries: number;
  batchSizes: number[];
  /** When set, the batch with this number (counted from 1 since the last reset) throws. */
  failBatchAt?: number;
  resetCounts(): void;
  rows<T = Record<string, unknown>>(sql: string, ...binds: unknown[]): T[];
  run(sql: string, ...binds: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  applyMigration(file: string): void;
  failInsertsInto(table: string): void;
  clearFailure(table: string): void;
}

export function migrationFiles(): string[];
export function createTestDb(through?: string | null): TestD1;
