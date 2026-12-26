import { it, expect } from "vitest";
import { decidedRatingSnapshot } from "../../src/store/decided-reviews.ts";
import { withRepeatableReadTenantTransaction } from "../../src/store/db.ts";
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
        let scanned = 0;
        const rows = await decidedRatingSnapshot(
          {
            async query(text: string, params: unknown[]) {
              const plan = await db.query("explain (analyze,buffers,format json) " + text, params);
              const report = plan.rows[0]["QUERY PLAN"][0];
              const root = report.Plan as Plan;
              scanned = visits(root);
              console.info(
                JSON.stringify({
                  fresh,
                  count,
                  scanned,
                  ms: report["Execution Time"],
                  buffers: root["Shared Hit Blocks"] + root["Shared Read Blocks"],
                }),
              );
              return db.query(text, params);
            },
          } as Parameters<typeof decidedRatingSnapshot>[0],
          id,
          { state: "published", limit: 25, offset: 0 },
        );
        expect(rows?.flatMap((r) => r.stars).reduce((a, b) => a + b, 0)).toBe((count * 11) / 20);
        for (const row of expected.rows) {
          expect(rows?.find((r) => r.id === row.id)?.stars[row.rating - 1]).toBe(row.n);
        }
        // Keep ample room for planner variation. The old cold plan visited 15.7M rows.
        expect(scanned).toBeGreaterThan(0);
        expect(scanned).toBeLessThan(count * 80);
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
