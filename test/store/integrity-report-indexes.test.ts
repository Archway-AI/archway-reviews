import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { summarizePlan } from "../../scripts/loadtest/explain.ts";
import { integrityRows } from "../../src/store/reads.ts";
import { createWorld, DAY, lead, reviewInput, type World } from "../support/world.ts";

const BULK_REVIEWS = 30_000;

describe("integrity report indexes over PostgreSQL (migration 0024)", () => {
  let w: World;
  let tenantId: string;
  let otherTenantId: string;

  beforeAll(async () => {
    w = await createWorld();
    tenantId = (await w.tenant("integrity-indexes.myshopify.com")).id;
    otherTenantId = (await w.tenant("integrity-indexes-other.myshopify.com")).id;
    for (const [id, count] of [
      [tenantId, BULK_REVIEWS],
      [otherTenantId, BULK_REVIEWS / 3],
    ] as const) {
      await w.pool.query(
        `with src as materialized (
           select gen_random_uuid() as id, g,
             $2::timestamptz - make_interval(hours => g) as at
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
    await w.pool.query("analyze review, review_revision, decision");
  });
  afterAll(() => w.close());

  it("creates both indexes", async () => {
    const { rows } = await w.pool.query<{ indexdef: string }>(
      `select indexdef from pg_indexes
       where indexname in ('review_revision_tenant_submitted', 'decision_tenant_at')
       order by indexname`,
    );
    expect(rows.map((row) => row.indexdef)).toEqual([
      "CREATE INDEX decision_tenant_at ON public.decision USING btree (tenant_id, at)",
      "CREATE INDEX review_revision_tenant_submitted ON public.review_revision USING btree (tenant_id, submitted_at)",
    ]);
  });

  it("reads a 7-day window of revisions and decisions by index range, with no Seq Scan on decision", async () => {
    const window = { from: new Date(w.clock.now().getTime() - 7 * DAY), to: w.clock.now() };
    const client = await w.pool.connect();
    let plan: ReturnType<typeof summarizePlan> | undefined;
    try {
      await integrityRows(
        {
          async query(text: string, values?: unknown[]) {
            const explained = await client.query<{ "QUERY PLAN": unknown }>(
              `explain (analyze, buffers, format json) ${text}`,
              values,
            );
            plan = summarizePlan(explained.rows[0]?.["QUERY PLAN"], ["decision"]);
            return { rows: [] };
          },
        } as unknown as Parameters<typeof integrityRows>[0],
        tenantId,
        window,
      );
    } finally {
      client.release();
    }
    expect(plan?.executedSeqScans).not.toContain("decision");
    expect(plan?.indexesUsed).toEqual(
      expect.arrayContaining(["review_revision_tenant_submitted", "decision_tenant_at"]),
    );
    expect(plan?.text).toMatch(
      /Index Scan using review_revision_tenant_submitted on review_revision \(rows=168 /,
    );
    expect(plan?.text).toMatch(/Index Scan using decision_tenant_at on decision \(rows=168 /);
    expect(plan?.rootRows).toBe(7 * 24);
  });

  it("returns the same report rows as before: one per revision in the window, for this tenant only", async () => {
    const { reviewId } = await w.core.submitReview(tenantId, reviewInput());
    await w.decide(tenantId, reviewId, { action: "publish" }, lead, "integrity-index-publish");
    const rows = await integrityRows(w.pool, tenantId, {
      from: new Date(w.clock.now().getTime() - 3 * 60 * 60 * 1000 - 1),
      to: new Date(w.clock.now().getTime() + 1),
    });
    expect(rows).toHaveLength(4);
    expect(rows.filter((row) => row.reviewId === reviewId)).toMatchObject([
      { rating: 4, erased: false, publishedBy: "person" },
    ]);
    const other = await w.pool.query<{ n: number }>(
      "select count(*)::int as n from review where tenant_id = $1 and id = any($2::uuid[])",
      [otherTenantId, rows.map((row) => row.reviewId)],
    );
    expect(other.rows[0]?.n).toBe(0);
  });
});
