import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import pg from "pg";
import type { TestProject } from "vitest/node";
import { migrate } from "../../src/store/migrate.ts";
import { filesNeedingDatabase } from "../../vitest.config.ts";
import { findPgBin } from "./pg-discovery.ts";

declare module "vitest" {
  export interface ProvidedContext {
    pgAdminUrl: string;
    pgTemplate: string;
  }
}

function noop(): void {}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

const TEST_ROOT = resolvePath(import.meta.dirname, "..");

// A shell that forwards LC_CTYPE=UTF-8 (macOS over SSH) makes initdb on Linux refuse to start with
// "invalid locale settings", so the test server runs in the C locale whatever the caller sets.
const PG_ENV = { ...process.env, LC_ALL: "C", LANG: "C" };

/**
 * Runs a PostgreSQL tool quietly. On failure it prints the tool's stderr, and the server log when
 * `serverLog` is given (pg_ctl writes the server's own startup error there), then throws with the
 * same text.
 */
function runPgTool(bin: string, tool: string, args: string[], serverLog?: () => string): void {
  try {
    execFileSync(join(bin, tool), args, { env: PG_ENV, stdio: "pipe" });
  } catch (error) {
    const stderr = String((error as { stderr?: Buffer }).stderr ?? "").trim();
    const server = serverLog?.().trim() ?? "";
    const message = [
      `${tool} failed: ${(error as Error).message.split("\n")[0]}`,
      stderr && `${tool} stderr:\n${stderr}`,
      server && `server log:\n${server}`,
    ]
      .filter(Boolean)
      .join("\n");
    console.error(message);
    throw Object.assign(new Error(message), { stack: message });
  }
}

/** The selected test files that read the database. Every file, when that cannot be known. */
async function selectedDatabaseFiles(project: TestProject): Promise<string[]> {
  const { vitest } = project;
  // Watch mode can select a database test later, so it always gets the database.
  if (vitest.config.watch) return ["(watch mode)"];
  const filters = (vitest as unknown as { filenamePattern?: string[] }).filenamePattern;
  const specs = await vitest.globTestSpecifications(filters);
  return filesNeedingDatabase(
    specs.map((spec) => spec.moduleId),
    TEST_ROOT,
  );
}

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const databaseFiles = await selectedDatabaseFiles(project);
  // Pure domain and unit files run without PostgreSQL, so none is started or required for them.
  if (databaseFiles.length === 0) return async () => {};

  let adminUrl = process.env.TEST_DATABASE_URL ?? "";
  let stopServer: () => void = noop;

  if (!adminUrl) {
    const bin = findPgBin();
    if (!bin) {
      const message =
        `PostgreSQL 16+ is required by ${databaseFiles.length} selected test file(s), ` +
        `for example ${databaseFiles[0]}, but no initdb/pg_ctl was found. Install PostgreSQL ` +
        "(brew install postgresql@18), set PG_BIN to its bin directory, or set " +
        "TEST_DATABASE_URL to a throwaway server. Files that need no database run without it: " +
        "pnpm vitest run test/domain/<file>.";
      console.error(message);
      // Vitest 5 fails while source-mapping a globalSetup stack, which would bury the message.
      throw Object.assign(new Error(message), { stack: message });
    }
    const dir = mkdtempSync(join(tmpdir(), "archway-reviews-pg-"));
    const data = join(dir, "data");
    const port = await freePort();
    runPgTool(bin, "initdb", [
      "-D",
      data,
      "-U",
      "postgres",
      "--auth=trust",
      "-E",
      "UTF8",
      "--no-locale",
      "--no-sync",
    ]);
    const log = join(dir, "server.log");
    runPgTool(
      bin,
      "pg_ctl",
      [
        "-D",
        data,
        "-w",
        "-l",
        log,
        "-o",
        `-p ${port} -h 127.0.0.1 -k ${dir} -c fsync=off -c synchronous_commit=off -c full_page_writes=off`,
        "start",
      ],
      () => (existsSync(log) ? readFileSync(log, "utf8") : ""),
    );
    adminUrl = `postgres://postgres@127.0.0.1:${port}/postgres`;
    stopServer = () => {
      try {
        execFileSync(join(bin, "pg_ctl"), ["-D", data, "-m", "immediate", "stop"], {
          env: PG_ENV,
          stdio: "ignore",
        });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
  }

  const template = `reviews_template_${process.pid}_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`create database ${template}`);
  const url = new URL(adminUrl);
  url.pathname = `/${template}`;
  const templatePool = new pg.Pool({ connectionString: url.toString(), max: 1 });
  await migrate(templatePool);
  await templatePool.end();

  project.provide("pgAdminUrl", adminUrl);
  project.provide("pgTemplate", template);

  return async () => {
    try {
      await admin.query(`drop database if exists ${template} with (force)`);
    } finally {
      await admin.end();
      stopServer();
    }
  };
}
