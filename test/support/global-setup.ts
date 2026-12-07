// Starts one throwaway Postgres for the whole run (or uses TEST_DATABASE_URL), builds a template
// database with every migration applied, and shares both with the test files through `provide`.
// Each test file then clones the template, so files never share rows.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import pg from "pg";
import type { TestProject } from "vitest/node";
import { migrate } from "../../src/store/migrate.ts";

declare module "vitest" {
  export interface ProvidedContext {
    pgAdminUrl: string;
    pgTemplate: string;
  }
}

function noop(): void {}

function findPgBin(): string {
  const candidates: string[] = [];
  if (process.env.PG_BIN) candidates.push(process.env.PG_BIN);
  try {
    const postgres = execFileSync("which", ["postgres"], { encoding: "utf8" }).trim();
    if (postgres) candidates.push(dirname(realpathSync(postgres)));
  } catch {
    // not on PATH; fall through to the Homebrew locations
  }
  candidates.push("/opt/homebrew/opt/postgresql@17/bin", "/usr/lib/postgresql/17/bin");
  for (const dir of candidates) {
    if (existsSync(join(dir, "initdb")) && existsSync(join(dir, "pg_ctl"))) return dir;
  }
  throw new Error(
    "No Postgres binaries found. Install Postgres (brew install postgresql@17), set PG_BIN to its bin " +
      "directory, or set TEST_DATABASE_URL to a throwaway server.",
  );
}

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

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  let adminUrl = process.env.TEST_DATABASE_URL ?? "";
  let stopServer: () => void = noop;

  if (!adminUrl) {
    const bin = findPgBin();
    const dir = mkdtempSync(join(tmpdir(), "archway-reviews-pg-"));
    const data = join(dir, "data");
    const port = await freePort();
    execFileSync(
      join(bin, "initdb"),
      ["-D", data, "-U", "postgres", "--auth=trust", "-E", "UTF8", "--no-sync"],
      { stdio: "ignore" },
    );
    execFileSync(
      join(bin, "pg_ctl"),
      [
        "-D",
        data,
        "-w",
        "-l",
        join(dir, "server.log"),
        "-o",
        `-p ${port} -h 127.0.0.1 -k ${dir} -c fsync=off -c synchronous_commit=off -c full_page_writes=off`,
        "start",
      ],
      { stdio: "ignore" },
    );
    adminUrl = `postgres://postgres@127.0.0.1:${port}/postgres`;
    stopServer = () => {
      try {
        execFileSync(join(bin, "pg_ctl"), ["-D", data, "-m", "immediate", "stop"], {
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
