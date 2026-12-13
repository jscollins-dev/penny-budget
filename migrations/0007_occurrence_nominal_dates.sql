-- Bill occurrences are stored by the bill's own (nominal) date.
--
-- Before this, bill_occurrences.occurs_on held the planned date. For a bill whose date is marked
-- "about", that date was moved early and clamped to today, so every daily rebuild planned a new
-- row for the same bill and the old rows turned late and kept counting. Now:
--   * nominal_on is the date from the bill's schedule, and (bill_id, nominal_on) is unique, so a
--     bill has one row per due date however many times the forecast is rebuilt;
--   * the early (or, for income, late) planned date is worked out when the forecast is read;
--   * payments are matched against nominal_on.
--
-- bill_occurrences is a leaf table (nothing references it), so it is rebuilt here. Rows written
-- before this migration keep their old date in legacy_on with nominal_on NULL. The app cannot tell
-- the nominal date of an "about" row from SQL alone, so the next forecast rebuild (the hourly cron,
-- or any bill or settings change) works it out from the bill's schedule, merges the copies that
-- belong to the same due date (a paid or skipped copy wins over a late or expected one), and clears
-- legacy_on. Nothing else reads legacy_on.
--
-- Never rebuild transactions or bills this way: see migrations/README.md.

CREATE TABLE bill_occurrences_new (
  id TEXT PRIMARY KEY,
  bill_id TEXT NOT NULL REFERENCES bills (id) ON DELETE CASCADE,
  nominal_on TEXT,
  legacy_on TEXT,
  amount_cents INTEGER NOT NULL CHECK (typeof(amount_cents) = 'integer'),
  status TEXT NOT NULL CHECK (status IN ('expected', 'paid', 'skipped', 'late')),
  transaction_id TEXT REFERENCES transactions (id) ON DELETE SET NULL,
  CHECK (nominal_on IS NOT NULL OR legacy_on IS NOT NULL),
  UNIQUE (bill_id, nominal_on)
);
INSERT INTO bill_occurrences_new (id, bill_id, nominal_on, legacy_on, amount_cents, status, transaction_id)
  SELECT id, bill_id, NULL, occurs_on, amount_cents, status, transaction_id FROM bill_occurrences;
DROP TABLE bill_occurrences;
ALTER TABLE bill_occurrences_new RENAME TO bill_occurrences;
CREATE INDEX idx_occurrences_date ON bill_occurrences (nominal_on);
CREATE INDEX idx_occurrences_tx ON bill_occurrences (transaction_id) WHERE transaction_id IS NOT NULL;
CREATE INDEX idx_occurrences_legacy ON bill_occurrences (bill_id) WHERE nominal_on IS NULL;
