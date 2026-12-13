-- Timed alerts run from the hourly cron. Each run records the local hour it handled,
-- so a retried or repeated run (such as the repeated hour when daylight saving ends)
-- sends the afternoon and morning alerts at most once for that hour.
CREATE TABLE alert_dispatches (
  slot TEXT PRIMARY KEY,
  reason TEXT NOT NULL CHECK (reason IN ('afternoon', 'morning')),
  scheduled_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
