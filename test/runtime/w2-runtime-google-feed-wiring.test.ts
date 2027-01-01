import { CaptureMailProvider } from "@archwayai/sender-port";
import { randomSecret } from "@archwayai/host-kit/testing";
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createReviewsAppHandler } from "../../src/api/app.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp } from "../../src/runtime/server.ts";
import type {
  CatalogProductMeta,
  CatalogResolver,
} from "../../src/service/catalog-and-media-import.ts";
import { FEED_VARIANTS_QUERY } from "../../src/service/google-feed.ts";
import { createMemoryCouponProvider } from "../../src/service/incentives.ts";
import { createMemoryBillingProvider } from "../../src/service/webhooks-and-billing.ts";
import { createWorld, lead, reviewInput, type World } from "../support/world.ts";

const APP = "https://reviews.example.org";
const config = parseRuntimeConfig({
  DATABASE_URL: "postgresql://localhost/reviews",
  APP_BASE_URL: APP,
  KEYRING_JSON: JSON.stringify({ primary: randomBytes(32).toString("base64") }),
  KEYRING_PRIMARY_KEY_ID: "primary",
  CHECKOUT_SIGNING_SECRET: randomSecret(),
  SENDER_HMAC_SECRET: randomSecret(),
  ADMIN_HMAC_SECRET: randomSecret(),
});
const SESSION = {
  graphqlEndpoint: "https://shop.example.com/admin/api/{version}/graphql.json",
  accessToken: "test-token-not-a-secret",
};

const meta = (productId: string): CatalogProductMeta => ({
  productId,
  title: "Cozy Mug",
  productUrl: "https://shop.example.com/products/cozy-mug",
  handle: "cozy-mug",
  brand: "Mug Co",
  sku: "SKU-1",
  gtin: "0123456789012",
  mpn: "MPN-MUG",
});

const catalog: CatalogResolver = {
  resolveProducts: async (_tenantId, ids) => new Map(ids.map((id) => [id, meta(id)])),
  resolveProduct: async (_tenantId, id) => meta(id),
  clearCache: () => {},
};

/** Shopify Admin GraphQL answering only the feed's variant query. */
const shopifyVariants: typeof fetch = async (_url, init) => {
  const body = JSON.parse(String(init?.body)) as { query: string; variables: { ids: string[] } };
  if (body.query !== FEED_VARIANTS_QUERY) throw new Error(`unexpected query ${body.query}`);
  const variants = {
    nodes: [
      { sku: "SKU-1", barcode: "0123456789012" },
      { sku: "SKU-2", barcode: "96385074" },
    ],
  };
  return new Response(
    JSON.stringify({ data: { nodes: body.variables.ids.map((id) => ({ id, variants })) } }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
};

describe("Google feed through the composed app", () => {
  let w: World;
  let deps: ReturnType<typeof composeReviewsApp>;
  let app: (request: Request) => Promise<Response>;

  beforeAll(async () => {
    w = await createWorld();
    // The variant lookup binds `fetch` when the app is composed.
    vi.stubGlobal("fetch", vi.fn(shopifyVariants));
    deps = composeReviewsApp(w.pool, config, w.clock, {
      mailProvider: new CaptureMailProvider(),
      couponProvider: createMemoryCouponProvider(),
      billingProvider: createMemoryBillingProvider(),
      resolveShopSession: async () => SESSION,
      catalog,
    });
    app = createReviewsAppHandler(deps);
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    await w.close();
  });

  it("lists every variant's SKU and GTIN and the review's photo at its public URL", async () => {
    const { id: tenantId, publicKey } = await w.tenant();
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({
        subject: { kind: "product", productId: "1001" },
        content: { title: "Mug", body: "Holds heat.", rating: 5 },
        author: { customerId: "c1", displayName: "Buyer", email: "c1@example.com" },
        order: { orderId: "o1", lineItemId: "l1" },
      }),
    );
    await w.decide(tenantId, reviewId, { action: "publish" }, lead, "pub-1");
    const { rows } = await w.pool.query<{ id: string }>(
      `insert into review_media (tenant_id, review_id, kind, storage_key, status)
       values ($1, $2, 'image', 'k/photo.jpg', 'published') returning id`,
      [tenantId, reviewId],
    );
    const { token } = await deps.feed.rotateToken(tenantId);

    const res = await app(new Request(`${APP}/v1/feeds/google/${token}`));
    expect(res.status).toBe(200);
    const xml = await res.text();
    expect(xml).toContain(
      `<reviewer_image><url>${APP}/v1/${encodeURIComponent(publicKey)}/media/${rows[0]!.id}</url>`,
    );
    expect(xml).toContain("<gtins><gtin>0123456789012</gtin><gtin>96385074</gtin></gtins>");
    expect(xml).toContain("<skus><sku>SKU-1</sku><sku>SKU-2</sku></skus>");
  });
});
