// Release candidate dry run: every migration applies in order to an empty PostgreSQL 18
// database, the grant script makes reviews_app a working least-privilege role, and the two hot
// paths this release changed stay on indexes at store scale under FORCE row level security.
import { createHash, randomBytes } from "node:crypto";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { databaseRoleProblems } from "../../src/runtime/server.ts";
import { createAttributionService } from "../../src/service/attribution.ts";
import { createReviewCore } from "../../src/service/review-core.ts";
import { decidedReviewPage } from "../../src/store/decided-reviews.ts";
import { migrate } from "../../src/store/migrate.ts";
import { seedDecidedReviews } from "../support/decided-reviews-fixture.ts";
import { reviewsAppPool, TestPool, withRolledBackTransaction } from "../support/db.ts";
import { dumpNormalizedSchema } from "../support/pg18-schema.ts";
import { MINUTE, reviewInput, TestClock } from "../support/world.ts";

const MIGRATIONS_DIR = new URL("../../migrations/", import.meta.url);
const REVIEWS = 10_000;
const ENGAGEMENT_DAYS = 40;
const SESSIONS_PER_DAY = 250;

const R0_MIGRATION = "0069_workflow_rls_and_self_scopers.sql";
const R6_MIGRATION = "0070_retire_legacy_guc_reader.sql";
const W2_MIGRATION = "0071_oss_ha_nonces_gdpr_video_qa.sql";
const W2_WIRING_MIGRATION = "0072_oss_sms_source_and_bundle_mp4.sql";
const R2_HARDENING_MIGRATION = "0073_oss_r2_hardening.sql";
const R4_MIGRATION = "0074_oss_r4_gates.sql";
const R5_MIGRATION = "0075_oss_r5_hardening.sql";
const R6_LIFECYCLE_MIGRATION = "0076_oss_r6_lifecycle_hardening.sql";
const R39_INCENTIVE_SCALE_MIGRATION = "0077_incentive_minor_unit_scale.sql";
const R40_ISSUANCE_MIN_ORDER_MIGRATION = "0078_incentive_issuance_min_order.sql";
const R41_VALIDATE_MIN_ORDER_MIGRATION = "0079_validate_incentive_issuance_min_order.sql";
const R42_VALIDATE_INCENTIVE_SCALE_MIGRATION = "0080_validate_incentive_minor_unit_scale.sql";
const REDACTION_TRIGGER_FUNCTION = "reviews_tenant_redacted_clear_sync_state()";
const SELF_SCOPERS = [
  "read_checkout_cro_bundle(uuid, text, text[])",
  "read_shopify_checkout_cro_bundle(text, text, text[])",
  "assign_checkout_cro_variant(uuid, text, text, text, text, text[], text, text, bigint, timestamptz, bigint, text, uuid[], int[])",
  "fetch_shared_product_reviews(uuid, text, int, int)",
  "fetch_published_questions(uuid, text, int, int)",
  "fetch_product_group_rollup(uuid, text)",
  "fetch_product_page_bundle(uuid, text, timestamptz, uuid, int)",
  "fetch_product_page_bundle(uuid, text, timestamptz, uuid, int, text)",
  REDACTION_TRIGGER_FUNCTION,
];

async function selfScoperCatalog(pool: pg.Pool) {
  const { rows } = await pool.query<{
    signature: string;
    definition: string;
    attributes: object;
    app_execute: boolean;
    app_owns: boolean;
  }>(
    `select f.signature, pg_get_functiondef(p.oid) as definition,
            jsonb_build_object(
              'arguments', pg_get_function_arguments(p.oid), 'result', pg_get_function_result(p.oid),
              'owner', pg_get_userbyid(p.proowner), 'volatility', p.provolatile,
              'definer', p.prosecdef, 'parallel', p.proparallel, 'strict', p.proisstrict,
              'config', p.proconfig, 'acl', p.proacl::text
            ) as attributes,
            has_function_privilege('reviews_app', p.oid, 'execute') as app_execute,
            pg_has_role('reviews_app', p.proowner, 'MEMBER') as app_owns
     from unnest($1::text[]) with ordinality as f(signature, position)
     join pg_proc p on p.oid = to_regprocedure('public.' || f.signature)
     order by f.position`,
    [SELF_SCOPERS],
  );
  return rows;
}

async function tenantHelperCatalog(pool: pg.Pool) {
  const { rows } = await pool.query(`
    select p.oid, p.proowner, p.proacl::text as acl, l.lanname as language,
           p.provolatile as volatility, p.prosecdef as definer, p.proparallel as parallel,
           p.proconfig as settings, obj_description(p.oid, 'pg_proc') as comment,
           has_function_privilege('reviews_app', p.oid, 'execute') as app_execute,
           exists (
             select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
             where a.grantee = 0 and a.privilege_type = 'EXECUTE'
           ) as public_execute
    from pg_proc p join pg_language l on l.oid = p.prolang
    where p.oid = 'public.archway_tenant_id()'::regprocedure
  `);
  expect(rows).toHaveLength(1);
  return rows[0];
}

async function expectMigrationStage(
  pool: pg.Pool,
  expected: readonly string[] | { code: string },
  directory?: string,
) {
  const stage = migrate(pool, directory);
  if ("code" in expected) {
    await expect(stage).rejects.toMatchObject(expected);
  } else {
    expect((await stage).applied).toEqual(expected);
  }
}

async function workflowPolicy(pool: pg.Pool) {
  return (
    await pool.query(`
    select roles, cmd, qual, with_check from pg_policies
    where schemaname = 'public' and tablename = 'workflow_runs'
      and policyname = 'workflow_runs_workspace_isolation'
  `)
  ).rows;
}

interface PlanNode {
  readonly "Node Type": string;
  readonly "Relation Name"?: string;
  readonly "Actual Loops": number;
  readonly Plans?: readonly PlanNode[];
}

function executedNodes(node: PlanNode): PlanNode[] {
  if (node["Actual Loops"] === 0) return [];
  return [node, ...(node.Plans ?? []).flatMap(executedNodes)];
}

const median = (values: readonly number[]): number => {
  const sorted = values.toSorted((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
};

describe("release candidate migrations and scale over PostgreSQL 18", () => {
  const adminUrl = inject("pgAdminUrl");
  const name = `rc_${randomBytes(6).toString("hex")}`;
  const clock = new TestClock();
  const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
  let pool: pg.Pool;
  let appPool: pg.Pool;
  let applied: string[];

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`create database ${name}`);
    await admin.end();
    const url = new URL(adminUrl);
    url.pathname = `/${name}`;
    pool = new TestPool({ connectionString: url.toString(), max: 4 });
    ({ applied } = await migrate(pool));
    appPool = await reviewsAppPool(pool);
  }, 300_000);

  afterAll(async () => {
    await appPool?.end();
    await pool?.end();
    const admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`drop database if exists ${name} with (force)`);
    await admin.end();
  });

  it("applies every migration from 0001 through 0074, in order, on an empty database", async () => {
    const { rows } = await pool.query<{ supported: boolean }>(
      "select current_setting('server_version_num')::int >= 160000 as supported",
    );
    expect(rows).toEqual([{ supported: true }]);

    // SHA-256 of the sorted sha256sum manifest for 0001–0069 at base-r5.
    const historicalManifest = createHash("sha256");
    const files: string[] = [];
    for (const file of readdirSync(MIGRATIONS_DIR)
      .filter((fileName) => fileName.endsWith(".sql"))
      .toSorted()) {
      if (file === "schema.sql") continue;
      files.push(file);
      if (file < R6_MIGRATION) {
        const sha256 = createHash("sha256")
          .update(readFileSync(new URL(file, MIGRATIONS_DIR)))
          .digest("hex");
        historicalManifest.update(`${sha256}  ${file}\n`);
      }
    }
    expect(historicalManifest.digest("hex")).toBe(
      "1e67f31e36d83a2641a732b983f9f36335fa5ac5f5ffa1a339c3c7587eaec55f",
    );
    expect(applied).toEqual(files);
    expect(applied).toHaveLength(81);
    const numbers = new Set(applied.map((file) => file.slice(0, 4)));
    for (let n = 1; n <= 73; n++) expect(numbers).toContain(String(n).padStart(4, "0"));
    expect(applied).toContain("0051_collection_command.sql");
    expect(applied).toContain("0056_import_reply_restrictions.sql");
    expect(applied).toContain("0057_checkout_amount_basis.sql");
    expect(applied).toContain("0058_later_media_approval.sql");
    expect(applied).toContain("0059_checkout_cancellation.sql");
    expect(applied).toContain("0060_reply_email_status.sql");
    expect(applied).toContain("0061_incentive_additional_receipt.sql");
    expect(applied).toContain("0062_question_submission_receipt.sql");
    expect(applied).toContain("0063_incentive_unresolved_creates.sql");
    expect(applied).toContain("0064_order_reward_consumed.sql");
    expect(applied).toContain("0065_review_erased_order_reward.sql");
    expect(applied).toContain("0067_shop_intake_recent.sql");
    expect(applied.slice(-13)).toEqual([
      "0068_rls_tenant_helper_and_comments.sql",
      R0_MIGRATION,
      R6_MIGRATION,
      W2_MIGRATION,
      W2_WIRING_MIGRATION,
      R2_HARDENING_MIGRATION,
      R4_MIGRATION,
      R5_MIGRATION,
      R6_LIFECYCLE_MIGRATION,
      R39_INCENTIVE_SCALE_MIGRATION,
      R40_ISSUANCE_MIN_ORDER_MIGRATION,
      R41_VALIDATE_MIN_ORDER_MIGRATION,
      R42_VALIDATE_INCENTIVE_SCALE_MIGRATION,
    ]);
    expect(
      (
        await pool.query<{ name: string }>("select name from schema_migrations order by name")
      ).rows.map((entry) => entry.name),
    ).toEqual(files);
    // Running it again finds nothing left to apply.
    await expectMigrationStage(pool, []);
  });

  it("upgrades populated 0068 and 0069 databases, rolling back failed migrations with grants intact", async () => {
    const upgradeName = `r0_upgrade_${randomBytes(6).toString("hex")}`;
    const stage = mkdtempSync(join(tmpdir(), "reviews-r0-"));
    const admin = new pg.Client({ connectionString: adminUrl });
    const url = new URL(adminUrl);
    url.pathname = `/${upgradeName}`;
    const upgrade = new TestPool({ connectionString: url.toString(), max: 1 });
    let upgradeApp: pg.Pool | undefined;
    try {
      await admin.connect();
      await admin.query(`create database ${upgradeName}`);
      const historical = readdirSync(MIGRATIONS_DIR)
        .filter((file) => file.endsWith(".sql") && file < R0_MIGRATION)
        .toSorted();
      expect(historical.at(-1)).toBe("0068_rls_tenant_helper_and_comments.sql");
      cpSync(MIGRATIONS_DIR, stage, {
        recursive: true,
        filter: (source) => !source.endsWith(".sql") || basename(source) < R0_MIGRATION,
      });
      await expectMigrationStage(upgrade, historical, stage);

      const {
        rows: [tenant],
      } = await upgrade.query<{ id: string }>(`
        insert into tenant (host, shop_key, public_key, created_at)
        values ('shopify', 'r0-upgrade.myshopify.com', 'pk_upgrade', now())
        returning id
      `);
      await upgrade.query(
        `insert into workflow_runs (run_id, workspace_id, workflow_name, idempotency_key, status)
         values (gen_random_uuid(), $1, 'r0-upgrade', 'existing-run', 'queued')`,
        [tenant!.id],
      );
      upgradeApp = await reviewsAppPool(upgrade, 1);
      const visibleRuns = (guc: "app.workspace_id" | "app.tenant_id") =>
        withRolledBackTransaction(upgradeApp!, async (client) => {
          await client.query("select set_config($1, $2, true)", [guc, tenant!.id]);
          return (await client.query("select idempotency_key from workflow_runs")).rows;
        });
      const existingRun = [{ idempotency_key: "existing-run" }];
      expect(await visibleRuns("app.tenant_id")).toEqual(existingRun);
      expect(await visibleRuns("app.workspace_id")).toEqual([]);
      const ledger = async () =>
        (
          await upgrade.query<{ name: string; applied_at: string }>(
            "select name, applied_at::text from schema_migrations order by name",
          )
        ).rows;
      const originalLedger = await ledger();
      const originalCatalog = await selfScoperCatalog(upgrade);
      expect(
        originalCatalog.map(({ signature, app_execute, app_owns }) => ({
          signature,
          app_execute,
          app_owns,
        })),
      ).toEqual(
        SELF_SCOPERS.map((signature) => ({
          signature,
          app_execute: signature !== REDACTION_TRIGGER_FUNCTION,
          app_owns: false,
        })),
      );
      const originalPolicy = await workflowPolicy(upgrade);

      const r0 = readFileSync(new URL(R0_MIGRATION, MIGRATIONS_DIR), "utf8");
      writeFileSync(join(stage, R0_MIGRATION), r0 + "\nselect 1 / 0;\n");
      await expectMigrationStage(upgrade, { code: "22012" }, stage);
      expect(await ledger()).toEqual(originalLedger);
      expect(await workflowPolicy(upgrade)).toEqual(originalPolicy);
      expect(await selfScoperCatalog(upgrade)).toEqual(originalCatalog);
      expect(await visibleRuns("app.workspace_id")).toEqual([]);

      writeFileSync(join(stage, R0_MIGRATION), r0);
      await expectMigrationStage(upgrade, [R0_MIGRATION], stage);
      const upgradedLedger = await ledger();
      expect(upgradedLedger.at(-1)?.name).toBe(R0_MIGRATION);
      expect(upgradedLedger.slice(0, -1)).toEqual(originalLedger);
      const upgradedCatalog = await selfScoperCatalog(upgrade);
      expect(upgradedCatalog.map(({ attributes }) => attributes)).toEqual(
        originalCatalog.map(({ attributes }) => attributes),
      );
      expect(await databaseRoleProblems(upgradeApp, { video: true })).toEqual([]);
      expect(await visibleRuns("app.tenant_id")).toEqual(existingRun);
      expect(await visibleRuns("app.workspace_id")).toEqual(existingRun);
      await expectMigrationStage(upgrade, [], stage);
      expect(await ledger()).toEqual(upgradedLedger);

      const r5Helper = await tenantHelperCatalog(upgrade);
      expect(r5Helper).toMatchObject({
        language: "plpgsql",
        volatility: "s",
        definer: false,
        parallel: "r",
        settings: ["search_path=pg_catalog"],
        app_execute: true,
      });
      const r6 = readFileSync(new URL(R6_MIGRATION, MIGRATIONS_DIR), "utf8");
      writeFileSync(join(stage, R6_MIGRATION), r6 + "\nselect 1 / 0;\n");
      await expectMigrationStage(upgrade, { code: "22012" }, stage);
      expect(await ledger()).toEqual(upgradedLedger);
      expect(await tenantHelperCatalog(upgrade)).toEqual(r5Helper);
      expect(await visibleRuns("app.tenant_id")).toEqual(existingRun);

      const remaining = [
        R6_MIGRATION,
        W2_MIGRATION,
        W2_WIRING_MIGRATION,
        R2_HARDENING_MIGRATION,
        R4_MIGRATION,
        R5_MIGRATION,
        R6_LIFECYCLE_MIGRATION,
        R39_INCENTIVE_SCALE_MIGRATION,
        R40_ISSUANCE_MIN_ORDER_MIGRATION,
        R41_VALIDATE_MIN_ORDER_MIGRATION,
        R42_VALIDATE_INCENTIVE_SCALE_MIGRATION,
      ];
      await expectMigrationStage(upgrade, remaining);
      const finalLedger = await ledger();
      expect(finalLedger.slice(-remaining.length).map((entry) => entry.name)).toEqual(remaining);
      expect(finalLedger.slice(0, -remaining.length)).toEqual(upgradedLedger);
      expect(await tenantHelperCatalog(upgrade)).toEqual({
        ...r5Helper,
        language: "sql",
        settings: ["search_path=pg_catalog, pg_temp"],
        comment:
          "Step 6 tenant scope helper reads only app.workspace_id. The legacy app.tenant_id setting is retired and ignored.",
      });
      expect(await visibleRuns("app.tenant_id")).toEqual([]);
      expect(await visibleRuns("app.workspace_id")).toEqual(existingRun);
      const finalCatalog = await selfScoperCatalog(upgrade);
      expect(finalCatalog).toEqual(await selfScoperCatalog(pool));
      // 0072 rewrites one product page bundle body. Owners, grants and settings stay as they were.
      const withoutBody = (catalog: typeof finalCatalog) =>
        catalog.map(({ signature, attributes, app_execute, app_owns }) => ({
          signature,
          attributes,
          app_execute,
          app_owns,
        }));
      expect(withoutBody(finalCatalog)).toEqual(withoutBody(upgradedCatalog));
      expect(await workflowPolicy(upgrade)).toEqual(await workflowPolicy(pool));
      expect(await databaseRoleProblems(upgradeApp, { video: true })).toEqual([]);
      await expectMigrationStage(upgrade, []);
      expect(await ledger()).toEqual(finalLedger);

      const freshSchema = dumpNormalizedSchema(pool.options.connectionString!);
      expect(dumpNormalizedSchema(url.toString())).toBe(freshSchema);
      expect(freshSchema).toBe(readFileSync(new URL("schema.sql", MIGRATIONS_DIR), "utf8"));
    } finally {
      await upgradeApp?.end();
      await upgrade.end();
      try {
        await admin.query(`drop database if exists ${upgradeName} with (force)`);
      } finally {
        await admin.end();
        rmSync(stage, { recursive: true, force: true });
      }
    }
  }, 120_000);

  it("0073 deletes verification tokens of erased reviews and validates the 0071 and 0072 checks", async () => {
    const core = createReviewCore({ pool, clock, keyring });
    const tenant = await core.createTenant({ host: "shopify", shopKey: "rc-0073.myshopify.com" });
    const kept = await core.submitReview(tenant.id, reviewInput());
    const erased = await core.submitReview(tenant.id, reviewInput());
    await core.eraseReview(tenant.id, erased.reviewId);
    for (const reviewId of [kept.reviewId, erased.reviewId]) {
      await pool.query(
        `insert into review_onsite_verification (id, tenant_id, review_id, token_hash, email_hmac, expires_at)
         values (gen_random_uuid(), $1, $2, $3, $4, now() + interval '1 day')`,
        [tenant.id, reviewId, randomBytes(32), randomBytes(32)],
      );
    }

    await pool.query("delete from schema_migrations where name = $1", [R2_HARDENING_MIGRATION]);
    await expectMigrationStage(pool, [R2_HARDENING_MIGRATION]);

    const { rows } = await pool.query<{ review_id: string }>(
      "select review_id from review_onsite_verification where tenant_id = $1",
      [tenant.id],
    );
    expect(rows).toEqual([{ review_id: kept.reviewId }]);
    const checks = await pool.query<{ conname: string; convalidated: boolean }>(
      `select conname, convalidated from pg_constraint where conname = any($1) order by conname`,
      [["product_answer_author_kind_check", "product_question_asker_email_key"]],
    );
    expect(checks.rows).toEqual([
      { conname: "product_answer_author_kind_check", convalidated: true },
      { conname: "product_question_asker_email_key", convalidated: true },
    ]);
  });

  it("enables and forces row level security on every public table but the migration log and tenant", async () => {
    const { rows } = await appPool.query<{
      name: string;
      enabled: boolean;
      forced: boolean;
      active: boolean;
    }>(
      `select c.relname as name, c.relrowsecurity as enabled, c.relforcerowsecurity as forced,
              row_security_active(c.oid) as active
       from pg_class c
       join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public' and c.relkind in ('r', 'p')
         and c.relname not in ('schema_migrations', 'tenant')
       order by c.relname`,
    );
    expect(rows).toHaveLength(104);
    expect(rows.filter((row) => !row.enabled || !row.forced || !row.active)).toEqual([]);
  });

  it("lets reviews_app write and read through the app, and never truncate or create temp tables", async () => {
    const tenant = await createReviewCore({ pool, clock, keyring }).createTenant({
      host: "shopify",
      shopKey: "rc-dry-run.myshopify.com",
    });
    const core = createReviewCore({ pool: appPool, clock, keyring });
    const { reviewId } = await core.submitReview(tenant.id, reviewInput());
    const pending = await core.moderationQueue(tenant.id);
    expect(pending.map((item) => item.review.id)).toContain(reviewId);

    const client = await appPool.connect();
    try {
      await expect(client.query("truncate review")).rejects.toMatchObject({ code: "42501" });
      await expect(client.query("create temp table rc_probe (n int)")).rejects.toMatchObject({
        code: "42501",
      });
    } finally {
      client.release();
    }
  });

  describe("at 10,000 reviews per store", () => {
    let tenantId: string;
    const page = { limit: 25, offset: 0 } as const;

    beforeAll(async () => {
      const core = createReviewCore({ pool, clock, keyring });
      tenantId = (await core.createTenant({ host: "shopify", shopKey: "rc-scale.myshopify.com" }))
        .id;
      const otherId = (
        await core.createTenant({ host: "shopify", shopKey: "rc-scale-other.myshopify.com" })
      ).id;
      await seedDecidedReviews(pool, tenantId, clock.now(), REVIEWS);
      await seedDecidedReviews(pool, otherId, clock.now(), REVIEWS);
      for (const id of [tenantId, otherId]) {
        await pool.query(
          `insert into review_engagement_event
             (tenant_id, day, session_token_hash, product_id, kind, event_count, first_at, last_at,
              received_at)
           select $1::uuid, (at at time zone 'UTC')::date,
             encode(sha256(($1::text || s)::bytea), 'hex'),
             'p-' || (s % 37), 'widget_viewed', 1, at, at, at
           from generate_series(1, $3::int * $4::int) as s,
             lateral (select $2::timestamptz - make_interval(mins => s * (24 * 60 * $3::int) / ($3::int * $4::int)) as at) t`,
          [id, clock.now(), ENGAGEMENT_DAYS, SESSIONS_PER_DAY],
        );
      }
      await pool.query("vacuum analyze");
    }, 300_000);

    it("lists decided reviews on indexes, never a sequential scan of decision or review", async () => {
      const runs: number[] = [];
      await withRolledBackTransaction(appPool, async (client) => {
        await client.query("select set_config('app.workspace_id', $1, true)", [tenantId]);
        for (let run = 0; run < 5; run++) {
          let executionMs = 0;
          const plans: PlanNode[] = [];
          const listed = await decidedReviewPage(
            {
              async query(text: string, values?: unknown[]) {
                const { rows } = await client.query<{
                  "QUERY PLAN": [{ Plan: PlanNode; "Execution Time": number }];
                }>(`explain (analyze, format json) ${text}`, values);
                const [top] = rows[0]!["QUERY PLAN"];
                executionMs += top["Execution Time"];
                plans.push(top.Plan);
                return (await client.query(text, values)) as never;
              },
            } as Parameters<typeof decidedReviewPage>[0],
            tenantId,
            page,
          );
          expect(listed.items).toHaveLength(page.limit);
          const seqScans = plans
            .flatMap(executedNodes)
            .filter(
              (node) =>
                node["Node Type"] === "Seq Scan" &&
                (node["Relation Name"] === "decision" || node["Relation Name"] === "review"),
            );
          expect(seqScans).toEqual([]);
          runs.push(executionMs);
        }
      });
      expect(median(runs)).toBeLessThan(250);
    });

    it("refreshes no day on the pass after the watermark advances, in under 50 ms", async () => {
      const attribution = createAttributionService({
        pool: appPool,
        clock,
        sessionHashKey: "release-candidate-session-hash-key-0123",
      });
      const first = await attribution.refreshDailyRollups(tenantId);
      expect(first.refreshedDays).toBeGreaterThanOrEqual(ENGAGEMENT_DAYS);
      const { rows } = await pool.query<{ watermark: Date }>(
        "select watermark_at as watermark from attribution_rollup_state where tenant_id = $1",
        [tenantId],
      );
      expect(rows).toHaveLength(1);

      clock.advance(MINUTE);
      const runs: number[] = [];
      for (let run = 0; run < 5; run++) {
        const started = performance.now();
        expect(await attribution.refreshDailyRollups(tenantId)).toEqual({ refreshedDays: 0 });
        runs.push(performance.now() - started);
      }
      expect(median(runs)).toBeLessThan(50);
    });
  });
});
