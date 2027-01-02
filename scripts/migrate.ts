import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { migrate } from "../src/store/migrate.ts";

const MIGRATIONS_DIR = fileURLToPath(new URL("../migrations/", import.meta.url));

/**
 * One line for the operator: the PostgreSQL SQLSTATE (or Node error code) and message. It never
 * holds the connection string or any `user:password@` credentials, and leaves out `detail`,
 * which can quote row values.
 */
export function describeMigrationError(error: unknown, connectionString: string): string {
  const code =
    error && typeof error === "object" && "code" in error && typeof error.code === "string"
      ? error.code
      : undefined;
  const raw = error instanceof Error ? error.message : String(error);
  const message = raw
    .replaceAll(connectionString, "[DATABASE_URL]")
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1[redacted]@");
  return code ? `${code}: ${message}` : message;
}

/** The first file the runner has not recorded. After a SQL error, that is the file that failed. */
async function firstUnappliedMigration(connectionString: string): Promise<string | undefined> {
  const pool = new pg.Pool({ connectionString, max: 1 });
  try {
    const { rows } = await pool.query<{ name: string }>("select name from schema_migrations");
    const done = new Set(rows.map((row) => row.name));
    return readdirSync(MIGRATIONS_DIR)
      .filter((name) => name.endsWith(".sql") && name !== "schema.sql")
      .toSorted()
      .find((name) => !done.has(name));
  } catch {
    return undefined;
  } finally {
    await pool.end();
  }
}

async function main(connectionString: string) {
  const pool = new pg.Pool({ connectionString, max: 1 });
  try {
    console.log(JSON.stringify(await migrate(pool, MIGRATIONS_DIR)));
  } finally {
    await pool.end();
  }
}

if (import.meta.main) {
  const connectionString = process.env.DATABASE_URL?.trim() ?? "";
  if (!connectionString) {
    console.error("Migration failed: DATABASE_URL is not set.");
    process.exitCode = 1;
  } else {
    try {
      await main(connectionString);
    } catch (error) {
      console.error(`Migration failed: ${describeMigrationError(error, connectionString)}`);
      // A server-side error (it carries a severity) means the connection worked and a file failed.
      if (error instanceof pg.DatabaseError) {
        const file = await firstUnappliedMigration(connectionString);
        if (file) console.error(`Failing migration: migrations/${file} (rolled back)`);
      }
      process.exitCode = 1;
    }
  }
}
