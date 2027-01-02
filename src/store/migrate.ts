import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import type pg from "pg";

const MIGRATIONS_DIR = fileURLToPath(new URL("../../migrations/", import.meta.url));
// Held for the whole run, so two processes starting together apply each file once.
const LOCK_KEY = 7_283_450_123;

export interface MigrateResult {
  applied: string[];
}

/** An applied migration file whose contents no longer match the SHA-256 recorded when it ran. */
export class MigrationChecksumError extends Error {
  override readonly name = "MigrationChecksumError";
  readonly file: string;
  readonly expected: string;
  readonly actual: string;
  constructor(file: string, expected: string, actual: string) {
    super(
      `Migration ${file} changed after it was applied: recorded sha256 ${expected}, file sha256 ${actual}. ` +
        "Applied migrations are frozen; restore the file and put the change in a new migration.",
    );
    this.file = file;
    this.expected = expected;
    this.actual = actual;
  }
}

/** A recorded migration whose file is not in the packaged directory, found as one of three causes. */
export interface MissingMigration {
  readonly name: string;
  /** `renamed`: a packaged file that is not recorded has the recorded SHA-256. `ahead`: the name
   * sorts after every packaged file, so the database ran a newer release. `missing`: neither. */
  readonly cause: "renamed" | "ahead" | "missing";
  /** The packaged file holding the same contents, when `cause` is `renamed`. */
  readonly renamedTo?: string;
}

/** The database records migrations that the packaged migrations directory does not contain. */
export class MigrationHistoryError extends Error {
  override readonly name = "MigrationHistoryError";
  readonly missing: readonly MissingMigration[];
  constructor(missing: readonly MissingMigration[]) {
    const lines = missing.map((entry) =>
      entry.cause === "renamed"
        ? `  ${entry.name}: renamed to ${entry.renamedTo} (same SHA-256)`
        : entry.cause === "ahead"
          ? `  ${entry.name}: newer than every packaged migration`
          : `  ${entry.name}: missing from the packaged migrations`,
    );
    const ahead = missing.every((entry) => entry.cause === "ahead");
    super(
      `The database records ${missing.length} migration(s) this release does not ship:\n${lines.join("\n")}\n` +
        (ahead
          ? "The database was migrated by a newer release. Deploy that release or newer; do not run an older binary against it."
          : "Applied migrations are frozen. Restore each file under its recorded name, then put any change in a new migration."),
    );
    this.missing = missing;
  }
}

/**
 * Applies every `*.sql` file in `dir` that is not recorded yet, in name order, each in its own
 * transaction, and records each file's SHA-256. Before applying anything it refuses to run when a
 * recorded migration is not in `dir`, and checks every recorded file against its recorded hash and
 * refuses to run if one changed. A recorded file with no hash (applied before hashes were kept)
 * takes the current file's hash. A failing file rolls back and stops the run; earlier files stay
 * recorded.
 */
export async function migrate(pool: pg.Pool, dir: string = MIGRATIONS_DIR): Promise<MigrateResult> {
  const files = readdirSync(dir)
    .filter((name) => name.endsWith(".sql") && name !== "schema.sql")
    .toSorted()
    .map((name) => {
      const sql = readFileSync(join(dir, name), "utf8");
      return { name, sql, sha256: createHash("sha256").update(sql, "utf8").digest("hex") };
    });
  const client = await pool.connect();
  const applied: string[] = [];
  try {
    await client.query("select pg_advisory_lock($1)", [LOCK_KEY]);
    await client.query(
      "create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())",
    );
    await client.query("alter table schema_migrations add column if not exists sha256 text");
    const recorded = new Map(
      (
        await client.query<{ name: string; sha256: string | null }>(
          "select name, sha256 from schema_migrations",
        )
      ).rows.map((row) => [row.name, row.sha256]),
    );
    const packaged = new Set(files.map((file) => file.name));
    const newest = files.at(-1)?.name ?? "";
    const missing = [...recorded]
      .filter(([name]) => !packaged.has(name))
      .toSorted(([a], [b]) => (a < b ? -1 : 1))
      .map(([name, sha256]): MissingMigration => {
        const renamedTo = files.find(
          (file) => sha256 && file.sha256 === sha256 && !recorded.has(file.name),
        )?.name;
        if (renamedTo) return { name, cause: "renamed", renamedTo };
        return { name, cause: name > newest ? "ahead" : "missing" };
      });
    if (missing.length > 0) throw new MigrationHistoryError(missing);
    for (const file of files) {
      const expected = recorded.get(file.name);
      if (expected && expected !== file.sha256)
        throw new MigrationChecksumError(file.name, expected, file.sha256);
    }
    for (const file of files) {
      if (recorded.get(file.name) === null)
        await client.query(
          "update schema_migrations set sha256 = $2 where name = $1 and sha256 is null",
          [file.name, file.sha256],
        );
    }
    for (const file of files) {
      if (recorded.has(file.name)) continue;
      try {
        await client.query("begin");
        await client.query(file.sql);
        await client.query("insert into schema_migrations (name, sha256) values ($1, $2)", [
          file.name,
          file.sha256,
        ]);
        await client.query("commit");
      } catch (error) {
        await client.query("rollback");
        throw error;
      }
      applied.push(file.name);
    }
  } finally {
    await client.query("select pg_advisory_unlock($1)", [LOCK_KEY]).catch(() => {});
    client.release();
  }
  return { applied };
}
