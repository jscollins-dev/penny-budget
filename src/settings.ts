import { all, exec, runBatch, stmt } from "./db";
import { MAX_ABS_CENTS } from "./domain/cents";

export interface Settings {
  cushionCents: number;
  matchWindowDays: number;
  pendingLinkDays: number;
  staleManualDays: number;
  syncEnabled: boolean;
  timezone: string;
  flexDays: number;
  alertHour: number;
  reminderHour: number;
  quietHour: number;
  headsUpDays: number;
  forecastDays: number;
  displayDays: number;
  syncBackoffUntil: string | null;
}

export const DEFAULT_TIMEZONE = "America/Chicago";

/** True when Intl accepts the zone. An unknown name such as "Central" throws a RangeError there. */
export function isValidTimeZone(zone: unknown): zone is string {
  if (typeof zone !== "string" || zone.length === 0 || zone.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** Each validator returns the value to store, or null when the input is not allowed. */
type Validator = (raw: unknown) => string | null;

function intIn(min: number, max: number): Validator {
  return (raw) => {
    let value = Number.NaN;
    if (typeof raw === "number") value = raw;
    else if (typeof raw === "string" && /^-?\d+$/.test(raw.trim())) value = Number(raw.trim());
    return Number.isSafeInteger(value) && value >= min && value <= max ? String(value) : null;
  };
}

const bool: Validator = (raw) => {
  if (raw === true || raw === "true") return "true";
  if (raw === false || raw === "false") return "false";
  return null;
};

const timezone: Validator = (raw) => (isValidTimeZone(raw) ? raw : null);

/** Settings a person may change, through the Settings page or PATCH /api/settings. */
const USER_SETTINGS: Record<string, Validator> = {
  cushion_cents: intIn(0, MAX_ABS_CENTS),
  match_window_days: intIn(1, 14),
  pending_link_days: intIn(1, 14),
  stale_manual_days: intIn(1, 90),
  sync_enabled: bool,
  timezone,
  flex_days: intIn(0, 10),
  alert_hour: intIn(0, 23),
  reminder_hour: intIn(0, 23),
  quiet_hour: intIn(0, 23),
  heads_up_days: intIn(1, 14),
  forecast_days: intIn(14, 90),
  display_days: intIn(7, 45),
};

function read(map: Map<string, string>, key: string, fallback: number): number {
  const valid = USER_SETTINGS[key](map.get(key));
  return valid === null ? fallback : Number(valid);
}

/** A stored value that fails its check falls back to the default, so one bad row cannot break every page. */
export async function loadSettings(db: D1Database): Promise<Settings> {
  const rows = await all<{ key: string; value: string }>(db, "SELECT key, value FROM settings");
  const map = new Map(rows.map((row) => [row.key, row.value]));
  const zone = map.get("timezone");
  return {
    cushionCents: read(map, "cushion_cents", 2500),
    matchWindowDays: read(map, "match_window_days", 3),
    pendingLinkDays: read(map, "pending_link_days", 5),
    staleManualDays: read(map, "stale_manual_days", 10),
    syncEnabled: (map.get("sync_enabled") ?? "true") === "true",
    timezone: isValidTimeZone(zone) ? zone : DEFAULT_TIMEZONE,
    flexDays: read(map, "flex_days", 2),
    alertHour: read(map, "alert_hour", 16),
    reminderHour: read(map, "reminder_hour", 8),
    quietHour: read(map, "quiet_hour", 2),
    headsUpDays: read(map, "heads_up_days", 3),
    forecastDays: read(map, "forecast_days", 45),
    displayDays: read(map, "display_days", 14),
    syncBackoffUntil: map.get("sync_backoff_until") || null,
  };
}

export type SaveResult = { ok: true } | { ok: false; error: "bad_settings"; key: string };

/** Checks every entry first, then writes them all in one batch. One bad entry writes nothing. */
export async function saveSettings(db: D1Database, entries: Record<string, unknown>): Promise<SaveResult> {
  const clean: [string, string][] = [];
  for (const [key, raw] of Object.entries(entries)) {
    const validator = Object.hasOwn(USER_SETTINGS, key) ? USER_SETTINGS[key] : undefined;
    const value = validator ? validator(raw) : null;
    if (value === null) return { ok: false, error: "bad_settings", key };
    clean.push([key, value]);
  }
  await runBatch(
    db,
    clean.map(([key, value]) =>
      stmt(db, "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, value),
    ),
  );
  return { ok: true };
}

/** Internal: set by the sync job when SimpleFIN asks Penny to wait. Not writable through the API. */
export async function setSyncBackoffUntil(db: D1Database, iso: string): Promise<void> {
  await exec(
    db,
    "INSERT INTO settings (key, value) VALUES ('sync_backoff_until', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    iso,
  );
}
