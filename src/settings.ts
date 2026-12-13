import { all, exec } from "./db";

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

function num(map: Map<string, string>, key: string, fallback: number): number {
  const value = Number(map.get(key));
  return Number.isFinite(value) ? value : fallback;
}

export async function loadSettings(db: D1Database): Promise<Settings> {
  const rows = await all<{ key: string; value: string }>(db, "SELECT key, value FROM settings");
  const map = new Map(rows.map((row) => [row.key, row.value]));
  return {
    cushionCents: num(map, "cushion_cents", 2500),
    matchWindowDays: num(map, "match_window_days", 3),
    pendingLinkDays: num(map, "pending_link_days", 5),
    staleManualDays: num(map, "stale_manual_days", 10),
    syncEnabled: (map.get("sync_enabled") ?? "true") === "true",
    timezone: map.get("timezone") || "America/Chicago",
    flexDays: num(map, "flex_days", 2),
    alertHour: num(map, "alert_hour", 16),
    reminderHour: num(map, "reminder_hour", 8),
    quietHour: num(map, "quiet_hour", 2),
    headsUpDays: num(map, "heads_up_days", 3),
    forecastDays: num(map, "forecast_days", 45),
    displayDays: num(map, "display_days", 14),
    syncBackoffUntil: map.get("sync_backoff_until") || null,
  };
}

const ALLOWED = new Set([
  "cushion_cents",
  "match_window_days",
  "pending_link_days",
  "stale_manual_days",
  "sync_enabled",
  "timezone",
  "flex_days",
  "alert_hour",
  "reminder_hour",
  "quiet_hour",
  "heads_up_days",
  "forecast_days",
  "display_days",
  "sync_backoff_until",
]);

export async function putSetting(db: D1Database, key: string, value: string): Promise<void> {
  if (!ALLOWED.has(key)) throw new Error("bad_settings");
  await exec(
    db,
    "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    key,
    value,
  );
}
