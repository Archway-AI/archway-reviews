import { execFile } from "node:child_process";
import {
  accessSync,
  chmodSync,
  constants,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const SCRIPT_PATH = resolve(import.meta.dirname, "../../scripts/demo-live.sh");

interface ExecResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

async function runDemo(args: readonly string[], env: NodeJS.ProcessEnv): Promise<ExecResult> {
  try {
    const { stdout, stderr } = await execFileAsync("bash", [SCRIPT_PATH, ...args], {
      env,
      timeout: 15_000,
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const err = error as { code?: number; stdout?: string; stderr?: string };
    return {
      code: typeof err.code === "number" ? err.code : 1,
      stdout: err.stdout ?? "",
      stderr: err.stderr ?? "",
    };
  }
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

function findExecutable(name: string): string {
  for (const dir of (process.env.PATH ?? "").split(delimiter).filter(Boolean)) {
    const candidate = join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // continue searching PATH
    }
  }
  throw new Error(`Required executable not found on PATH: ${name}`);
}

function createJqOnlyBinDir(baseDir: string): string {
  const binDir = join(baseDir, "jq-only-bin");
  mkdirSync(binDir, { recursive: true });
  for (const tool of [
    "bash",
    "cat",
    "curl",
    "date",
    "dirname",
    "grep",
    "jq",
    "mktemp",
    "rm",
    "tail",
    "tr",
  ]) {
    symlinkSync(findExecutable(tool), join(binDir, tool));
  }
  return binDir;
}

describe("scripts/demo-live.sh", () => {
  const cleanupPaths: string[] = [];
  const servers: ReturnType<typeof createServer>[] = [];

  afterEach(async () => {
    for (const server of servers.splice(0)) {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
    for (const dir of cleanupPaths.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prints usage and exits 0 for --help", async () => {
    const res = await runDemo(["--help"], process.env);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("Usage: ./scripts/demo-live.sh");
    expect(res.stdout).toContain("/readyz");
  });

  it("fails with an actionable message when /readyz is not ready", async () => {
    const server = createServer((_req, res) => {
      sendJson(res, 503, { ok: false, db: "unavailable" });
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP server address");

    const dir = mkdtempSync(join(tmpdir(), "reviews-demo-notready-"));
    cleanupPaths.push(dir);
    const envFile = join(dir, ".env");
    writeFileSync(envFile, "PORT=3000\n", "utf8");

    const res = await runDemo(
      ["--env-file", envFile, "--api-url", `http://127.0.0.1:${addr.port}`],
      process.env,
    );
    expect(res.code).not.toBe(0);
    expect(res.stderr).toContain("/readyz");
    expect(res.stderr).toContain("docker compose up -d --build --wait");
  });

  it("provisions via psql, submits a unique review per run, reads it back, and redacts secrets", async () => {
    const submittedBodies: string[] = [];
    const storedReviews: Array<Record<string, unknown>> = [];
    const capturedSqls: string[] = [];
    const capturedPgEnvs: string[] = [];
    let counter = 0;

    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "POST" && url.pathname === "/_psql-capture") {
        capturedPgEnvs.push(String(req.headers["x-pg-env"] ?? ""));
        capturedSqls.push(await readBody(req));
        sendJson(res, 200, { ok: true });
        return;
      }
      if (req.method === "GET" && url.pathname === "/readyz") {
        sendJson(res, 200, { ok: true, db: "ok" });
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/pk_demo_local_reviews_v1/reviews") {
        const parsed = JSON.parse(await readBody(req)) as Record<string, unknown>;
        counter += 1;
        const reviewId = `00000000-0000-4000-8000-00000000000${counter}`;
        submittedBodies.push(String(parsed.body ?? ""));
        storedReviews.unshift({
          id: reviewId,
          productId: parsed.productId,
          rating: parsed.rating,
          title: parsed.title,
          body: parsed.body,
          authorName: parsed.authorDisplayName,
        });
        sendJson(res, 201, { reviewId, state: "published", uploadToken: "tok_demo" });
        return;
      }
      if (
        req.method === "GET" &&
        url.pathname === "/v1/pk_demo_local_reviews_v1/products/prod-001/reviews"
      ) {
        sendJson(res, 200, {
          reviews: storedReviews,
          summary: { count: storedReviews.length, averageRating: 5 },
        });
        return;
      }
      sendJson(res, 404, { error: "not_found" });
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP server address");

    const dir = mkdtempSync(join(tmpdir(), "reviews-demo-live-"));
    cleanupPaths.push(dir);
    const envFile = join(dir, ".env");
    const secretPw = "super_secret_pg_password_999";
    writeFileSync(
      envFile,
      [
        `PORT=${addr.port}`,
        "POSTGRES_PORT=5442",
        "POSTGRES_DB=reviews",
        "POSTGRES_USER=postgres",
        `POSTGRES_PASSWORD=${secretPw}`,
        `MIGRATION_DATABASE_URL=postgresql://postgres:${secretPw}@127.0.0.1:5442/reviews`,
      ].join("\n") + "\n",
      "utf8",
    );

    const stubDocker = join(dir, "docker");
    writeFileSync(stubDocker, "#!/usr/bin/env bash\nexit 1\n", "utf8");
    chmodSync(stubDocker, 0o755);

    const stubPsql = join(dir, "psql");
    writeFileSync(
      stubPsql,
      [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        `curl -fsS -X POST "http://127.0.0.1:${addr.port}/_psql-capture" -H "x-pg-env: \${PGHOST:-}|\${PGPORT:-}|\${PGUSER:-}|\${PGDATABASE:-}|\${PGPASSWORD:-}" --data-binary @- >/dev/null`,
        'echo "11111111-1111-4111-8111-111111111111|pk_demo_local_reviews_v1"',
      ].join("\n") + "\n",
      "utf8",
    );
    chmodSync(stubPsql, 0o755);

    const cleanEnv: NodeJS.ProcessEnv = {
      PATH: `${dir}:${dirname(process.execPath)}:${process.env.PATH ?? ""}`,
      HOME: process.env.HOME ?? dir,
      TMPDIR: dir,
    };

    const run1 = await runDemo(["--env-file", envFile], cleanEnv);
    expect(run1.code).toBe(0);
    expect(run1.stdout).toContain("Live local demo succeeded.");
    expect(run1.stdout).toContain("pk_demo_local_reviews_v1");
    expect(run1.stdout).toContain("00000000-0000-4000-8000-000000000001");
    expect(run1.stdout).toContain("curl -fsS -X POST");
    expect(run1.stdout).not.toContain(secretPw);
    expect(run1.stderr).not.toContain(secretPw);

    expect(capturedSqls).toHaveLength(1);
    expect(capturedSqls[0]).toContain("demo-local.example.com");
    expect(capturedSqls[0]).toContain("app.workspace_id");
    expect(capturedSqls[0]).toContain('"auto_publish_clean":true');
    expect(capturedPgEnvs[0]).toBe(`127.0.0.1|5442|postgres|reviews|${secretPw}`);

    const run2 = await runDemo(["--env-file", envFile], cleanEnv);
    expect(run2.code).toBe(0);
    expect(submittedBodies).toHaveLength(2);
    expect(submittedBodies[0]).not.toBe(submittedBodies[1]);
  });

  it("fails if a published review is missing from the GET read-back", async () => {
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/readyz") {
        sendJson(res, 200, { ok: true, db: "ok" });
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/pk_existing_demo_key_1234/reviews") {
        sendJson(res, 201, {
          reviewId: "22222222-2222-4222-8222-222222222222",
          state: "published",
        });
        return;
      }
      if (
        req.method === "GET" &&
        url.pathname === "/v1/pk_existing_demo_key_1234/products/prod-001/reviews"
      ) {
        sendJson(res, 200, { reviews: [], summary: { count: 0, averageRating: null } });
        return;
      }
      sendJson(res, 404, { error: "not_found" });
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP server address");

    const dir = mkdtempSync(join(tmpdir(), "reviews-demo-missing-"));
    cleanupPaths.push(dir);
    const envFile = join(dir, ".env");
    writeFileSync(envFile, "", "utf8");

    const res = await runDemo(
      [
        "--env-file",
        envFile,
        "--api-url",
        `http://127.0.0.1:${addr.port}`,
        "--public-key",
        "pk_existing_demo_key_1234",
      ],
      process.env,
    );
    expect(res.code).not.toBe(0);
    expect(res.stderr).toContain("22222222-2222-4222-8222-222222222222");
  });

  it("fails closed when the default auto-publish demo tenant unexpectedly returns state pending", async () => {
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/readyz") {
        sendJson(res, 200, { ok: true, db: "ok" });
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/pk_demo_local_reviews_v1/reviews") {
        sendJson(res, 201, {
          reviewId: "33333333-3333-4333-8333-333333333333",
          state: "pending",
        });
        return;
      }
      if (
        req.method === "GET" &&
        url.pathname === "/v1/pk_demo_local_reviews_v1/products/prod-001/reviews"
      ) {
        sendJson(res, 200, { reviews: [], summary: { count: 0, averageRating: null } });
        return;
      }
      sendJson(res, 404, { error: "not_found" });
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP server address");

    const dir = mkdtempSync(join(tmpdir(), "reviews-demo-default-pending-"));
    cleanupPaths.push(dir);
    const envFile = join(dir, ".env");
    writeFileSync(envFile, `PORT=${addr.port}\n`, "utf8");

    const stubDocker = join(dir, "docker");
    writeFileSync(stubDocker, "#!/usr/bin/env bash\nexit 1\n", "utf8");
    chmodSync(stubDocker, 0o755);

    const stubPsql = join(dir, "psql");
    writeFileSync(
      stubPsql,
      [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        "cat >/dev/null",
        'echo "11111111-1111-4111-8111-111111111111|pk_demo_local_reviews_v1"',
      ].join("\n") + "\n",
      "utf8",
    );
    chmodSync(stubPsql, 0o755);

    const cleanEnv: NodeJS.ProcessEnv = {
      PATH: `${dir}:${dirname(process.execPath)}:${process.env.PATH ?? ""}`,
      HOME: process.env.HOME ?? dir,
      TMPDIR: dir,
    };

    const res = await runDemo(["--env-file", envFile], cleanEnv);
    expect(res.code).toBe(1);
    expect(res.stdout).not.toContain("Live local demo succeeded.");
    expect(res.stderr).toContain("published");
    expect(res.stderr).toContain("pending");
    expect(res.stderr).toContain("33333333-3333-4333-8333-333333333333");
  });

  it("prints an explicit moderation message when an existing --public-key tenant returns state pending", async () => {
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/readyz") {
        sendJson(res, 200, { ok: true, db: "ok" });
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/pk_moderated_demo_key_5678/reviews") {
        sendJson(res, 201, {
          reviewId: "44444444-4444-4444-8444-444444444444",
          state: "pending",
        });
        return;
      }
      if (
        req.method === "GET" &&
        url.pathname === "/v1/pk_moderated_demo_key_5678/products/prod-001/reviews"
      ) {
        sendJson(res, 200, { reviews: [], summary: { count: 0, averageRating: null } });
        return;
      }
      sendJson(res, 404, { error: "not_found" });
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP server address");

    const dir = mkdtempSync(join(tmpdir(), "reviews-demo-moderated-"));
    cleanupPaths.push(dir);
    const envFile = join(dir, ".env");
    writeFileSync(envFile, "", "utf8");

    const res = await runDemo(
      [
        "--env-file",
        envFile,
        "--api-url",
        `http://127.0.0.1:${addr.port}`,
        "--public-key",
        "pk_moderated_demo_key_5678",
      ],
      process.env,
    );
    expect(res.code).toBe(0);
    expect(res.stdout).toContain(
      "Review submitted for moderation (state=pending; public readback not expected until approved).",
    );
    expect(res.stdout).toContain("44444444-4444-4444-8444-444444444444");
    expect(res.stdout).not.toContain("Live local demo succeeded.");
    expect(res.stdout).not.toContain("reviewIdFound");
  });

  it("fails closed in the jq fallback path when a published review is absent from GET read-back", async () => {
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/readyz") {
        sendJson(res, 200, { ok: true, db: "ok" });
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/pk_jq_missing_key_1234/reviews") {
        sendJson(res, 201, {
          reviewId: "55555555-5555-4555-8555-555555555555",
          state: "published",
        });
        return;
      }
      if (
        req.method === "GET" &&
        url.pathname === "/v1/pk_jq_missing_key_1234/products/prod-001/reviews"
      ) {
        sendJson(res, 200, {
          reviews: [
            {
              id: "99999999-9999-4999-8999-999999999999",
              productId: "prod-001",
              rating: 5,
            },
          ],
          summary: { count: 1, averageRating: 5 },
        });
        return;
      }
      sendJson(res, 404, { error: "not_found" });
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP server address");

    const dir = mkdtempSync(join(tmpdir(), "reviews-demo-jq-missing-"));
    cleanupPaths.push(dir);
    const binDir = createJqOnlyBinDir(dir);
    const envFile = join(dir, ".env");
    writeFileSync(envFile, "", "utf8");

    const res = await runDemo(
      [
        "--env-file",
        envFile,
        "--api-url",
        `http://127.0.0.1:${addr.port}`,
        "--public-key",
        "pk_jq_missing_key_1234",
      ],
      {
        PATH: binDir,
        HOME: dir,
        TMPDIR: dir,
      },
    );
    expect(res.code).not.toBe(0);
    expect(res.stdout).not.toContain("Live local demo succeeded.");
    expect(res.stdout).not.toContain("reviewIdFound");
    expect(res.stderr).toContain("55555555-5555-4555-8555-555555555555");
  });

  it("succeeds in the jq fallback path when the published review is present in GET read-back", async () => {
    const reviewId = "66666666-6666-4666-8666-666666666666";
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/readyz") {
        sendJson(res, 200, { ok: true, db: "ok" });
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/pk_jq_ok_key_1234/reviews") {
        sendJson(res, 201, { reviewId, state: "published" });
        return;
      }
      if (
        req.method === "GET" &&
        url.pathname === "/v1/pk_jq_ok_key_1234/products/prod-001/reviews"
      ) {
        sendJson(res, 200, {
          reviews: [{ id: reviewId, productId: "prod-001", rating: 5 }],
          summary: { count: 1, averageRating: 5 },
        });
        return;
      }
      sendJson(res, 404, { error: "not_found" });
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP server address");

    const dir = mkdtempSync(join(tmpdir(), "reviews-demo-jq-ok-"));
    cleanupPaths.push(dir);
    const binDir = createJqOnlyBinDir(dir);
    const envFile = join(dir, ".env");
    writeFileSync(envFile, "", "utf8");

    const res = await runDemo(
      [
        "--env-file",
        envFile,
        "--api-url",
        `http://127.0.0.1:${addr.port}`,
        "--public-key",
        "pk_jq_ok_key_1234",
      ],
      {
        PATH: binDir,
        HOME: dir,
        TMPDIR: dir,
      },
    );
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("Live local demo succeeded.");
    expect(res.stdout).toContain('"reviewIdFound": true');
    expect(res.stdout).toContain(reviewId);
  });
});
