import { execFileSync } from "node:child_process";
import { loadavg } from "node:os";
import { expect, it } from "vitest";
import { decidedReviewPage } from "../../src/store/decided-reviews.ts";
import { withRepeatableReadTenantTransaction } from "../../src/store/db.ts";
import { readTenantStateWithGeneration } from "../../src/store/tenants.ts";
import { reviewsAppPool } from "../support/db.ts";
import { seedDecidedReviews } from "../support/decided-reviews-fixture.ts";
import { createWorld } from "../support/world.ts";

const checkout = process.env.REVIEWS_INBOX_BASELINE;
const sizes = [10000, 40000];
const repeats = 125;

it.runIf(!!checkout)(
  "compares complete inbox reads with a trusted baseline checkout",
  async () => {
    const baseline = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: checkout,
      encoding: "utf8",
    }).trim();
    const baselineStatements = baseline === "89d899f075f73252432b57a8597e1aff9be860e0" ? 3 : 6;
    const { decidedReviewPage: baselinePage } = await import("@inbox-baseline/paired");
    const methods = { baseline: baselinePage, candidate: decidedReviewPage };
    type Side = keyof typeof methods;
    const w = await createWorld();
    const app = await reviewsAppPool(w.pool, 2);
    try {
      const tenants: string[] = [];
      for (const size of sizes) {
        const { id } = await w.tenant();
        tenants.push(id);
        await seedDecidedReviews(w.pool, id, w.clock.now(), size);
      }
      await w.pool.query("analyze");
      console.info(
        JSON.stringify({
          baseline,
          baselineStatements,
          sizes,
          repeats,
          load: loadavg(),
          node: process.version,
        }),
      );
      async function read(side: Side, tenant: number, limit: number, profile = false) {
        const id = tenants[tenant]!;
        const start = performance.now();
        let acquired = 0;
        const phases: number[] = [];
        const page = await withRepeatableReadTenantTransaction(app, id, async (db) => {
          acquired = performance.now() - start;
          if ((await readTenantStateWithGeneration(db, id))?.state !== "active")
            throw new Error("inactive fixture");
          return methods[side](
            {
              async query(text: string, values?: unknown[]) {
                if (profile) {
                  const plan = await db.query(
                    "explain (analyze,buffers,format json) " + text,
                    values,
                  );
                  const doc = plan.rows[0]["QUERY PLAN"][0];
                  console.info(
                    JSON.stringify({
                      side,
                      tenant,
                      limit,
                      statement: phases.length + 1,
                      ms: doc["Execution Time"],
                      hits: doc.Plan["Shared Hit Blocks"],
                      reads: doc.Plan["Shared Read Blocks"],
                      node: doc.Plan["Node Type"],
                    }),
                  );
                }
                const then = performance.now();
                const result = await db.query(text, values);
                phases.push(performance.now() - then);
                return result;
              },
            } as Parameters<typeof decidedReviewPage>[0],
            id,
            { limit, offset: 0 },
          );
        });
        return { page, ms: performance.now() - start, acquired, phases };
      }
      for (const limit of [25, 100]) {
        for (const concurrent of [false, true]) {
          const group = concurrent ? [0, 1] : [0];
          const report: {
            side: Side;
            tenant: number;
            ms: number;
            acquired: number;
            phases: number[];
            pair: number;
          }[] = [];
          let maxQueue = 0;
          let lockSamples = 0;
          let polls = 0;
          for (const side of ["baseline", "candidate"] as const)
            for (const tenant of group) await read(side, tenant, limit, true);
          const cpu = process.cpuUsage();
          const started = performance.now();
          for (let pair = -3; pair < repeats; pair++) {
            const sides: Side[] = pair % 2 ? ["candidate", "baseline"] : ["baseline", "candidate"];
            const pages = [];
            for (const side of sides) {
              const running = group.map((tenant) => read(side, tenant, limit));
              maxQueue = Math.max(maxQueue, app.waitingCount);
              if (pair >= 0 && pair % 5 === 0) {
                const waits = await w.pool.query(
                  "select count(*)::int n from pg_stat_activity where datname=current_database() and wait_event_type='Lock'",
                );
                lockSamples += waits.rows[0].n;
                polls++;
              }
              const results = await Promise.all(running);
              pages.push(results.map((r) => r.page));
              for (const [tenant, { page, ...sample }] of results.entries()) {
                expect(page.items).toHaveLength(limit);
                expect(page.total).toBe((sizes[tenant]! * 17) / 20);
                expect(sample.phases.length).toBe(side === "candidate" ? 3 : baselineStatements);
                if (pair >= 0) report.push({ side, tenant, pair, ...sample });
              }
            }
            expect(pages[0]).toEqual(pages[1]);
          }
          const { user, system } = process.cpuUsage(cpu);
          console.info(
            JSON.stringify({
              limit,
              concurrent,
              polls,
              lockSamples,
              maxQueue,
              nodeCpuMs: (user + system) / 1000,
              nodePeakKiB: process.resourceUsage().maxRSS,
              elapsedMs: performance.now() - started,
              load: loadavg(),
            }),
          );
          for (const tenant of group)
            for (const side of ["baseline", "candidate"] as const) {
              const samples = report.filter((s) => s.tenant === tenant && s.side === side);
              const sorted = samples.map((s) => s.ms).toSorted((a, b) => a - b);
              const percentile = (p: number) => sorted[Math.ceil(sorted.length * p) - 1];
              console.info(
                JSON.stringify({
                  tenant,
                  limit,
                  concurrent,
                  side,
                  n: samples.length,
                  p50: percentile(0.5),
                  p95: percentile(0.95),
                  p99: percentile(0.99),
                  max: sorted.at(-1),
                  meanSqlMs: samples[0]!.phases.map(
                    (_, i) => samples.reduce((sum, s) => sum + s.phases[i]!, 0) / samples.length,
                  ),
                }),
              );
              console.info(
                JSON.stringify({
                  tenant,
                  limit,
                  concurrent,
                  side,
                  rawMs: samples.map((s) => [s.pair, s.ms, s.acquired, ...s.phases]),
                }),
              );
            }
        }
      }
    } finally {
      await app.end();
      await w.close();
    }
  },
  900000,
);
