import { readFileSync } from "node:fs";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { DEFAULT_PUBLISH_POLICY } from "../../src/domain/policy.ts";
import { createReviewCore } from "../../src/service/review-core.ts";
import { databaseRoleProblems } from "../../src/runtime/server.ts";
import { withRepeatableReadTenantTransaction, withTenantTransaction } from "../../src/store/db.ts";
import {
  createTestDb,
  reviewsAppPool,
  TestPool,
  withRolledBackTransaction,
  type TestDb,
} from "../support/db.ts";
import { dumpNormalizedSchema } from "../support/pg18-schema.ts";
import { createQueryCounter } from "../support/query-counter.ts";
import { createWorld, lead, reviewInput, type World } from "../support/world.ts";

const COMMITTED_SCHEMA_SQL = readFileSync(
  new URL("../../migrations/schema.sql", import.meta.url),
  "utf8",
);

async function poolState(db: pg.Pool | pg.PoolClient) {
  const { rows } = await db.query<{
    pid: number;
    role: string;
    timeout: string;
    workspace: string | null;
    tenant: string | null;
    resolved: string | null;
    products: string[];
  }>(`
    select pg_backend_pid() as pid, current_user as role,
           current_setting('statement_timeout') as timeout,
           nullif(current_setting('app.workspace_id', true), '') as workspace,
           nullif(current_setting('app.tenant_id', true), '') as tenant,
           public.archway_tenant_id()::text as resolved,
           array(select product_id from review order by product_id) as products
  `);
  return rows[0]!;
}

const CANONICAL_BIND = "select set_config('app.workspace_id', $1, true)";

function tenantBinds(statements: readonly string[]) {
  return statements.filter((sql) => /set_config\('app\.(?:workspace_id|tenant_id)'/.test(sql));
}

describe("PG18 catalog, Step 6 RLS, pooling, and schema.sql contract gate", () => {
  let w: World;
  let appPool: pg.Pool;
  let singleAppPool: pg.Pool;
  let freshDb: TestDb;
  let tenantA: string;
  let tenantB: string;
  let serverVersion: number;

  beforeAll(async () => {
    freshDb = await createTestDb();
    w = await createWorld();
    tenantA = (await w.tenant("gate-alpha.myshopify.com")).id;
    tenantB = (await w.tenant("gate-beta.myshopify.com")).id;
    await w.core.submitReview(
      tenantA,
      reviewInput({ subject: { kind: "product", productId: "prod-a" } }),
    );
    await w.core.submitReview(
      tenantB,
      reviewInput({ subject: { kind: "product", productId: "prod-b" } }),
    );
    serverVersion = (
      await w.pool.query<{ version: number }>(
        "select current_setting('server_version_num')::int as version",
      )
    ).rows[0]!.version;
    appPool = await reviewsAppPool(w.pool, 2);
    singleAppPool = new TestPool({
      connectionString: w.pool.options.connectionString,
      options: "-c role=reviews_app",
      max: 1,
      connectionTimeoutMillis: 5_000,
    });
  });

  afterAll(async () => {
    await singleAppPool?.end();
    await appPool?.end();
    await w?.close();
    await freshDb?.drop();
  });

  it("defines public.archway_tenant_id() as STABLE SECURITY INVOKER PARALLEL RESTRICTED with pinned pg_catalog search_path", async () => {
    const { rows } = await w.pool.query<{
      arguments: string;
      result: string;
      language: string;
      volatile: string;
      secdef: boolean;
      parallel: string;
      proconfig: string[];
      appExec: boolean;
      appOwns: boolean;
    }>(`
      select
        pg_get_function_identity_arguments(p.oid) as arguments,
        pg_get_function_result(p.oid) as result,
        l.lanname as language,
        p.provolatile as volatile,
        p.prosecdef as secdef,
        p.proparallel as parallel,
        p.proconfig as proconfig,
        has_function_privilege('reviews_app', p.oid, 'execute') as "appExec",
        pg_has_role('reviews_app', p.proowner, 'MEMBER') as "appOwns"
      from pg_proc p
      join pg_language l on l.oid = p.prolang
      where p.pronamespace = 'public'::regnamespace and p.proname = 'archway_tenant_id'
    `);
    expect(rows).toEqual([
      {
        arguments: "",
        result: "uuid",
        language: "sql",
        volatile: "s",
        secdef: false,
        parallel: "r",
        proconfig: ["search_path=pg_catalog, pg_temp"],
        appExec: true,
        appOwns: false,
      },
    ]);
  });

  it("runs on PostgreSQL 16+ with the startup grants and the original trigger execution boundary", async () => {
    expect(serverVersion).toBeGreaterThanOrEqual(160000);
    expect(await databaseRoleProblems(appPool, { video: true })).toEqual([]);
    const triggerAccess = await w.pool.query(`
      select has_function_privilege(
        'reviews_app', 'public.reviews_tenant_redacted_clear_sync_state()', 'execute'
      ) as app_execute
    `);
    expect(triggerAccess.rows).toEqual([{ app_execute: false }]);
  });

  it("binds only transaction-local app.workspace_id in both production wrappers", async () => {
    const baseline = await withRolledBackTransaction(singleAppPool, poolState);
    expect(baseline).toMatchObject({
      role: "reviews_app",
      workspace: null,
      tenant: null,
      resolved: null,
      products: [],
    });
    const counter = createQueryCounter(singleAppPool);
    for (const [run, tenantId, product, isolation, readOnly] of [
      [withTenantTransaction, tenantA, "prod-a", "read committed", "off"],
      [withRepeatableReadTenantTransaction, tenantB, "prod-b", "repeatable read", "on"],
    ] as const) {
      counter.reset();
      await run(counter.pool, tenantId, async (db) => {
        expect(await poolState(db)).toEqual({
          ...baseline,
          workspace: tenantId,
          resolved: tenantId,
          products: [product],
        });
        const mode = await db.query(
          `select current_setting('transaction_isolation') as isolation,
                  current_setting('transaction_read_only') as read_only`,
        );
        expect(mode.rows).toEqual([{ isolation, read_only: readOnly }]);
      });
      expect(counter.statements[1]).toBe(CANONICAL_BIND);
      expect(tenantBinds(counter.statements)).toEqual([CANONICAL_BIND]);
      expect(await withRolledBackTransaction(singleAppPool, poolState)).toEqual(baseline);
    }
  });

  it("binds only transaction-local app.workspace_id in all three review-core writers", async () => {
    const client = await singleAppPool.connect();
    const baseline = await poolState(client).finally(() => client.release());
    expect(baseline).toMatchObject({ workspace: null, tenant: null, resolved: null, products: [] });
    const counter = createQueryCounter(singleAppPool);
    const beforeCommit = vi.fn(() => poolState(client));
    const core = createReviewCore({
      pool: counter.pool,
      clock: w.clock,
      keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
      beforeCommit: async () => {
        await beforeCommit();
      },
    });
    const checkScope = async (tenantId: string, bindCount: number, products: string[]) => {
      expect(tenantBinds(counter.statements)).toEqual(Array(bindCount).fill(CANONICAL_BIND));
      expect(beforeCommit).toHaveBeenCalledTimes(1);
      expect(await beforeCommit.mock.results[0]?.value).toEqual({
        ...baseline,
        workspace: tenantId,
        resolved: tenantId,
        products,
      });
      expect(await withRolledBackTransaction(singleAppPool, poolState)).toEqual(baseline);
      beforeCommit.mockClear();
      counter.reset();
    };

    const tenant = await core.createTenant({ host: "shopify", shopKey: "gate-core.myshopify.com" });
    await checkScope(tenant.id, 1, []);
    const policy = { ...DEFAULT_PUBLISH_POLICY, decision_sla_hours: 24 };
    await expect(core.publishPolicy(tenant.id, policy, lead)).resolves.toEqual({ version: 2 });
    await checkScope(tenant.id, 2, []);

    const { reviewId } = await w.core.submitReview(tenant.id, reviewInput());
    await core.decide(
      tenant.id,
      reviewId,
      { action: "publish", revision: 1 },
      lead,
      "gate-publish",
    );
    await checkScope(tenant.id, 2, ["prod-1"]);
    const summary = await withTenantTransaction(singleAppPool, tenant.id, (db) =>
      db.query("select published_count from store_rating_summary"),
    );
    expect(summary.rows).toEqual([{ published_count: 1 }]);
  });

  it("uses canonical scope and ignores valid or malformed legacy settings under reviews_app", async () => {
    const roleCheck = await appPool.query(
      "select current_user as role, rolsuper, rolbypassrls from pg_roles where rolname = current_user",
    );
    expect(roleCheck.rows).toEqual([{ role: "reviews_app", rolsuper: false, rolbypassrls: false }]);

    for (const [workspace, legacy, resolved, products] of [
      [null, null, null, []],
      ["", "", null, []],
      [tenantA, "", tenantA, ["prod-a"]],
      [null, tenantB, null, []],
      [tenantA, tenantB, tenantA, ["prod-a"]],
      [tenantA, tenantA.toUpperCase(), tenantA, ["prod-a"]],
      [null, "not-a-uuid", null, []],
      [tenantA, "not-a-uuid", tenantA, ["prod-a"]],
    ] as const) {
      await withRolledBackTransaction(singleAppPool, async (db) => {
        if (workspace !== null) await db.query(CANONICAL_BIND, [workspace]);
        if (legacy !== null) {
          await db.query("select set_config('app.tenant_id', $1, true)", [legacy]);
        }
        expect(await poolState(db)).toMatchObject({
          workspace: workspace || null,
          tenant: legacy || null,
          resolved,
          products,
        });
      });
    }
  });

  it("rejects unscoped, legacy-only, and cross-tenant inserts with 42501", async () => {
    for (const [workspace, legacy] of [
      ["", ""],
      ["", tenantB],
      [tenantA, tenantB],
    ] as const) {
      await withRolledBackTransaction(singleAppPool, async (db) => {
        await db.query(CANONICAL_BIND, [workspace]);
        await db.query("select set_config('app.tenant_id', $1, true)", [legacy]);
        await expect(
          db.query(
            `insert into email_opt_out_inbox (tenant_id, workspace_id, event_id, recipient_digest)
             values ($1, gen_random_uuid(), gen_random_uuid(), decode(repeat('aa', 32), 'hex'))`,
            [tenantB],
          ),
        ).rejects.toMatchObject({ code: "42501" });
      });
    }
  });

  it("rejects a malformed canonical UUID with 22P02 even alongside a valid legacy UUID", async () => {
    for (const legacy of ["", tenantA]) {
      await withRolledBackTransaction(singleAppPool, async (db) => {
        await db.query(CANONICAL_BIND, ["not-a-uuid"]);
        await db.query("select set_config('app.tenant_id', $1, true)", [legacy]);
        await expect(db.query("select 1 from review")).rejects.toMatchObject({ code: "22P02" });
      });
    }
  });

  it("blocks unscoped writes and cross-tenant reads, writes, and tenant moves", async () => {
    await w.pool.query(
      "insert into shop_app_sync_lease (tenant_id, product_id) values ($1, 'prod-a'), ($2, 'prod-b')",
      [tenantA, tenantB],
    );
    await withRolledBackTransaction(singleAppPool, async (db) => {
      expect((await db.query("update shop_app_sync_lease set leased_until = null")).rowCount).toBe(
        0,
      );
      expect((await db.query("delete from shop_app_sync_lease")).rowCount).toBe(0);
    });
    await withRolledBackTransaction(singleAppPool, async (db) => {
      await db.query(CANONICAL_BIND, [tenantA]);
      expect((await db.query("select product_id from shop_app_sync_lease")).rows).toEqual([
        { product_id: "prod-a" },
      ]);
      expect(
        (
          await db.query(
            "update shop_app_sync_lease set leased_until = null where tenant_id = $1",
            [tenantB],
          )
        ).rowCount,
      ).toBe(0);
      expect(
        (await db.query("delete from shop_app_sync_lease where tenant_id = $1", [tenantB]))
          .rowCount,
      ).toBe(0);
      await expect(
        db.query("update shop_app_sync_lease set tenant_id = $1 where product_id = 'prod-a'", [
          tenantB,
        ]),
      ).rejects.toMatchObject({ code: "42501" });
    });
  });

  it("resets the same pooled backend after ordinary errors, timeouts, savepoints, and a committed write", async () => {
    const baseline = await poolState(singleAppPool);
    expect(baseline).toMatchObject({
      role: "reviews_app",
      workspace: null,
      tenant: null,
      resolved: null,
      products: [],
    });
    const scoped = (tenant: string, product: string) => ({
      ...baseline,
      workspace: tenant,
      resolved: tenant,
      products: [product],
    });
    const checkReuse = async (committedWrite = false) => {
      expect(await withRolledBackTransaction(singleAppPool, poolState)).toEqual(baseline);
      await withTenantTransaction(singleAppPool, tenantB, async (db) => {
        expect(await poolState(db)).toEqual(scoped(tenantB, "prod-b"));
        if (committedWrite) {
          expect((await db.query("select author_display_name from review")).rows).toEqual([
            { author_display_name: "Committed in tenant B" },
          ]);
        }
      });
      expect(await poolState(singleAppPool)).toEqual(baseline);
    };

    await expect(
      withTenantTransaction(singleAppPool, tenantA, async (db) => {
        expect(await poolState(db)).toEqual(scoped(tenantA, "prod-a"));
        await db.query("select 1 from public.nonexistent_contract_table");
      }),
    ).rejects.toMatchObject({ code: "42P01" });
    await checkReuse();

    await expect(
      withTenantTransaction(singleAppPool, tenantA, async (db) => {
        expect(await poolState(db)).toEqual(scoped(tenantA, "prod-a"));
        await db.query("set local statement_timeout = '50ms'");
        await db.query("select pg_sleep(5)");
      }),
    ).rejects.toMatchObject({ code: "57014" });
    await checkReuse();

    await withTenantTransaction(singleAppPool, tenantA, async (db) => {
      expect(await poolState(db)).toEqual(scoped(tenantA, "prod-a"));
      await db.query("savepoint malformed_scope");
      await db.query(CANONICAL_BIND, ["not-a-uuid"]);
      await expect(db.query("select public.archway_tenant_id()")).rejects.toMatchObject({
        code: "22P02",
      });
      await db.query("rollback to savepoint malformed_scope");
      await db.query("release savepoint malformed_scope");
      expect(await poolState(db)).toEqual(scoped(tenantA, "prod-a"));

      await db.query("savepoint inner_scope");
      await db.query(CANONICAL_BIND, [tenantB]);
      expect(await poolState(db)).toEqual(scoped(tenantB, "prod-b"));
      await db.query("release savepoint inner_scope");
      expect(await poolState(db)).toEqual(scoped(tenantB, "prod-b"));
      const write = await db.query(
        "update review set author_display_name = 'Committed in tenant B'",
      );
      expect(write.rowCount).toBe(1);

      await db.query("set local role none");
      expect((await db.query("select current_user <> 'reviews_app' as switched")).rows).toEqual([
        { switched: true },
      ]);
    });
    await checkReuse(true);
  });

  it("discards a client when the application wrapper cannot roll back", async () => {
    const baseline = await poolState(singleAppPool);
    const releases = vi.fn();
    const disconnects = vi.fn();
    singleAppPool.on("release", releases);
    const original = new Error("transaction interrupted");
    try {
      await expect(
        withTenantTransaction(singleAppPool, tenantA, async (db) => {
          expect(await poolState(db)).toMatchObject({
            pid: baseline.pid,
            role: "reviews_app",
            products: ["prod-a"],
          });
          db.on("error", disconnects);
          const ended = new Promise<void>((resolve) => db.once("end", resolve));
          const terminated = await w.pool.query(
            "select pg_terminate_backend($1, 5000) as terminated",
            [baseline.pid],
          );
          expect(terminated.rows).toEqual([{ terminated: true }]);
          await ended;
          throw original;
        }),
      ).rejects.toBe(original);
    } finally {
      singleAppPool.off("release", releases);
    }
    expect(disconnects).toHaveBeenCalledWith(expect.objectContaining({ code: "57P01" }));
    expect(releases).toHaveBeenCalledExactlyOnceWith(expect.any(Error), expect.any(pg.Client));
    expect(releases.mock.calls[0]?.[0]).not.toBe(original);
    expect(singleAppPool.totalCount).toBe(0);

    const replacement = await poolState(singleAppPool);
    expect(replacement.pid).not.toBe(baseline.pid);
    expect(replacement).toEqual({ ...baseline, pid: replacement.pid });
    await withTenantTransaction(singleAppPool, tenantB, async (db) => {
      expect(await poolState(db)).toMatchObject({
        pid: replacement.pid,
        role: "reviews_app",
        workspace: tenantB,
        tenant: null,
        resolved: tenantB,
        products: ["prod-b"],
      });
    });
    expect(await poolState(singleAppPool)).toEqual(replacement);
  });

  it("exposes no private rows on any of the 104 FORCE RLS tables with legacy-only scope", async () => {
    const { rows: tables } = await w.pool.query<{ name: string }>(`
      select format('%I.%I', n.nspname, c.relname) as name
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind in ('r', 'p') and c.relforcerowsecurity
      order by name
    `);
    expect(tables).toHaveLength(104);
    await withRolledBackTransaction(singleAppPool, async (db) => {
      await db.query("select set_config('app.tenant_id', $1, true)", [tenantB]);
      for (const { name } of tables) {
        expect((await db.query(`select 1 from ${name} limit 1`)).rows, name).toEqual([]);
      }
    });
  });

  it("covers all public tables with comments and preserves specialized authorization predicates", async () => {
    const missingComments = await w.pool.query<{ table_name: string }>(`
      select c.relname as table_name
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public'
        and c.relkind in ('r', 'p')
        and c.relname <> 'schema_migrations'
        and obj_description(c.oid, 'pg_class') is null
      order by c.relname
    `);
    expect(missingComments.rows).toEqual([]);

    // The four specialized policies still read their independent opt-in settings directly.
    const rawPolicies = await w.pool.query<{ relname: string; polname: string }>(`
      select c.relname, p.polname
      from pg_policy p
      join pg_class c on c.oid = p.polrelid
      join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public'
        and (coalesce(pg_get_expr(p.polqual, p.polrelid), '') like '%current_setting%'
             or coalesce(pg_get_expr(p.polwithcheck, p.polrelid), '') like '%current_setting%')
      order by c.relname, p.polname
    `);
    expect(rawPolicies.rows).toEqual([
      { relname: "host_token_custody", polname: "host_token_custody_grant_isolation" },
      { relname: "host_webhook_delivery", polname: "host_webhook_delivery_tenant_key_isolation" },
      { relname: "host_webhook_replay", polname: "host_webhook_replay_tenant_key_isolation" },
      { relname: "workflow_runs", polname: "workflow_runs_workspace_isolation" },
    ]);

    // email_opt_out_inbox preserves both distinct tenant_id and workspace_id columns in its PK.
    const pkCols = await w.pool.query<{ attname: string }>(`
      select a.attname
      from pg_index i
      join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
      where i.indrelid = 'public.email_opt_out_inbox'::regclass and i.indisprimary
      order by array_position(i.indkey, a.attnum)
    `);
    expect(pkCols.rows.map((r) => r.attname)).toEqual(["tenant_id", "workspace_id", "event_id"]);
  });

  it("routes both workflow policy clauses through the tenant helper and removes other legacy GUC reads", async () => {
    const workflow = await w.pool.query<{ using: string; with_check: string }>(`
      select pg_get_expr(polqual, polrelid) as using,
             pg_get_expr(polwithcheck, polrelid) as with_check
      from pg_policy
      where polrelid = 'public.workflow_runs'::regclass
        and polname = 'workflow_runs_workspace_isolation'
    `);
    expect(workflow.rows).toHaveLength(1);
    const policy = workflow.rows[0]!;
    expect(policy.using).toMatch(
      /workspace_id = \(\(\s*SELECT (?:public\.)?archway_tenant_id\(\) AS archway_tenant_id\)\)::text/,
    );
    expect(policy.using).toContain(
      "OR (current_setting('app.workflow_worker'::text, true) = 'true'::text)",
    );
    expect(policy.with_check).toBe(policy.using);

    const legacyReferences = await w.pool.query(`
      WITH definitions AS (
        SELECT 'routine' AS kind, p.oid::regprocedure::text AS object_name,
               CASE WHEN p.prokind IN ('f','p') THEN pg_get_functiondef(p.oid) END AS body
          FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname NOT IN ('pg_catalog','information_schema')
        UNION ALL
        SELECT 'policy', polrelid::regclass::text || '.' || polname,
               concat_ws(' ', pg_get_expr(polqual,polrelid), pg_get_expr(polwithcheck,polrelid))
          FROM pg_policy
        UNION ALL
        SELECT 'view', c.oid::regclass::text, pg_get_viewdef(c.oid,true)
          FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE c.relkind IN ('v','m') AND n.nspname NOT IN ('pg_catalog','information_schema')
      )
      SELECT kind, object_name FROM definitions
       WHERE body ~* '(archway[.](workspace_id|system_scope)|app[.](current_org_id|current_user_id|tenant_id|current_tenant_id))'
       ORDER BY 1,2;
    `);
    expect(legacyReferences.rows).toEqual([]);
  });

  // migrations/schema.sql is a PostgreSQL 18 pg_dump, so only an 18.x server can match it byte for byte.
  it("matches committed migrations/schema.sql with zero drift on live PostgreSQL 18", (ctx) => {
    if (serverVersion < 180000 || serverVersion >= 190000) ctx.skip();
    const live = dumpNormalizedSchema(freshDb.pool.options.connectionString!);
    expect(live).toBe(COMMITTED_SCHEMA_SQL);
  });
});
