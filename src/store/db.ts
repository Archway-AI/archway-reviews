import type { SqlClient } from "@archwayai/workflow-kit";
import type pg from "pg";

export type Db = pg.PoolClient;

export function requiredRow<T>(rows: readonly T[]): T {
  const row = rows[0];
  if (row === undefined) throw new TypeError("Expected a database row");
  return row;
}

/**
 * Runs `fn` in one transaction. `beforeCommit` is a seam for tests: a throw there is a crash just
 * before commit, and nothing that `fn` wrote may survive it.
 */
export async function withTransaction<T>(
  pool: pg.Pool,
  fn: (db: Db) => Promise<T>,
  beforeCommit?: () => void | Promise<void>,
): Promise<T> {
  const db = await pool.connect();
  let rollbackError: unknown;
  try {
    await db.query("begin");
    const result = await fn(db);
    await beforeCommit?.();
    await db.query("commit");
    return result;
  } catch (error) {
    try {
      await db.query("rollback");
    } catch (rbErr) {
      rollbackError = rbErr;
    }
    throw error;
  } finally {
    if (rollbackError !== undefined) {
      db.release(rollbackError instanceof Error ? rollbackError : new Error("rollback_failed"));
    } else {
      db.release();
    }
  }
}

/**
 * Runs `fn` in a transaction with `app.tenant_id` set transaction-locally so PostgreSQL
 * `FORCE ROW LEVEL SECURITY` policies scope every statement to `tenantId`.
 */
export async function withTenantTransaction<T>(
  pool: pg.Pool,
  tenantId: string,
  fn: (db: Db) => Promise<T>,
  beforeCommit?: () => void | Promise<void>,
): Promise<T> {
  return withTransaction(
    pool,
    async (db) => {
      await db.query("select set_config('app.tenant_id', $1, true)", [tenantId]);
      return fn(db);
    },
    beforeCommit,
  );
}

/**
 * `withTenantTransaction` on a client the caller already holds, for work that keeps a session
 * (for example a session advisory lock) across several transactions.
 */
export async function withTenantTransactionOn<T>(
  db: Db,
  tenantId: string,
  fn: (db: Db) => Promise<T>,
): Promise<T> {
  await db.query("begin");
  try {
    await db.query("select set_config('app.tenant_id', $1, true)", [tenantId]);
    const result = await fn(db);
    await db.query("commit");
    return result;
  } catch (error) {
    await db.query("rollback");
    throw error;
  }
}

/**
 * Runs a read-only tenant transaction under `REPEATABLE READ` isolation so multi-table reads see
 * one consistent MVCC snapshot without blocking behind writers holding exclusive locks.
 */
export async function withRepeatableReadTenantTransaction<T>(
  pool: pg.Pool,
  tenantId: string,
  fn: (db: Db) => Promise<T>,
): Promise<T> {
  const db = await pool.connect();
  let rollbackError: unknown;
  try {
    await db.query("begin isolation level repeatable read, read only");
    await db.query("select set_config('app.tenant_id', $1, true)", [tenantId]);
    const result = await fn(db);
    await db.query("commit");
    return result;
  } catch (error) {
    try {
      await db.query("rollback");
    } catch (rbErr) {
      rollbackError = rbErr;
    }
    throw error;
  } finally {
    if (rollbackError !== undefined) {
      db.release(rollbackError instanceof Error ? rollbackError : new Error("rollback_failed"));
    } else {
      db.release();
    }
  }
}

export function isPgError(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === code;
}

/** The SQL client a `PostgresWorkflowRunner` runs on: one transaction per statement, as the worker. */
export function workflowSqlClient(pool: pg.Pool): SqlClient {
  return {
    async query<R extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
      params?: readonly unknown[],
    ) {
      return withTransaction(pool, async (db) => {
        await db.query("select set_config('app.workflow_worker', 'true', true)");
        const res = await db.query<R>(sql, params ? [...params] : undefined);
        return { rows: res.rows, rowCount: res.rowCount };
      });
    },
  };
}
