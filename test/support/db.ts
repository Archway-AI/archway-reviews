import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { inject } from "vitest";

export interface TestDb {
  pool: pg.Pool;
  drop(): Promise<void>;
}

/** A fresh database cloned from the migrated template. Call `drop` in `afterAll`. */
export async function createTestDb(): Promise<TestDb> {
  const adminUrl = inject("pgAdminUrl");
  const template = inject("pgTemplate");
  const name = `t_${randomBytes(6).toString("hex")}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`create database ${name} template ${template}`);
  await admin.end();
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  const pool = new pg.Pool({ connectionString: url.toString(), max: 4 });
  let dropping = false;
  pool.on("error", (err: Error & { code?: string }) => {
    // `drop database ... with (force)` can terminate closing idle clients with 57P01.
    if (dropping && err.code === "57P01") return;
    throw err;
  });
  return {
    pool,
    async drop() {
      dropping = true;
      await pool.end();
      const cleanup = new pg.Client({ connectionString: adminUrl });
      await cleanup.connect();
      await cleanup.query(`drop database if exists ${name} with (force)`);
      await cleanup.end();
    },
  };
}

/** A pool on `pool`'s database that runs as the granted, RLS-bound `reviews_app` role. */
export async function reviewsAppPool(pool: pg.Pool, max = 2): Promise<pg.Pool> {
  await pool.query(`
    do $$
    begin
      if not exists (select 1 from pg_roles where rolname = 'reviews_app') then
        create role reviews_app nologin nosuperuser nocreatedb nocreaterole nobypassrls;
      end if;
    exception when duplicate_object or unique_violation then null;
    end $$;`);
  await pool.query(
    readFileSync(new URL("../../scripts/grant-app-role.sql", import.meta.url), "utf8"),
  );
  return new pg.Pool({
    connectionString: pool.options.connectionString,
    options: "-c role=reviews_app",
    max,
  });
}
