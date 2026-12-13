-- Fake demo data for screenshots and local clicking. Not a real budget.
INSERT INTO category_groups (id, name, sort_order, hidden) VALUES
  ('g-bills', 'Bills', 1, 0),
  ('g-day', 'Everyday', 2, 0),
  ('g-save', 'Savings', 3, 0);

INSERT INTO categories (id, group_id, name, sort_order, hidden, target_note, created_at) VALUES
  ('c-rent', 'g-bills', 'Rent', 1, 0, '', '2026-12-01T00:00:00Z'),
  ('c-power', 'g-bills', 'Electric', 2, 0, '', '2026-12-01T00:00:00Z'),
  ('c-phone', 'g-bills', 'Phone', 3, 0, '', '2026-12-01T00:00:00Z'),
  ('c-water', 'g-bills', 'Water', 4, 0, '', '2026-12-01T00:00:00Z'),
  ('c-food', 'g-day', 'Groceries', 1, 0, '', '2026-12-01T00:00:00Z'),
  ('c-go', 'g-day', 'Transport', 2, 0, '', '2026-12-01T00:00:00Z'),
  ('c-fun', 'g-day', 'Fun', 3, 0, '', '2026-12-01T00:00:00Z'),
  ('c-house', 'g-day', 'Household', 4, 0, '', '2026-12-01T00:00:00Z'),
  ('c-med', 'g-day', 'Medical', 5, 0, '', '2026-12-01T00:00:00Z'),
  ('c-buf', 'g-save', 'Buffer', 1, 0, 'A month of ordinary bills', '2026-12-01T00:00:00Z');

INSERT INTO monthly_assignments (category_id, month, assigned_cents) VALUES
  ('c-rent', '2026-12', 120000),
  ('c-power', '2026-12', 9500),
  ('c-phone', '2026-12', 4500),
  ('c-water', '2026-12', 41000),
  ('c-food', '2026-12', 40000),
  ('c-go', '2026-12', 15000),
  ('c-fun', '2026-12', 8000),
  ('c-house', '2026-12', 20000),
  ('c-med', '2026-12', 10000),
  ('c-buf', '2026-12', 9000);

INSERT INTO accounts (id, name, label, owner_name, kind, source, simplefin_id, balance_cents, available_cents, balance_at, last_sync_at, hidden, created_at) VALUES
  ('a-every', 'Everyday Checking', 'Everyday Checking', 'Household', 'on_budget', 'simplefin', 'demo-every', 208150, 208150, '2026-12-13T21:17:00Z', '2026-12-13T21:17:00Z', 0, '2026-12-01T00:00:00Z'),
  ('a-house', 'Household Checking', 'Household Checking', 'Household', 'on_budget', 'simplefin', 'demo-house', 42000, 42000, '2026-12-13T21:17:00Z', '2026-12-13T21:17:00Z', 0, '2026-12-01T00:00:00Z'),
  ('a-cash', 'Cash', 'Cash', 'Household', 'on_budget', 'manual', NULL, 6000, NULL, NULL, NULL, 0, '2026-12-01T00:00:00Z');

INSERT INTO transactions (id, account_id, posted_on, amount_cents, payee, memo, category_id, status, source, simplefin_id, created_at, updated_at) VALUES
  ('t-open-cash', 'a-cash', '2026-12-01', 6000, 'Opening balance', '', NULL, 'posted', 'opening', NULL, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z'),
  ('t-g1', 'a-every', '2026-12-02', -15200, 'Market', '', 'c-food', 'posted', 'bank', 'demo-g1', '2026-12-02T00:00:00Z', '2026-12-02T00:00:00Z'),
  ('t-g2', 'a-every', '2026-12-05', -16800, 'Market', '', 'c-food', 'posted', 'bank', 'demo-g2', '2026-12-05T00:00:00Z', '2026-12-05T00:00:00Z'),
  ('t-g3', 'a-every', '2026-12-11', -9850, 'Corner store', '', 'c-food', 'posted', 'bank', 'demo-g3', '2026-12-11T00:00:00Z', '2026-12-11T00:00:00Z'),
  ('t-cafe', 'a-every', '2026-12-12', -4200, 'Cafe', 'Entered by hand', NULL, 'pending', 'manual', NULL, '2026-12-12T00:00:00Z', '2026-12-12T00:00:00Z');

INSERT INTO bills (id, name, amount_cents, amount_rule, schedule_kind, schedule_day, schedule_month, schedule_date, direction, account_id, autopay, payee_pattern, category_id, date_certainty, flex_days, active, created_at) VALUES
  ('b-power', 'Electric', 9500, 'fixed', 'monthly', 14, NULL, NULL, 'outflow', 'a-every', 1, 'city power', 'c-power', 'confirmed', 2, 1, '2026-12-01T00:00:00Z'),
  ('b-phone', 'Phone', 4500, 'fixed', 'monthly', 16, NULL, NULL, 'outflow', 'a-every', 1, 'phone co', 'c-phone', 'about', 2, 1, '2026-12-01T00:00:00Z'),
  ('b-water', 'Water', 41000, 'fixed', 'monthly', 15, NULL, NULL, 'outflow', 'a-house', 1, 'water dept', 'c-water', 'confirmed', 2, 1, '2026-12-01T00:00:00Z'),
  ('b-pay', 'Paycheck', 150000, 'fixed', 'monthly', 20, NULL, NULL, 'income', 'a-house', 0, 'payroll', NULL, 'confirmed', 2, 1, '2026-12-01T00:00:00Z');

INSERT INTO sync_runs (id, started_at, finished_at, ok, error_code, rows_seen, rows_new, simplefin_request) VALUES
  ('sync-demo', '2026-12-13T21:17:00Z', '2026-12-13T21:17:02Z', 1, NULL, 12, 3, 1);
