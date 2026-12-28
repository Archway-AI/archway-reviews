import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { smsIdempotencyKey, WORKFLOW_SEND_SMS_REQUEST } from "../../src/service/sms-requests.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createWorld, installTestShop, lead, reviewInput, type World } from "../support/world.ts";

const TENANT_SCOPES = [
  { name: "canonical-only", keys: ["app.workspace_id"] },
  { name: "legacy-only", keys: ["app.tenant_id"] },
  { name: "dual", keys: ["app.workspace_id", "app.tenant_id"] },
] as const;
const NO_SCOPE = { workspace: null, legacy: null, resolved: null };

async function inTransaction(pool: pg.Pool, run: (db: pg.PoolClient) => Promise<void>) {
  const db = await pool.connect();
  try {
    await db.query("begin");
    await run(db);
  } finally {
    let rollbackError: Error | undefined;
    try {
      await db.query("rollback");
    } catch (error) {
      rollbackError = error instanceof Error ? error : new Error("rollback_failed");
      throw error;
    } finally {
      db.release(rollbackError);
    }
  }
}

async function scopeOf(db: pg.PoolClient, normalize = false) {
  const { rows } = await db.query<{
    workspace: string | null;
    legacy: string | null;
    resolved: string | null;
  }>(
    `select case when $1 then nullif(ws, '') else ws end as workspace,
              case when $1 then nullif(tn, '') else tn end as legacy,
              public.archway_tenant_id() as resolved
       from (select current_setting('app.workspace_id', true) as ws,
                    current_setting('app.tenant_id', true) as tn) s`,
    [normalize],
  );
  return rows[0];
}

async function setTenantScope(db: pg.PoolClient, keys: readonly string[], tenant: string) {
  for (const key of keys) {
    await db.query("select set_config($1, $2, true)", [key, tenant]);
  }
}

async function expectPgError(
  db: pg.PoolClient,
  run: () => Promise<unknown>,
  error: { code: string; message?: string },
  label: string,
) {
  await db.query("savepoint expected_error");
  await expect(run(), label).rejects.toMatchObject(error);
  await db.query("rollback to savepoint expected_error");
  await db.query("release savepoint expected_error");
}

interface Tenant {
  id: string;
  shop: string;
  reviewId: string;
  questionId: string;
}

interface Scoper {
  name: string;
  sql: string;
  arg?: "shop";
  expected: (tenant: Tenant) => object;
  faultTable: string;
}

const HISTOGRAM = [0, 0, 0, 1, 0];
const CART_ASSIGNMENTS = { existing: "seeded-variant" };
const SCOPERS: readonly Scoper[] = [
  {
    name: "read_checkout_cro_bundle",
    sql: "select * from public.read_checkout_cro_bundle($1, 'cart', '{r0-sku}')",
    expected: ({ id }) => ({ tenantId: id, assignments: CART_ASSIGNMENTS }),
    faultTable: "checkout_cro_exposure",
  },
  {
    name: "read_shopify_checkout_cro_bundle",
    sql: "select * from public.read_shopify_checkout_cro_bundle($1, 'cart', '{r0-sku}')",
    arg: "shop",
    expected: ({ id }) => ({ tenantId: id, assignments: CART_ASSIGNMENTS }),
    faultTable: "checkout_cro_exposure",
  },
  {
    name: "assign_checkout_cro_variant",
    sql: `select * from public.assign_checkout_cro_variant(
            $1, 'r0-lock', 'new', 'cart', 'v1', '{v1}',
            'before_express_checkout', 'USD', 0, now(), 1)`,
    expected: () => ({
      variantKey: "v1",
      newlyExposed: true,
      installationActive: true,
      quotesCurrent: true,
    }),
    faultTable: "checkout_cro_exposure",
  },
  {
    name: "fetch_shared_product_reviews",
    sql: "select * from public.fetch_shared_product_reviews($1, 'r0-sku', 5, 0)",
    expected: ({ reviewId, id }) => ({ id: reviewId, sourceTenantId: id }),
    faultTable: "review",
  },
  {
    name: "fetch_published_questions",
    sql: "select * from public.fetch_published_questions($1, 'r0-sku', 5, 0)",
    expected: ({ questionId }) => ({ id: questionId, body: "How tall is it?" }),
    faultTable: "product_question",
  },
  {
    name: "fetch_product_group_rollup",
    sql: "select * from public.fetch_product_group_rollup($1, 'r0-sku')",
    expected: () => ({ histogram: HISTOGRAM, crossStore: false }),
    faultTable: "product_rating_summary",
  },
  {
    name: "fetch_product_page_bundle (5 args)",
    sql: "select * from public.fetch_product_page_bundle($1, 'r0-sku', null, null, 5)",
    expected: ({ reviewId }) => ({
      reviews: [expect.objectContaining({ id: reviewId })],
      histogram: HISTOGRAM,
    }),
    faultTable: "review",
  },
  {
    name: "fetch_product_page_bundle (6 args)",
    sql: "select * from public.fetch_product_page_bundle($1, 'r0-sku', null, null, 5, 'en')",
    expected: ({ reviewId }) => ({
      reviews: [expect.objectContaining({ id: reviewId })],
      histogram: HISTOGRAM,
    }),
    faultTable: "review",
  },
  {
    name: "tenant_redacted_clear_rating_sync_state",
    sql: "update public.tenant set redacted_at = now() where id = $1 returning id",
    expected: ({ id }) => ({ id }),
    faultTable: "product_rating_sync_state",
  },
];

function call(db: pg.PoolClient, scoper: Scoper, target: Tenant) {
  return db.query(scoper.sql, [scoper.arg === "shop" ? target.shop : target.id]);
}

const ORDER = "r0-order";
const SMS_LOOKUP = `select 1 from workflow_runs
  where workspace_id = $1 and workflow_name = $2 and idempotency_key = $3
    and status in ('queued','running','sleeping','waiting_signal')`;
const ORDER_WORKFLOW_DELETE = `delete from workflow_runs
  where workspace_id = $1::text and input_json->>'orderId' = any($2::text[])`;
const SHOP_WORKFLOW_DELETE = "delete from workflow_runs where workspace_id = $1::text";

async function seedRun(db: pg.Pool | pg.PoolClient, workspace: string, order: string) {
  const { rows } = await db.query<{ run_id: string }>(
    `insert into workflow_runs (run_id, workspace_id, workflow_name, idempotency_key, status, input_json)
     values (gen_random_uuid(), $1, $2, $3, 'queued', jsonb_build_object('orderId', $4::text))
     returning run_id`,
    [workspace, WORKFLOW_SEND_SMS_REQUEST, smsIdempotencyKey(order, "reminder"), order],
  );
  const run = rows[0]!.run_id;
  await db.query(
    "insert into workflow_steps (run_id, step_id, status) values ($1, 'finish', 'completed')",
    [run],
  );
  await db.query("insert into workflow_signals (run_id, signal_name) values ($1, 'ready')", [run]);
  return run;
}

async function expectWorkflowRows(db: pg.PoolClient, runs: string[]) {
  for (const table of ["workflow_runs", "workflow_steps", "workflow_signals"]) {
    const { rows } = await db.query<{ run_id: string }>(`select run_id from ${table}`);
    expect(rows.map(({ run_id }) => run_id).toSorted(), table).toEqual(runs.toSorted());
  }
}

describe("R0 workflow RLS and self-scoping SQL on PostgreSQL 18", () => {
  let w: World;
  let app: pg.Pool;
  let a: Tenant;
  let b: Tenant;
  let reminder: string;
  let foreignReminder: string;
  let textWorkspace: string;

  async function seedTenant(shop: string): Promise<Tenant> {
    const { id } = await w.tenant(shop);
    await installTestShop(w, id);
    const { reviewId } = await w.core.submitReview(
      id,
      reviewInput({ subject: { kind: "product", productId: "r0-sku" }, language: "en" }),
    );
    await w.decide(id, reviewId, { action: "publish" }, lead, `publish-${id}`);
    const { rows } = await w.pool.query<{ id: string }>(
      `insert into product_question (tenant_id, product_id, body, state, submitted_at, published_at)
       values ($1, 'r0-sku', 'How tall is it?', 'published', now(), now()) returning id`,
      [id],
    );
    await w.pool.query(
      `insert into checkout_cro_exposure
         (tenant_id, experiment_id, cart_token, variant_key, slot, currency_code, subtotal_cents, exposed_at)
       values ($1, 'existing', 'cart', 'seeded-variant', 'before_express_checkout', 'USD', 0, now())`,
      [id],
    );
    await w.pool.query(
      "insert into product_rating_sync_state (tenant_id, product_id, synced_at) values ($1, 'r0-sku', now())",
      [id],
    );
    return { id, shop, reviewId, questionId: rows[0]!.id };
  }

  beforeAll(async () => {
    w = await createWorld();
    app = await reviewsAppPool(w.pool, 1);
    a = await seedTenant("r0-a.myshopify.com");
    b = await seedTenant("r0-b.myshopify.com");
    reminder = await seedRun(w.pool, a.id, ORDER);
    foreignReminder = await seedRun(w.pool, b.id, ORDER);
    textWorkspace = await seedRun(w.pool, "workflow-only-workspace", ORDER);
  });

  afterAll(async () => {
    await app?.end();
    await w?.close();
  });

  it.each([...TENANT_SCOPES, { name: "unscoped", keys: [] }])(
    "returns tenant data and preserves the $name caller scope for all nine self-scopers",
    async ({ keys }) => {
      await inTransaction(app, async (db) => {
        // Uppercase UUIDs let the test detect resetting an existing matching GUC to canonical text.
        await setTenantScope(db, keys, a.id.toUpperCase());
        const before = await scopeOf(db, keys.length === 0);
        const expectedScope = {
          workspace: keys.some((key) => key === "app.workspace_id") ? a.id.toUpperCase() : null,
          legacy: keys.some((key) => key === "app.tenant_id") ? a.id.toUpperCase() : null,
          resolved: keys.length ? a.id : null,
        };
        expect(await scopeOf(db, true)).toEqual(expectedScope);
        for (const scoper of SCOPERS) {
          const { rows } = await call(db, scoper, a);
          expect(rows, scoper.name).toMatchObject([scoper.expected(a)]);
          expect(await scopeOf(db, keys.length === 0), scoper.name).toEqual(before);
          expect((await db.query("select id from review")).rows, scoper.name).toEqual(
            keys.length ? [{ id: a.reviewId }] : [],
          );
        }
        await db.query("set local role none");
        const { rows } = await db.query(
          "select tenant_id from product_rating_sync_state where tenant_id = any($1::uuid[])",
          [[a.id, b.id]],
        );
        expect(rows).toEqual([{ tenant_id: b.id }]);
      });
    },
  );

  it.each(TENANT_SCOPES)(
    "rejects every cross-tenant self-scoper call under $name scope",
    async ({ keys }) => {
      await inTransaction(app, async (db) => {
        await setTenantScope(db, keys, a.id);
        const before = await scopeOf(db);
        for (const scoper of SCOPERS) {
          await expectPgError(
            db,
            () => call(db, scoper, b),
            { code: "42501", message: "tenant_scope_mismatch" },
            scoper.name,
          );
          expect(await scopeOf(db), scoper.name).toEqual(before);
        }
      });
    },
  );

  it("preserves no scope on unresolved shops and explicit null tenant arguments", async () => {
    await inTransaction(app, async (db) => {
      for (const scoper of SCOPERS) {
        if (scoper.arg === "shop") {
          expect((await db.query(scoper.sql, ["missing-r0-shop.myshopify.com"])).rows).toEqual([]);
        } else if (scoper.faultTable !== "product_rating_sync_state") {
          await expectPgError(
            db,
            () => db.query(scoper.sql, [null]),
            { code: "42501", message: "tenant_scope_mismatch" },
            scoper.name,
          );
        }
        expect(await scopeOf(db, true), scoper.name).toEqual(NO_SCOPE);
      }
    });
  });

  it("restores no scope after an exception inside each self-scoper's work", async () => {
    await inTransaction(w.pool, async (db) => {
      await db.query("select set_config('r0.expected_workspace', $1, true)", [a.id]);
      await db.query(`create function public.r0_fail_in_scope() returns boolean
        language plpgsql as $$
        begin
          if current_setting('app.workspace_id', true) = current_setting('r0.expected_workspace')
             and nullif(current_setting('app.tenant_id', true), '') is null then
            raise exception 'r0_forced_scoped_error';
          end if;
          raise exception 'r0_missing_canonical_only_scope';
        end;
        $$`);
      for (const table of new Set(SCOPERS.map(({ faultTable }) => faultTable))) {
        await db.query(`create policy r0_force_error on public.${table} as restrictive
          to reviews_app using (public.r0_fail_in_scope())`);
      }
      await db.query("set local role reviews_app");
      for (const scoper of SCOPERS) {
        await expectPgError(
          db,
          () => call(db, scoper, a),
          { code: "P0001", message: "r0_forced_scoped_error" },
          scoper.name,
        );
        expect(await scopeOf(db, true), scoper.name).toEqual(NO_SCOPE);
      }
    });
  });

  it.each([...TENANT_SCOPES, { name: "workflow worker", keys: [] }])(
    "runs SMS lookup and both deletion predicates with $name access",
    async ({ keys }) => {
      await inTransaction(app, async (db) => {
        const worker = keys.length === 0;
        if (worker) {
          await db.query("select set_config('app.workflow_worker', 'true', true)");
          expect(await scopeOf(db, true)).toEqual(NO_SCOPE);
        } else {
          await setTenantScope(db, keys, a.id);
        }

        const otherOrder = await seedRun(db, a.id, "other-order");
        const outside = [foreignReminder, textWorkspace];
        const visibleOutside = worker ? outside : [];
        await expectWorkflowRows(db, [reminder, otherOrder, ...visibleOutside]);

        const lookup = (workspace: string) =>
          db.query(SMS_LOOKUP, [
            workspace,
            WORKFLOW_SEND_SMS_REQUEST,
            smsIdempotencyKey(ORDER, "reminder"),
          ]);
        expect((await lookup(a.id)).rowCount).toBe(1);
        expect((await lookup(b.id)).rowCount).toBe(worker ? 1 : 0);
        expect((await lookup("workflow-only-workspace")).rowCount).toBe(worker ? 1 : 0);
        if (!worker) {
          await expectPgError(
            db,
            () => seedRun(db, b.id, "forbidden"),
            { code: "42501" },
            "cross-tenant insert",
          );
          expect((await db.query(ORDER_WORKFLOW_DELETE, [b.id, [ORDER]])).rowCount).toBe(0);
          expect((await db.query(SHOP_WORKFLOW_DELETE, [b.id])).rowCount).toBe(0);
        }

        expect((await db.query(ORDER_WORKFLOW_DELETE, [a.id, [ORDER]])).rowCount).toBe(1);
        expect((await lookup(a.id)).rowCount).toBe(0);
        await expectWorkflowRows(db, [otherOrder, ...visibleOutside]);
        expect((await db.query(SHOP_WORKFLOW_DELETE, [a.id])).rowCount).toBe(1);
        await expectWorkflowRows(db, visibleOutside);

        await db.query("set local role none");
        await expectWorkflowRows(db, outside);
      });
    },
  );

  it("denies unscoped workflow access without worker opt-in", async () => {
    await inTransaction(app, async (db) => {
      expect(await scopeOf(db, true)).toEqual(NO_SCOPE);
      await expectWorkflowRows(db, []);
      await expectPgError(
        db,
        () => seedRun(db, a.id, "unscoped"),
        { code: "42501" },
        "unscoped workflow insert",
      );
    });
  });
});
