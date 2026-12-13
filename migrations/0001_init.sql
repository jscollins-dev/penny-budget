CREATE TABLE accounts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  label TEXT NOT NULL,
  owner_name TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL CHECK (kind IN ('on_budget', 'tracking')),
  source TEXT NOT NULL CHECK (source IN ('simplefin', 'manual')),
  simplefin_id TEXT,
  balance_cents INTEGER NOT NULL DEFAULT 0,
  available_cents INTEGER,
  balance_at TEXT,
  last_sync_at TEXT,
  hidden INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE UNIQUE INDEX idx_accounts_simplefin ON accounts (simplefin_id) WHERE simplefin_id IS NOT NULL;

CREATE TABLE category_groups (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  sort_order INTEGER NOT NULL,
  hidden INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE categories (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL,
  name TEXT NOT NULL,
  sort_order INTEGER NOT NULL,
  hidden INTEGER NOT NULL DEFAULT 0,
  target_note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE opening_balances (
  category_id TEXT PRIMARY KEY,
  available_cents INTEGER NOT NULL,
  imported_assigned_cents INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE app_meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  cutover_on TEXT,
  cutover_month TEXT
);

INSERT INTO app_meta (id, cutover_on, cutover_month) VALUES (1, NULL, NULL);

CREATE TABLE transactions (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  posted_on TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  payee TEXT NOT NULL DEFAULT '',
  memo TEXT NOT NULL DEFAULT '',
  category_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'posted', 'dropped', 'merged')),
  source TEXT NOT NULL CHECK (source IN ('bank', 'manual', 'opening', 'adjustment')),
  simplefin_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX idx_tx_simplefin ON transactions (account_id, simplefin_id) WHERE simplefin_id IS NOT NULL;
CREATE INDEX idx_tx_account_date ON transactions (account_id, posted_on);
CREATE INDEX idx_tx_category ON transactions (category_id, posted_on);

CREATE TABLE transfers (
  id TEXT PRIMARY KEY,
  outflow_id TEXT NOT NULL,
  inflow_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE monthly_assignments (
  category_id TEXT NOT NULL,
  month TEXT NOT NULL,
  assigned_cents INTEGER NOT NULL,
  PRIMARY KEY (category_id, month)
);

CREATE TABLE bills (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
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
  last_seen_amount_cents INTEGER,
  last_seen_day INTEGER,
  last_verified_on TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

CREATE TABLE bill_occurrences (
  id TEXT PRIMARY KEY,
  bill_id TEXT NOT NULL,
  occurs_on TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('expected', 'paid', 'skipped', 'late')),
  transaction_id TEXT,
  UNIQUE (bill_id, occurs_on)
);

CREATE TABLE staged_bank (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  simplefin_id TEXT NOT NULL,
  posted_on TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  payee TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  UNIQUE (account_id, simplefin_id)
);

CREATE TABLE match_decisions (
  manual_id TEXT NOT NULL,
  simplefin_id TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('keep_both')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (manual_id, simplefin_id)
);

CREATE TABLE review_dismissals (
  target_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (target_id, kind)
);

CREATE TABLE alerts (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  dedup_key TEXT NOT NULL,
  amount_cents INTEGER NOT NULL DEFAULT 0,
  account_id TEXT,
  body TEXT NOT NULL,
  push_body TEXT NOT NULL,
  created_at TEXT NOT NULL,
  email_status TEXT,
  push_status TEXT,
  resolved_at TEXT
);

CREATE UNIQUE INDEX idx_alerts_dedup ON alerts (dedup_key, amount_cents);

CREATE TABLE sync_runs (
  id TEXT PRIMARY KEY,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  ok INTEGER NOT NULL DEFAULT 0,
  error_code TEXT,
  rows_seen INTEGER NOT NULL DEFAULT 0,
  rows_new INTEGER NOT NULL DEFAULT 0,
  simplefin_request INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX idx_sync_started ON sync_runs (started_at);

CREATE TABLE audit_log (
  id TEXT PRIMARY KEY,
  at TEXT NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  entity TEXT NOT NULL,
  entity_id TEXT,
  before_json TEXT,
  after_json TEXT
);

CREATE TABLE push_subscriptions (
  id TEXT PRIMARY KEY,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  device_label TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE api_tokens (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL CHECK (role IN ('read', 'write')),
  created_at TEXT NOT NULL,
  last_used_at TEXT
);

CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

INSERT INTO settings (key, value) VALUES
  ('cushion_cents', '2500'),
  ('match_window_days', '3'),
  ('pending_link_days', '5'),
  ('stale_manual_days', '10'),
  ('sync_enabled', 'true'),
  ('timezone', 'America/Chicago'),
  ('flex_days', '2'),
  ('alert_hour', '16'),
  ('reminder_hour', '8'),
  ('quiet_hour', '2'),
  ('heads_up_days', '3'),
  ('forecast_days', '45'),
  ('display_days', '14');
