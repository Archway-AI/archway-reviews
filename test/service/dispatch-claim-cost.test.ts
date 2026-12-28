// REVIEWS_DISPATCH_CLAIM_BENCH=1 pnpm test --maxWorkers=1 --silent=false test/service/dispatch-claim-cost.test.ts
import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import {
  createRetailSyndicationDeliveryService,
  type SyndicationHttpRequest,
} from "../../src/service/retail-syndication-delivery.ts";
import { createSyndicationFeedService } from "../../src/service/syndication-feed.ts";
import { createBillingService } from "../../src/service/webhooks-and-billing.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createQueryCounter } from "../support/query-counter.ts";
import { createWorld, lead, reviewInput, type World } from "../support/world.ts";

const enabled = process.env.REVIEWS_DISPATCH_CLAIM_BENCH === "1" && !process.env.TEST_DATABASE_URL;
const warmups = 2;
const samples = 101;
const products = ["101", "102", "103", "104", "105"];
const catalog = new Map(
  products.map(
    (productId) =>
      [
        productId,
        {
          productId,
          title: `Mug ${productId}`,
          productUrl: `https://shop.example.org/products/${productId}`,
          handle: productId,
          sku: `MUG-${productId}`,
          brand: null,
          gtin: null,
          mpn: null,
        },
      ] as const,
  ),
);

async function seed(w: World, host: "shopify" | "commerce", count: number) {
  const { id } = await w.core.createTenant({ host, shopKey: "dispatch.example.org" });
  const ids = [];
  for (let i = 0; i < count; i++) {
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

it.runIf(enabled).each([
  ["shopify", 10],
  ["shopify", 200],
  ["commerce", 10],
  ["commerce", 200],
] as const)(
  "profiles HTTPS dispatch on %s with %i reviews",
  async (host, reviews) => {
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
      const { id, ids } = await seed(w, host, reviews);
      const clock = w.clock;
      await createBillingService({ pool, clock }).recordSubscriptionUpdate(id, {
        planTier: "scale",
        status: "active",
      });
      const requests: SyndicationHttpRequest[] = [];
      const held = { dns: 0, catalog: 0, transport: 0 };
      let lookups = 0;
      let dns = 0;
      let errors = 0;
      const busy = () => pool.totalCount - pool.idleCount;
      function delivery(dbPool: World["pool"]) {
        const billing = createBillingService({ pool: dbPool, clock });
        const common = { pool: dbPool, clock, getEntitlementsInTx: billing.entitlementsInTx };
        return createRetailSyndicationDeliveryService({
          ...common,
          keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
          getEntitlements: async (tenant) => (await billing.getSubscription(tenant)).entitlements,
          syndicationFeed: createSyndicationFeedService({
            ...common,
            catalog: {
              async resolveProducts(tenant, keys) {
                held.catalog = Math.max(held.catalog, busy());
                lookups++;
                if (
                  tenant !== id ||
                  keys.length !== products.length ||
                  !products.every((p) => keys.includes(p))
                ) {
                  errors++;
                }
                return catalog;
              },
            },
            onCatalogError: () => errors++,
          }),
          async resolveHostIps() {
            held.dns = Math.max(held.dns, busy());
            dns++;
            return ["93.184.216.34"];
          },
          async transportImpl(request) {
            held.transport = Math.max(held.transport, busy());
            requests.push(request);
            return { status: 200 };
          },
        });
      }

      const service = delivery(pool);
      const target = await service.upsertTarget(id, {
        partner: "powerreviews",
        channel: "retail_syndication",
        transport: "https_push",
        endpointUrl: "https://partner.example.org/ingest",
      });
      const counter = createQueryCounter(pool);
      const counted = delivery(counter.pool);
      const wall: number[] = [];
      let cpuUs = 0;
      let digest = "";
      let bytes = 0;
      // Count SQL on one extra dispatch. Enqueue and receipt checks stay outside every timer.
      for (let i = -warmups - 1; i < samples; i++) {
        const batchKey = `batch-${i + warmups + 1}`;
        const queued = await service.enqueueDelivery(id, target.id, { batchKey });
        expect(queued).toMatchObject({ duplicate: false, reviewCount: reviews });
        const dispatcher = i < -warmups ? counted : service;
        const before = lookups;
        const cpu = process.cpuUsage();
        const start = performance.now();
        const report = await dispatcher.dispatchDueDeliveries(id);
        const elapsed = performance.now() - start;
        const { user, system } = process.cpuUsage(cpu);
        if (i >= 0) {
          wall.push(elapsed);
          cpuUs += user + system;
        }
        expect(report).toEqual({ claimed: 1, delivered: 1, retried: 0, deadLettered: 0 });
        expect(lookups - before).toBe(1);
        expect(requests).toHaveLength(1);
        const { headers, body, pinnedIp } = requests.pop()!;
        expect(pinnedIp).toBe("93.184.216.34");
        expect(headers["x-archway-batch-key"]).toBe(batchKey);
        if (!digest) {
          expect([...body.matchAll(/<review id="([^"]+)">/g)].map((m) => m[1])).toEqual(ids);
          for (const p of products) expect(body).toContain(`<sku>MUG-${p}</sku>`);
          digest = queued.payloadSha256;
          bytes = Buffer.byteLength(body);
        }
        expect(createHash("sha256").update(body).digest("hex")).toBe(digest);
        expect(headers["x-archway-payload-sha256"]).toBe(digest);
        expect(queued.payloadSha256).toBe(digest);
      }
      const receipts = await service.listDeliveries(id, { targetId: target.id, limit: 200 });
      expect(receipts).toHaveLength(samples + warmups + 1);
      for (const row of receipts) {
        expect(row).toMatchObject({
          status: "delivered",
          attempts: 1,
          reviewCount: reviews,
          payloadSha256: digest,
          payloadBytes: bytes,
        });
      }
      expect(dns).toBe(receipts.length);
      expect(counter.sqlCount()).toBeGreaterThan(0);
      expect(errors).toBe(0);
      expect(held).toEqual({ dns: 0, catalog: 0, transport: 0 });
      wall.sort((a, b) => a - b);
      const ms = (q: number) => Number(wall[Math.ceil(samples * q) - 1]!.toFixed(3));
      console.log(
        JSON.stringify({
          phase: "dispatch-claim-cost",
          host,
          reviews,
          postgres: db.version,
          samples,
          warmups,
          bytes,
          held,
          calls: counter.statements.length,
          sql: counter.sqlCount(),
          p50Ms: ms(0.5),
          p95Ms: ms(0.95),
          p99Ms: ms(0.99),
          dispatchesPerSecond: (samples * 1000) / wall.reduce((sum, value) => sum + value, 0),
          cpuUs,
          nodePeakRssKiB: process.resourceUsage().maxRSS,
        }),
      );
    } finally {
      await pool.end();
      await w.close();
    }
  },
  120_000,
);
