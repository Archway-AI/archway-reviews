// REVIEWS_FEED_BENCH=1 pnpm test --maxWorkers=1 --silent=false test/service/feed-snapshot-cost.test.ts
import { expect, it } from "vitest";
import { createGoogleFeedService } from "../../src/service/google-feed.ts";
import { createSyndicationFeedService } from "../../src/service/syndication-feed.ts";
import { createBillingService } from "../../src/service/webhooks-and-billing.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createQueryCounter } from "../support/query-counter.ts";
import { createWorld, lead, reviewInput, type World } from "../support/world.ts";

const products = ["101", "102", "103", "104", "105"];
const samples = 101;
const warmups = 2;
const enabled = process.env.REVIEWS_FEED_BENCH === "1" && !process.env.TEST_DATABASE_URL;

async function seed(w: World, host: "shopify" | "commerce", shopKey = "feed-cost.example.org") {
  const { id } = await w.core.createTenant({ host, shopKey });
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

const stats = (values: number[]) => {
  values.sort((a, b) => a - b);
  const q = (p: number) => values[Math.ceil(values.length * p) - 1];
  return { count: values.length, p50Ms: q(0.5), p95Ms: q(0.95), p99Ms: q(0.99) };
};

// One bounded wave at a time. Reverse the tenant mix to separate the busy role
// from a host-specific effect. All four clients share the runtime plan check.
it.runIf(enabled)(
  "profiles the transactional plan check during simultaneous pulls",
  async () => {
    const w = await createWorld();
    const pool = await reviewsAppPool(w.pool, 4);
    try {
      const billing = createBillingService({ pool, clock: w.clock });
      const service = createSyndicationFeedService({
        pool,
        clock: w.clock,
        getEntitlementsInTx: billing.entitlementsInTx,
        catalog: { resolveProducts: async () => new Map() },
      });
      async function store(host: "shopify" | "commerce") {
        const { id, ids } = await seed(w, host, `pressure-${host}.example.org`);
        await billing.recordSubscriptionUpdate(id, { planTier: "scale", status: "active" });
        const { token } = await service.rotateChannelToken(id, "meta_commerce");
        const baseline = await service.generateFeedForToken(token);
        if (!baseline) throw new Error("Missing entitled feed");
        expect(
          JSON.parse(baseline.body).reviews.map((r: { review_id: string }) => r.review_id),
        ).toEqual(ids);
        return { host, token, body: baseline.body };
      }
      const first = await store("shopify");
      const second = await store("commerce");
      for (const [busy, neighbor] of [
        [first, second],
        [second, first],
      ] as const) {
        const times = { busy: [] as number[], neighbor: [] as number[] };
        const order = [busy, busy, busy, neighbor];
        const round = async (measure: boolean) => {
          await Promise.all(
            order.map(async (tenant) => {
              const start = performance.now();
              const feed = await service.generateFeedForToken(tenant.token);
              const ms = performance.now() - start;
              expect(feed?.body).toBe(tenant.body);
              if (measure) times[tenant === busy ? "busy" : "neighbor"].push(ms);
            }),
          );
          order.push(order.shift()!);
        };
        for (let i = 0; i < warmups; i++) await round(false);
        let probes = 0;
        let observedLocks = 0;
        let planLocks = 0;
        const sampling = new AbortController();
        async function monitor() {
          while (!sampling.signal.aborted) {
            const { rows } = await w.pool.query(
              `select query like '%tenant_billing_subscription%' as billing
             from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid()
               and wait_event_type = 'Lock'`,
            );
            probes++;
            observedLocks += rows.length;
            planLocks += rows.filter((r) => r.billing).length;
            if (!sampling.signal.aborted) await new Promise((resolve) => setTimeout(resolve, 5));
          }
        }
        const observing = monitor();
        const cpu = process.cpuUsage();
        const start = performance.now();
        try {
          for (let i = 0; i < samples; i++) await round(true);
        } finally {
          sampling.abort();
          await observing;
        }
        const wallMs = performance.now() - start;
        const { user, system } = process.cpuUsage(cpu);
        expect(times.busy).toHaveLength(samples * 3);
        expect(times.neighbor).toHaveLength(samples);
        console.log(
          JSON.stringify({
            phase: "feed-plan-contention",
            busyHost: busy.host,
            neighborHost: neighbor.host,
            busy: stats(times.busy),
            neighbor: stats(times.neighbor),
            wallMs,
            pullsPerSecond: (4000 * samples) / wallMs,
            probes,
            observedLocks,
            planLocks,
            cpuUs: user + system,
            nodePeakRssKiB: process.resourceUsage().maxRSS,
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
