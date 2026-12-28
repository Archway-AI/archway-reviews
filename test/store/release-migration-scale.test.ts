// Release candidate dry run: every migration applies in order to an empty PostgreSQL 18
// database, the grant script makes reviews_app a working least-privilege role, and the two hot
// paths this release changed stay on indexes at store scale under FORCE row level security.
import { randomBytes } from "node:crypto";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createAttributionService } from "../../src/service/attribution.ts";
import { createReviewCore } from "../../src/service/review-core.ts";
import { decidedReviewPage } from "../../src/store/decided-reviews.ts";
import { migrate } from "../../src/store/migrate.ts";
import { seedDecidedReviews } from "../support/decided-reviews-fixture.ts";
import { reviewsAppPool, TestPool } from "../support/db.ts";
import { MINUTE, reviewInput, TestClock } from "../support/world.ts";

const MIGRATIONS_DIR = fileURLToPath(new URL("../../migrations/", import.meta.url));
const REVIEWS = 10_000;
const ENGAGEMENT_DAYS = 40;
const SESSIONS_PER_DAY = 250;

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

  it("applies every migration from 0001 through 0071, in order, on an empty database", async () => {
    const { rows } = await pool.query<{ version: number }>(
      "select current_setting('server_version_num')::int as version",
    );
    expect(rows[0]!.version).toBeGreaterThanOrEqual(180_000);

    const files = readdirSync(MIGRATIONS_DIR)
      .filter((file) => file.endsWith(".sql") && file !== "schema.sql")
      .toSorted();
    expect(applied).toEqual(files);
    const numbers = new Set(applied.map((file) => file.slice(0, 4)));
    for (let n = 1; n <= 71; n++) expect(numbers).toContain(String(n).padStart(4, "0"));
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
    expect(applied).toContain("0068_rls_tenant_helper_and_comments.sql");
    expect(applied.slice(-3)).toEqual([
      "0069_integration_delivery_connector_log.sql",
      "0070_review_feature.sql",
      "0071_review_feature_recent.sql",
    ]);
    // Running it again finds nothing left to apply.
    expect((await migrate(pool)).applied).toEqual([]);
  });

  it("enables and forces row level security on every public table but the migration log and tenant", async () => {
    const { rows } = await pool.query<{ name: string; enabled: boolean; forced: boolean }>(
      `select c.relname as name, c.relrowsecurity as enabled, c.relforcerowsecurity as forced
       from pg_class c
       join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public' and c.relkind in ('r', 'p')
         and c.relname not in ('schema_migrations', 'tenant')
       order by c.relname`,
    );
    expect(rows.length).toBeGreaterThan(50);
    expect(rows.filter((row) => !row.enabled || !row.forced)).toEqual([]);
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
      const client = await appPool.connect();
      const runs: number[] = [];
      try {
        await client.query("select set_config('app.tenant_id', $1, false)", [tenantId]);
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
      } finally {
        client.release();
      }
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
