import { it, expect } from "vitest";
import { readAnalytics } from "../../src/store/analytics.ts";
import { withRepeatableReadTenantTransaction } from "../../src/store/db.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createWorld } from "../support/world.ts";

it("reads 10,000 order outcomes in five analytics queries under the app role", async () => {
  const w = await createWorld();
  const pool = await reviewsAppPool(w.pool, 1);
  try {
    const { id } = await w.tenant();
    const now = w.clock.now();
    const profile = process.env.REVIEWS_COHORT_PROFILE;
    const varied = profile === "products";
    await w.pool.query(
      `insert into request (tenant_id, order_id, step, state, sent_at, delivered_at, submitted_at, scheduled_at)
       select $1::uuid,g::text,'first'::request_step,'sent'::request_state,$2::timestamptz,$2,null::timestamptz,$2 from generate_series(1,10000) g
       union all select $1,g::text,'reminder','submitted',$2,$2,$2,null from generate_series(2,10000,2) g
       union all select $1,g::text,'reminder_2','submitted',$2,$2,$2,null from generate_series(3,10000,3) g`,
      [id, now],
    );
    // A signed-link review for every fourth order exercises both hits and misses.
    await w.pool.query(
      `with accepted as (
         insert into review (tenant_id, order_id, product_id, subject_kind, source, collection_method,
           app_verification_status, verification_method, verified_at, state, published_rating,
           current_revision, published_revision, submitted_at, published_at, created_at, updated_at)
         select $1, g::text, case when $3 and g % 8 = 4
           then 'cup-' || lpad(g::text, 5, '0') else 'mug' end, 'product', 'request_email', 'post_fulfillment',
           'verified_buyer', 'signed_link', $2, 'published', 4, 1, 1, $2, $2, $2, $2
         from generate_series(4,10000,4) g
         returning tenant_id, id, submitted_at
       )
       insert into review_revision (tenant_id, review_id, n, body, rating, body_hash, submitted_at)
       select tenant_id, id, 1, 'Comfortable handle', 4, md5('Comfortable handle'), submitted_at from accepted`,
      [id, now, varied],
    );
    await w.pool.query("analyze request");
    await w.pool.query("analyze review");
    const times: number[] = [];
    const cpuMs: number[] = [];
    const runs = profile === "1" || varied ? 101 : 1;
    const statements: { sql: string; values: unknown[] }[] = [];
    for (let i = 0; i < runs; i++) {
      let queries = 0;
      const cpu = process.cpuUsage();
      const start = performance.now();
      const result = await withRepeatableReadTenantTransaction(pool, id, async (db) =>
        readAnalytics(
          {
            async query(sql: string, values: unknown[]) {
              queries++;
              if (runs > 1 && !i && queries === 4) statements.push({ sql, values });
              return db.query(sql, values);
            },
          } as Parameters<typeof readAnalytics>[0],
          id,
          "30d",
          now,
        ),
      );
      if (i > 0) {
        times.push(performance.now() - start);
        const used = process.cpuUsage(cpu);
        cpuMs.push((used.user + used.system) / 1000);
      }
      expect(queries).toBe(5);
      expect(result.requests).toEqual({ sent: 10000, reviewed: 6667, previousSent: 0 });
      expect(result.requestCohort).toEqual({
        measuredAt: now,
        delivered: 10000,
        opened: 0,
        clicked: 0,
        bounced: 0,
        published: 2500,
        products: varied
          ? [
              { productId: "mug", submitted: 1250, published: 1250 },
              ...["00004", "00012", "00020", "00028"].map((suffix) => ({
                productId: `cup-${suffix}`,
                submitted: 1,
                published: 1,
              })),
            ]
          : [{ productId: "mug", submitted: 2500, published: 2500 }],
        schedule: { due: 10000, sent: 10000, late: 0, skipped: 0, failed: 0, unconfirmed: 0 },
      });
    }
    if (times.length) {
      const sorted = times.toSorted((a, b) => a - b);
      const { sql, values } = statements[0]!;
      const { rows } = await withRepeatableReadTenantTransaction(pool, id, (db) =>
        db.query("explain (analyze, timing off, buffers, format json) " + sql, values),
      );
      const [{ Plan: plan, "Execution Time": executionMs }] = rows[0]["QUERY PLAN"];
      console.info(
        JSON.stringify({
          products: varied ? 1251 : 1,
          n: times.length,
          p50: sorted[49],
          p95: sorted[94],
          p99: sorted[98],
          times,
          cpuMs,
          maxRssKiB: process.resourceUsage().maxRSS,
          executionMs,
          reads: plan["Shared Read Blocks"],
          hits: plan["Shared Hit Blocks"],
          tempRead: plan["Temp Read Blocks"],
          tempWritten: plan["Temp Written Blocks"],
        }),
      );
    }
  } finally {
    await pool.end();
    await w.close();
  }
}, 120000);
