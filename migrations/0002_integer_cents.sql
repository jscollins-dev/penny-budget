-- Money columns must hold whole cents. SQLite's INTEGER affinity stores 12.5 as a REAL,
-- so each table with a money column is rebuilt with a CHECK on typeof().
-- SQLite cannot add a CHECK to an existing table, hence the copy, drop and rename.
-- If this migration fails with "CHECK constraint failed", a row already holds a fractional
-- amount. Find it with: SELECT * FROM <table> WHERE typeof(<column>) != 'integer';
-- Columns, defaults and indexes are the same as 0001_init.sql.

CREATE TABLE accounts_new (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  label TEXT NOT NULL,
  owner_name TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL CHECK (kind IN ('on_budget', 'tracking')),
  source TEXT NOT NULL CHECK (source IN ('simplefin', 'manual')),
  simplefin_id TEXT,
  balance_cents INTEGER NOT NULL DEFAULT 0 CHECK (typeof(balance_cents) = 'integer'),
  available_cents INTEGER CHECK (available_cents IS NULL OR typeof(available_cents) = 'integer'),
  balance_at TEXT,
  last_sync_at TEXT,
  hidden INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
INSERT INTO accounts_new (id, name, label, owner_name, kind, source, simplefin_id, balance_cents, available_cents, balance_at, last_sync_at, hidden, created_at)
  SELECT id, name, label, owner_name, kind, source, simplefin_id, balance_cents, available_cents, balance_at, last_sync_at, hidden, created_at FROM accounts;
DROP TABLE accounts;
ALTER TABLE accounts_new RENAME TO accounts;
CREATE UNIQUE INDEX idx_accounts_simplefin ON accounts (simplefin_id) WHERE simplefin_id IS NOT NULL;

CREATE TABLE opening_balances_new (
  category_id TEXT PRIMARY KEY,
  available_cents INTEGER NOT NULL CHECK (typeof(available_cents) = 'integer'),
  imported_assigned_cents INTEGER NOT NULL DEFAULT 0 CHECK (typeof(imported_assigned_cents) = 'integer')
);
INSERT INTO opening_balances_new (category_id, available_cents, imported_assigned_cents)
  SELECT category_id, available_cents, imported_assigned_cents FROM opening_balances;
DROP TABLE opening_balances;
ALTER TABLE opening_balances_new RENAME TO opening_balances;

CREATE TABLE transactions_new (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  posted_on TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (typeof(amount_cents) = 'integer'),
  payee TEXT NOT NULL DEFAULT '',
  memo TEXT NOT NULL DEFAULT '',
  category_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'posted', 'dropped', 'merged')),
  source TEXT NOT NULL CHECK (source IN ('bank', 'manual', 'opening', 'adjustment')),
  simplefin_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
INSERT INTO transactions_new (id, account_id, posted_on, amount_cents, payee, memo, category_id, status, source, simplefin_id, created_at, updated_at)
  SELECT id, account_id, posted_on, amount_cents, payee, memo, category_id, status, source, simplefin_id, created_at, updated_at FROM transactions;
DROP TABLE transactions;
ALTER TABLE transactions_new RENAME TO transactions;
CREATE UNIQUE INDEX idx_tx_simplefin ON transactions (account_id, simplefin_id) WHERE simplefin_id IS NOT NULL;
CREATE INDEX idx_tx_account_date ON transactions (account_id, posted_on);
CREATE INDEX idx_tx_category ON transactions (category_id, posted_on);

CREATE TABLE monthly_assignments_new (
  category_id TEXT NOT NULL,
  month TEXT NOT NULL,
  assigned_cents INTEGER NOT NULL CHECK (typeof(assigned_cents) = 'integer'),
  PRIMARY KEY (category_id, month)
);
INSERT INTO monthly_assignments_new (category_id, month, assigned_cents)
  SELECT category_id, month, assigned_cents FROM monthly_assignments;
DROP TABLE monthly_assignments;
ALTER TABLE monthly_assignments_new RENAME TO monthly_assignments;

CREATE TABLE bills_new (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (typeof(amount_cents) = 'integer'),
  amount_rule TEXT NOT NULL CHECK (amount_rule IN ('fixed', 'highest_of_last_3')),
  schedule_kind TEXT NOT NULL CHECK (schedule_kind IN ('monthly', 'weekly', 'yearly', 'once')),
  schedule_day INTEGER,
  schedule_month INTEGER,
  schedule_date TEXT,
  direction TEXT NOT NULL CHECK (direction IN ('outflow', 'income')),
  account_id TEXT,
  autopay INTEGER NOT NULL DEFAULT 1,
  payee_pattern TEXT NOT NULL DEFAULT '',
  category_id TEXT,
  date_certainty TEXT NOT NULL CHECK (date_certainty IN ('confirmed', 'about')),
  flex_days INTEGER NOT NULL DEFAULT 2,
  last_seen_amount_cents INTEGER CHECK (last_seen_amount_cents IS NULL OR typeof(last_seen_amount_cents) = 'integer'),
  last_seen_day INTEGER,
  last_verified_on TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);
INSERT INTO bills_new (id, name, amount_cents, amount_rule, schedule_kind, schedule_day, schedule_month, schedule_date, direction, account_id, autopay,
                       payee_pattern, category_id, date_certainty, flex_days, last_seen_amount_cents, last_seen_day, last_verified_on, active, created_at)
  SELECT id, name, amount_cents, amount_rule, schedule_kind, schedule_day, schedule_month, schedule_date, direction, account_id, autopay,
         payee_pattern, category_id, date_certainty, flex_days, last_seen_amount_cents, last_seen_day, last_verified_on, active, created_at FROM bills;
DROP TABLE bills;
ALTER TABLE bills_new RENAME TO bills;

CREATE TABLE bill_occurrences_new (
  id TEXT PRIMARY KEY,
  bill_id TEXT NOT NULL,
  occurs_on TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (typeof(amount_cents) = 'integer'),
  status TEXT NOT NULL CHECK (status IN ('expected', 'paid', 'skipped', 'late')),
  transaction_id TEXT,
  UNIQUE (bill_id, occurs_on)
);
INSERT INTO bill_occurrences_new (id, bill_id, occurs_on, amount_cents, status, transaction_id)
  SELECT id, bill_id, occurs_on, amount_cents, status, transaction_id FROM bill_occurrences;
DROP TABLE bill_occurrences;
ALTER TABLE bill_occurrences_new RENAME TO bill_occurrences;

CREATE TABLE staged_bank_new (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  simplefin_id TEXT NOT NULL,
  posted_on TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (typeof(amount_cents) = 'integer'),
  payee TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  UNIQUE (account_id, simplefin_id)
);
INSERT INTO staged_bank_new (id, account_id, simplefin_id, posted_on, amount_cents, payee, first_seen_at)
  SELECT id, account_id, simplefin_id, posted_on, amount_cents, payee, first_seen_at FROM staged_bank;
DROP TABLE staged_bank;
ALTER TABLE staged_bank_new RENAME TO staged_bank;

CREATE TABLE alerts_new (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  dedup_key TEXT NOT NULL,
  amount_cents INTEGER NOT NULL DEFAULT 0 CHECK (typeof(amount_cents) = 'integer'),
  account_id TEXT,
  body TEXT NOT NULL,
  push_body TEXT NOT NULL,
  created_at TEXT NOT NULL,
  email_status TEXT,
  push_status TEXT,
  resolved_at TEXT
);
INSERT INTO alerts_new (id, kind, dedup_key, amount_cents, account_id, body, push_body, created_at, email_status, push_status, resolved_at)
  SELECT id, kind, dedup_key, amount_cents, account_id, body, push_body, created_at, email_status, push_status, resolved_at FROM alerts;
DROP TABLE alerts;
ALTER TABLE alerts_new RENAME TO alerts;
CREATE UNIQUE INDEX idx_alerts_dedup ON alerts (dedup_key, amount_cents);
