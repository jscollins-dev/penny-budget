-- Real calendar dates only, checked by the database as well as the app.
--
-- A date such as 2026-13-45 used to pass the app's shape check. Its spending then fell out of every
-- category, because the budget never visits month 2026-13. The app now checks real dates; these
-- triggers are a backstop for anything that writes around it.
--
-- They are triggers, not CHECK constraints, because a CHECK would mean rebuilding transactions and
-- bills, which is unsafe under enforced foreign keys (see migrations/README.md). A trigger checks each
-- new or changed row and never rejects rows that are already stored.
--
-- date(x) = x is true only for a real YYYY-MM-DD date: SQLite gives NULL for month 13 and rolls
-- 2026-02-30 over to 2026-03-02, so neither equals the original text.

CREATE TRIGGER date_transactions_insert BEFORE INSERT ON transactions
WHEN date(NEW.posted_on) IS NOT NEW.posted_on
BEGIN
  SELECT RAISE(ABORT, 'CHECK constraint failed: transactions.posted_on is not a real date');
END;

CREATE TRIGGER date_transactions_update BEFORE UPDATE OF posted_on ON transactions
WHEN date(NEW.posted_on) IS NOT NEW.posted_on
BEGIN
  SELECT RAISE(ABORT, 'CHECK constraint failed: transactions.posted_on is not a real date');
END;

CREATE TRIGGER date_bills_insert BEFORE INSERT ON bills
WHEN NEW.schedule_date IS NOT NULL AND date(NEW.schedule_date) IS NOT NEW.schedule_date
BEGIN
  SELECT RAISE(ABORT, 'CHECK constraint failed: bills.schedule_date is not a real date');
END;

CREATE TRIGGER date_bills_update BEFORE UPDATE OF schedule_date ON bills
WHEN NEW.schedule_date IS NOT NULL AND date(NEW.schedule_date) IS NOT NEW.schedule_date
BEGIN
  SELECT RAISE(ABORT, 'CHECK constraint failed: bills.schedule_date is not a real date');
END;

CREATE TRIGGER date_assignments_insert BEFORE INSERT ON monthly_assignments
WHEN length(NEW.month) IS NOT 7 OR date(NEW.month || '-01') IS NOT NEW.month || '-01'
BEGIN
  SELECT RAISE(ABORT, 'CHECK constraint failed: monthly_assignments.month is not a real month');
END;

CREATE TRIGGER date_assignments_update BEFORE UPDATE OF month ON monthly_assignments
WHEN length(NEW.month) IS NOT 7 OR date(NEW.month || '-01') IS NOT NEW.month || '-01'
BEGIN
  SELECT RAISE(ABORT, 'CHECK constraint failed: monthly_assignments.month is not a real month');
END;

CREATE TRIGGER date_app_meta_update BEFORE UPDATE OF cutover_on, cutover_month ON app_meta
WHEN (NEW.cutover_on IS NOT NULL AND date(NEW.cutover_on) IS NOT NEW.cutover_on)
  OR (NEW.cutover_month IS NOT NULL AND (length(NEW.cutover_month) IS NOT 7 OR date(NEW.cutover_month || '-01') IS NOT NEW.cutover_month || '-01'))
BEGIN
  SELECT RAISE(ABORT, 'CHECK constraint failed: app_meta cutover is not a real date');
END;
