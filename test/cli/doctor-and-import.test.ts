import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hashCsvFile, splitCsv } from "../../apps/admin/src/studio/views/importing/parts.ts";
import { isImportFormat } from "../../src/api/admin-moderation.ts";
import { PREVIEW_FORMAT_NAMES } from "../../src/cli/migrate-preview.ts";
import { CLI_EXIT_CODES, IMPORT_PART_ROWS, splitCsvForImport } from "../../src/cli/reviews-cli.ts";
import { parseCsv } from "../../src/domain/import-key.ts";
import { runCliProcess, startFakeApi, type FakeRoutes } from "./cli-process.ts";

const TOKEN = "tok-doctor-never-printed-0123456789";
const HMAC_SECRET = "hmac-secret-never-printed-0123456789";
const TENANT = "0f6c1c2e-8f0e-4c55-9d2b-5d9d3f7a1b11";

const YOTPO_CSV = [
  "Review ID,Product ID,Product Title,Product Handle,Review Score,Review Title,Review Content,Review Creation Date,Reviewer Display Name,Reviewer Email,Reviewer Type,Review Status,Published,Published Image URL,Comment Content,Comment Date,Comment Public,cf_Age Range,cf_Skin Concern",
  'ytp-1,8101,Serum,serum,5,Layers well,"Goes on first and dries fast.",2026-01-05 08:12:00 UTC,Leila H,leila@example.com,Verified Buyer,Published,true,,"Thank you, Leila.",2026-01-06 10:00:00 UTC,true,25-34,Dryness',
  'ytp-2,8101,Serum,serum,4,Less redness,"Less redness after two weeks.",2026-01-14 19:26:00 UTC,Samuel O,samuel@example.net,Verified Buyer,Published,true,,,,,35-44,Redness',
].join("\n");

/** A Yotpo export of `rows` rows whose text holds quoted commas, quotes, and line breaks. */
function longExport(rows: number, body = 'Fits well,\nwashes "fine".'): string {
  const header = YOTPO_CSV.slice(0, YOTPO_CSV.indexOf("\n"));
  const lines = Array.from(
    { length: rows },
    (_, i) =>
      `ytp-${i},8101,Serum,serum,5,Row ${i},"${body.replaceAll('"', '""')}",2026-01-05 08:12:00 UTC,Leila H,leila@example.com,Verified Buyer,Published,true,,,,,25-34,Dryness`,
  );
  // A blank record is not a row, for the server or for part offsets.
  lines.splice(3, 0, ",,,,");
  return `${header}\r\n${lines.join("\r\n")}\r\n`;
}

/** Studio's parts for a file, with Studio's own limits unless others are given. */
const studioParts = (text: string, rows?: number, bytes?: number) => {
  const fileId = createHash("sha256").update(text).digest("hex");
  return splitCsv(text, rows, bytes, fileId).map(({ payload, part }) =>
    part ? { payload, part } : { payload },
  );
};

/** What Studio uploads for a file: `fileId` hashes its raw bytes, the parts split its decoded text. */
async function studioUpload(bytes: Buffer) {
  const blob = new Blob([bytes]);
  const fileId = await hashCsvFile(blob);
  const parts = splitCsv(await blob.text(), undefined, undefined, fileId);
  return {
    fileId,
    parts: parts.map(({ payload, part }) => (part ? { payload, part } : { payload })),
  };
}

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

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
  "/healthz": { status: 200, body: { ok: true, service: "archway-reviews" } },
  "/readyz": { status: 200, body: { ok: true, db: "ok" } },
  "/v1/openapi.json": { status: 200, body: { openapi: "3.1.0", info: { title: "Archway" } } },
  "/mcp/manifest": {
    status: 200,
    body: { schema: "archway.mcp.v1", tools: [{ name: "reviews_config_export" }] },
  },
  "/v1/admin/setup": {
    status: 200,
    body: { tenantId: TENANT, host: { kind: "shopify" }, actorRole: "lead" },
  },
};

const PROBE_PATHS = ["/healthz", "/readyz", "/v1/openapi.json", "/mcp/manifest"];

interface RawRoute {
  readonly type: string;
  readonly body: string;
  readonly status?: number;
}

/**
 * A loopback API that answers each path with a raw body and content type, 404 otherwise, so a
 * test can send what a proxy might: an HTML page, bad JSON, or `{"ok":false}` behind a 200. A
 * route given as a list answers its entries in turn. Records each path it is asked for.
 */
async function rawApi(routes: Record<string, RawRoute | readonly RawRoute[]>) {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    const route = routes[path];
    const turn = seen.filter((p) => p === path).length;
    seen.push(path);
    req.resume();
    const answer: RawRoute =
      route === undefined
        ? { status: 404, type: "application/json", body: "{}" }
        : "body" in route
          ? route
          : route[Math.min(turn, route.length - 1)]!;
    res.statusCode = answer.status ?? 200;
    res.setHeader("content-type", answer.type);
    res.end(answer.body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

const jsonRoute = (status: number, body: unknown): RawRoute => ({
  status,
  type: "application/json; charset=utf-8",
  body: JSON.stringify(body),
});

const jsonRoutes = (routes: FakeRoutes) =>
  Object.fromEntries(
    Object.entries(routes).map(([path, route]) => [path, jsonRoute(route.status, route.body)]),
  );

const HTML = { type: "text/html; charset=utf-8", body: "<!doctype html><title>Studio</title>" };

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
      api_openapi: "pass",
      mcp_manifest: "pass",
      admin_auth: "pass",
    });
    expect(api.seen.map((r) => `${r.method} ${r.path}`)).toEqual([
      ...PROBE_PATHS.map((path) => `GET ${path}`),
      "GET /v1/admin/setup",
    ]);
    // Only the admin route gets credentials.
    expect(api.seen.map((r) => r.headers.authorization ?? null)).toEqual([
      null,
      null,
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
    expect(api.seen.map((r) => r.path)).toEqual(PROBE_PATHS);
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
    // A person runs doctor, so the setup route (person only) accepts it.
    expect(setup.headers["x-archway-actor-kind"]).toBe("person");
    expect(setup.headers["x-archway-admin-signature"]).toMatch(/\S{16,}/);
    expect(result.stdout).not.toContain(HMAC_SECRET);
  });

  const PROBES = [
    ["api_health", "/healthz"],
    ["api_ready", "/readyz"],
    ["api_openapi", "/v1/openapi.json"],
    ["mcp_manifest", "/mcp/manifest"],
    ["admin_auth", "/v1/admin/setup"],
  ] as const;
  const BAD_BODIES = [
    ["an HTML page", HTML, /text\/html.*not JSON/],
    ["invalid JSON", { type: "application/json", body: "{oops" }, /invalid JSON/],
    ['{"ok":false}', { type: "application/json", body: '{"ok":false}' }, /expected receipt/],
    ["{}", { type: "application/json", body: "{}" }, /expected receipt/],
  ] as const;

  it.each(PROBES.flatMap(([id, path]) => BAD_BODIES.map((bad) => [id, path, ...bad] as const)))(
    "fails %s when %s answers HTTP 200 with %s",
    async (id, path, _label, body, message) => {
      const api = await rawApi({ ...jsonRoutes(HEALTHY), [path]: body });
      const result = await runCliProcess(["doctor", "--url", api.url, "--json"], {
        env: { REVIEWS_ADMIN_TOKEN: TOKEN },
        cwd: tempDir(),
      });
      expect(result.exitCode).toBe(CLI_EXIT_CODES.VALIDATION_OR_AUDIT);
      const out = JSON.parse(result.stdout) as DoctorJson;
      expect(out.ok).toBe(false);
      const failed = out.checks.filter((check) => check.status === "fail");
      expect(failed.map((check) => check.id)).toEqual([id]);
      expect(failed[0]!.message).toMatch(message);
      expect(failed[0]!.message).toContain(`GET ${path}`);
    },
  );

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
  const importReport = {
    batchId: "b1",
    source: "import_yotpo",
    counts: { total: 2, created: 1, merged: 1, conflicts: 0, tombstoneSkipped: 0 },
    unmapped: [],
    conflicts: [],
    rejectedMediaUrls: [],
  };
  const preview = {
    id: "2f1c3e4d-0000-4000-8000-000000000001",
    rows: [
      {
        row: 1,
        action: "create",
        reason: "new",
        productId: "p-1",
        sourceVariantId: null,
        privateReply: false,
        rating: 5,
      },
      {
        row: 2,
        action: "hold",
        reason: "held_back",
        productId: null,
        sourceVariantId: "v-2",
        privateReply: true,
        rating: null,
      },
    ],
  };
  const routes: FakeRoutes = {
    "/v1/admin/imports/preview": { status: 200, body: preview },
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
      file_id: null,
      parts: 1,
      parts_skipped: 0,
      counts: { rows: 2, create: 1, hold: 1 },
      receipts: [preview],
    });

    const applied = await runCliProcess(
      ["migrate", "import", file, "--url", api.url, "--confirm-public-replies", "--json"],
      { env },
    );
    expect(applied.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(JSON.parse(applied.stdout)).toMatchObject({
      dry_run: false,
      parts: 1,
      counts: importReport.counts,
      receipts: [importReport],
    });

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

  const BAD_RECEIPTS = [
    ["an HTML page", HTML, /text\/html.*not JSON/],
    ["invalid JSON", { type: "application/json", body: "<html>" }, /invalid JSON/],
    ['{"ok":false}', { type: "application/json", body: '{"ok":false}' }, /expected receipt/],
    ["{}", { type: "application/json", body: "{}" }, /expected receipt/],
    ["null", { type: "application/json", body: "null" }, /expected receipt/],
    // The other route's receipt is not this route's receipt.
    ["a preview", { type: "application/json", body: JSON.stringify(preview) }, /expected receipt/],
  ] as const;

  it.each(BAD_RECEIPTS)(
    "exits 1 when the import answers HTTP 200 with %s",
    async (_label, body, message) => {
      const api = await rawApi({ "/v1/admin/imports": body });
      const result = await runCliProcess(
        ["migrate", "import", csvFile(YOTPO_CSV), "--url", api.url, "--json"],
        { env: { REVIEWS_ADMIN_TOKEN: TOKEN } },
      );
      expect(result.exitCode).toBe(CLI_EXIT_CODES.VALIDATION_OR_AUDIT);
      const { error } = JSON.parse(result.stdout) as { error: { code: string; message: string } };
      expect(error.code).toBe("UNEXPECTED_RESPONSE");
      expect(error.message).toMatch(message);
    },
  );

  it.each(BAD_RECEIPTS.filter(([label]) => label !== "a preview"))(
    "exits 1 when the dry-run preview answers HTTP 200 with %s",
    async (_label, body, message) => {
      const api = await rawApi({ "/v1/admin/imports/preview": body });
      const result = await runCliProcess(
        ["migrate", "import", csvFile(YOTPO_CSV), "--url", api.url, "--dry-run"],
        { env: { REVIEWS_ADMIN_TOKEN: TOKEN } },
      );
      expect(result.exitCode).toBe(CLI_EXIT_CODES.VALIDATION_OR_AUDIT);
      expect(JSON.parse(result.stdout).error.message).toMatch(message);
    },
  );

  const MALFORMED_RECEIPTS = [
    '{"batchId":"","counts":{"total":-2.5}}',
    '{"batchId":"   ","counts":{"total":1}}',
    '{"batchId":"b1","counts":{"total":1,"created":-1}}',
    '{"batchId":"b1","counts":{"total":1.5}}',
    '{"batchId":"b1","counts":{"total":1,"merged":0.5}}',
    '{"batchId":"b1","counts":{"total":1e999}}',
    '{"batchId":"b1","counts":{"total":9007199254740992}}',
    '{"batchId":"b1","counts":[]}',
    '{"batchId":"ok","counts":{"total":2,"created":"oops","merged":null}}',
    '{"batchId":"ok","counts":{"total":2,"created":1.5}}',
    '{"batchId":"ok","counts":{"total":2,"rejected":null}}',
    '{"batchId":"b1","counts":{"total":0,"note":"none new"}}',
    '{"batchId":"b1","counts":{"total":1,"merged":true}}',
    '{"batchId":"b1","counts":{"total":1,"merged":{}}}',
    '{"batchId":"b1","counts":{"created":1}}',
    // Counts one run cannot produce: more outcomes than rows, or a part larger than its outcome.
    '{"batchId":"ok","counts":{"total":0,"created":1}}',
    '{"batchId":"ok","counts":{"total":2,"created":2,"merged":2}}',
    '{"batchId":"ok","counts":{"total":2,"created":1,"publishedOnImport":2}}',
    '{"batchId":"ok","counts":{"total":3,"created":1,"merged":1,"unmapped":1,"tombstoneSkipped":1}}',
    '{"batchId":"ok","counts":{"total":2,"created":2,"publishedOnImport":1,"queuedForModeration":2}}',
    '{"batchId":"ok","counts":{"total":1,"queuedForModeration":2}}',
    '{"batchId":"ok","counts":{"total":2,"merged":1,"conflicts":2}}',
    '{"batchId":"ok","counts":{"total":2,"merged":1,"remoderationOpened":2}}',
    '{"batchId":"ok","counts":{"total":2,"merged":1,"conflictsOpened":2}}',
    '{"batchId":"ok","counts":{"total":1,"conflicts":2}}',
    '{"batchId":"ok","counts":{"total":1,"repliesDropped":2}}',
  ];

  it.each(MALFORMED_RECEIPTS)("exits 1 when the import receipt is %s", async (body) => {
    const api = await rawApi({ "/v1/admin/imports": { type: "application/json", body } });
    const result = await runCliProcess(
      ["migrate", "import", csvFile(YOTPO_CSV), "--url", api.url, "--json"],
      { env: { REVIEWS_ADMIN_TOKEN: TOKEN } },
    );
    expect(result.exitCode).toBe(CLI_EXIT_CODES.VALIDATION_OR_AUDIT);
    expect(JSON.parse(result.stdout).error.code).toBe("UNEXPECTED_RESPONSE");
  });

  /** A preview whose rows carry these row numbers. */
  const previewOf = (rows: readonly number[]) => ({
    id: "p",
    rows: rows.map((row) => ({ ...preview.rows[0], row })),
  });
  /** A preview route answering rows `offset + 1` to `offset + n`, as the server numbers a part. */
  const previewRoute = (n: number, offset = 0) =>
    jsonRoute(200, previewOf(Array.from({ length: n }, (_, i) => offset + i + 1)));

  const MALFORMED_PREVIEWS = [
    '{"id":"","rows":[null]}',
    '{"id":"p1","rows":[null]}',
    '{"id":"p1","rows":[1]}',
    '{"id":"p1","rows":[[]]}',
    '{"id":"  ","rows":[]}',
    '{"id":7,"rows":[]}',
    '{"id":"p","rows":[{}]}',
    '{"id":"p","rows":[{"action":"oops"}]}',
    // YOTPO_CSV has 2 records: its preview has 1 or 2 rows, each under its own number.
    JSON.stringify(previewOf([])),
    JSON.stringify(previewOf([1, 1])),
    JSON.stringify(previewOf([1, 2, 3])),
    ...[
      { row: 0 },
      { row: 1.5 },
      { row: "1" },
      { action: "oops" },
      { action: undefined },
      { reason: 7 },
      { reason: undefined },
      { productId: 7 },
      { productId: undefined },
      { sourceVariantId: 7 },
      { sourceVariantId: undefined },
      { privateReply: "no" },
      { privateReply: undefined },
      { rating: 3.5 },
      { rating: 0 },
      { rating: 6 },
      { rating: "5" },
      { rating: undefined },
    ].map((change) =>
      JSON.stringify({
        id: "p",
        rows: [
          {
            row: 1,
            action: "create",
            reason: "ok",
            productId: null,
            sourceVariantId: null,
            privateReply: false,
            rating: 5,
            ...change,
          },
        ],
      }),
    ),
  ];

  it.each(MALFORMED_PREVIEWS)("exits 1 when the dry-run preview is %s", async (body) => {
    const api = await rawApi({ "/v1/admin/imports/preview": { type: "application/json", body } });
    const result = await runCliProcess(
      ["migrate", "import", csvFile(YOTPO_CSV), "--url", api.url, "--dry-run", "--json"],
      { env: { REVIEWS_ADMIN_TOKEN: TOKEN } },
    );
    expect(result.exitCode).toBe(CLI_EXIT_CODES.VALIDATION_OR_AUDIT);
    expect(JSON.parse(result.stdout).error.code).toBe("UNEXPECTED_RESPONSE");
  });

  it.each([
    { total: 2, created: 2, publishedOnImport: 2, mediaNotImported: 6 },
    { total: 1, created: 1, queuedForModeration: 1, videosNotImported: 4 },
    {
      total: 6,
      created: 2,
      publishedOnImport: 1,
      queuedForModeration: 1,
      merged: 2,
      remoderationOpened: 2,
      conflictsOpened: 2,
      conflicts: 1,
      tombstoneSkipped: 1,
      unmapped: 1,
      mediaNotImported: 20,
      videosNotImported: 9,
      repliesDropped: 6,
    },
  ])("accepts a receipt whose counts add up: %j", async (counts) => {
    const receipt = { batchId: "ok", counts };
    const api = await rawApi({ "/v1/admin/imports": jsonRoute(200, receipt) });
    // Six records, so a receipt may count up to six rows.
    const result = await runCliProcess(
      ["migrate", "import", csvFile(longExport(6)), "--url", api.url, "--json"],
      { env: { REVIEWS_ADMIN_TOKEN: TOKEN } },
    );
    expect(result.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(JSON.parse(result.stdout).counts).toEqual(counts);
  });

  it("bounds each part's preview by the records that part sent", async () => {
    const text = longExport(IMPORT_PART_ROWS + 10);
    const run = (api: { url: string }) =>
      runCliProcess(["migrate", "import", csvFile(text), "--url", api.url, "--dry-run", "--json"], {
        env: { REVIEWS_ADMIN_TOKEN: TOKEN },
      });

    const fits = await rawApi({
      "/v1/admin/imports/preview": [
        previewRoute(IMPORT_PART_ROWS),
        previewRoute(10, IMPORT_PART_ROWS),
      ],
    });
    const ok = await run(fits);
    expect(ok.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(JSON.parse(ok.stdout).counts).toEqual({
      rows: IMPORT_PART_ROWS + 10,
      create: IMPORT_PART_ROWS + 10,
    });

    // The second part sent 10 records, so an 11-row preview of it is not its preview.
    const over = await rawApi({
      "/v1/admin/imports/preview": [
        previewRoute(IMPORT_PART_ROWS),
        previewRoute(11, IMPORT_PART_ROWS),
      ],
    });
    const refused = await run(over);
    expect(over.seen).toHaveLength(2);
    expect(refused.exitCode).toBe(CLI_EXIT_CODES.VALIDATION_OR_AUDIT);
    expect(JSON.parse(refused.stdout).error).toMatchObject({
      code: "UNEXPECTED_RESPONSE",
      details: { parts: 2, parts_sent: 1 },
    });
  });

  it("accepts a receipt whose counts are all zero", async () => {
    const receipt = { batchId: "b1", counts: { total: 0, created: 0 } };
    const api = await rawApi({ "/v1/admin/imports": jsonRoute(200, receipt) });
    const result = await runCliProcess(
      ["migrate", "import", csvFile(YOTPO_CSV), "--url", api.url, "--json"],
      { env: { REVIEWS_ADMIN_TOKEN: TOKEN } },
    );
    expect(result.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(JSON.parse(result.stdout).counts).toEqual({ total: 0, created: 0 });
  });

  it.each([500, 502, 503, 400, 422])(
    "fails when a later part answers HTTP %i, even if its body names an already imported part",
    async (status) => {
      const completed = {
        error: {
          code: "internal",
          message: "boom",
          details: { reason: "import_batch_already_completed" },
        },
      };
      const api = await rawApi({
        "/v1/admin/imports": [jsonRoute(200, importReport), jsonRoute(status, completed)],
      });
      const result = await runCliProcess(
        ["migrate", "import", csvFile(longExport(IMPORT_PART_ROWS + 10)), "--url", api.url],
        { env: { REVIEWS_ADMIN_TOKEN: TOKEN } },
      );
      expect(api.seen).toHaveLength(2);
      expect(result.exitCode).not.toBe(CLI_EXIT_CODES.OK);
      const out = JSON.parse(result.stdout) as Record<string, unknown>;
      expect(out).not.toHaveProperty("parts_skipped");
      expect(out.error).toMatchObject({ details: { parts: 2, parts_sent: 1 } });
    },
  );

  it("fails when the first part answers HTTP 500 naming an already imported part", async () => {
    const completed = { error: "internal", detail: { reason: "import_batch_already_completed" } };
    const api = await rawApi({
      "/v1/admin/imports": [jsonRoute(500, completed), jsonRoute(200, importReport)],
    });
    const result = await runCliProcess(
      ["migrate", "import", csvFile(longExport(IMPORT_PART_ROWS + 10)), "--url", api.url],
      { env: { REVIEWS_ADMIN_TOKEN: TOKEN } },
    );
    expect(api.seen).toHaveLength(1);
    expect(result.exitCode).toBe(CLI_EXIT_CODES.UPSTREAM);
    expect(JSON.parse(result.stdout)).not.toHaveProperty("parts_skipped");
  });

  it.each([2, IMPORT_PART_ROWS + 2])(
    "sends a BOM-prefixed file of %i rows byte for byte as Studio does",
    async (rows) => {
      const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(longExport(rows))]);
      const studio = await studioUpload(bytes);
      expect(studio.fileId).toBe(createHash("sha256").update(bytes).digest("hex"));
      expect(studio.parts).toHaveLength(rows === 2 ? 1 : 2);
      expect(studio.parts.every((p) => !p.payload.startsWith("\uFEFF"))).toBe(true);

      const cli = splitCsvForImport(bytes.toString("utf8"));
      expect(cli).toEqual(studio.parts);
      expect(cli.map((p) => sha(p.payload))).toEqual(studio.parts.map((p) => sha(p.payload)));

      const api = await fakeApi(routes);
      const result = await runCliProcess(
        ["migrate", "import", csvFile(bytes.toString("utf8")), "--url", api.url, "--json"],
        { env: { REVIEWS_ADMIN_TOKEN: TOKEN } },
      );
      expect(result.exitCode).toBe(CLI_EXIT_CODES.OK);
      expect(JSON.parse(result.stdout)).toMatchObject({
        format: "yotpo",
        file_id: rows === 2 ? null : studio.fileId,
        parts: studio.parts.length,
      });
      const sent = api.seen.map((r) => JSON.parse(r.body) as { payload: string; part?: unknown });
      expect(sent.map(({ payload, part }) => (part ? { payload, part } : { payload }))).toEqual(
        studio.parts,
      );
    },
  );

  it("previews and dry-runs a BOM-prefixed export with its format detected", async () => {
    const file = csvFile(`\uFEFF${YOTPO_CSV}`);
    const offline = await runCliProcess(["migrate", "preview", file, "--json"]);
    expect(offline.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(JSON.parse(offline.stdout)).toMatchObject({
      format: "yotpo",
      formatDetected: true,
      totalRows: 2,
    });
    const api = await fakeApi(routes);
    const dry = await runCliProcess(["migrate", "import", file, "--url", api.url, "--dry-run"], {
      env: { REVIEWS_ADMIN_TOKEN: TOKEN },
    });
    expect(dry.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(JSON.parse(api.seen[0]!.body)).toEqual({ format: "yotpo", payload: YOTPO_CSV });
  });

  it("sends a long export in header-led parts at record ends and adds up the receipts", async () => {
    const text = longExport(IMPORT_PART_ROWS * 2 + 500);
    const file = csvFile(text);
    const api = await fakeApi(routes);
    const run = () =>
      runCliProcess(["migrate", "import", file, "--url", api.url, "--json"], {
        env: { REVIEWS_ADMIN_TOKEN: TOKEN },
      });
    const result = await run();
    expect(result.exitCode).toBe(CLI_EXIT_CODES.OK);

    const fileId = createHash("sha256").update(text).digest("hex");
    const sent = api.seen.map((r) => JSON.parse(r.body) as { payload: string; part: unknown });
    expect(sent.map((body) => body.part)).toEqual([
      { offset: 0, rows: 2000, of: 4500, fileId },
      { offset: 2000, rows: 2000, of: 4500, fileId },
      { offset: 4000, rows: 500, of: 4500, fileId },
    ]);
    // Each part reads as whole records under the header, and together they are the file.
    const header = text.slice(0, text.indexOf("\r\n") + 2);
    expect(sent.every((body) => body.payload.startsWith(header))).toBe(true);
    const records = sent.map((body) => parseCsv(body.payload));
    expect(records.map((part) => part.length)).toEqual([2000, 2000, 500]);
    expect(records.flat()).toEqual(parseCsv(text));
    expect(records[0]![0]!.review_content).toBe('Fits well,\nwashes "fine".');

    const keys = api.seen.map((r) => r.headers["idempotency-key"]);
    expect(new Set(keys).size).toBe(3);
    expect(JSON.parse(result.stdout)).toMatchObject({
      dry_run: false,
      file_id: fileId,
      parts: 3,
      parts_skipped: 0,
      counts: { total: 6, created: 3, merged: 3, conflicts: 0 },
      receipts: [importReport, importReport, importReport],
    });

    // A rerun sends the same parts with the same keys.
    await run();
    expect(api.seen.slice(3).map((r) => r.headers["idempotency-key"])).toEqual(keys);
    expect(api.seen.slice(3).map((r) => r.body)).toEqual(api.seen.slice(0, 3).map((r) => r.body));
  });

  it("cuts a file into the same parts Studio does, so the server knows parts either one sent", () => {
    const wide = "x".repeat(25_000);
    const files = [
      YOTPO_CSV,
      longExport(IMPORT_PART_ROWS * 2 + 500),
      longExport(40, "x".repeat(300)),
      longExport(100, wide), // 2.4 MiB: whole in both
      longExport(400, wide), // 9.5 MiB: parts by bytes
    ];
    for (const text of files) expect(splitCsvForImport(text)).toEqual(studioParts(text));
    // Small limits force many cuts, quoted line breaks included.
    const text = longExport(40, "x".repeat(300));
    const parts = splitCsvForImport(text, 7, 4_000);
    expect(parts).toEqual(studioParts(text, 7, 4_000));
    expect(parts.map((p) => p.part?.offset)).toEqual([0, 7, 14, 21, 28, 35]);
    expect(parts.flatMap((p) => parseCsv(p.payload))).toEqual(parseCsv(text));
  });

  it("resumes a long import: parts the server already has are skipped, the rest are sent", async () => {
    const file = csvFile(longExport(IMPORT_PART_ROWS + 10));
    const done = {
      status: 409,
      body: { error: "command_conflict", detail: { reason: "import_batch_already_completed" } },
    };
    const api = await fakeApi({ "/v1/admin/imports": done });
    const args = ["migrate", "import", file, "--url", api.url, "--json"];
    const env = { env: { REVIEWS_ADMIN_TOKEN: TOKEN } };

    const allDone = await runCliProcess(args, env);
    expect(allDone.exitCode).toBe(CLI_EXIT_CODES.CONFLICT);
    expect(api.seen).toHaveLength(2);

    const halfDone = await rawApi({
      "/v1/admin/imports": [jsonRoute(409, done.body), jsonRoute(200, importReport)],
    });
    const resumed = await runCliProcess(args.toSpliced(3, 2, "--url", halfDone.url), env);
    expect(halfDone.seen).toHaveLength(2);
    expect(resumed.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(JSON.parse(resumed.stdout)).toMatchObject({
      parts: 2,
      parts_skipped: 1,
      receipts: [importReport],
    });
  });
});
