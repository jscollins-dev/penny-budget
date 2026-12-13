-- A lease so two SimpleFIN pulls never run at once (the hourly cron, a retried cron, and
-- Refresh now). A pull sets sync_lock_until a few minutes ahead with a conditional UPDATE and
-- goes ahead only if that UPDATE changed the row. It clears the lease when it finishes. If a
-- Worker dies mid-pull, the lease simply expires.
ALTER TABLE app_meta ADD COLUMN sync_lock_until TEXT;
