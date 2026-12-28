import type pg from "pg";

function bound<T extends object>(target: T, prop: string | symbol): unknown {
  const value: unknown = Reflect.get(target, prop, target);
  return typeof value === "function" ? value.bind(target) : value;
}

/** Wraps a `pg.Pool` to record every SQL query executed on the pool or checked-out clients. */
export function createQueryCounter(
  pool: pg.Pool,
  checkoutMs?: number[],
): {
  readonly pool: pg.Pool;
  readonly statements: string[];
  reset(): void;
  sqlCount(): number;
} {
  const statements: string[] = [];
  const record = (textOrConfig: unknown): void => {
    const sql =
      typeof textOrConfig === "string"
        ? textOrConfig
        : typeof textOrConfig === "object" &&
            textOrConfig !== null &&
            "text" in textOrConfig &&
            typeof (textOrConfig as { text: unknown }).text === "string"
          ? (textOrConfig as { text: string }).text
          : "";
    statements.push(sql.trim().replace(/\s+/g, " "));
  };

  const wrapClient = (client: pg.PoolClient): pg.PoolClient =>
    new Proxy(client, {
      get(target, prop) {
        if (prop === "query") {
          return (...args: unknown[]) => {
            record(args[0]);
            return (target.query as (...a: unknown[]) => unknown)(...args);
          };
        }
        return bound(target, prop);
      },
    });

  const wrappedPool = new Proxy(pool, {
    get(target, prop) {
      if (prop === "connect") {
        return async (...args: unknown[]) => {
          const started = checkoutMs && performance.now();
          const client = await (target.connect as (...a: unknown[]) => Promise<pg.PoolClient>)(
            ...args,
          );
          if (checkoutMs && started !== undefined) checkoutMs.push(performance.now() - started);
          return wrapClient(client);
        };
      }
      if (prop === "query") {
        return (...args: unknown[]) => {
          record(args[0]);
          return (target.query as (...a: unknown[]) => unknown)(...args);
        };
      }
      return bound(target, prop);
    },
  });

  return {
    pool: wrappedPool,
    statements,
    reset() {
      statements.length = 0;
      if (checkoutMs) checkoutMs.length = 0;
    },
    sqlCount() {
      return statements.filter(
        (sql) =>
          sql !== "begin" &&
          sql !== "begin isolation level repeatable read" &&
          sql !== "commit" &&
          sql !== "rollback" &&
          !sql.startsWith("select set_config('app.tenant_id'") &&
          !sql.startsWith("select set_config('app.workspace_id'"),
      ).length;
    },
  };
}
