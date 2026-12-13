-- Referential integrity, one link per transfer line, and the missing indexes.
--
-- D1 always enforces foreign keys (as PRAGMA foreign_keys = ON). That shapes this file:
--
-- 1. Leaf tables (nothing points at them) are rebuilt with real REFERENCES clauses:
--    transfers, monthly_assignments, opening_balances, bill_occurrences, staged_bank.
--    Dropping a leaf table is safe because no other row depends on it.
-- 2. Parent tables (accounts, category_groups, categories, transactions, bills) are NOT rebuilt.
--    Dropping one under enforced foreign keys would delete or reject the rows that point at it.
--    Their own references (transactions.account_id, transactions.category_id, categories.group_id,
--    bills.account_id, bills.category_id) are enforced with triggers instead. A trigger checks
--    each new or changed row and never rejects rows that are already stored.
--
-- Existing rows that would break a new rule are not allowed to stop the upgrade, and are not
-- dropped silently. Each one is copied into audit_log (actor 'migration') before it is removed:
--   * a second transfers row for a line that is already linked (the oldest link is kept);
--   * a transfers row whose line no longer exists;
--   * a monthly_assignments or opening_balances row for a category that does not exist;
--   * a bill_occurrences row for a bill that does not exist.
-- A bill_occurrences.transaction_id that points at a missing transaction is set to NULL (the
-- occurrence keeps its status). staged_bank rows for a missing account are dropped without a log:
-- staged rows are refilled by every pull.
-- None of these can be created through the app, so on a normal database nothing is removed.
-- See what was removed with: SELECT * FROM audit_log WHERE actor = 'migration';

-- ---------------------------------------------------------------------------
-- transfers: one link per line, and both lines must exist.

INSERT INTO audit_log (id, at, actor, action, entity, entity_id, before_json, after_json)
  SELECT lower(hex(randomblob(16))), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'migration', 'drop_orphan', 'transfer', t.id,
         json_object('id', t.id, 'outflow_id', t.outflow_id, 'inflow_id', t.inflow_id, 'created_at', t.created_at), NULL
  FROM transfers t
  WHERE NOT EXISTS (SELECT 1 FROM transactions x WHERE x.id = t.outflow_id)
     OR NOT EXISTS (SELECT 1 FROM transactions x WHERE x.id = t.inflow_id);
DELETE FROM transfers
  WHERE NOT EXISTS (SELECT 1 FROM transactions x WHERE x.id = transfers.outflow_id)
     OR NOT EXISTS (SELECT 1 FROM transactions x WHERE x.id = transfers.inflow_id);

-- Keep the oldest link for each outflow line, then for each inflow line.
INSERT INTO audit_log (id, at, actor, action, entity, entity_id, before_json, after_json)
  SELECT lower(hex(randomblob(16))), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'migration', 'drop_duplicate', 'transfer', t.id,
         json_object('id', t.id, 'outflow_id', t.outflow_id, 'inflow_id', t.inflow_id, 'created_at', t.created_at), NULL
  FROM transfers t
  WHERE EXISTS (
    SELECT 1 FROM transfers k WHERE k.outflow_id = t.outflow_id
      AND (k.created_at < t.created_at OR (k.created_at = t.created_at AND k.id < t.id))
  );
DELETE FROM transfers
  WHERE EXISTS (
    SELECT 1 FROM transfers k WHERE k.outflow_id = transfers.outflow_id
      AND (k.created_at < transfers.created_at OR (k.created_at = transfers.created_at AND k.id < transfers.id))
  );
INSERT INTO audit_log (id, at, actor, action, entity, entity_id, before_json, after_json)
  SELECT lower(hex(randomblob(16))), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'migration', 'drop_duplicate', 'transfer', t.id,
         json_object('id', t.id, 'outflow_id', t.outflow_id, 'inflow_id', t.inflow_id, 'created_at', t.created_at), NULL
  FROM transfers t
  WHERE EXISTS (
    SELECT 1 FROM transfers k WHERE k.inflow_id = t.inflow_id
      AND (k.created_at < t.created_at OR (k.created_at = t.created_at AND k.id < t.id))
  );
DELETE FROM transfers
  WHERE EXISTS (
    SELECT 1 FROM transfers k WHERE k.inflow_id = transfers.inflow_id
      AND (k.created_at < transfers.created_at OR (k.created_at = transfers.created_at AND k.id < transfers.id))
  );

CREATE TABLE transfers_new (
  id TEXT PRIMARY KEY,
  outflow_id TEXT NOT NULL REFERENCES transactions (id) ON DELETE CASCADE,
  inflow_id TEXT NOT NULL REFERENCES transactions (id) ON DELETE CASCADE,
  created_at TEXT NOT NULL
);
INSERT INTO transfers_new (id, outflow_id, inflow_id, created_at)
  SELECT id, outflow_id, inflow_id, created_at FROM transfers;
DROP TABLE transfers;
ALTER TABLE transfers_new RENAME TO transfers;
CREATE UNIQUE INDEX idx_transfers_outflow ON transfers (outflow_id);
CREATE UNIQUE INDEX idx_transfers_inflow ON transfers (inflow_id);

-- ---------------------------------------------------------------------------
-- monthly_assignments and opening_balances belong to a category.

INSERT INTO audit_log (id, at, actor, action, entity, entity_id, before_json, after_json)
  SELECT lower(hex(randomblob(16))), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'migration', 'drop_orphan', 'monthly_assignment', m.category_id,
         json_object('category_id', m.category_id, 'month', m.month, 'assigned_cents', m.assigned_cents), NULL
  FROM monthly_assignments m WHERE NOT EXISTS (SELECT 1 FROM categories c WHERE c.id = m.category_id);

CREATE TABLE monthly_assignments_new (
  category_id TEXT NOT NULL REFERENCES categories (id),
  month TEXT NOT NULL,
  assigned_cents INTEGER NOT NULL CHECK (typeof(assigned_cents) = 'integer'),
  PRIMARY KEY (category_id, month)
);
INSERT INTO monthly_assignments_new (category_id, month, assigned_cents)
  SELECT category_id, month, assigned_cents FROM monthly_assignments m
  WHERE EXISTS (SELECT 1 FROM categories c WHERE c.id = m.category_id);
DROP TABLE monthly_assignments;
ALTER TABLE monthly_assignments_new RENAME TO monthly_assignments;

INSERT INTO audit_log (id, at, actor, action, entity, entity_id, before_json, after_json)
  SELECT lower(hex(randomblob(16))), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'migration', 'drop_orphan', 'opening_balance', o.category_id,
         json_object('category_id', o.category_id, 'available_cents', o.available_cents, 'imported_assigned_cents', o.imported_assigned_cents), NULL
  FROM opening_balances o WHERE NOT EXISTS (SELECT 1 FROM categories c WHERE c.id = o.category_id);

CREATE TABLE opening_balances_new (
  category_id TEXT PRIMARY KEY REFERENCES categories (id),
  available_cents INTEGER NOT NULL CHECK (typeof(available_cents) = 'integer'),
  imported_assigned_cents INTEGER NOT NULL DEFAULT 0 CHECK (typeof(imported_assigned_cents) = 'integer')
);
INSERT INTO opening_balances_new (category_id, available_cents, imported_assigned_cents)
  SELECT category_id, available_cents, imported_assigned_cents FROM opening_balances o
  WHERE EXISTS (SELECT 1 FROM categories c WHERE c.id = o.category_id);
DROP TABLE opening_balances;
ALTER TABLE opening_balances_new RENAME TO opening_balances;

-- ---------------------------------------------------------------------------
-- bill_occurrences belong to a bill, and may point at the transaction that paid them.

INSERT INTO audit_log (id, at, actor, action, entity, entity_id, before_json, after_json)
  SELECT lower(hex(randomblob(16))), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'migration', 'drop_orphan', 'bill_occurrence', o.id,
         json_object('id', o.id, 'bill_id', o.bill_id, 'occurs_on', o.occurs_on, 'amount_cents', o.amount_cents, 'status', o.status), NULL
  FROM bill_occurrences o WHERE NOT EXISTS (SELECT 1 FROM bills b WHERE b.id = o.bill_id);

CREATE TABLE bill_occurrences_new (
  id TEXT PRIMARY KEY,
  bill_id TEXT NOT NULL REFERENCES bills (id) ON DELETE CASCADE,
  occurs_on TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (typeof(amount_cents) = 'integer'),
  status TEXT NOT NULL CHECK (status IN ('expected', 'paid', 'skipped', 'late')),
  transaction_id TEXT REFERENCES transactions (id) ON DELETE SET NULL,
  UNIQUE (bill_id, occurs_on)
);
INSERT INTO bill_occurrences_new (id, bill_id, occurs_on, amount_cents, status, transaction_id)
  SELECT o.id, o.bill_id, o.occurs_on, o.amount_cents, o.status,
         CASE WHEN EXISTS (SELECT 1 FROM transactions x WHERE x.id = o.transaction_id) THEN o.transaction_id ELSE NULL END
  FROM bill_occurrences o
  WHERE EXISTS (SELECT 1 FROM bills b WHERE b.id = o.bill_id);
DROP TABLE bill_occurrences;
ALTER TABLE bill_occurrences_new RENAME TO bill_occurrences;
CREATE INDEX idx_occurrences_date ON bill_occurrences (occurs_on);
CREATE INDEX idx_occurrences_tx ON bill_occurrences (transaction_id) WHERE transaction_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- staged_bank rows belong to an account. They are refilled by every pull.

CREATE TABLE staged_bank_new (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts (id),
  simplefin_id TEXT NOT NULL,
  posted_on TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (typeof(amount_cents) = 'integer'),
  payee TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  UNIQUE (account_id, simplefin_id)
);
INSERT INTO staged_bank_new (id, account_id, simplefin_id, posted_on, amount_cents, payee, first_seen_at)
  SELECT id, account_id, simplefin_id, posted_on, amount_cents, payee, first_seen_at FROM staged_bank s
  WHERE EXISTS (SELECT 1 FROM accounts a WHERE a.id = s.account_id);
DROP TABLE staged_bank;
ALTER TABLE staged_bank_new RENAME TO staged_bank;

-- ---------------------------------------------------------------------------
-- Parent tables keep their shape. Triggers check the references of new and changed rows.

CREATE TRIGGER fk_transactions_insert BEFORE INSERT ON transactions
WHEN NOT EXISTS (SELECT 1 FROM accounts WHERE id = NEW.account_id)
  OR (NEW.category_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM categories WHERE id = NEW.category_id))
BEGIN
  SELECT RAISE(ABORT, 'FOREIGN KEY constraint failed: transactions');
END;

CREATE TRIGGER fk_transactions_update BEFORE UPDATE OF account_id, category_id ON transactions
WHEN NOT EXISTS (SELECT 1 FROM accounts WHERE id = NEW.account_id)
  OR (NEW.category_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM categories WHERE id = NEW.category_id))
BEGIN
  SELECT RAISE(ABORT, 'FOREIGN KEY constraint failed: transactions');
END;

CREATE TRIGGER fk_categories_insert BEFORE INSERT ON categories
WHEN NOT EXISTS (SELECT 1 FROM category_groups WHERE id = NEW.group_id)
BEGIN
  SELECT RAISE(ABORT, 'FOREIGN KEY constraint failed: categories');
END;

CREATE TRIGGER fk_categories_update BEFORE UPDATE OF group_id ON categories
WHEN NOT EXISTS (SELECT 1 FROM category_groups WHERE id = NEW.group_id)
BEGIN
  SELECT RAISE(ABORT, 'FOREIGN KEY constraint failed: categories');
END;

CREATE TRIGGER fk_bills_insert BEFORE INSERT ON bills
WHEN (NEW.account_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM accounts WHERE id = NEW.account_id))
  OR (NEW.category_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM categories WHERE id = NEW.category_id))
BEGIN
  SELECT RAISE(ABORT, 'FOREIGN KEY constraint failed: bills');
END;

CREATE TRIGGER fk_bills_update BEFORE UPDATE OF account_id, category_id ON bills
WHEN (NEW.account_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM accounts WHERE id = NEW.account_id))
  OR (NEW.category_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM categories WHERE id = NEW.category_id))
BEGIN
  SELECT RAISE(ABORT, 'FOREIGN KEY constraint failed: bills');
END;

-- A parent row that something still points at cannot be deleted. (The app deletes none of these.)
CREATE TRIGGER fk_accounts_delete BEFORE DELETE ON accounts
WHEN EXISTS (SELECT 1 FROM transactions WHERE account_id = OLD.id) OR EXISTS (SELECT 1 FROM bills WHERE account_id = OLD.id)
BEGIN
  SELECT RAISE(ABORT, 'FOREIGN KEY constraint failed: accounts');
END;

CREATE TRIGGER fk_categories_delete BEFORE DELETE ON categories
WHEN EXISTS (SELECT 1 FROM transactions WHERE category_id = OLD.id) OR EXISTS (SELECT 1 FROM bills WHERE category_id = OLD.id)
BEGIN
  SELECT RAISE(ABORT, 'FOREIGN KEY constraint failed: categories');
END;

CREATE TRIGGER fk_category_groups_delete BEFORE DELETE ON category_groups
WHEN EXISTS (SELECT 1 FROM categories WHERE group_id = OLD.id)
BEGIN
  SELECT RAISE(ABORT, 'FOREIGN KEY constraint failed: category_groups');
END;

-- ---------------------------------------------------------------------------
-- Indexes for the lists Penny reads often.

CREATE INDEX idx_alerts_open ON alerts (resolved_at, created_at);
CREATE INDEX idx_audit_at ON audit_log (at);
