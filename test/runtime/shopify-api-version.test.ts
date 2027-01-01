import { randomSecret, signedWebhook } from "@archwayai/host-kit/testing";
import { randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createReviewsAppHandler } from "../../src/api/app.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp } from "../../src/runtime/server.ts";
import { DEFAULT_ADMIN_API_VERSION } from "../../src/service/host-rating-adapters.ts";
import { shopifySubscriptionName } from "../../src/service/webhooks-and-billing.ts";
import { createWorld, lead, reviewInput, type World } from "../support/world.ts";

const CUSTOM_VERSION = "2027-04";
const CLIENT_SECRET = randomSecret();
const APP_BASE_URL = "https://reviews.example.org";
const SESSION_ENDPOINT = "https://shop.example.org/admin/api/{version}/graphql.json";
const EXPECTED_ENDPOINT = `https://shop.example.org/admin/api/${CUSTOM_VERSION}/graphql.json`;

const config = parseRuntimeConfig({
  DATABASE_URL: "postgresql://localhost/reviews",
  APP_BASE_URL,
  KEYRING_JSON: JSON.stringify({ primary: randomBytes(32).toString("base64") }),
  KEYRING_PRIMARY_KEY_ID: "primary",
  CHECKOUT_SIGNING_SECRET: randomSecret(),
  SENDER_HMAC_SECRET: randomSecret(),
  SHOPIFY_CLIENT_ID: "shopify-client",
  SHOPIFY_CLIENT_SECRET: CLIENT_SECRET,
  SHOPIFY_API_VERSION: CUSTOM_VERSION,
});

/** One generic Admin GraphQL answer that satisfies every caller, keyed by response field. */
function adminGraphqlResponse(body: unknown): Response {
  const variables = (body as { variables?: { id?: string } } | null)?.variables ?? {};
  const id = variables.id ?? "gid://shopify/Order/42";
  return Response.json({
    data: {
      flowTriggerReceive: { userErrors: [] },
      appSubscriptionCreate: {
        userErrors: [],
        confirmationUrl: "https://shop.example.org/admin/charges/1/confirm",
        appSubscription: { id: "gid://shopify/AppSubscription/1" },
      },
      discountCodeBasicCreate: {
        userErrors: [],
        codeDiscountNode: { id: "gid://shopify/DiscountCodeNode/1" },
      },
      metafieldsSet: { metafields: [], userErrors: [] },
      nodes: [],
      order: { id },
      customer: {
        id,
        defaultEmailAddress: {
          marketingState: "SUBSCRIBED",
          marketingUpdatedAt: "2026-12-01T00:00:00Z",
        },
      },
      currentAppInstallation: { activeSubscriptions: [] },
    },
  });
}

describe("SHOPIFY_API_VERSION reaches every Admin GraphQL caller in composeReviewsApp", () => {
  let world: World;
  let requested: string[];
  let send: ReturnType<typeof vi.spyOn>;

  beforeAll(async () => {
    world = await createWorld();
  });
  afterAll(() => world.close());

  beforeEach(() => {
    requested = [];
    send = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      requested.push(request.url);
      return adminGraphqlResponse(JSON.parse((await request.text()) || "null"));
    });
  });
  afterEach(() => send.mockRestore());

  function compose() {
    const deps = composeReviewsApp(world.pool, config, world.clock, {
      resolveShopSession: async () => ({
        graphqlEndpoint: SESSION_ENDPOINT,
        accessToken: randomSecret(),
      }),
    });
    return { deps, app: createReviewsAppHandler(deps) };
  }

  function expectCustomVersionOnly() {
    expect(requested.length).toBeGreaterThan(0);
    for (const url of requested) {
      expect(url).toBe(EXPECTED_ENDPOINT);
      expect(url).toContain(`/admin/api/${CUSTOM_VERSION}/`);
      expect(url).not.toContain(DEFAULT_ADMIN_API_VERSION);
    }
  }

  async function publishedProductReview(
    deps: ReturnType<typeof compose>["deps"],
    tenantId: string,
    commandId: string,
  ) {
    await deps.billing.recordSubscriptionUpdate(tenantId, { planTier: "growth", status: "active" });
    const { reviewId } = await world.core.submitReview(
      tenantId,
      reviewInput({ subject: { kind: "product", productId: "123" } }),
    );
    await world.decide(tenantId, reviewId, { action: "publish" }, lead, commandId);
    return reviewId;
  }

  it("uses a different version than the default, so the assertions can fail", () => {
    expect(CUSTOM_VERSION).not.toBe(DEFAULT_ADMIN_API_VERSION);
    expect(config.shopifyApiVersion).toBe(CUSTOM_VERSION);
  });

  it("sends the Shopify Flow trigger on the pinned version", async () => {
    const { deps, app } = compose();
    const { id, publicKey } = await world.tenant();
    await deps.billing.recordSubscriptionUpdate(id, { planTier: "growth", status: "active" });
    const response = await app(
      new Request(`${APP_BASE_URL}/v1/public/${publicKey}/products/123/questions`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.7" },
        body: JSON.stringify({ body: "Does it fit?", authorDisplayName: "Sam" }),
      }),
    );
    expect(response.status).toBe(201);
    // The trigger is fire-and-forget after the response, so wait for it.
    await vi.waitFor(() => expect(requested.length).toBeGreaterThan(0));
    expectCustomVersionOnly();
  });

  it("creates the Shopify billing checkout on the pinned version", async () => {
    const { deps } = compose();
    const { id } = await world.tenant();
    const checkout = await deps.billing.createSubscriptionCheckout(
      id,
      { planTier: "growth", returnUrl: "https://admin.example.org/billing" },
      lead,
    );
    expect(checkout.confirmationUrl).toBe("https://shop.example.org/admin/charges/1/confirm");
    expect(requested).toHaveLength(1);
    expectCustomVersionOnly();
  });

  it("issues an incentive coupon on the pinned version", async () => {
    const { deps } = compose();
    const { id } = await world.tenant();
    await deps.billing.recordSubscriptionUpdate(id, { planTier: "growth", status: "active" });
    await deps.incentives.upsertProgram(
      id,
      {
        enabled: true,
        rewardType: "percentage_off",
        rewardValue: 10,
        currencyCode: null,
        minOrderCents: null,
        codePrefix: "THANKS",
        expiresInDays: 14,
        requireMedia: false,
        disclosureText:
          "Reviewer received a thank-you coupon after submitting an honest review (equal reward for all ratings).",
      },
      lead,
    );
    const { reviewId } = await world.core.submitReview(id, reviewInput());
    const issued = await deps.incentives.issueForReview(id, reviewId);
    expect(issued).toMatchObject({ issued: true });
    expectCustomVersionOnly();
  });

  describe("Shopify webhooks", () => {
    const topics = [
      ["order ownership check on orders/create", "orders/create", { id: 42, line_items: [] }],
      [
        "customer consent check on customers_email_marketing_consent/update",
        "customers_email_marketing_consent/update",
        {
          customer_id: 7,
          email_marketing_consent: {
            state: "subscribed",
            consent_updated_at: "2026-12-01T00:00:00Z",
          },
        },
      ],
      [
        "active subscription check on app_subscriptions/update",
        "app_subscriptions/update",
        {
          app_subscription: {
            admin_graphql_api_id: "gid://shopify/AppSubscription/1",
            name: shopifySubscriptionName("growth", "monthly"),
            status: "ACTIVE",
          },
        },
      ],
    ] as const;

    it.each(topics)("runs the %s on the pinned version", async (_name, topic, body) => {
      const { deps, app } = compose();
      const shopDomain = `webhook-${randomBytes(4).toString("hex")}.myshopify.com`;
      await deps.core.createTenant({ host: "shopify", shopKey: shopDomain });
      const hook = signedWebhook({
        secret: CLIENT_SECRET,
        shopDomain,
        topic,
        body,
      });
      const response = await app(
        new Request(`${APP_BASE_URL}/v1/webhooks/shopify`, {
          method: "POST",
          body: hook.body,
          headers: hook.headers,
        }),
      );
      expect(response.status).toBe(200);
      expectCustomVersionOnly();
    });
  });

  it("writes the Shop App sync metafield on the pinned version", async () => {
    const { deps } = compose();
    const { id } = await world.tenant();
    const result = await deps.shopAppSync!.syncProductReviewsToShopApp(id, "123");
    expect(result).toMatchObject({ productId: "123", reviewCount: 0 });
    expect(requested).toHaveLength(1);
    expectCustomVersionOnly();
  });

  it("drains the rating sync outbox on the pinned version", async () => {
    const { deps } = compose();
    const { id } = await world.tenant();
    await publishedProductReview(deps, id, "publish-for-rating-sync");
    expect(await deps.ratingSync?.drainOutbox(id)).toBeGreaterThan(0);
    expectCustomVersionOnly();
  });

  it("looks up the feed catalog on the pinned version", async () => {
    const { deps } = compose();
    const { id } = await world.tenant();
    await publishedProductReview(deps, id, "publish-for-feed");
    const { token } = await deps.feed.rotateToken(id);
    expect(await deps.feed.generateFeedForToken(token)).toContain("123");
    expectCustomVersionOnly();
  });
});
