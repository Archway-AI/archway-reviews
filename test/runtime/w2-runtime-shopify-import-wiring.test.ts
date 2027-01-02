import { CaptureMailProvider } from "@archwayai/sender-port";
import { randomSecret } from "@archwayai/host-kit/testing";
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createReviewsAppHandler } from "../../src/api/app.ts";
import { signAdminS2SRequest } from "../../src/domain/s2s-auth.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp } from "../../src/runtime/server.ts";
import { createMemoryCouponProvider } from "../../src/service/incentives.ts";
import { createMemoryBillingProvider } from "../../src/service/webhooks-and-billing.ts";
import { createWorld, lead, type World } from "../support/world.ts";

const APP = "https://reviews.example.org";
const adminSecret = randomSecret();
const config = parseRuntimeConfig({
  DATABASE_URL: "postgresql://localhost/reviews",
  APP_BASE_URL: APP,
  KEYRING_JSON: JSON.stringify({ primary: randomBytes(32).toString("base64") }),
  KEYRING_PRIMARY_KEY_ID: "primary",
  CHECKOUT_SIGNING_SECRET: randomSecret(),
  SENDER_HMAC_SECRET: randomSecret(),
  ADMIN_HMAC_SECRET: adminSecret,
  SHOPIFY_CLIENT_ID: "shopify-client",
  SHOPIFY_CLIENT_SECRET: randomSecret(),
});
const SESSION = {
  graphqlEndpoint: "https://shop.example.com/admin/api/{version}/graphql.json",
  accessToken: "test-token-not-a-secret",
};
const MUG = { id: "gid://shopify/Product/101", title: "Cozy Mug", handle: "cozy-mug" };

/** A shop with one product and one fulfilled order of it, answering by operation name. */
const asked: string[] = [];
const shopify: typeof fetch = async (_url, init) => {
  const { query } = JSON.parse(String(init?.body)) as { query: string };
  const operation = /query (\w+)/.exec(query)?.[1] ?? "";
  asked.push(operation);
  const data: Record<string, unknown> = {
    ReviewsBackfillOrders: {
      orders: {
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [
          {
            id: "gid://shopify/Order/9001",
            createdAt: "2026-01-02T10:00:00Z",
            test: false,
            cancelledAt: null,
            email: "maya@example.com",
            customerAcceptsMarketing: false,
            displayFulfillmentStatus: "FULFILLED",
            customer: { id: "gid://shopify/Customer/77", firstName: "Maya" },
            fulfillments: [{ createdAt: "2026-01-03T10:00:00Z", status: "SUCCESS" }],
            lineItems: {
              pageInfo: { hasNextPage: false },
              nodes: [
                {
                  id: "gid://shopify/LineItem/1",
                  quantity: 1,
                  title: "Cozy Mug",
                  product: { id: MUG.id },
                  variant: { id: "gid://shopify/ProductVariant/1010" },
                  image: null,
                },
              ],
            },
          },
        ],
      },
    },
    ReviewsImportProductsById: { nodes: [] },
    ReviewsImportProductsByHandle: { products: { nodes: [MUG] } },
    ReviewsImportVariantsBySku: { productVariants: { nodes: [] } },
    ReviewsVerifyBuyer: { orders: { nodes: [] } },
    ReviewsAccessScopes: {
      currentAppInstallation: { accessScopes: [{ handle: "read_all_orders" }] },
    },
  };
  if (!(operation in data)) throw new Error(`unexpected Shopify query ${operation}`);
  return new Response(JSON.stringify({ data: data[operation] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
};

describe("Shopify order backfill and imports through the composed app", () => {
  let w: World;
  let deps: ReturnType<typeof composeReviewsApp>;
  let app: (request: Request) => Promise<Response>;

  beforeAll(async () => {
    w = await createWorld();
    w.clock.set("2026-06-01T09:00:00.000Z");
    // The backfill and order verifier bind `fetch` when the app is composed.
    vi.stubGlobal("fetch", vi.fn(shopify));
    deps = composeReviewsApp(w.pool, config, w.clock, {
      mailProvider: new CaptureMailProvider(),
      couponProvider: createMemoryCouponProvider(),
      billingProvider: createMemoryBillingProvider(),
      resolveShopSession: async () => SESSION,
    });
    app = createReviewsAppHandler(deps);
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    await w.close();
  });

  function backfill(tenantId: string, body: unknown) {
    const pathnameAndQuery = "/v1/admin/orders/backfill";
    const rawBody = JSON.stringify(body);
    const timestamp = Math.floor(w.clock.now().getTime() / 1000);
    const headers = {
      "content-type": "application/json",
      "x-archway-timestamp": String(timestamp),
      "x-archway-tenant": tenantId,
      "x-archway-actor": lead.id,
      "x-archway-actor-kind": "person",
      "x-archway-role": "lead",
      "x-archway-admin-signature": signAdminS2SRequest({
        secret: adminSecret,
        timestamp,
        method: "POST",
        pathnameAndQuery,
        rawBody,
        tenantId,
        actorId: lead.id,
        actorKind: "person",
        role: "lead",
      }),
    };
    return app(
      new Request(`${APP}${pathnameAndQuery}`, { method: "POST", headers, body: rawBody }),
    );
  }

  it("stores past orders, then maps an imported handle to the product and keeps Verified Buyer", async () => {
    const { id } = await w.tenant();
    const res = await backfill(id, { mode: "evidence_only", since: "2026-01-01" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      ordersScanned: 1,
      ordersStored: 1,
      windowTruncated: false,
    });

    asked.length = 0;
    await deps.importer.importJudgemeCsv(
      id,
      [
        "title,body,rating,review_date,reviewer_name,reviewer_email,product_handle,verified",
        "Great,Keeps tea hot,5,2026-02-01 10:00:00 UTC,Maya,maya@example.com,cozy-mug,verified-buyer",
        "Nice,Never ordered,4,2026-02-01 10:00:00 UTC,Zed,zed@example.com,cozy-mug,verified-buyer",
      ].join("\n"),
    );
    const { rows } = await w.pool.query<{ author: string; product: string; status: string }>(
      `select author_display_name as author, product_id as product,
         app_verification_status::text as status
       from review where tenant_id = $1 order by author_display_name`,
      [id],
    );
    expect(rows).toEqual([
      { author: "Maya", product: "101", status: "verified_buyer" },
      { author: "Zed", product: "101", status: "unverified" },
    ]);
    // Maya's stored order answered for her; only Zed was looked up in Shopify.
    expect(asked.filter((operation) => operation === "ReviewsVerifyBuyer")).toHaveLength(1);
    // The product's storefront page is stored absolute, so feeds and widgets can link to it.
    const names = await w.pool.query<{ name: string; url: string | null }>(
      `select name, product_url as url from product_name where tenant_id = $1 and product_id = '101'`,
      [id],
    );
    expect(names.rows).toHaveLength(1);
    expect(names.rows[0]?.name).toBe("Cozy Mug");
    expect(names.rows[0]?.url).toMatch(/^https:\/\/[^/]+\/products\/cozy-mug$/);
  });
});
