// REVIEWS_FEED_BENCH=1 pnpm test --maxWorkers=1 --silent=false test/service/feed-snapshot-cost.test.ts
import { expect, it } from "vitest";
import { createGoogleFeedService } from "../../src/service/google-feed.ts";
import { createSyndicationFeedService } from "../../src/service/syndication-feed.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createQueryCounter } from "../support/query-counter.ts";
import { createWorld, lead, reviewInput, type World } from "../support/world.ts";

const products = ["101", "102", "103", "104", "105"];
const samples = 101;
const warmups = 2;
const enabled = process.env.REVIEWS_FEED_BENCH === "1" && !process.env.TEST_DATABASE_URL;

async function seed(w: World, host: "shopify" | "commerce") {
  const { id } = await w.core.createTenant({ host, shopKey: "feed-cost.example.org" });
  const ids = [];
  for (let i = 0; i < 100; i++) {
    const { reviewId } = await w.core.submitReview(
      id,
      reviewInput({
        subject: { kind: "product", productId: products[i % products.length]! },
        content: {
          body: `Mug review number ${i}.`,
          rating: (Math.floor(i / products.length) % 5) + 1,
        },
        author: { customerId: `buyer-${i}`, displayName: "Buyer" },
        order: { orderId: `order-${i}`, lineItemId: `line-${i}` },
      }),
    );
    await w.decide(id, reviewId, { action: "publish" }, lead, `publish-${i}`);
    ids.push(reviewId);
    w.clock.advance(1000);
  }
  return { id, ids };
}

it.runIf(enabled).each(["shopify", "commerce"] as const)(
  "measures repeated Google and Meta pulls on %s with and without an empty catalog",
  async (host) => {
    const w = await createWorld();
    const pool = await reviewsAppPool(w.pool, 1);
    try {
      const {
        rows: [db],
      } = await pool.query("select current_user, current_setting('server_version') as version");
      expect(db).toMatchObject({
        current_user: "reviews_app",
        version: expect.stringMatching(/^18\./),
      });
      const { id, ids } = await seed(w, host);
      const base = { pool, clock: w.clock, core: w.core };
      const google = await createGoogleFeedService(base).rotateToken(id);
      const meta = await createSyndicationFeedService(base).rotateChannelToken(id, "meta_commerce");
      const counter = createQueryCounter(pool);
      for (const channel of ["google_legacy", "meta_commerce"] as const) {
        let lookups = 0;
        let errors = 0;
        let held = 0;
        const catalog = {
          async resolveProducts(tenantId: string, keys: readonly string[]) {
            lookups++;
            held = Math.max(held, pool.totalCount - pool.idleCount);
            if (
              tenantId !== id ||
              keys.length !== products.length ||
              !products.every((p) => keys.includes(p))
            ) {
              errors++;
            }
            return new Map();
          },
        };
        const reader = (dbPool: World["pool"], withCatalog: boolean) => {
          const deps = {
            ...base,
            pool: dbPool,
            ...(withCatalog ? { catalog, onCatalogError: () => errors++ } : {}),
          };
          if (channel === "google_legacy") {
            const service = createGoogleFeedService(deps);
            return () => service.generateFeedForToken(google.token);
          }
          const service = createSyndicationFeedService(deps);
          return async () =>
            (await service.generateFeedForToken(meta.token, "meta_commerce"))?.body;
        };

        // Exclude the first Google send transition and the instrumented query counts.
        const expected = await reader(pool, false)();
        if (!expected) throw new Error("Missing baseline feed");
        const received =
          channel === "google_legacy"
            ? [...expected.matchAll(/<review_id>([^<]+)<\/review_id>/g)].map((m) => m[1])
            : (JSON.parse(expected) as { reviews: { review_id: string }[] }).reviews.map(
                (r) => r.review_id,
              );
        expect(received).toEqual(ids);
        const arms = [];
        for (const withCatalog of [false, true]) {
          counter.reset();
          expect(await reader(counter.pool, withCatalog)()).toBe(expected);
          arms.push({
            withCatalog,
            pull: reader(pool, withCatalog),
            calls: counter.statements.length,
            sql: counter.sqlCount(),
            wall: [] as number[],
            cpuUs: 0,
          });
        }
        for (let run = -warmups; run < samples; run++) {
          for (const arm of arms) {
            const before = lookups;
            const cpu = process.cpuUsage();
            const start = performance.now();
            const body = await arm.pull();
            const elapsed = performance.now() - start;
            const { user, system } = process.cpuUsage(cpu);
            expect(body).toBe(expected);
            expect(lookups - before).toBe(Number(arm.withCatalog));
            if (run >= 0) {
              arm.wall.push(elapsed);
              arm.cpuUs += user + system;
            }
          }
          arms.reverse();
        }
        expect({ errors, held }).toEqual({ errors: 0, held: 0 });
        const results = arms.map(({ withCatalog, calls, sql, wall, cpuUs }) => {
          wall.sort((a, b) => a - b);
          const ms = (q: number) => Number(wall[Math.ceil(samples * q) - 1]!.toFixed(3));
          return {
            withCatalog,
            calls,
            sql,
            p50Ms: ms(0.5),
            p95Ms: ms(0.95),
            p99Ms: ms(0.99),
            cpuUs,
          };
        });
        console.log(
          JSON.stringify({
            phase: "feed-snapshot-cost",
            host,
            channel,
            postgres: db.version,
            samples,
            warmups,
            reviews: ids.length,
            products: products.length,
            bytes: Buffer.byteLength(expected),
            held,
            nodePeakRssKiB: process.resourceUsage().maxRSS,
            results,
          }),
        );
      }
    } finally {
      await pool.end();
      await w.close();
    }
  },
  120_000,
);
