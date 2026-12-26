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
    await w.pool.query(
      `insert into request (tenant_id, order_id, step, state, sent_at, delivered_at, submitted_at, scheduled_at)
       select $1::uuid,g::text,'first'::request_step,'sent'::request_state,$2::timestamptz,$2,null::timestamptz,$2 from generate_series(1,10000) g
       union all select $1,g::text,'reminder','submitted',$2,$2,$2,null from generate_series(2,10000,2) g
       union all select $1,g::text,'reminder_2','submitted',$2,$2,$2,null from generate_series(3,10000,3) g`,
      [id, now],
    );
    await w.pool.query("analyze request");
    const times: number[] = [];
    const runs = process.env.REVIEWS_COHORT_PROFILE === "1" ? 101 : 1;
    for (let i = 0; i < runs; i++) {
      let queries = 0;
      const start = performance.now();
      const result = await withRepeatableReadTenantTransaction(pool, id, async (db) =>
        readAnalytics(
          {
            async query(sql: string, values: unknown[]) {
              queries++;
              return db.query(sql, values);
            },
          } as Parameters<typeof readAnalytics>[0],
          id,
          "30d",
          now,
        ),
      );
      if (i > 0) times.push(performance.now() - start);
      expect(queries).toBe(5);
      expect(result.requests).toEqual({ sent: 10000, reviewed: 6667, previousSent: 0 });
      expect(result.requestCohort).toEqual({
        measuredAt: now,
        delivered: 10000,
        opened: 0,
        clicked: 0,
        bounced: 0,
        published: 0,
        schedule: { due: 10000, sent: 10000, late: 0, skipped: 0, failed: 0, unconfirmed: 0 },
      });
    }
    if (times.length) {
      times.sort((a, b) => a - b);
      console.info(
        JSON.stringify({ n: times.length, p50: times[49], p95: times[94], p99: times[98] }),
      );
    }
  } finally {
    await pool.end();
    await w.close();
  }
}, 120000);
