import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp } from "../../src/runtime/server.ts";
import { createReviewsWorkerRunner } from "../../src/service/worker-runner.ts";
import {
  createWorld,
  DAY,
  enableMetafieldSync,
  reviewInput,
  type World,
} from "../support/world.ts";

const secret = () => randomBytes(32).toString("base64");
const baseEnv = {
  DATABASE_URL: "postgresql://localhost/reviews",
  APP_BASE_URL: "https://reviews.example.org",
  KEYRING_JSON: JSON.stringify({ primary: secret() }),
  KEYRING_PRIMARY_KEY_ID: "primary",
  CHECKOUT_SIGNING_SECRET: secret(),
  SENDER_HMAC_SECRET: secret(),
  ADMIN_HMAC_SECRET: secret(),
};

interface Carriers {
  readonly cdn?: boolean;
  readonly storefront?: boolean;
  readonly shopify?: boolean;
}
const CARRIERS: readonly (readonly [string, Carriers])[] = [
  ["nothing", {}],
  ["cache clearing", { cdn: true }],
  ["storefront refresh", { storefront: true }],
  ["both caches", { cdn: true, storefront: true }],
  ["Shopify", { shopify: true }],
  ["Shopify and both caches", { cdn: true, storefront: true, shopify: true }],
];

describe("erasure on a server that cannot deliver every outbox job", () => {
  let w: World;
  let caches: Server;
  let origin: string;
  const calls: string[] = [];
  /** The cache that answers 500. */
  let failing: string | null = null;

  beforeAll(async () => {
    w = await createWorld();
    caches = createServer((req, res) => {
      calls.push(req.url ?? "");
      const fails = failing !== null && req.url?.startsWith(`/${failing}`);
      res.writeHead(fails ? 500 : 200, { "content-type": "application/json" });
      res.end(JSON.stringify({ success: true }));
    });
    caches.listen(0, "127.0.0.1");
    await once(caches, "listening");
    origin = `http://127.0.0.1:${(caches.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    caches.close();
    await w.close();
  });
  afterEach(() => {
    calls.length = 0;
    failing = null;
  });

  function server(has: Carriers, adapters: Parameters<typeof composeReviewsApp>[3] = {}) {
    const config = parseRuntimeConfig({
      ...baseEnv,
      ...(has.shopify
        ? {
            SHOPIFY_CLIENT_ID: "local-client",
            SHOPIFY_CLIENT_SECRET: randomBytes(20).toString("hex"),
          }
        : {}),
      ...(has.cdn
        ? {
            CDN_PURGE_PROVIDER: "cloudflare",
            CDN_CLOUDFLARE_ZONE_ID: "zone",
            CDN_CLOUDFLARE_API_TOKEN: "local-test",
            CDN_CLOUDFLARE_ENDPOINT: `${origin}/cdn`,
          }
        : {}),
      ...(has.storefront
        ? {
            STOREFRONT_REVALIDATE_URL: `${origin}/storefront`,
            STOREFRONT_REVALIDATE_SECRET: secret(),
          }
        : {}),
    });
    const deps = composeReviewsApp(w.pool, config, w.clock, adapters);
    const worker = createReviewsWorkerRunner({
      pool: w.pool,
      clock: w.clock,
      core: deps.core,
      cro: deps.cro,
      requests: null,
      ...(deps.ratingSync ? { ratingSync: deps.ratingSync } : {}),
    });
    return { core: deps.core, worker };
  }
  type TestServer = ReturnType<typeof server>;

  let n = 0;
  /** A shop with one published product review and one published shop review by the same buyer. */
  async function shopWithReviews(
    { core, worker }: TestServer,
    host: "commerce" | "shopify" = "commerce",
  ) {
    n += 1;
    const { id: tenantId } = await core.createTenant({
      host,
      shopKey: `cache-${n}.example.com`,
    });
    await enableMetafieldSync(w.pool, tenantId, w.clock.now());
    const customerId = `buyer-${n}`;
    for (const [i, subject] of [
      { kind: "product", productId: `mug-${n}` } as const,
      { kind: "store" } as const,
    ].entries()) {
      await core.submitReview(
        tenantId,
        reviewInput({
          subject,
          author: { customerId, displayName: "Robin Doe", email: `robin-${n}@example.com` },
          order: { orderId: `order-${n}-${i}`, lineItemId: `line-${n}-${i}` },
        }),
      );
    }
    w.clock.advance(14 * DAY);
    await worker.runTick();
    expect(await stored(tenantId)).toEqual([
      { state: "published", named: true, worded: true, scrubbed: false },
      { state: "published", named: true, worded: true, scrubbed: false },
    ]);
    return { tenantId, customerId };
  }

  async function stored(tenantId: string) {
    const { rows } = await w.pool.query(
      `select r.state,
              (r.author_display_name is not null or r.author_customer_id is not null) as named,
              bool_or(v.title is not null or v.body is not null) as worded,
              r.scrubbed_at is not null as scrubbed
       from review r join review_revision v on v.review_id = r.id
       where r.tenant_id = $1 group by r.id`,
      [tenantId],
    );
    return rows;
  }
  const ERASED = { state: "erased", named: false, worded: false, scrubbed: true };

  async function openKinds(tenantId: string) {
    const { rows } = await w.pool.query<{ kind: string }>(
      "select distinct kind::text as kind from outbox where tenant_id = $1 and done_at is null order by 1",
      [tenantId],
    );
    return rows.map((row) => row.kind);
  }

  async function redactShop(tenantId: string, { core, worker }: TestServer) {
    await w.pool.query("update tenant set uninstalled_at = $2 where id = $1", [
      tenantId,
      w.clock.now(),
    ]);
    expect(await core.requestTenantRedaction(tenantId)).toBe(true);
    await worker.runTick();
    const { rows } = await w.pool.query<{ redacted: boolean }>(
      "select redacted_at is not null as redacted from tenant where id = $1",
      [tenantId],
    );
    return rows[0]?.redacted;
  }

  it.each(CARRIERS)(
    "removes the name and words of a Commerce shop's buyer, with %s set up",
    async (_, has) => {
      const reviews = server(has);
      const { tenantId, customerId } = await shopWithReviews(reviews);
      expect(await reviews.core.eraseReviewsForCustomer(tenantId, customerId)).toHaveLength(2);
      await reviews.worker.runTick();
      expect(await stored(tenantId)).toEqual([ERASED, ERASED]);
    },
  );

  it.each(CARRIERS)(
    "finishes the erasure of a whole Commerce shop, with %s set up",
    async (_, has) => {
      const reviews = server(has);
      const { tenantId } = await shopWithReviews(reviews);
      expect(await redactShop(tenantId, reviews)).toBe(true);
      expect(await stored(tenantId)).toEqual([ERASED, ERASED]);
      // A job stays open only for a cache that this server does not know.
      const unsent = [
        ...(has.cdn ? [] : ["purge_cdn"]),
        ...(has.storefront ? [] : ["revalidate_storefront"]),
      ];
      expect(await openKinds(tenantId)).toEqual(unsent);
      await reviews.worker.runTick();
      expect(await openKinds(tenantId)).toEqual(unsent);
    },
  );

  it("lets a worker that has the caches clear them after a server without them erased a shop", async () => {
    const api = server({});
    const { tenantId } = await shopWithReviews(api);
    await w.pool.query("update tenant set uninstalled_at = $2 where id = $1", [
      tenantId,
      w.clock.now(),
    ]);
    await api.core.requestTenantRedaction(tenantId);
    expect(await api.core.processTenantRedaction(tenantId)).toMatchObject({
      completed: true,
      remainingCacheJobs: 0,
    });
    expect(await stored(tenantId)).toEqual([ERASED, ERASED]);
    expect(calls).toEqual([]);

    await server({ cdn: true, storefront: true }).worker.runTick();
    expect(calls.some((url) => url.startsWith("/cdn/"))).toBe(true);
    expect(calls.some((url) => url.startsWith("/storefront"))).toBe(true);
    expect(await openKinds(tenantId)).toEqual([]);
  });

  it("keeps a buyer's cache jobs, and runs them once the cache is set up", async () => {
    const without = server({});
    const { tenantId, customerId } = await shopWithReviews(without);
    await without.core.eraseReviewsForCustomer(tenantId, customerId);
    await without.worker.runTick();
    expect(await stored(tenantId)).toEqual([ERASED, ERASED]);
    expect(await openKinds(tenantId)).toContain("purge_cdn");
    expect(calls).toEqual([]);

    await server({ cdn: true, storefront: true }).worker.runTick();
    expect(calls.some((url) => url.startsWith("/cdn/"))).toBe(true);
    expect(calls.some((url) => url.startsWith("/storefront"))).toBe(true);
    expect(await openKinds(tenantId)).not.toContain("purge_cdn");
  });

  it.each([
    ["cdn", "purge_cdn"],
    ["storefront", "revalidate_storefront"],
  ])("waits for a cache that is set up and fails: %s", async (cache, kind) => {
    const reviews = server({ [cache]: true });
    const buyer = await shopWithReviews(reviews);
    const shop = await shopWithReviews(reviews);
    failing = cache;
    await reviews.core.eraseReviewsForCustomer(buyer.tenantId, buyer.customerId);
    expect(await redactShop(shop.tenantId, reviews)).toBe(false);
    for (const { tenantId } of [buyer, shop]) {
      expect((await stored(tenantId)).map((row) => row.scrubbed)).toContain(false);
      expect(await openKinds(tenantId)).toContain(kind);
    }

    failing = null;
    await reviews.worker.runTick();
    for (const { tenantId } of [buyer, shop]) {
      expect(await stored(tenantId)).toEqual([ERASED, ERASED]);
    }
  });

  it("finishes the erasure of a whole Shopify shop without a cache", async () => {
    const reviews = server({ shopify: true });
    const { tenantId } = await shopWithReviews(reviews, "shopify");
    expect(await redactShop(tenantId, reviews)).toBe(true);
    expect(await stored(tenantId)).toEqual([ERASED, ERASED]);
  });

  it("removes the name and words of a Shopify shop's buyer on a server without Shopify", async () => {
    const reviews = server({});
    const { tenantId, customerId } = await shopWithReviews(reviews, "shopify");
    await reviews.core.eraseReviewsForCustomer(tenantId, customerId);
    await reviews.worker.runTick();
    expect(await stored(tenantId)).toEqual([ERASED, ERASED]);
  });

  it.each(["sync_rating", "rewrite_widget_metafield"])(
    "waits for a Shopify shop's %s job on its own",
    async (kind) => {
      const reviews = server({ shopify: true });
      const { tenantId, customerId } = await shopWithReviews(reviews, "shopify");
      await reviews.core.eraseReviewsForCustomer(tenantId, customerId);
      const finish = (sql: string) =>
        w.pool.query(
          `update outbox set done_at = $2 where tenant_id = $1 and done_at is null and ${sql}`,
          [tenantId, w.clock.now()],
        );
      await finish(`kind <> '${kind}'`);
      await reviews.worker.runTick();
      expect(await openKinds(tenantId)).toEqual([kind]);
      expect((await stored(tenantId)).map((row) => row.scrubbed)).toContain(false);

      await finish(`kind = '${kind}'`);
      await reviews.worker.runTick();
      expect(await stored(tenantId)).toEqual([ERASED, ERASED]);
    },
  );

  it("waits until Shopify has the rewritten widget of a Shopify shop", async () => {
    const reviews = server({ shopify: true });
    const { tenantId, customerId } = await shopWithReviews(reviews, "shopify");
    await reviews.core.eraseReviewsForCustomer(tenantId, customerId);
    await reviews.worker.runTick();
    expect(await openKinds(tenantId)).toContain("rewrite_widget_metafield");
    const rows = await stored(tenantId);
    expect(rows).toContainEqual(ERASED);
    expect(rows).toContainEqual({ state: "erased", named: true, worded: true, scrubbed: false });
  });

  it("waits for every job of a sync that is passed in", async () => {
    const reviews = server({}, { ratingSync: { drainOutbox: async () => 0 } });
    const { tenantId, customerId } = await shopWithReviews(reviews);
    await reviews.core.eraseReviewsForCustomer(tenantId, customerId);
    await reviews.worker.runTick();
    expect((await stored(tenantId)).map((row) => row.scrubbed)).toEqual([false, false]);
  });
});
