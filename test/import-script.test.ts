import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const root = join(__dirname, "..");
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// Made-up values. They only have to be recognizable in the output.
const ACCESS_ID = "test-access-id.access";
const ACCESS_SECRET = "test-access-secret-0000";
const PENNY = "penny_test_token";
const YNAB = "ynab-test-token";

function run(args: string[], env: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "penny-import-"));
  dirs.push(dir);
  const capture = join(dir, "requests.jsonl");
  const result = spawnSync(
    process.execPath,
    ["--import", join(root, "test/helpers/fetch-stub.mjs"), join(root, "tools/import-ynab.mjs"), "--api", "https://penny.example.test", "--penny-token", PENNY, "--month", "2026-12", ...args],
    { env: { PATH: process.env.PATH ?? "", YNAB_TOKEN: YNAB, STUB_CAPTURE_FILE: capture, ...env } as unknown as NodeJS.ProcessEnv, encoding: "utf8" },
  );
  let requests: { host: string; path: string; headers: Record<string, string> }[] = [];
  try {
    requests = readFileSync(capture, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    // The script stopped before any request.
  }
  return { status: result.status, output: `${result.stdout}${result.stderr}`, requests };
}

describe("tools/import-ynab.mjs behind Cloudflare Access", () => {
  it("sends the Access service token from the environment to Penny only, and never prints it", () => {
    const result = run([], { CF_ACCESS_CLIENT_ID: ACCESS_ID, CF_ACCESS_CLIENT_SECRET: ACCESS_SECRET, STUB_ACCESS_REQUIRED: "1" });
    expect(result.status, result.output).toBe(0);
    const penny = result.requests.filter((request) => request.host === "penny.example.test");
    const ynab = result.requests.filter((request) => request.host === "api.ynab.com");
    expect(penny.map((request) => request.path)).toEqual(["/api/import/ynab", "/api/parity"]);
    for (const request of penny) {
      expect(request.headers["cf-access-client-id"]).toBe(ACCESS_ID);
      expect(request.headers["cf-access-client-secret"]).toBe(ACCESS_SECRET);
      expect(request.headers.authorization).toBe(`Bearer ${PENNY}`);
    }
    for (const request of ynab) expect(request.headers["cf-access-client-id"]).toBeUndefined();
    for (const secret of [ACCESS_SECRET, PENNY, YNAB]) expect(result.output).not.toContain(secret);
  });

  it("takes the Access token from flags too", () => {
    const result = run(["--access-client-id", ACCESS_ID, "--access-client-secret", ACCESS_SECRET], { STUB_ACCESS_REQUIRED: "1" });
    expect(result.status, result.output).toBe(0);
    expect(result.requests.find((request) => request.path === "/api/parity")?.headers["cf-access-client-secret"]).toBe(ACCESS_SECRET);
  });

  it("without the Access token, Access refuses and the script says what to check", () => {
    const result = run([], { STUB_ACCESS_REQUIRED: "1" });
    expect(result.status).not.toBe(0);
    expect(result.output).toContain("status 401");
    expect(result.output).toContain("Access service token");
  });

  it("refuses half a service token before sending anything", () => {
    const result = run([], { CF_ACCESS_CLIENT_ID: ACCESS_ID });
    expect(result.status).toBe(1);
    expect(result.output).toContain("both the Access client id and the Access client secret");
    expect(result.requests).toEqual([]);
  });
});
