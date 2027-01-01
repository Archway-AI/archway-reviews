import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * The PostgreSQL bin directory holding `initdb` and `pg_ctl`, or null. `PG_BIN` is authoritative
 * when set: a wrong path is never replaced by a server found elsewhere.
 */
export function findPgBin(env: NodeJS.ProcessEnv = process.env): string | null {
  const candidates: string[] = [];
  if (env.PG_BIN) {
    candidates.push(env.PG_BIN);
  } else {
    try {
      const postgres = execFileSync("which", ["postgres"], { encoding: "utf8" }).trim();
      if (postgres) candidates.push(dirname(realpathSync(postgres)));
    } catch {}
    // Newest supported major first. PostgreSQL 16 is the oldest supported server; CI runs 18.
    for (const major of [18, 17, 16]) {
      candidates.push(
        `/opt/homebrew/opt/postgresql@${major}/bin`,
        `/usr/local/opt/postgresql@${major}/bin`,
        `/usr/lib/postgresql/${major}/bin`,
      );
    }
  }
  return (
    candidates.find((dir) => existsSync(join(dir, "initdb")) && existsSync(join(dir, "pg_ctl"))) ??
    null
  );
}
