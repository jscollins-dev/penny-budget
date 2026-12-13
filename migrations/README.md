# Migrations

Apply these only with `npm run db:migrate` (or `db:migrate:local`). Wrangler records which files have run. Never edit a migration that has been released; add a new, higher-numbered file instead.

## Never rebuild `transactions` or `bills` (or any table other rows point at)

SQLite's usual way to change a table is to create a copy, copy the rows, `DROP TABLE` the old one, and rename the copy. **Do not do this for a parent table.** D1 always enforces foreign keys (as `PRAGMA foreign_keys = ON`). Under enforced foreign keys, `DROP TABLE` first runs an implicit `DELETE FROM` on the table:

- `DROP TABLE transactions` would cascade into `transfers` (`ON DELETE CASCADE`) and delete every transfer link, and would set every `bill_occurrences.transaction_id` to NULL (`ON DELETE SET NULL`), so paid bills turn unpaid. Or it fails part way, depending on the child tables.
- `DROP TABLE bills` would delete every bill occurrence, paid history included.
- `PRAGMA defer_foreign_keys = ON` only moves the check to commit; the cascades still fire.

Parent tables today: `accounts`, `category_groups`, `categories`, `transactions`, `bills`. Change them only with `ALTER TABLE ... ADD COLUMN`, `RENAME COLUMN`, new indexes, or triggers (see `0006_integrity.sql`, which enforces their references with triggers for this reason).

Leaf tables, which nothing references, can be rebuilt: `transfers`, `monthly_assignments`, `opening_balances`, `bill_occurrences`, `staged_bank`, and the log tables. Before rebuilding one, check that it is still a leaf: `grep -n REFERENCES migrations/*.sql`.

## Rows a migration removes

A migration that has to drop rows to apply a new rule copies each one into `audit_log` first, with actor `migration`, and a `before_json` copy of the row. Penny shows each of them once in Review until it is dismissed. See them with:

```sql
SELECT * FROM audit_log WHERE actor = 'migration';
```
