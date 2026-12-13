// A small in-memory stand-in for a D1 binding, built on Node's node:sqlite.
// It applies the real files in migrations/ so tests run against the real schema.
// batch() runs inside one transaction and rolls back on any error, as D1 does.
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "migrations");

function toParam(value) {
  if (value === undefined) throw new Error("D1_TYPE_ERROR: undefined is not a supported bind value");
  if (typeof value === "boolean") return value ? 1 : 0;
  return value;
}

class Statement {
  constructor(owner, sql, binds = []) {
    this.owner = owner;
    this.sql = sql;
    this.binds = binds;
  }

  bind(...values) {
    return new Statement(this.owner, this.sql, values.map(toParam));
  }

  execute() {
    this.owner.statements.push(this.sql);
    const prepared = this.owner.sqlite.prepare(this.sql);
    if (prepared.columns().length > 0) {
      const rows = prepared.all(...this.binds).map((row) => ({ ...row }));
      return { success: true, results: rows, meta: { changes: 0 } };
    }
    const info = prepared.run(...this.binds);
    return { success: true, results: [], meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) } };
  }

  async all() {
    return this.execute();
  }

  async run() {
    return this.execute();
  }

  async first(column) {
    const row = this.execute().results[0] ?? null;
    if (row && column) return row[column] ?? null;
    return row;
  }

  async raw() {
    return this.execute().results.map((row) => Object.values(row));
  }
}

export class TestD1 {
  /** Applies every migration in order, or only those up to and including `through`. */
  constructor(through = null) {
    this.sqlite = new DatabaseSync(":memory:");
    this.statements = [];
    this.batches = 0;
    for (const file of migrationFiles()) {
      if (through && file > through) break;
      this.applyMigration(file);
    }
  }

  applyMigration(file) {
    this.sqlite.exec(readFileSync(join(migrationsDir, file), "utf8"));
  }

  prepare(sql) {
    return new Statement(this, sql);
  }

  async batch(statements) {
    this.batches += 1;
    this.sqlite.exec("BEGIN");
    try {
      const results = statements.map((statement) => statement.execute());
      this.sqlite.exec("COMMIT");
      return results;
    } catch (error) {
      this.sqlite.exec("ROLLBACK");
      throw error;
    }
  }

  async exec(sql) {
    this.sqlite.exec(sql);
    return { count: 1, duration: 0 };
  }

  /** Synchronous helpers for test setup and assertions. */
  rows(sql, ...binds) {
    return this.sqlite.prepare(sql).all(...binds.map(toParam)).map((row) => ({ ...row }));
  }

  run(sql, ...binds) {
    return this.sqlite.prepare(sql).run(...binds.map(toParam));
  }

  /** Makes every insert into `table` fail, to prove a multi-step write leaves nothing behind. */
  failInsertsInto(table) {
    this.sqlite.exec(`CREATE TRIGGER fail_${table} BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'injected failure'); END`);
  }

  clearFailure(table) {
    this.sqlite.exec(`DROP TRIGGER IF EXISTS fail_${table}`);
  }
}

export function migrationFiles() {
  return readdirSync(migrationsDir).filter((name) => name.endsWith(".sql")).sort();
}

export function createTestDb(through = null) {
  return new TestD1(through);
}
