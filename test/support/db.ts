import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import pg from "pg";
import { inject } from "vitest";

export interface TestDb {
  pool: pg.Pool;
  drop(): Promise<void>;
}

// pg-pool resolves end() as soon as it starts closing idle connections. A
// subsequent DROP DATABASE WITH (FORCE) can still terminate them with 57P01.
export class TestPool extends pg.Pool {
  readonly #connected = new Set<pg.PoolClient>();

  constructor(options: pg.PoolConfig) {
    super(options);
    this.on("connect", (client) => this.#connected.add(client));
    this.on("remove", (client) => this.#connected.delete(client));
  }

  override end(): Promise<void>;
  override end(callback: () => void): void;
  override end(callback?: () => void) {
    const closed = this.#close();
    if (!callback) return closed;
    void closed.then(callback, callback);
  }

  async #close() {
    await super.end();
    await Promise.all([...this.#connected].map((client) => once(client, "end")));
  }
}

export async function withRolledBackTransaction<T>(
  pool: pg.Pool,
  run: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let result: T;
  let rollbackError: Error | undefined;
  try {
    await client.query("begin");
    result = await run(client);
  } finally {
    try {
      await client.query("rollback");
    } catch (error) {
      rollbackError = error instanceof Error ? error : new Error("rollback_failed");
    }
    client.release(rollbackError);
  }
  if (rollbackError) throw rollbackError;
  return result;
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
  const pool = new TestPool({ connectionString: url.toString(), max: 4 });
  return {
    pool,
    async drop() {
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
  return new TestPool({
    connectionString: pool.options.connectionString,
    options: "-c role=reviews_app",
    max,
  });
}
