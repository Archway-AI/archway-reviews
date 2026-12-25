import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withTenantTransaction } from "../../src/store/db.ts";
import { decidedReviewPage } from "../../src/store/decided-reviews.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createWorld, lead, reviewInput, type World } from "../support/world.ts";

const BULK_REVIEWS = 15_000;
const OTHER_REVIEWS = 5_000;

interface PlanNode {
  readonly "Node Type": string;
  readonly "Index Name"?: string;
  readonly "Relation Name"?: string;
  readonly "Actual Rows": number;
  readonly "Actual Loops": number;
  readonly Plans?: readonly PlanNode[];
}

function executedNodes(node: PlanNode | undefined): PlanNode[] {
  if (!node || node["Actual Loops"] === 0) return [];
  return [node, ...(node.Plans ?? []).flatMap(executedNodes)];
}

describe("decided review list indexes over PostgreSQL (migration 0033)", () => {
  let w: World;
  let appPool: pg.Pool;
  let tenantId: string;
  let otherTenantId: string;
  let revertedReviewId: string;

  beforeAll(async () => {
    w = await createWorld();
    appPool = await reviewsAppPool(w.pool);
    tenantId = (await w.tenant("decided-indexes.myshopify.com")).id;
    otherTenantId = (await w.tenant("decided-indexes-other.myshopify.com")).id;

    for (const [id, count] of [
      [tenantId, BULK_REVIEWS],
      [otherTenantId, OTHER_REVIEWS],
    ] as const) {
      await w.pool.query(
        `with src as materialized (
           select gen_random_uuid() as id, g,
             $2::timestamptz - make_interval(mins => g) as at
           from generate_series(1, $3::int) as g
         ), ins_review as (
           insert into review (
             id, tenant_id, subject_kind, product_id, source, collection_method,
             app_verification_status, verification_method, state, current_revision,
             published_revision, submitted_at, published_at, created_at, updated_at,
             published_rating)
           select id, $1, 'product', 'bulk-' || (g % 50), 'api', 'unsolicited', 'unverified',
             'none', 'published', 1, 1, at, at, at, at, 4
           from src
         ), ins_revision as (
           insert into review_revision (tenant_id, review_id, n, body, rating, body_hash, submitted_at)
           select $1, id, 1, 'Bulk review ' || g, 4, md5(g::text), at from src
         )
         insert into decision (
           tenant_id, review_id, revision_n, scope, action, actor_kind, actor_id, actor_role,
           state_before, state_after, command_id, at)
         select $1, id, 1, 'review', 'publish', 'person', 'bulk-lead', 'lead', 'pending',
           'published', 'bulk:' || id, at
         from src`,
        [id, w.clock.now(), count],
      );
    }

    // Add a review with a reverted unpublish so the NOT EXISTS revert anti-join is exercised with real revert rows.
    const created = await w.core.submitReview(
      tenantId,
      reviewInput({
        content: {
          title: "Reverted decision check",
          body: "Kept published after revert.",
          rating: 5,
        },
      }),
    );
    revertedReviewId = created.reviewId;
    await w.decide(tenantId, revertedReviewId, { action: "publish" }, lead, "dec-idx-pub");
    const unpub = await w.decide(
      tenantId,
      revertedReviewId,
      { action: "unpublish", reason: "unrelated", evidence: { kind: "span", quote: "Kept" } },
      lead,
      "dec-idx-unpub",
    );
    await w.decide(
      tenantId,
      revertedReviewId,
      { action: "revert", decisionId: unpub.id },
      lead,
      "dec-idx-revert",
    );

    await w.pool.query("analyze review, review_revision, decision");
  }, 60_000);

  afterAll(async () => {
    await appPool.end();
    await w.close();
  });

  it("creates all three decided-review performance indexes", async () => {
    const { rows } = await w.pool.query<{ indexname: string }>(
      `select indexname from pg_indexes
       where indexname in (
         'decision_reverts_decision',
         'decision_review_effective_lookup',
         'review_tenant_decided_submitted'
       )
       order by indexname`,
    );
    expect(rows.map((row) => row.indexname)).toEqual([
      "decision_reverts_decision",
      "decision_review_effective_lookup",
      "review_tenant_decided_submitted",
    ]);
  });

  it("indexes decision reverts once, and keeps 0037's two filtered decided-review indexes", async () => {
    const { rows } = await w.pool.query<{ indexname: string }>(
      `select indexname from pg_indexes
       where schemaname = 'public'
         and ((tablename = 'decision' and indexdef like '%reverts_decision_id%')
           or indexname like 'review_decided_%')
       order by indexname`,
    );
    expect(rows.map((row) => row.indexname)).toEqual([
      "decision_reverts_decision",
      "review_decided_product_submitted",
      "review_decided_state_submitted",
    ]);
  });

  it("avoids sequential scans of decision and returns page 1 quickly under RLS", async () => {
    const plans: Array<{ sql: string; root: PlanNode | undefined; execMs: number }> = [];

    const page = await withTenantTransaction(appPool, tenantId, async (db) => {
      await db.query("set local statement_timeout = '8000'");
      const explainingDb = {
        async query(text: string, values?: unknown[]) {
          if (text.includes("from review r")) {
            const explained = await db.query<{
              "QUERY PLAN": [{ Plan: PlanNode; "Execution Time": number }];
            }>(`explain (analyze, format json) ${text}`, values);
            const doc = explained.rows[0]?.["QUERY PLAN"][0];
            plans.push({
              sql: text,
              root: doc?.Plan,
              execMs: doc?.["Execution Time"] ?? Number.POSITIVE_INFINITY,
            });
          }
          return db.query(text, values);
        },
      } as unknown as Parameters<typeof decidedReviewPage>[0];

      return decidedReviewPage(explainingDb, tenantId, { limit: 10, offset: 0 });
    });

    expect(page.total).toBe(BULK_REVIEWS + 1);
    expect(page.items).toHaveLength(10);
    expect(page.items[0]?.id).toBe(revertedReviewId);
    expect(page.items[0]?.decision.kind).toBe("publish");

    expect(plans).toHaveLength(2);
    for (const plan of plans) {
      const executed = executedNodes(plan.root);
      const decisionSeqScans = executed.filter(
        (node) => node["Node Type"] === "Seq Scan" && node["Relation Name"] === "decision",
      );
      expect(decisionSeqScans).toEqual([]);
      expect(plan.execMs).toBeLessThan(1_000);
    }
  }, 30_000);
});
