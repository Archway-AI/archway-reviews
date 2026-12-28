import { loadavg } from "node:os";
import { it, expect } from "vitest";
import { withRepeatableReadTenantTransaction, withTenantTransaction } from "../../src/store/db.ts";
import { decidedReviewPage, type DecidedReviewFilter } from "../../src/store/decided-reviews.ts";
import { readTenantStateWithGeneration } from "../../src/store/tenants.ts";
import { reviewsAppPool } from "../support/db.ts";
import { seedDecidedReviews, seedTable } from "../support/decided-reviews-fixture.ts";
import { createWorld } from "../support/world.ts";

const checkout = process.env.REVIEWS_INBOX_MIXED_BASELINE;
const workloads: { name: string; tenant: 0 | 1; filter: DecidedReviewFilter; total: number }[] = [
  { name: "small", tenant: 0, filter: { limit: 100, offset: 0 }, total: 8500 },
  { name: "large", tenant: 1, filter: { limit: 100, offset: 0 }, total: 34000 },
  { name: "deep", tenant: 0, filter: { limit: 25, offset: 4000 }, total: 8500 },
  {
    name: "rating",
    tenant: 0,
    filter: { limit: 25, offset: 125, state: "published", rating: 5 },
    total: 1000,
  },
  { name: "search", tenant: 0, filter: { limit: 25, offset: 125, search: "Title " }, total: 8000 },
  {
    name: "team",
    tenant: 1,
    filter: {
      limit: 25,
      offset: 25,
      assignment: "mine",
      operatorId: "operator",
      tag: "fit",
      state: "published",
    },
    total: 2000,
  },
];

// Preserve the six-task comparison, including its queue depth, by default.
// Exercise both uninterrupted and reverted publications in the larger store.
if (process.env.REVIEWS_INBOX_RATING_SCALE === "1") {
  for (const rating of [1, 5] as const) {
    workloads.push({
      name: `large-rating-${rating}`,
      tenant: 1,
      filter: { limit: 25, offset: 125, state: "published", rating },
      total: rating === 1 ? 6000 : 4000,
    });
  }
}

function distribution(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b);
  const at = (p: number) => Math.round(sorted[Math.ceil(sorted.length * p) - 1]! * 100) / 100;
  return {
    min: sorted[0],
    p50: at(0.5),
    p95: sorted.length >= 20 ? at(0.95) : null,
    p99: sorted.length >= 100 ? at(0.99) : null,
    max: at(1),
  };
}

it.each([
  [5, null, null],
  [19, null, null],
  [20, 19, null],
  [99, 95, null],
  [100, 95, 99],
  [125, 119, 124],
] as const)("reports mixed inbox tails supported by %i samples", (size, p95, p99) => {
  const measurements = Array.from({ length: size }, (_, i) => size - i);
  expect(distribution(measurements)).toEqual({
    min: 1,
    p50: Math.ceil(size / 2),
    p95,
    p99,
    max: size,
  });
});

it.runIf(!!checkout)(
  "compares two stores sharing two readers during a concurrent team edit",
  async () => {
    const { decidedReviewPage: baselinePage } = await import("@inbox-baseline/mixed");
    const methods = { baseline: baselinePage, candidate: decidedReviewPage };
    type Side = keyof typeof methods;
    const w = await createWorld();
    const readers = await reviewsAppPool(w.pool, 2);
    const writer = await reviewsAppPool(w.pool, 1);
    const tenants: string[] = [];
    try {
      for (const count of [10000, 40000]) {
        const { id } = await w.tenant();
        tenants.push(id);
        await seedDecidedReviews(w.pool, id, w.clock.now(), count);
        await w.pool.query(
          `insert into review_follow_up (tenant_id,review_id,version,owner_id,tags,escalated,note,history)
     select $1,id,1,'operator','{fit}',false,'','[]' from ${seedTable(id)} where g%20=0`,
          [id],
        );
      }
      await w.pool.query("analyze");
      const target = await w.pool.query(`select id from ${seedTable(tenants[1]!)} where g=20`);
      async function read(side: Side, workload: (typeof workloads)[number]) {
        const id = tenants[workload.tenant]!;
        const start = performance.now();
        let entry = 0;
        const sql: number[] = [];
        const page = await withRepeatableReadTenantTransaction(readers, id, async (db) => {
          entry = performance.now() - start;
          if ((await readTenantStateWithGeneration(db, id))?.state !== "active")
            throw new Error("inactive fixture");
          return methods[side](
            {
              async query(text: string, values?: unknown[]) {
                const before = performance.now();
                const result = await db.query(text, values);
                sql.push(performance.now() - before);
                return result;
              },
            } as Parameters<typeof decidedReviewPage>[0],
            id,
            workload.filter,
          );
        });
        return { page, ms: performance.now() - start, entry, sql };
      }
      const samples: {
        side: Side;
        name: string;
        ms: number;
        entry: number;
        count: number;
        page: number;
      }[] = [];
      let maxQueue = 0;
      let lockWaits = 0;
      let polls = 0;
      let writes = 0;
      const quick = process.env.REVIEWS_INBOX_MIXED_QUICK === "1";
      const rounds = quick ? 5 : 125;
      const cpu = process.cpuUsage();
      const start = performance.now();
      for (let round = -3; round < rounds; round++) {
        const shift = (round + workloads.length) % workloads.length;
        const order = [...workloads.slice(shift), ...workloads.slice(0, shift)];
        const sides: Side[] = round % 2 ? ["candidate", "baseline"] : ["baseline", "candidate"];
        const outputs = [];
        for (const side of sides) {
          // Edit a private note. The public team flags stay identical for the paired reads.
          const write = withTenantTransaction(writer, tenants[1]!, async (db) =>
            db.query(
              `update review_follow_up set note=$3,version=version+1 where tenant_id=$1 and review_id=$2 returning version`,
              [tenants[1], target.rows[0].id, `Internal ${writes}`],
            ),
          );
          const requests = Promise.all(order.map((wk) => read(side, wk)));
          maxQueue = Math.max(maxQueue, readers.waitingCount);
          const poll =
            round >= 0 && round % 5 === 0
              ? w.pool.query(
                  "select count(*)::int n from pg_stat_activity where datname=current_database() and wait_event_type='Lock'",
                )
              : null;
          const [written, results, waits] = await Promise.all([write, requests, poll]);
          writes += 1;
          expect(written.rows[0].version).toBe(writes + 1);
          if (waits) {
            lockWaits += waits.rows[0].n;
            polls++;
          }
          for (const [i, result] of results.entries()) {
            const wk = order[i]!;
            expect(result.page.total).toBe(wk.total);
            expect(result.page.items.length).toBe(wk.filter.limit);
            expect(result.sql).toHaveLength(3);
            if (round >= 0)
              samples.push({
                side,
                name: wk.name,
                ms: result.ms,
                entry: result.entry,
                count: result.sql[0]!,
                page: result.sql[1]!,
              });
          }
          outputs.push(results.map((r) => r.page));
        }
        expect(outputs[0]).toEqual(outputs[1]);
      }
      const { user, system } = process.cpuUsage(cpu);
      console.info(
        JSON.stringify({
          quick,
          rounds,
          writes,
          lockWaits,
          polls,
          maxQueue,
          elapsedMs: performance.now() - start,
          nodeCpuMs: (user + system) / 1000,
          peakKiB: process.resourceUsage().maxRSS,
          load: loadavg(),
        }),
      );
      for (const { name } of workloads)
        for (const side of ["baseline", "candidate"] as const) {
          const selected = samples.filter((s) => s.side === side && s.name === name);
          expect(selected).toHaveLength(rounds);
          console.info(
            JSON.stringify({
              name,
              side,
              n: selected.length,
              wall: distribution(selected.map((s) => s.ms)),
              entry: distribution(selected.map((s) => s.entry)),
              count: distribution(selected.map((s) => s.count)),
              page: distribution(selected.map((s) => s.page)),
              processing: distribution(selected.map((s) => s.ms - s.entry)),
            }),
          );
        }
    } finally {
      await writer.end();
      await readers.end();
      await w.close();
    }
  },
  900000,
);
