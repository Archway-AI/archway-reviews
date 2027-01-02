import type pg from "pg";
import { expect, it } from "vitest";
import type { Clock } from "../../src/domain/deadline.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createImportService, csvImportHashes } from "../../src/service/importers.ts";
import { createReviewCore } from "../../src/service/review-core.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { reviewsAppPool } from "../support/db.ts";
import { seedDecidedReviews } from "../support/decided-reviews-fixture.ts";
import { createWorld } from "../support/world.ts";

const skipDbMutation =
  Boolean(process.env.TEST_DATABASE_URL) && process.env.REVIEWS_ALLOW_DISPOSABLE_TEST_DB !== "1";

function importService(pool: pg.Pool, clock: Clock) {
  const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
  const core = createReviewCore({ pool, clock, keyring });
  return createImportService({
    pool,
    core,
    keyring,
    clock,
    resolveProductId: ({ productId }) => productId,
  });
}

it.skipIf(skipDbMutation).each(["fresh", "alternating", "analyzed"] as const)(
  "bounds parent visits for the %s import fixture",
  async (mode) => {
    const w = await createWorld();
    const pools = [await reviewsAppPool(w.pool, 1)];
    try {
      if (mode === "analyzed") {
        await seedDecidedReviews(w.pool, (await w.tenant()).id, w.clock.now(), 3000);
        await w.pool.query("analyze public.review");
      }
      if (mode === "alternating") {
        pools.push(await reviewsAppPool(w.pool, 1));
        const earlier = await w.tenant();
        await seedDecidedReviews(w.pool, earlier.id, w.clock.now(), 16);
        // Both backends have checked this foreign key before the import grows the table.
        for (const pool of pools) {
          await withTenantTransaction(pool, earlier.id, async (db) => {
            const warm = await db.query(
              `insert into outbox (tenant_id,review_id,kind,product_id,cause,payload,created_at)
               select tenant_id,id,'sync_rating',product_id,'publish','{}',submitted_at
               from review where tenant_id=$1`,
              [earlier.id],
            );
            expect(warm.rowCount).toBe(16);
          });
        }
      }
      const { id } = await w.tenant();
      const count = mode === "alternating" ? 2000 : 1500;
      const csv = [
        "Review ID,Product ID,Review Score,Review Content,Review Creation Date,Reviewer Display Name,Published",
        ...Array.from(
          { length: count },
          (_, i) => `j${i},${(i % 7) + 1},${(i % 5) + 1},Review number ${i},2026-01-02,Ava,true`,
        ),
      ].join("\n");

      const visits: number[] = [];
      const backends: number[] = [];
      const plans: string[] = [];
      for (const pool of pools) {
        const client = await pool.connect();
        const query = client.query.bind(client);
        // Count both sequential and index visits on the parent within the same transaction.
        async function reviewVisits() {
          const result = await query<{ pid: number; plan: string; visits: number }>(`
            select pg_backend_pid() as pid, current_setting('plan_cache_mode') as plan,
              (pg_stat_get_xact_tuples_returned('public.review'::regclass)
              + sum(pg_stat_get_xact_tuples_returned(indexrelid)))::int as visits
            from pg_index where indrelid='public.review'::regclass`);
          return result.rows[0]!;
        }
        client.query = (async (sql: string, params?: unknown[]) => {
          if (!/insert into outbox\s*\(/i.test(sql)) return query(sql, params);
          const before = await reviewVisits();
          backends.push(before.pid);
          plans.push(before.plan);
          const result = await query(sql, params);
          visits.push((await reviewVisits()).visits - before.visits);
          return result;
        }) as typeof client.query;
        client.release();
      }
      const service = importService(
        {
          connect: () => pools[visits.length % pools.length]!.connect(),
        } as pg.Pool,
        w.clock,
      );

      const start = performance.now();
      const result = await service.importCsvStream(id, {
        source: "yotpo_csv",
        ...csvImportHashes("yotpo_csv", csv),
        chunks: [csv],
      });
      const elapsedMs = performance.now() - start;
      expect(result.counts.created).toBe(count);
      const jobs = await w.pool.query(
        `select count(distinct review_id)::int as reviews, count(*)::int as jobs
         from outbox where tenant_id=$1 and cause='publish'`,
        [id],
      );
      // A new store is in migration mode, so the import queues no sync_rating job.
      expect(jobs.rows).toEqual([{ reviews: count, jobs: count * 3 }]);
      for (const pool of pools) {
        const db = await pool.connect();
        try {
          expect((await db.query("show plan_cache_mode")).rows).toEqual([
            { plan_cache_mode: "auto" },
          ]);
        } finally {
          db.release();
        }
      }
      if (process.env.REVIEWS_COLD_WRITE_PROFILE === "1")
        console.info(JSON.stringify({ mode, count, elapsedMs, visits, backends, plans }));
      expect(visits).toHaveLength(count / 500);
      expect(new Set(backends).size).toBe(pools.length);
      if (mode === "alternating") {
        expect(backends.slice(2)).toEqual(backends.slice(0, 2));
      } else {
        // Avoid repeated planning on a fresh backend or a table with statistics.
        for (const plan of plans.slice(mode === "fresh" ? 1 : 0)) expect(plan).toBe("auto");
      }
      // The first slice can scan its own 500 parents. Later slices should take
      // at most a handful of parent visits per job, regardless of tenant size.
      // A new store is in migration mode: three jobs per review, no sync_rating.
      const jobsPerSlice = 500 * 3;
      for (const n of visits.slice(1)) {
        expect(n).toBeGreaterThanOrEqual(jobsPerSlice);
        expect(n).toBeLessThan(20 * jobsPerSlice);
      }
    } finally {
      for (const pool of pools) await pool.end();
      await w.close();
    }
  },
  90000,
);

it.skipIf(skipDbMutation)(
  "honors an operator's plan setting and restores pooled sessions on rollback",
  async () => {
    const w = await createWorld();
    const pool = await reviewsAppPool(w.pool, 1);
    try {
      const { id } = await w.tenant();
      const service = importService(pool, w.clock);
      const csv =
        "id,product_id,rating,body,review_date,reviewer_name,curated\nj1,7,5,Great,2026-01-02,Ava,ok";
      await w.pool.query("alter table outbox add constraint synthetic_fault check (false)");
      await expect(service.importJudgemeCsv(id, csv)).rejects.toMatchObject({
        constraint: "synthetic_fault",
      });
      expect((await pool.query("show plan_cache_mode")).rows).toEqual([
        { plan_cache_mode: "auto" },
      ]);
      await pool.query("set plan_cache_mode = force_generic_plan");
      await w.pool.query(
        "alter table review_revision add constraint operator_mode check (current_setting('plan_cache_mode') = 'force_generic_plan')",
      );
      await expect(service.importJudgemeCsv(id, csv)).rejects.toMatchObject({
        constraint: "synthetic_fault",
      });
      expect((await pool.query("show plan_cache_mode")).rows).toEqual([
        { plan_cache_mode: "force_generic_plan" },
      ]);
      expect(
        (await w.pool.query("select count(*)::int n from review where tenant_id = $1", [id])).rows,
      ).toEqual([{ n: 0 }]);
    } finally {
      await pool.end();
      await w.close();
    }
  },
  30000,
);
