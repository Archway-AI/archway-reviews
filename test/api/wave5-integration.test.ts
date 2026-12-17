import { randomSecret, signedWebhook } from "@archwayai/host-kit/testing";
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createReviewsAdminClient } from "../../apps/admin/src/client.ts";
import { fetchCustomerOrderReviewStatus } from "../../extensions/customer-account-ui/src/OrderReviewsBlock.ts";
import { createReviewsAppHandler } from "../../src/api/app.ts";
import { mintCollectionLinkToken } from "../../src/domain/collection-link.ts";
import { signAdminS2SRequest } from "../../src/domain/s2s-auth.ts";
import { signShopifySessionToken } from "../../src/domain/shopify-session-token.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp } from "../../src/runtime/server.ts";
import { createMemoryCouponProvider } from "../../src/service/incentives.ts";
import { shopifySubscriptionName } from "../../src/service/webhooks-and-billing.ts";
import { createReviewsWorkerRunner } from "../../src/service/worker-runner.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { createWorld, lead } from "../support/world.ts";

const adminSecret = randomSecret();
const shopifySecret = randomSecret();
const baseEnv = {
  DATABASE_URL: "postgresql://localhost/reviews",
  APP_BASE_URL: "https://reviews.example.org",
  KEYRING_JSON: JSON.stringify({ primary: randomBytes(32).toString("base64") }),
  KEYRING_PRIMARY_KEY_ID: "primary",
  CHECKOUT_SIGNING_SECRET: randomSecret(),
  SENDER_HMAC_SECRET: randomSecret(),
  ADMIN_HMAC_SECRET: adminSecret,
  SHOPIFY_CLIENT_ID: "shopify-app-w5",
  SHOPIFY_CLIENT_SECRET: shopifySecret,
};

function makeMp4Bytes(): Uint8Array {
  const bytes = new Uint8Array(32);
  // 20-byte `ftyp` box with major brand `isom`
  bytes[3] = 20;
  bytes.set([0x66, 0x74, 0x79, 0x70], 4); // ftyp
  bytes.set([0x69, 0x73, 0x6f, 0x6d], 8); // isom
  bytes.set([0x00, 0x00, 0x02, 0x00], 12);
  bytes.set([0x69, 0x73, 0x6f, 0x6d], 16);
  // 12-byte `free` box
  bytes[23] = 12;
  bytes.set([0x66, 0x72, 0x65, 0x65], 24);
  return bytes;
}

function adminHeaders(
  method: string,
  path: string,
  tenantId: string,
  nowMs: number,
  body = "",
): Record<string, string> {
  const timestamp = Math.floor(nowMs / 1000);
  const signature = signAdminS2SRequest({
    secret: adminSecret,
    timestamp,
    method,
    pathnameAndQuery: path,
    rawBody: body,
    tenantId,
    actorId: lead.id,
    actorKind: "person",
    role: "lead",
  });
  return {
    "content-type": "application/json",
    "x-archway-timestamp": String(timestamp),
    "x-archway-tenant": tenantId,
    "x-archway-actor": lead.id,
    "x-archway-actor-kind": "person",
    "x-archway-role": "lead",
    "x-archway-admin-signature": signature,
  };
}

describe("Wave 5 end-to-end wiring: video uploads, FTC incentives, billing webhooks, outbound webhooks, Customer Accounts & admin client", () => {
  it("runs the full Wave 5 lifecycle across HTTP, MCP, worker, Customer Accounts UI, and GDPR erasure", async () => {
    const w = await createWorld();
    try {
      const config = parseRuntimeConfig(baseEnv);
      const couponProvider = createMemoryCouponProvider();
      const deliveredWebhooks: Array<{
        url: string;
        body: string;
        headers: Record<string, string>;
      }> = [];
      const deps = composeReviewsApp(w.pool, config, w.clock, {
        couponProvider,
        outboundWebhookResolveHostIps: async () => ["93.184.216.34"],
        outboundWebhookTransport: async (req) => {
          deliveredWebhooks.push({
            url: req.url.href,
            body: req.body,
            headers: { ...req.headers },
          });
          return { status: 200 };
        },
      });
      const app = createReviewsAppHandler(deps);
      const shopDomain = "w5-pilot.myshopify.com";
      const tenant = await deps.core.createTenant({ host: "shopify", shopKey: shopDomain });
      await withTenantTransaction(w.pool, tenant.id, (db) =>
        db.query(
          `insert into host_install (tenant_id, host, shop_domain, installed_at, updated_at)
           values ($1, 'shopify', $2, now(), now())`,
          [tenant.id, shopDomain],
        ),
      );

      // 1. Deliver Shopify `orders/create` for customer 777 with two products (`book-a`, `book-b`).
      const orderWh = signedWebhook({
        secret: shopifySecret,
        shopDomain,
        topic: "orders/create",
        webhookId: "wh-w5-order-1",
        body: {
          id: 9501,
          email: "buyer777@example.org",
          customer: { id: 777, first_name: "Casey" },
          line_items: [
            { id: 1, product_id: "book-a", title: "Bedtime Atlas" },
            { id: 2, product_id: "book-b", title: "Forest Tales" },
          ],
        },
      });
      expect(
        (
          await app(
            new Request(`${baseEnv.APP_BASE_URL}/v1/webhooks/shopify`, {
              method: "POST",
              headers: orderWh.headers,
              body: orderWh.body,
            }),
          )
        ).status,
      ).toBe(200);

      // 2. Buyer submits a 1-star review on `book-a` via signed collection link and uploads an MP4 video!
      const token = mintCollectionLinkToken(
        config.keyring,
        {
          tenantId: tenant.id,
          orderId: "9501",
          requestId: "00000000-0000-4000-8000-000000009501",
        },
        Math.floor(w.clock.now().getTime() / 1000),
      );
      const submitRes = await app(
        new Request(`${baseEnv.APP_BASE_URL}/v1/collect/${encodeURIComponent(token)}/submit`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            productId: "book-a",
            rating: 1,
            title: "Spine arrived bent",
            body: "The shipping box got crushed in transit, hoping for a replacement copy.",
          }),
        }),
      );
      expect(submitRes.status).toBe(201);
      const { reviewId } = (await submitRes.json()) as { reviewId: string };

      const videoRes = await app(
        new Request(
          `${baseEnv.APP_BASE_URL}/v1/collect/${encodeURIComponent(token)}/reviews/${reviewId}/media`,
          {
            method: "POST",
            headers: { "content-type": "video/mp4" },
            body: Buffer.from(makeMp4Bytes()),
          },
        ),
      );
      expect(videoRes.status).toBe(201);
      expect(await videoRes.json()).toMatchObject({
        kind: "video",
        mimeType: "video/mp4",
        strippedMetadata: false,
      });

      // Second video on the same review is rejected (MAX_VIDEOS_PER_REVIEW = 1).
      const secondVideoRes = await app(
        new Request(
          `${baseEnv.APP_BASE_URL}/v1/collect/${encodeURIComponent(token)}/reviews/${reviewId}/media`,
          {
            method: "POST",
            headers: { "content-type": "video/mp4" },
            body: Buffer.from(makeMp4Bytes()),
          },
        ),
      );
      expect(secondVideoRes.status).toBe(400);

      // 3. FTC-safe non-conditional incentive program: rejects rating gate, rewards 1-star review equally!
      const forbiddenBody = JSON.stringify({
        enabled: true,
        rewardType: "percentage_off",
        rewardValue: 15,
        codePrefix: "THANKS",
        expiresInDays: 30,
        requireMedia: false,
        disclosureText: "Thank-you coupon for honest feedback across all ratings.",
        minRating: 4,
      });
      const badIncentiveRes = await app(
        new Request(`${baseEnv.APP_BASE_URL}/v1/admin/incentives/program`, {
          method: "PUT",
          headers: adminHeaders(
            "PUT",
            "/v1/admin/incentives/program",
            tenant.id,
            w.clock.now().getTime(),
            forbiddenBody,
          ),
          body: forbiddenBody,
        }),
      );
      expect(badIncentiveRes.status).toBe(400);

      await deps.mcp.callTool(
        { tenantId: tenant.id, actor: lead },
        "reviews_incentive_program_set",
        {
          enabled: true,
          rewardType: "percentage_off",
          rewardValue: 15,
          codePrefix: "HONEST",
          expiresInDays: 30,
          requireMedia: true,
          disclosureText: "Equal thank-you coupon for every 1-5 star review with media.",
        },
      );
      const issued = (await deps.mcp.callTool(
        { tenantId: tenant.id, actor: lead },
        "reviews_incentive_issue",
        { reviewId },
      )) as { issued: boolean; alreadyIssued: boolean; issuance: { couponCode: string } };
      expect(issued.issued).toBe(true);
      expect(issued.alreadyIssued).toBe(false);
      expect(issued.issuance.couponCode).toMatch(/^HONEST-/);
      expect(couponProvider.issued).toHaveLength(1);

      // Publish the 1-star review and verify FTC material-connection disclosure is automatically stamped!
      await deps.core.decide(
        tenant.id,
        reviewId,
        { action: "publish", revision: 1 },
        lead,
        "pub-w5",
      );
      const pubRes = await app(
        new Request(`${baseEnv.APP_BASE_URL}/v1/${tenant.publicKey}/products/book-a/reviews`),
      );
      expect(pubRes.status).toBe(200);
      const pubBody = (await pubRes.json()) as {
        reviews: Array<{ id: string; rating: number; incentiveDisclosed: boolean }>;
      };
      expect(pubBody.reviews[0]).toMatchObject({
        id: reviewId,
        rating: 1,
        incentiveDisclosed: true,
      });

      // 4. Customer Accounts Order-Status Block (`GET /v1/customer-account/orders/9501/reviews`)
      const nowSec = Math.floor(w.clock.now().getTime() / 1000);
      const buyerJwt = signShopifySessionToken(
        {
          aud: "shopify-app-w5",
          dest: `https://${shopDomain}`,
          sub: "gid://shopify/Customer/777",
          exp: nowSec + 120,
          iat: nowSec,
        },
        shopifySecret,
      );
      const orderStatus = await fetchCustomerOrderReviewStatus({
        apiBaseUrl: baseEnv.APP_BASE_URL,
        sessionToken: buyerJwt,
        orderId: "9501",
        fetchImpl: (input, init) => app(new Request(input, init)),
      });
      expect(orderStatus.ok).toBe(true);
      expect(orderStatus.incentiveOffered).toBe(true);
      expect(orderStatus.items).toHaveLength(2);
      expect(orderStatus.items[0]).toMatchObject({
        productId: "book-a",
        title: "Bedtime Atlas",
        status: "published",
      });
      expect(orderStatus.items[1]).toMatchObject({
        productId: "book-b",
        title: "Forest Tales",
        status: "not_reviewed",
      });
      expect(orderStatus.items[1]!.reviewUrl).toMatch(
        /^https:\/\/reviews\.example\.org\/v1\/collect\//,
      );
      // Following the Customer Accounts reviewUrl actually submits a verified review for `book-b`!
      const caSubmitRes = await app(
        new Request(`${orderStatus.items[1]!.reviewUrl}/submit`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            productId: "book-b",
            rating: 5,
            body: "Kids loved the illustrations in Forest Tales!",
          }),
        }),
      );
      expect(caSubmitRes.status).toBe(201);

      // Cross-customer order access is refused (404 -> ok: false).
      const otherBuyerJwt = signShopifySessionToken(
        {
          aud: "shopify-app-w5",
          dest: `https://${shopDomain}`,
          sub: "gid://shopify/Customer/999",
          exp: nowSec + 120,
          iat: nowSec,
        },
        shopifySecret,
      );
      const deniedStatus = await fetchCustomerOrderReviewStatus({
        apiBaseUrl: baseEnv.APP_BASE_URL,
        sessionToken: otherBuyerJwt,
        orderId: "9501",
        fetchImpl: (input, init) => app(new Request(input, init)),
      });
      expect(deniedStatus.ok).toBe(false);

      // 5. Billing (`app_subscriptions/update` webhook) unlocks outbound webhooks + worker dispatch!
      const webhookCreateBody = JSON.stringify({
        url: "https://hooks.merchant.example/reviews",
        topics: ["review.published"],
      });
      const blockedRes = await app(
        new Request(`${baseEnv.APP_BASE_URL}/v1/admin/outbound-webhooks`, {
          method: "POST",
          headers: adminHeaders(
            "POST",
            "/v1/admin/outbound-webhooks",
            tenant.id,
            w.clock.now().getTime(),
            webhookCreateBody,
          ),
          body: webhookCreateBody,
        }),
      );
      expect(blockedRes.status).toBe(403);

      const subWh = signedWebhook({
        secret: shopifySecret,
        shopDomain,
        topic: "app_subscriptions/update",
        webhookId: "wh-w5-sub-1",
        body: {
          app_subscription: {
            admin_graphql_api_id: "gid://shopify/AppSubscription/42",
            name: shopifySubscriptionName("growth", "monthly"),
            status: "ACTIVE",
            current_period_end: "2027-01-15T00:00:00.000Z",
          },
        },
      });
      expect(
        (
          await app(
            new Request(`${baseEnv.APP_BASE_URL}/v1/webhooks/shopify`, {
              method: "POST",
              headers: subWh.headers,
              body: subWh.body,
            }),
          )
        ).status,
      ).toBe(200);

      const createdWhRes = await app(
        new Request(`${baseEnv.APP_BASE_URL}/v1/admin/outbound-webhooks`, {
          method: "POST",
          headers: adminHeaders(
            "POST",
            "/v1/admin/outbound-webhooks",
            tenant.id,
            w.clock.now().getTime(),
            webhookCreateBody,
          ),
          body: webhookCreateBody,
        }),
      );
      expect(createdWhRes.status).toBe(201);
      const createdWh = (await createdWhRes.json()) as { signingSecret: string };
      expect(createdWh.signingSecret).toMatch(/^whsec_/);

      await deps.outboundWebhooks.enqueueEvent(tenant.id, {
        eventId: "evt-w5-1",
        topic: "review.published",
        payload: { reviewId, productId: "book-a" },
      });
      const worker = createReviewsWorkerRunner({
        pool: w.pool,
        clock: w.clock,
        core: deps.core,
        cro: deps.cro,
        requests: null,
        outboundWebhooks: deps.outboundWebhooks,
      });
      const tick = await worker.runTick();
      expect(tick.outboundWebhooksAttempted).toBe(1);
      expect(deliveredWebhooks).toHaveLength(1);
      expect(deliveredWebhooks[0]!.headers["x-archway-topic"]).toBe("review.published");

      // 6. Typed `apps/admin` client round-trip against live HTTP router!
      const adminClient = createReviewsAdminClient({
        baseUrl: baseEnv.APP_BASE_URL,
        fetchImpl: (input, init) => {
          const url = new URL(String(input));
          const method = init?.method ?? "GET";
          const rawBody = typeof init?.body === "string" ? init.body : "";
          const signed = adminHeaders(
            method,
            `${url.pathname}${url.search}`,
            tenant.id,
            w.clock.now().getTime(),
            rawBody,
          );
          return app(new Request(input, { ...init, headers: signed }));
        },
      });
      const billingSnapshot = await adminClient.getBillingSubscription();
      expect(billingSnapshot.subscription.planTier).toBe("growth");
      expect(billingSnapshot.entitlements.capabilities.outboundWebhooks).toBe(true);
      const endpoints = await adminClient.listOutboundWebhooks();
      expect(endpoints).toHaveLength(1);
      expect(JSON.stringify(endpoints)).not.toContain(createdWh.signingSecret);
      const issuances = await adminClient.listIncentiveIssuances();
      expect(issuances).toHaveLength(1);

      // 7. GDPR `customers/redact` revokes & erases the customer's incentive coupon!
      const redactWh = signedWebhook({
        secret: shopifySecret,
        shopDomain,
        topic: "customers/redact",
        webhookId: "wh-w5-redact-1",
        body: {
          shop_id: 1,
          shop_domain: shopDomain,
          customer: { id: 777, email: "buyer777@example.org" },
          orders_to_redact: [9501],
        },
      });
      expect(
        (
          await app(
            new Request(`${baseEnv.APP_BASE_URL}/v1/webhooks/shopify`, {
              method: "POST",
              headers: redactWh.headers,
              body: redactWh.body,
            }),
          )
        ).status,
      ).toBe(200);
      const issuancesAfter = await adminClient.listIncentiveIssuances();
      expect(issuancesAfter[0]).toMatchObject({ state: "erased", couponCode: null });
      expect(couponProvider.revoked).toHaveLength(1);
    } finally {
      await w.close();
    }
  });
});
