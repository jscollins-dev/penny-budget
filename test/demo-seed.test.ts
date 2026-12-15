import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { projections } from "../src/read";
import { freshDb } from "./helpers/seed";

function seeded() {
  const db = freshDb();
  const sql = readFileSync(join(__dirname, "../tools/seed-demo.sql"), "utf8")
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n");
  for (const statement of sql.split(/;\s*\n/).map((text) => text.trim()).filter(Boolean)) db.run(statement);
  return db;
}

describe("demo seed", () => {
  it("has enough categories and transactions to look like a real budget", () => {
    const db = seeded();
    expect(Number(db.rows<{ n: number }>("SELECT COUNT(*) AS n FROM categories")[0].n)).toBeGreaterThanOrEqual(30);
    expect(Number(db.rows<{ n: number }>("SELECT COUNT(*) AS n FROM transactions")[0].n)).toBeGreaterThanOrEqual(70);
  });

  it("stores occurrences for its bills, so the forecast shows them (the forecast reads bill_occurrences, which only a rebuild writes)", async () => {
    const db = seeded();
    const views = await projections(db, "2026-12-15", 14);
    const events = views.flatMap((view) => view.days.flatMap((day) => day.events.map((event) => event.name)));
    for (const name of ["Water", "Phone", "Car insurance", "Paycheck"]) expect(events).toContain(name);
  });

  it("dips Household Checking below its cushion before the paycheck, and only that account", async () => {
    const db = seeded();
    const views = await projections(db, "2026-12-15", 14);
    const house = views.find((view) => view.accountId === "a-house");
    expect(house?.lowestDate).toBe("2026-12-18");
    expect(house?.moveCents).toBeGreaterThan(0);
    expect(views.filter((view) => view.moveCents > 0).map((view) => view.accountId)).toEqual(["a-house"]);
  });
});
