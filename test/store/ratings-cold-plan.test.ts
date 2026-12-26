import { it, expect } from "vitest";
import {
  decidedRatingSnapshot,
  decidedReviewExport,
  followUpSelection,
} from "../../src/store/decided-reviews.ts";
import { type Db, withRepeatableReadTenantTransaction } from "../../src/store/db.ts";
import { reviewsAppPool } from "../support/db.ts";
import { seedDecidedReviews, seedTable } from "../support/decided-reviews-fixture.ts";
import { createWorld } from "../support/world.ts";

type Plan = {
  "Node Type": string;
  "Relation Name"?: string;
  "Actual Rows": number;
  "Actual Loops": number;
  "Rows Removed by Join Filter"?: number;
  "Rows Removed by Filter"?: number;
  "Shared Hit Blocks": number;
  "Shared Read Blocks": number;
  Plans?: Plan[];
};
// Account for loops as well as output. A bitmap index scan can revisit the whole
// tenant for every revision even when the aggregate returns only a few rows.
function visits(node: Plan): number {
  const perLoop =
    node["Actual Rows"] +
    (node["Rows Removed by Join Filter"] ?? 0) +
    (node["Rows Removed by Filter"] ?? 0);
  return (
    node["Actual Loops"] * perLoop +
    (node.Plans ?? []).reduce((sum, child) => sum + visits(child), 0)
  );
}

function measuredQuery(db: Db, fresh: boolean, operation: string, count: number) {
  return {
    async query(text: string, params: unknown[]) {
      const plan = await db.query("explain (analyze,buffers,format json) " + text, params);
      const report = plan.rows[0]["QUERY PLAN"][0];
      const root = report.Plan as Plan;
      const scanned = visits(root);
      console.info(
        JSON.stringify({
          fresh,
          operation,
          count,
          scanned,
          ms: report["Execution Time"],
          buffers: root["Shared Hit Blocks"] + root["Shared Read Blocks"],
        }),
      );
      // Leave room for planner variation. Old cold plans visited 10M to 16M rows.
      expect(scanned).toBeGreaterThan(0);
      expect(scanned).toBeLessThan(count * 80);
      return db.query(text, params);
    },
  } as Pick<Db, "query">;
}

it("reconciles published revisions without rescanning a full tenant before statistics refresh", async () => {
  const w = await createWorld();
  const pool = await reviewsAppPool(w.pool, 1);
  const count = 4000;
  try {
    const { id } = await w.tenant();
    await seedDecidedReviews(w.pool, id, w.clock.now(), count);
    const expected = await w.pool
      .query(`select coalesce(product_id,'site') as id, rating1 as rating, count(*)::int n
     from ${seedTable(id)} where kind like 'published%' group by 1,2`);
    for (const fresh of [false, true]) {
      if (fresh) await w.pool.query("analyze review, review_revision, decision");
      await withRepeatableReadTenantTransaction(pool, id, async (db) => {
        const rows = await decidedRatingSnapshot(measuredQuery(db, fresh, "ratings", count), id, {
          state: "published",
          limit: 25,
          offset: 0,
        });
        expect(rows?.flatMap((r) => r.stars).reduce((a, b) => a + b, 0)).toBe((count * 11) / 20);
        for (const row of expected.rows) {
          expect(rows?.find((r) => r.id === row.id)?.stars[row.rating - 1]).toBe(row.n);
        }
        if (fresh) {
          const page = { state: "published", limit: 25, offset: 0 } as const;
          // Published edits must use the visible revision for both rating and search.
          expect(
            await decidedRatingSnapshot(db, id, { ...page, search: "Edited body with phone" }),
          ).toEqual([]);
          const searched = await decidedRatingSnapshot(db, id, { ...page, search: "Title " });
          expect(searched).toEqual(rows);
          const filtered = await decidedRatingSnapshot(db, id, { ...page, rating: 2 });
          expect(filtered).toEqual(
            rows
              ?.filter((row) => (row.stars[1] ?? 0) > 0)
              .map((row) => ({ ...row, stars: [0, row.stars[1], 0, 0, 0] })),
          );
        }
      });
    }
  } finally {
    await pool.end();
    await w.close();
  }
});

it("bounds published export and follow-up work before statistics refresh", async () => {
  const w = await createWorld();
  const pool = await reviewsAppPool(w.pool, 1);
  const count = 4000;
  try {
    const { id: tenantId } = await w.tenant();
    await seedDecidedReviews(w.pool, tenantId, w.clock.now(), count);
    const expected = await w.pool.query(
      `select id, rating1 as rating from ${seedTable(tenantId)}
       where kind like 'published%' order by at desc, id desc`,
    );
    const page = { state: "published", limit: 25, offset: 0 } as const;
    for (const fresh of [false, true]) {
      if (fresh) await w.pool.query("analyze review, review_revision, decision");
      await withRepeatableReadTenantTransaction(pool, tenantId, async (db) => {
        const rows = await decidedReviewExport(
          measuredQuery(db, fresh, "index", count),
          tenantId,
          page,
        );
        const selection = await followUpSelection(
          measuredQuery(db, fresh, "bulk", count),
          tenantId,
          page,
        );
        expect(rows?.map(({ id, rating, revisionN }) => ({ id, rating, revisionN }))).toEqual(
          expected.rows.map(({ id, rating }) => ({ id, rating, revisionN: 1 })),
        );
        const ids = expected.rows.map((row) => row.id).toSorted();
        expect(selection.map((row) => row.id)).toEqual(ids.slice(0, 1001));
        expect(selection.every((row) => row.revision === 1 && row.state === "published")).toBe(
          true,
        );
        if (fresh) {
          // Searching every decided title must preserve order and exclude pending edits.
          const searched = { ...page, search: "Title " };
          expect(await decidedReviewExport(db, tenantId, searched)).toEqual(rows);
          expect(await followUpSelection(db, tenantId, searched)).toEqual(selection);
          const pending = { ...page, search: "Edited body with phone" };
          expect(await decidedReviewExport(db, tenantId, pending)).toEqual([]);
          expect(await followUpSelection(db, tenantId, pending)).toEqual([]);
        }
      });
    }
  } finally {
    await pool.end();
    await w.close();
  }
});
