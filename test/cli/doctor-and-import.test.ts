import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isImportFormat } from "../../src/api/admin-moderation.ts";
import { PREVIEW_FORMAT_NAMES } from "../../src/cli/migrate-preview.ts";
import { CLI_EXIT_CODES } from "../../src/cli/reviews-cli.ts";
import { runCliProcess, startFakeApi, type FakeRoutes } from "./cli-process.ts";

const TOKEN = "tok-doctor-never-printed-0123456789";
const HMAC_SECRET = "hmac-secret-never-printed-0123456789";
const TENANT = "0f6c1c2e-8f0e-4c55-9d2b-5d9d3f7a1b11";

const YOTPO_CSV = [
  "Review ID,Product ID,Product Title,Product Handle,Review Score,Review Title,Review Content,Review Creation Date,Reviewer Display Name,Reviewer Email,Reviewer Type,Review Status,Published,Published Image URL,Comment Content,Comment Date,Comment Public,cf_Age Range,cf_Skin Concern",
  'ytp-1,8101,Serum,serum,5,Layers well,"Goes on first and dries fast.",2026-01-05 08:12:00 UTC,Leila H,leila@example.com,Verified Buyer,Published,true,,"Thank you, Leila.",2026-01-06 10:00:00 UTC,true,25-34,Dryness',
  'ytp-2,8101,Serum,serum,4,Less redness,"Less redness after two weeks.",2026-01-14 19:26:00 UTC,Samuel O,samuel@example.net,Verified Buyer,Published,true,,,,,35-44,Redness',
].join("\n");

const dirs: string[] = [];
const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (closers.length > 0) await closers.pop()!();
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "archway-doctor-import-"));
  dirs.push(dir);
  return dir;
}

function csvFile(text: string): string {
  const path = join(tempDir(), "export.csv");
  writeFileSync(path, text);
  return path;
}

async function fakeApi(routes: FakeRoutes) {
  const api = await startFakeApi(routes);
  closers.push(api.close);
  return api;
}

const HEALTHY: FakeRoutes = {
  "/healthz": { status: 200, body: { ok: true } },
  "/readyz": { status: 200, body: { ok: true, db: "ok" } },
  "/v1/admin/setup": { status: 200, body: { actorRole: "lead" } },
};

function withEnvFiles(): string {
  const cwd = tempDir();
  mkdirSync(join(cwd, "apps", "admin"), { recursive: true });
  for (const file of [".env", ".env.api", "apps/admin/.env"])
    writeFileSync(join(cwd, file), `SECRET_IN_FILE=${HMAC_SECRET}\n`);
  return cwd;
}

interface DoctorJson {
  schema_version: string;
  ok: boolean;
  checks: { id: string; status: string; message: string; hint: string | null }[];
}

const statuses = (out: DoctorJson) =>
  Object.fromEntries(out.checks.map((check) => [check.id, check.status]));

describe("archway-reviews doctor", { timeout: 60_000 }, () => {
  it("passes every check against a healthy API with env files and a Bearer token", async () => {
    const api = await fakeApi(HEALTHY);
    const result = await runCliProcess(["doctor", "--url", api.url, "--json"], {
      env: { REVIEWS_ADMIN_TOKEN: TOKEN },
      cwd: withEnvFiles(),
    });
    expect(result.exitCode).toBe(CLI_EXIT_CODES.OK);
    const out = JSON.parse(result.stdout) as DoctorJson;
    expect(out.schema_version).toBe("1");
    expect(out.ok).toBe(true);
    expect(statuses(out)).toEqual({
      node_version: "pass",
      env_file: "pass",
      env_api_file: "pass",
      env_studio_file: "pass",
      api_url: "pass",
      api_health: "pass",
      api_ready: "pass",
      admin_auth: "pass",
    });
    expect(api.seen.map((r) => `${r.method} ${r.path}`)).toEqual([
      "GET /healthz",
      "GET /readyz",
      "GET /v1/admin/setup",
    ]);
    // Only the admin route gets credentials.
    expect(api.seen.map((r) => r.headers.authorization ?? null)).toEqual([
      null,
      null,
      `Bearer ${TOKEN}`,
    ]);
    expect(result.stdout + result.stderr).not.toContain(TOKEN);
    expect(result.stdout + result.stderr).not.toContain(HMAC_SECRET);
  });

  it("warns, and exits 0, with no env files, no API URL and no credentials", async () => {
    const api = await fakeApi(HEALTHY);
    const result = await runCliProcess(["doctor", "--json"], { cwd: tempDir() });
    expect(result.exitCode).toBe(CLI_EXIT_CODES.OK);
    const out = JSON.parse(result.stdout) as DoctorJson;
    expect(out.ok).toBe(true);
    expect(statuses(out)).toEqual({
      node_version: "pass",
      env_file: "warn",
      env_api_file: "warn",
      env_studio_file: "warn",
      api_url: "warn",
    });
    expect(out.checks.find((c) => c.id === "env_api_file")?.hint).toMatch(/init:env/);
    expect(api.seen).toEqual([]);
  });

  it("fails and exits 1 when the API is not ready, with one aligned line per check", async () => {
    const api = await fakeApi({ ...HEALTHY, "/readyz": { status: 503, body: { ok: false } } });
    const options = { env: { REVIEWS_URL: api.url }, cwd: tempDir() };
    const json = await runCliProcess(["doctor", "--json"], options);
    expect(json.exitCode).toBe(CLI_EXIT_CODES.VALIDATION_OR_AUDIT);
    const out = JSON.parse(json.stdout) as DoctorJson;
    expect(out.ok).toBe(false);
    expect(statuses(out)).toMatchObject({ api_health: "pass", api_ready: "fail" });
    expect(out.checks.find((c) => c.id === "admin_auth")?.status).toBe("warn");

    const human = await runCliProcess(["doctor"], options);
    expect(human.exitCode).toBe(CLI_EXIT_CODES.VALIDATION_OR_AUDIT);
    const lines = human.stdout.split("\n");
    const columns = out.checks.map((check) => {
      const line = lines.find((l) => l.startsWith(`${check.status.padEnd(4)}  ${check.id} `));
      expect(line, check.id).toBeDefined();
      return line!.indexOf(check.message);
    });
    expect(new Set(columns).size).toBe(1);
    expect(human.stdout).toMatch(/\n\d+ pass, \d+ warn, 1 fail\n$/);
  });

  it("names the missing auth variable and never prints the HMAC secret", async () => {
    const api = await fakeApi(HEALTHY);
    const result = await runCliProcess(["doctor", "--url", api.url, "--json"], {
      env: { REVIEWS_ADMIN_HMAC_SECRET: HMAC_SECRET },
      cwd: tempDir(),
    });
    expect(result.exitCode).toBe(CLI_EXIT_CODES.VALIDATION_OR_AUDIT);
    const admin = (JSON.parse(result.stdout) as DoctorJson).checks.find(
      (c) => c.id === "admin_auth",
    );
    expect(admin?.status).toBe("fail");
    expect(admin?.message).toContain("REVIEWS_TENANT_ID");
    expect(result.stdout + result.stderr).not.toContain(HMAC_SECRET);
    expect(api.seen.map((r) => r.path)).toEqual(["/healthz", "/readyz"]);
  });

  it("signs the admin probe with HMAC when no Bearer token is set", async () => {
    const api = await fakeApi(HEALTHY);
    const result = await runCliProcess(["doctor", "--url", api.url, "--json"], {
      env: { REVIEWS_ADMIN_HMAC_SECRET: HMAC_SECRET, REVIEWS_TENANT_ID: TENANT },
      cwd: tempDir(),
    });
    expect(statuses(JSON.parse(result.stdout) as DoctorJson).admin_auth).toBe("pass");
    const setup = api.seen.find((r) => r.path === "/v1/admin/setup")!;
    expect(setup.headers.authorization).toBeUndefined();
    expect(setup.headers["x-archway-tenant"]).toBe(TENANT);
    expect(setup.headers["x-archway-admin-signature"]).toMatch(/\S{16,}/);
    expect(result.stdout).not.toContain(HMAC_SECRET);
  });

  it("fails on an unusable API URL without calling it", async () => {
    const result = await runCliProcess(["doctor", "--url", "http://evil.example", "--json"], {
      cwd: tempDir(),
    });
    expect(result.exitCode).toBe(CLI_EXIT_CODES.VALIDATION_OR_AUDIT);
    expect(statuses(JSON.parse(result.stdout) as DoctorJson).api_url).toBe("fail");
  });
});

const migrateImport = (argv: string[]) => runCliProcess(["migrate", "import", ...argv, "--json"]);

describe("archway-reviews migrate import", { timeout: 60_000 }, () => {
  const importReport = { batchId: "b1", counts: { total: 2 } };
  const routes: FakeRoutes = {
    "/v1/admin/imports/preview": { status: 200, body: { preview: true } },
    "/v1/admin/imports": { status: 200, body: importReport },
  };

  it("previews with --dry-run and imports without it, sending the detected format and the file", async () => {
    const file = csvFile(YOTPO_CSV);
    const api = await fakeApi(routes);
    const env = { REVIEWS_ADMIN_TOKEN: TOKEN };

    const dry = await runCliProcess(
      ["migrate", "import", file, "--url", api.url, "--dry-run", "--json"],
      { env },
    );
    expect(dry.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(JSON.parse(dry.stdout)).toEqual({
      schema_version: "1",
      dry_run: true,
      file: basename(file),
      format: "yotpo",
      result: { preview: true },
    });

    const applied = await runCliProcess(
      ["migrate", "import", file, "--url", api.url, "--confirm-public-replies", "--json"],
      { env },
    );
    expect(applied.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(JSON.parse(applied.stdout)).toMatchObject({ dry_run: false, result: importReport });

    expect(api.seen.map((r) => `${r.method} ${r.path}`)).toEqual([
      "POST /v1/admin/imports/preview",
      "POST /v1/admin/imports",
    ]);
    expect(api.seen.map((r) => JSON.parse(r.body))).toEqual([
      { format: "yotpo", payload: YOTPO_CSV },
      { format: "yotpo", payload: YOTPO_CSV, confirmPublicReplies: true },
    ]);
    expect(api.seen.every((r) => r.headers.authorization === `Bearer ${TOKEN}`)).toBe(true);
    // The apply carries a key derived from the file and format, so a retry cannot import twice.
    const key = api.seen[1]!.headers["idempotency-key"];
    expect(key).toMatch(/\S{16,}/);
    const again = await runCliProcess(
      ["migrate", "import", file, "--url", api.url, "--confirm-public-replies", "--json"],
      { env },
    );
    expect(again.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(api.seen[2]!.headers["idempotency-key"]).toBe(key);
    expect(dry.stdout + applied.stdout).not.toContain(TOKEN);
  });

  it("sends every --format name the server's import accepts", () => {
    expect(PREVIEW_FORMAT_NAMES.filter((name) => !isImportFormat(name))).toEqual([]);
  });

  it("reports a file the server already imported as a conflict (exit 5)", async () => {
    const api = await fakeApi({
      "/v1/admin/imports": {
        status: 409,
        body: { error: "command_conflict", detail: { reason: "import_batch_already_completed" } },
      },
    });
    const result = await runCliProcess(["migrate", "import", csvFile(YOTPO_CSV), "--json"], {
      env: { REVIEWS_URL: api.url, REVIEWS_ADMIN_TOKEN: TOKEN },
    });
    expect(result.exitCode).toBe(CLI_EXIT_CODES.CONFLICT);
    expect(JSON.parse(result.stdout).error).toMatchObject({
      code: "command_conflict",
      details: { reason: "import_batch_already_completed" },
    });
  });

  it("refuses a missing URL, an unknown format, and an unreadable header before calling the API", async () => {
    const api = await fakeApi(routes);
    const file = csvFile(YOTPO_CSV);

    const [noUrl, noFile, badFormat, unknown, missing] = await Promise.all([
      migrateImport([file]),
      migrateImport(["--url", api.url]),
      migrateImport([file, "--url", api.url, "--format", "nope"]),
      migrateImport([csvFile("colour,shape\nred,round\n"), "--url", api.url]),
      migrateImport([join(tempDir(), "absent.csv"), "--url", api.url]),
    ]);
    expect(noUrl.exitCode).toBe(CLI_EXIT_CODES.DRIFT_OR_USAGE);
    expect(JSON.parse(noUrl.stdout).error.code).toBe("TARGET_REQUIRED");
    expect(noFile.exitCode).toBe(CLI_EXIT_CODES.DRIFT_OR_USAGE);
    expect(badFormat.exitCode).toBe(CLI_EXIT_CODES.DRIFT_OR_USAGE);
    expect(unknown.exitCode).toBe(CLI_EXIT_CODES.DRIFT_OR_USAGE);
    expect(JSON.parse(unknown.stdout).error.code).toBe("UNKNOWN_FORMAT");
    expect(missing.exitCode).toBe(CLI_EXIT_CODES.NOT_FOUND);

    expect(api.seen).toEqual([]);
  });
});
