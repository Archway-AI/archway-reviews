import type pg from "pg";

export type Db = pg.PoolClient;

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
  try {
    await db.query("begin");
    const result = await fn(db);
    await beforeCommit?.();
    await db.query("commit");
    return result;
  } catch (error) {
    await db.query("rollback").catch(() => {});
    throw error;
  } finally {
    db.release();
  }
}

export function isPgError(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === code;
}
