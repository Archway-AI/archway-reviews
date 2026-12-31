// Static PostgreSQL 18 / RLS / SECURITY DEFINER / grant-app-role / tenant-scope contract CLI.
// Runs in static CI (verify-static-and-admin) without requiring a live Postgres instance.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { checkDbContracts, type DbContractViolation } from "./check-db-contracts-lib.ts";

const CODE_EXTS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs", ".sql"]);

function* walkCodeFiles(dir: string): Generator<string> {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const info = statSync(full);
    if (info.isDirectory()) {
      if (name === "node_modules" || name === "dist" || name === ".git") continue;
      yield* walkCodeFiles(full);
    } else {
      for (const ext of CODE_EXTS) {
        if (name.endsWith(ext)) {
          yield full;
          break;
        }
      }
    }
  }
}

export function checkRepoDbContracts(repoRoot: string): DbContractViolation[] {
  const codeFiles = new Map<string, string>();
  for (const dir of ["src", "scripts"]) {
    for (const full of walkCodeFiles(join(repoRoot, dir))) {
      const rel = relative(repoRoot, full).split(sep).join("/");
      codeFiles.set(rel, readFileSync(full, "utf8"));
    }
  }

  const migrationsDir = join(repoRoot, "migrations");
  const migrations = new Map<string, string>();
  let schemaSql: string | null = null;
  if (existsSync(migrationsDir) && statSync(migrationsDir).isDirectory()) {
    for (const name of readdirSync(migrationsDir)) {
      if (!name.endsWith(".sql")) continue;
      const body = readFileSync(join(migrationsDir, name), "utf8");
      if (name === "schema.sql") {
        schemaSql = body;
      } else {
        migrations.set(name, body);
      }
    }
  }

  const grantPath = join(repoRoot, "scripts", "grant-app-role.sql");
  const grantAppRoleSql = existsSync(grantPath) ? readFileSync(grantPath, "utf8") : null;

  return checkDbContracts({ codeFiles, migrations, schemaSql, grantAppRoleSql });
}

function parseRootArg(argv: readonly string[], defaultRoot: string): string {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--root") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) throw new Error("Missing value for --root");
      return resolve(value);
    }
  }
  return defaultRoot;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const repoRoot = parseRootArg(process.argv.slice(2), defaultRoot);
  const violations = checkRepoDbContracts(repoRoot);
  for (const v of violations) {
    console.error(`${v.file}: ${v.detail} (${v.rule})`);
  }
  if (violations.length > 0) process.exit(1);
  console.log("db contracts ok");
}
