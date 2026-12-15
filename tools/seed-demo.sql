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

-- Expanded demo data: more groups, categories and transactions. The rows above are unchanged.
INSERT INTO category_groups (id, name, sort_order, hidden) VALUES
  ('g-kids', 'Kids', 4, 0),
  ('g-home', 'Home', 5, 0),
  ('g-life', 'Lifestyle', 6, 0),
  ('g-giving', 'Giving', 7, 0);
INSERT INTO categories (id, group_id, name, sort_order, hidden, target_note, created_at) VALUES
  ('c-net', 'g-bills', 'Internet', 5, 0, '', '2026-12-01T00:00:00Z'),
  ('c-ins', 'g-bills', 'Insurance', 6, 0, '', '2026-12-01T00:00:00Z'),
  ('c-sub', 'g-bills', 'Subscriptions', 7, 0, '', '2026-12-01T00:00:00Z'),
  ('c-dining', 'g-day', 'Dining out', 6, 0, '', '2026-12-01T00:00:00Z'),
  ('c-pets', 'g-day', 'Pets', 7, 0, '', '2026-12-01T00:00:00Z'),
  ('c-gas', 'g-day', 'Fuel', 8, 0, '', '2026-12-01T00:00:00Z'),
  ('c-emerg', 'g-save', 'Emergency fund', 2, 0, '', '2026-12-01T00:00:00Z'),
  ('c-trip', 'g-save', 'Vacation', 3, 0, '', '2026-12-01T00:00:00Z'),
  ('c-car', 'g-save', 'Car replacement', 4, 0, '', '2026-12-01T00:00:00Z'),
  ('c-school', 'g-kids', 'School', 1, 0, '', '2026-12-01T00:00:00Z'),
  ('c-sport', 'g-kids', 'Activities', 2, 0, '', '2026-12-01T00:00:00Z'),
  ('c-cloth', 'g-kids', 'Kids clothing', 3, 0, '', '2026-12-01T00:00:00Z'),
  ('c-repair', 'g-home', 'Repairs', 1, 0, '', '2026-12-01T00:00:00Z'),
  ('c-garden', 'g-home', 'Garden', 2, 0, '', '2026-12-01T00:00:00Z'),
  ('c-furn', 'g-home', 'Furniture', 3, 0, '', '2026-12-01T00:00:00Z'),
  ('c-tax', 'g-home', 'Property tax', 4, 0, '', '2026-12-01T00:00:00Z'),
  ('c-hair', 'g-life', 'Haircuts', 1, 0, '', '2026-12-01T00:00:00Z'),
  ('c-book', 'g-life', 'Books', 2, 0, '', '2026-12-01T00:00:00Z'),
  ('c-gym', 'g-life', 'Fitness', 3, 0, '', '2026-12-01T00:00:00Z'),
  ('c-gift', 'g-life', 'Gifts', 4, 0, '', '2026-12-01T00:00:00Z'),
  ('c-clo', 'g-life', 'Clothing', 5, 0, '', '2026-12-01T00:00:00Z'),
  ('c-char', 'g-giving', 'Charity', 1, 0, '', '2026-12-01T00:00:00Z'),
  ('c-tithe', 'g-giving', 'Community', 2, 0, '', '2026-12-01T00:00:00Z');
INSERT INTO monthly_assignments (category_id, month, assigned_cents) VALUES
  ('c-net', '2026-12', 7000),
  ('c-ins', '2026-12', 13500),
  ('c-sub', '2026-12', 2500),
  ('c-dining', '2026-12', 9000),
  ('c-pets', '2026-12', 6000),
  ('c-gas', '2026-12', 12000),
  ('c-emerg', '2026-12', 15000),
  ('c-trip', '2026-12', 10000),
  ('c-car', '2026-12', 8000),
  ('c-school', '2026-12', 5000),
  ('c-sport', '2026-12', 4500),
  ('c-cloth', '2026-12', 3000),
  ('c-repair', '2026-12', 7500),
  ('c-garden', '2026-12', 2000),
  ('c-furn', '2026-12', 4000),
  ('c-tax', '2026-12', 9000),
  ('c-hair', '2026-12', 3500),
  ('c-book', '2026-12', 1500),
  ('c-gym', '2026-12', 4500),
  ('c-gift', '2026-12', 5000),
  ('c-clo', '2026-12', 4000),
  ('c-char', '2026-12', 2500),
  ('c-tithe', '2026-12', 3000);
INSERT INTO transactions (id, account_id, posted_on, amount_cents, payee, memo, category_id, status, source, simplefin_id, created_at, updated_at) VALUES
  ('t-x1', 'a-every', '2026-12-03', -7000, 'Fibre Net', '', 'c-net', 'posted', 'bank', 'demo-x1', '2026-12-03T00:00:00Z', '2026-12-03T00:00:00Z'),
  ('t-x2', 'a-every', '2026-12-04', -13500, 'Shield Insurance', '', 'c-ins', 'posted', 'bank', 'demo-x2', '2026-12-04T00:00:00Z', '2026-12-04T00:00:00Z'),
  ('t-x3', 'a-every', '2026-12-06', -1299, 'Streamly', '', 'c-sub', 'posted', 'bank', 'demo-x3', '2026-12-06T00:00:00Z', '2026-12-06T00:00:00Z'),
  ('t-x4', 'a-every', '2026-12-08', -899, 'Streamly', '', 'c-sub', 'posted', 'bank', 'demo-x4', '2026-12-08T00:00:00Z', '2026-12-08T00:00:00Z'),
  ('t-x5', 'a-every', '2026-12-07', -3850, 'Cafe', '', 'c-dining', 'posted', 'bank', 'demo-x5', '2026-12-07T00:00:00Z', '2026-12-07T00:00:00Z'),
  ('t-x6', 'a-every', '2026-12-09', -4200, 'Taco Stand', '', 'c-dining', 'posted', 'bank', 'demo-x6', '2026-12-09T00:00:00Z', '2026-12-09T00:00:00Z'),
  ('t-x7', 'a-every', '2026-12-12', -2975, 'Noodle Bar', '', 'c-dining', 'posted', 'bank', 'demo-x7', '2026-12-12T00:00:00Z', '2026-12-12T00:00:00Z'),
  ('t-x8', 'a-every', '2026-12-13', -3600, 'Taco Stand', '', 'c-dining', 'posted', 'bank', 'demo-x8', '2026-12-13T00:00:00Z', '2026-12-13T00:00:00Z'),
  ('t-x9', 'a-every', '2026-12-05', -4400, 'Pet Supply', '', 'c-pets', 'posted', 'bank', 'demo-x9', '2026-12-05T00:00:00Z', '2026-12-05T00:00:00Z'),
  ('t-x10', 'a-every', '2026-12-03', -5200, 'Gas N Go', '', 'c-gas', 'posted', 'bank', 'demo-x10', '2026-12-03T00:00:00Z', '2026-12-03T00:00:00Z'),
  ('t-x11', 'a-every', '2026-12-09', -4800, 'Gas N Go', '', 'c-gas', 'posted', 'bank', 'demo-x11', '2026-12-09T00:00:00Z', '2026-12-09T00:00:00Z'),
  ('t-x12', 'a-every', '2026-12-13', -5600, 'Gas N Go', '', 'c-gas', 'posted', 'bank', 'demo-x12', '2026-12-13T00:00:00Z', '2026-12-13T00:00:00Z'),
  ('t-x13', 'a-every', '2026-12-02', -4000, 'School Office', '', 'c-school', 'posted', 'bank', 'demo-x13', '2026-12-02T00:00:00Z', '2026-12-02T00:00:00Z'),
  ('t-x14', 'a-every', '2026-12-06', -4500, 'Swim Club', '', 'c-sport', 'posted', 'bank', 'demo-x14', '2026-12-06T00:00:00Z', '2026-12-06T00:00:00Z'),
  ('t-x15', 'a-every', '2026-12-10', -2800, 'Kids Corner', '', 'c-cloth', 'posted', 'bank', 'demo-x15', '2026-12-10T00:00:00Z', '2026-12-10T00:00:00Z'),
  ('t-x16', 'a-house', '2026-12-08', -6400, 'Hardware Hub', '', 'c-repair', 'posted', 'bank', 'demo-x16', '2026-12-08T00:00:00Z', '2026-12-08T00:00:00Z'),
  ('t-x17', 'a-house', '2026-12-09', -1850, 'Plant Nursery', '', 'c-garden', 'posted', 'bank', 'demo-x17', '2026-12-09T00:00:00Z', '2026-12-09T00:00:00Z'),
  ('t-x18', 'a-every', '2026-12-07', -3500, 'Barber Shop', '', 'c-hair', 'posted', 'bank', 'demo-x18', '2026-12-07T00:00:00Z', '2026-12-07T00:00:00Z'),
  ('t-x19', 'a-every', '2026-12-05', -1650, 'Book Nook', '', 'c-book', 'posted', 'bank', 'demo-x19', '2026-12-05T00:00:00Z', '2026-12-05T00:00:00Z'),
  ('t-x20', 'a-every', '2026-12-01', -4500, 'Fit Club', '', 'c-gym', 'posted', 'bank', 'demo-x20', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z'),
  ('t-x21', 'a-every', '2026-12-11', -2400, 'Gift Gallery', '', 'c-gift', 'posted', 'bank', 'demo-x21', '2026-12-11T00:00:00Z', '2026-12-11T00:00:00Z'),
  ('t-x22', 'a-every', '2026-12-10', -6900, 'Thread & Co', '', 'c-clo', 'posted', 'bank', 'demo-x22', '2026-12-10T00:00:00Z', '2026-12-10T00:00:00Z'),
  ('t-x23', 'a-every', '2026-12-04', -2500, 'Food Bank', '', 'c-char', 'posted', 'bank', 'demo-x23', '2026-12-04T00:00:00Z', '2026-12-04T00:00:00Z'),
  ('t-x24', 'a-every', '2026-12-05', -6200, 'Transit Pass', '', 'c-go', 'posted', 'bank', 'demo-x24', '2026-12-05T00:00:00Z', '2026-12-05T00:00:00Z'),
  ('t-x25', 'a-every', '2026-12-06', -2800, 'Cinema', '', 'c-fun', 'posted', 'bank', 'demo-x25', '2026-12-06T00:00:00Z', '2026-12-06T00:00:00Z'),
  ('t-x26', 'a-every', '2026-12-08', -3400, 'Cinema', '', 'c-fun', 'posted', 'bank', 'demo-x26', '2026-12-08T00:00:00Z', '2026-12-08T00:00:00Z'),
  ('t-x27', 'a-house', '2026-12-04', -5200, 'Home Goods', '', 'c-house', 'posted', 'bank', 'demo-x27', '2026-12-04T00:00:00Z', '2026-12-04T00:00:00Z'),
  ('t-x28', 'a-house', '2026-12-10', -3900, 'Pharmacy', '', 'c-med', 'posted', 'bank', 'demo-x28', '2026-12-10T00:00:00Z', '2026-12-10T00:00:00Z'),
  ('t-x29', 'a-every', '2026-12-13', -5400, 'Corner store', '', 'c-food', 'posted', 'bank', 'demo-x29', '2026-12-13T00:00:00Z', '2026-12-13T00:00:00Z'),
  ('t-x30', 'a-every', '2026-12-13', -1875, 'Mystery Charge', '', NULL, 'posted', 'bank', 'demo-x30', '2026-12-13T00:00:00Z', '2026-12-13T00:00:00Z'),
  ('t-x31', 'a-every', '2026-12-12', -3299, 'Online Order', '', NULL, 'posted', 'bank', 'demo-x31', '2026-12-12T00:00:00Z', '2026-12-12T00:00:00Z'),
  ('t-x32', 'a-every', '2026-12-11', -600, 'Parking', '', NULL, 'posted', 'bank', 'demo-x32', '2026-12-11T00:00:00Z', '2026-12-11T00:00:00Z'),
  ('t-x33', 'a-every', '2026-12-10', -2140, 'Hardware Hub', '', NULL, 'posted', 'bank', 'demo-x33', '2026-12-10T00:00:00Z', '2026-12-10T00:00:00Z'),
  ('t-x34', 'a-every', '2026-12-13', -450, 'Coffee Cart', '', NULL, 'posted', 'bank', 'demo-x34', '2026-12-13T00:00:00Z', '2026-12-13T00:00:00Z'),
  ('t-x35', 'a-every', '2026-12-09', -275, 'Vending', '', NULL, 'posted', 'bank', 'demo-x35', '2026-12-09T00:00:00Z', '2026-12-09T00:00:00Z'),
  ('t-x36', 'a-every', '2026-12-14', -1425, 'Pending Lunch', '', NULL, 'pending', 'manual', NULL, '2026-12-14T00:00:00Z', '2026-12-14T00:00:00Z'),
  ('t-x37', 'a-house', '2026-12-05', 150000, 'Payroll', '', NULL, 'posted', 'bank', 'demo-x37', '2026-12-05T00:00:00Z', '2026-12-05T00:00:00Z'),
  ('t-x38', 'a-every', '2026-12-09', 2450, 'Refund', '', NULL, 'posted', 'bank', 'demo-x38', '2026-12-09T00:00:00Z', '2026-12-09T00:00:00Z'),
  ('t-x39', 'a-every', '2026-11-21', -5450, 'Plant Nursery', '', 'c-garden', 'posted', 'bank', 'demo-x39', '2026-11-21T00:00:00Z', '2026-11-21T00:00:00Z'),
  ('t-x40', 'a-every', '2026-11-04', -7250, 'Shield Insurance', '', 'c-ins', 'posted', 'bank', 'demo-x40', '2026-11-04T00:00:00Z', '2026-11-04T00:00:00Z'),
  ('t-x41', 'a-every', '2026-11-07', -6875, 'Barber Shop', '', 'c-hair', 'posted', 'bank', 'demo-x41', '2026-11-07T00:00:00Z', '2026-11-07T00:00:00Z'),
  ('t-x42', 'a-every', '2026-11-14', -5950, 'Shield Insurance', '', 'c-ins', 'posted', 'bank', 'demo-x42', '2026-11-14T00:00:00Z', '2026-11-14T00:00:00Z'),
  ('t-x43', 'a-every', '2026-11-18', -1550, 'Streamly', '', 'c-sub', 'posted', 'bank', 'demo-x43', '2026-11-18T00:00:00Z', '2026-11-18T00:00:00Z'),
  ('t-x44', 'a-every', '2026-11-04', -7625, 'Fit Club', '', 'c-gym', 'posted', 'bank', 'demo-x44', '2026-11-04T00:00:00Z', '2026-11-04T00:00:00Z'),
  ('t-x45', 'a-every', '2026-11-19', -7775, 'Swim Club', '', 'c-sport', 'posted', 'bank', 'demo-x45', '2026-11-19T00:00:00Z', '2026-11-19T00:00:00Z'),
  ('t-x46', 'a-every', '2026-11-02', -3225, 'Book Nook', '', 'c-book', 'posted', 'bank', 'demo-x46', '2026-11-02T00:00:00Z', '2026-11-02T00:00:00Z'),
  ('t-x47', 'a-every', '2026-11-14', -4100, 'Market', '', 'c-food', 'posted', 'bank', 'demo-x47', '2026-11-14T00:00:00Z', '2026-11-14T00:00:00Z'),
  ('t-x48', 'a-every', '2026-11-10', -7700, 'Pet Supply', '', 'c-pets', 'posted', 'bank', 'demo-x48', '2026-11-10T00:00:00Z', '2026-11-10T00:00:00Z'),
  ('t-x49', 'a-every', '2026-11-19', -1700, 'Market', '', 'c-food', 'posted', 'bank', 'demo-x49', '2026-11-19T00:00:00Z', '2026-11-19T00:00:00Z'),
  ('t-x50', 'a-every', '2026-11-04', -5150, 'Transit Pass', '', 'c-go', 'posted', 'bank', 'demo-x50', '2026-11-04T00:00:00Z', '2026-11-04T00:00:00Z'),
  ('t-x51', 'a-every', '2026-11-02', -7600, 'Market', '', 'c-food', 'posted', 'bank', 'demo-x51', '2026-11-02T00:00:00Z', '2026-11-02T00:00:00Z'),
  ('t-x52', 'a-every', '2026-11-22', -6750, 'Cinema', '', 'c-fun', 'posted', 'bank', 'demo-x52', '2026-11-22T00:00:00Z', '2026-11-22T00:00:00Z'),
  ('t-x53', 'a-every', '2026-11-15', -4400, 'Corner store', '', 'c-food', 'posted', 'bank', 'demo-x53', '2026-11-15T00:00:00Z', '2026-11-15T00:00:00Z'),
  ('t-x54', 'a-every', '2026-11-10', -5025, 'Transit Pass', '', 'c-go', 'posted', 'bank', 'demo-x54', '2026-11-10T00:00:00Z', '2026-11-10T00:00:00Z'),
  ('t-x55', 'a-every', '2026-11-03', -3500, 'Swim Club', '', 'c-sport', 'posted', 'bank', 'demo-x55', '2026-11-03T00:00:00Z', '2026-11-03T00:00:00Z'),
  ('t-x56', 'a-every', '2026-11-16', -7100, 'Transit Pass', '', 'c-go', 'posted', 'bank', 'demo-x56', '2026-11-16T00:00:00Z', '2026-11-16T00:00:00Z'),
  ('t-x57', 'a-every', '2026-11-20', -4075, 'Plant Nursery', '', 'c-garden', 'posted', 'bank', 'demo-x57', '2026-11-20T00:00:00Z', '2026-11-20T00:00:00Z'),
  ('t-x58', 'a-every', '2026-11-14', -6950, 'Streamly', '', 'c-sub', 'posted', 'bank', 'demo-x58', '2026-11-14T00:00:00Z', '2026-11-14T00:00:00Z'),
  ('t-x59', 'a-every', '2026-11-16', -2325, 'Gas N Go', '', 'c-gas', 'posted', 'bank', 'demo-x59', '2026-11-16T00:00:00Z', '2026-11-16T00:00:00Z'),
  ('t-x60', 'a-every', '2026-11-03', -8950, 'Fit Club', '', 'c-gym', 'posted', 'bank', 'demo-x60', '2026-11-03T00:00:00Z', '2026-11-03T00:00:00Z');
INSERT INTO transactions (id, account_id, posted_on, amount_cents, payee, memo, category_id, status, source, simplefin_id, created_at, updated_at) VALUES
  ('t-o0', 'a-every', '2026-10-03', -1500, 'Earlier spend 1', '', 'c-food', 'posted', 'bank', 'demo-o0', '2026-10-03T00:00:00Z', '2026-10-03T00:00:00Z'),
  ('t-o1', 'a-every', '2026-10-05', -1870, 'Earlier spend 2', '', 'c-go', 'posted', 'bank', 'demo-o1', '2026-10-05T00:00:00Z', '2026-10-05T00:00:00Z'),
  ('t-o2', 'a-every', '2026-10-07', -2240, 'Earlier spend 3', '', 'c-dining', 'posted', 'bank', 'demo-o2', '2026-10-07T00:00:00Z', '2026-10-07T00:00:00Z'),
  ('t-o3', 'a-every', '2026-10-09', -2610, 'Earlier spend 4', '', 'c-gas', 'posted', 'bank', 'demo-o3', '2026-10-09T00:00:00Z', '2026-10-09T00:00:00Z'),
  ('t-o4', 'a-every', '2026-10-11', -2980, 'Earlier spend 5', '', 'c-fun', 'posted', 'bank', 'demo-o4', '2026-10-11T00:00:00Z', '2026-10-11T00:00:00Z'),
  ('t-o5', 'a-every', '2026-10-13', -3350, 'Earlier spend 6', '', 'c-house', 'posted', 'bank', 'demo-o5', '2026-10-13T00:00:00Z', '2026-10-13T00:00:00Z'),
  ('t-o6', 'a-every', '2026-10-15', -3720, 'Earlier spend 7', '', 'c-food', 'posted', 'bank', 'demo-o6', '2026-10-15T00:00:00Z', '2026-10-15T00:00:00Z'),
  ('t-o7', 'a-every', '2026-10-17', -4090, 'Earlier spend 8', '', 'c-go', 'posted', 'bank', 'demo-o7', '2026-10-17T00:00:00Z', '2026-10-17T00:00:00Z'),
  ('t-o8', 'a-every', '2026-10-19', -4460, 'Earlier spend 9', '', 'c-dining', 'posted', 'bank', 'demo-o8', '2026-10-19T00:00:00Z', '2026-10-19T00:00:00Z'),
  ('t-o9', 'a-every', '2026-10-21', -4830, 'Earlier spend 10', '', 'c-gas', 'posted', 'bank', 'demo-o9', '2026-10-21T00:00:00Z', '2026-10-21T00:00:00Z'),
  ('t-o10', 'a-every', '2026-10-23', -5200, 'Earlier spend 11', '', 'c-fun', 'posted', 'bank', 'demo-o10', '2026-10-23T00:00:00Z', '2026-10-23T00:00:00Z'),
  ('t-o11', 'a-every', '2026-10-25', -5570, 'Earlier spend 12', '', 'c-house', 'posted', 'bank', 'demo-o11', '2026-10-25T00:00:00Z', '2026-10-25T00:00:00Z');

-- Upcoming bills. Penny stores one row per bill per due date (bill_occurrences) and only writes
-- them when a sync, a settings save or a new bill rebuilds the forecast, so a seed that adds bills
-- must add their occurrences too. Household Checking is meant to dip below its cushion on Dec 18,
-- two days before the paycheck lands, so the Bills page shows its "Lowest" marker and call-out.
INSERT INTO bills (id, name, amount_cents, amount_rule, schedule_kind, schedule_day, schedule_month, schedule_date, direction, account_id, autopay, payee_pattern, category_id, date_certainty, flex_days, active, created_at) VALUES
  ('b-car', 'Car insurance', 25000, 'fixed', 'monthly', 18, NULL, NULL, 'outflow', 'a-house', 1, 'shield insurance', 'c-ins', 'confirmed', 2, 1, '2026-12-01T00:00:00Z');

INSERT INTO bill_occurrences (id, bill_id, nominal_on, amount_cents, status) VALUES
  ('o-power-1', 'b-power', '2026-12-14', 9500, 'expected'),
  ('o-water-1', 'b-water', '2026-12-15', 41000, 'expected'),
  ('o-phone-1', 'b-phone', '2026-12-16', 4500, 'expected'),
  ('o-car-1', 'b-car', '2026-12-18', 25000, 'expected'),
  ('o-pay-1', 'b-pay', '2026-12-20', 150000, 'expected'),
  ('o-power-2', 'b-power', '2027-01-14', 9500, 'expected'),
  ('o-water-2', 'b-water', '2027-01-15', 41000, 'expected'),
  ('o-phone-2', 'b-phone', '2027-01-16', 4500, 'expected'),
  ('o-car-2', 'b-car', '2027-01-18', 25000, 'expected'),
  ('o-pay-2', 'b-pay', '2027-01-20', 150000, 'expected');
