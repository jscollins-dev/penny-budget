import { describe, expect, it } from "vitest";
import worker from "../src/index";
import { DEFAULT_TIMEZONE, isValidTimeZone, loadSettings, saveSettings } from "../src/settings";
import { envFor, freshDb } from "./helpers/seed";

function stored(db: ReturnType<typeof freshDb>, key: string): string | undefined {
  return db.rows<{ value: string }>("SELECT value FROM settings WHERE key = ?", key)[0]?.value;
}

describe("isValidTimeZone", () => {
  it("accepts IANA zones and rejects anything Intl rejects", () => {
    expect(isValidTimeZone("America/New_York")).toBe(true);
    expect(isValidTimeZone("UTC")).toBe(true);
    for (const zone of ["Central", "", "America/Nowhere", "x".repeat(65), 5, null]) expect(isValidTimeZone(zone)).toBe(false);
  });
});

describe("saveSettings", () => {
  it("rejects each kind of bad value", async () => {
    const db = freshDb();
    const cases: Record<string, unknown>[] = [
      { timezone: "Central" },
      { timezone: "" },
      { alert_hour: 1.5 },
      { alert_hour: "1.5" },
      { reminder_hour: 24 },
      { quiet_hour: -1 },
      { forecast_days: 10_000_000 },
      { display_days: 0 },
      { heads_up_days: "3 days" },
      { match_window_days: 0 },
      { cushion_cents: -1 },
      { cushion_cents: 10.5 },
      { sync_enabled: "yes" },
      { sync_backoff_until: "2099-01-01T00:00:00.000Z" },
      { not_a_setting: "1" },
    ];
    for (const entry of cases) {
      const result = await saveSettings(db, entry);
      expect(result).toEqual({ ok: false, error: "bad_settings", key: Object.keys(entry)[0] });
    }
    expect(stored(db, "timezone")).toBe("America/Chicago");
    expect(stored(db, "sync_backoff_until")).toBeUndefined();
  });

  it("writes nothing when any entry is bad", async () => {
    const db = freshDb();
    expect(await saveSettings(db, { alert_hour: 9, timezone: "Central" })).toMatchObject({ ok: false });
    expect(stored(db, "alert_hour")).toBe("16");
  });

  it("stores valid values in normal form", async () => {
    const db = freshDb();
    expect(await saveSettings(db, { alert_hour: "7", timezone: "America/New_York", sync_enabled: false, forecast_days: 60 })).toEqual({ ok: true });
    const settings = await loadSettings(db);
    expect(settings).toMatchObject({ alertHour: 7, timezone: "America/New_York", syncEnabled: false, forecastDays: 60 });
  });
});

describe("loadSettings falls back when a stored value is bad", () => {
  it("uses the default zone and default numbers", async () => {
    const db = freshDb();
    db.run("UPDATE settings SET value = 'Central' WHERE key = 'timezone'");
    db.run("UPDATE settings SET value = '10000000' WHERE key = 'forecast_days'");
    db.run("UPDATE settings SET value = '1.5' WHERE key = 'alert_hour'");
    const settings = await loadSettings(db);
    expect(settings.timezone).toBe(DEFAULT_TIMEZONE);
    expect(settings.forecastDays).toBe(45);
    expect(settings.alertHour).toBe(16);
  });

  it("keeps every page working with a bad stored zone", async () => {
    const db = freshDb();
    db.run("UPDATE settings SET value = 'Central' WHERE key = 'timezone'");
    const env = envFor(db);
    for (const path of ["/", "/settings", "/bills", "/accounts", "/transactions", "/api/settings", "/api/budget"]) {
      const response = await worker.fetch(new Request(`https://penny.example.test${path}`), env);
      expect(response.status, path).toBe(200);
    }
  });
});

describe("settings routes", () => {
  async function patch(db: ReturnType<typeof freshDb>, body: unknown) {
    const response = await worker.fetch(
      new Request("https://penny.example.test/api/settings", {
        method: "PATCH",
        headers: { origin: "https://penny.example.test", "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      envFor(db),
    );
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  }

  it("PATCH /api/settings rejects bad values and the internal backoff key", async () => {
    const db = freshDb();
    expect(await patch(db, { timezone: "Central" })).toEqual({ status: 400, body: { error: "bad_settings", key: "timezone" } });
    expect(await patch(db, { sync_backoff_until: "2099-01-01T00:00:00.000Z" })).toEqual({
      status: 400,
      body: { error: "bad_settings", key: "sync_backoff_until" },
    });
    expect(await patch(db, ["timezone"])).toEqual({ status: 400, body: { error: "bad_settings" } });
    const ok = await patch(db, { timezone: "America/Denver", alert_hour: 15 });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ timezone: "America/Denver", alertHour: 15 });
  });

  it("the Settings form redirects with an error for a bad zone and keeps the old one", async () => {
    const db = freshDb();
    const form = new URLSearchParams({ cushion: "25.00", timezone: "Central", alert_hour: "16", reminder_hour: "8", quiet_hour: "2" });
    const response = await worker.fetch(
      new Request("https://penny.example.test/settings", {
        method: "POST",
        headers: { origin: "https://penny.example.test", "content-type": "application/x-www-form-urlencoded" },
        body: form.toString(),
      }),
      envFor(db),
    );
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/settings?error=bad_settings");
    expect(stored(db, "timezone")).toBe("America/Chicago");
  });
});
