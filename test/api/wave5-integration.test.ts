import { randomSecret, signedWebhook } from "@archwayai/host-kit/testing";
import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createReviewsAdminClient } from "../../apps/admin/src/client.ts";
import { fetchCustomerOrderReviewStatus } from "../../extensions/customer-account-ui/src/OrderReviewsBlock.ts";
import { createReviewsAppHandler } from "../../src/api/app.ts";
import { mintCollectionLinkToken } from "../../src/domain/collection-link.ts";
import { validateReviewsConfigV1 } from "../../src/domain/config-v1.ts";
import { renderStructuredIncentiveDisclosure } from "../../src/domain/incentive-disclosure.ts";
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
      let billingSessionLive = false;
      const deps = composeReviewsApp(w.pool, config, w.clock, {
        confirmOrderOwnership: async () => true,
        couponProvider,
        resolveShopSession: async () =>
          billingSessionLive
            ? {
                graphqlEndpoint: "https://w5-pilot.myshopify.com/admin/api/{version}/graphql.json",
                accessToken: "w5-billing-token",
              }
            : null,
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

      // Starter supports coupons. The merchant can use MCP only after the plan upgrade.
      const program = {
        enabled: true,
        rewardType: "percentage_off",
        rewardValue: 15,
        codePrefix: "HONEST",
        expiresInDays: 30,
        requireMedia: true,
        disclosureText: renderStructuredIncentiveDisclosure({
          rewardType: "percentage_off",
          rewardValue: 15,
          requireMedia: true,
          presetId: "media_required",
        }),
      };
      const programPath = "/v1/admin/incentives/program";
      const putProgram = (input: unknown) => {
        const body = JSON.stringify(input);
        return app(
          new Request(`${baseEnv.APP_BASE_URL}${programPath}`, {
            method: "PUT",
            headers: adminHeaders("PUT", programPath, tenant.id, w.clock.now().getTime(), body),
            body,
          }),
        );
      };
      expect((await putProgram(program)).status).toBe(200);

      // 2. Buyer submits a 1-star review on `book-a` via signed collection link and uploads an MP4 video!
      const token = mintCollectionLinkToken(
        config.keyring,
        {
          tenantId: tenant.id,
          orderId: "9501",
          requestId: "00000000-0000-4000-8000-000000009501",
          boundIdentity: { customerId: "777", emailHmac: null },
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
      const receipt = (await submitRes.json()) as { reviewId: string };
      expect(receipt).toMatchObject({ incentiveStatus: "offered" });
      const { reviewId } = receipt;

      const starterVideoRes = await app(
        new Request(
          `${baseEnv.APP_BASE_URL}/v1/collect/${encodeURIComponent(token)}/reviews/${reviewId}/media`,
          {
            method: "POST",
            headers: { "content-type": "video/mp4" },
            body: Buffer.from(makeMp4Bytes()),
          },
        ),
      );
      expect(starterVideoRes.status).toBe(402);
      expect(await starterVideoRes.json()).toEqual({
        error: "plan_upgrade_required",
        capability: "videoReviews",
      });

      // Starter also blocks outbound webhooks until upgraded to Growth via `app_subscriptions/update`.
      const webhookCreateBody = JSON.stringify({
        url: "https://hooks.merchant.example/reviews",
        topics: ["review.published", "incentive.issued"],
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
            admin_graphql_api_id: "gid://shopify/AppSubscription/8811",
            name: shopifySubscriptionName("scale", "monthly"),
            status: "ACTIVE",
            current_period_end: "2027-01-15T00:00:00Z",
          },
        },
      });
      const deliverSubscriptionUpdate = () =>
        app(
          new Request(`${baseEnv.APP_BASE_URL}/v1/webhooks/shopify`, {
            method: "POST",
            headers: subWh.headers,
            body: subWh.body,
          }),
        );
      expect((await deliverSubscriptionUpdate()).status).toBe(503);
      expect((await deps.billing.getSubscription(tenant.id)).subscription.planTier).toBe("starter");

      billingSessionLive = true;
      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          Response.json({
            data: {
              currentAppInstallation: {
                activeSubscriptions: [
                  {
                    id: "gid://shopify/AppSubscription/8811",
                    name: shopifySubscriptionName("scale", "monthly"),
                    status: "ACTIVE",
                    test: false,
                    currentPeriodEnd: "2027-01-15T00:00:00Z",
                  },
                ],
              },
            },
          }),
        ),
      );
      try {
        expect((await deliverSubscriptionUpdate()).status).toBe(200);
      } finally {
        vi.unstubAllGlobals();
        billingSessionLive = false;
      }
      expect((await deps.billing.getSubscription(tenant.id)).subscription.planTier).toBe("scale");

      // Register outbound webhook endpoint BEFORE publishing / issuing coupon so automatic lifecycle events enqueue!
      const hookCreateRes = await app(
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
      expect(hookCreateRes.status).toBe(201);
      const createdWh = (await hookCreateRes.json()) as { signingSecret: string };
      expect(createdWh.signingSecret).toMatch(/^whsec_/);

      // Growth plan unlocks MP4 video upload (201) while still capping at 1 video per review (400)!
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
      const uploadedVideo = (await videoRes.json()) as {
        mediaId: string;
        kind: string;
        mimeType: string;
        strippedMetadata: boolean;
      };
      expect(uploadedVideo).toMatchObject({
        kind: "video",
        mimeType: "video/mp4",
        strippedMetadata: false,
      });
      // Mark media published so public storefront read exposes a working published-media URL!
      await w.pool.query(
        `update review_media set status = 'published' where tenant_id = $1 and id = $2`,
        [tenant.id, uploadedVideo.mediaId],
      );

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
      expect((await putProgram({ ...program, minRating: 4 })).status).toBe(400);
      expect((await putProgram({ ...program, enabled: false })).status).toBe(200);
      expect(await deps.incentives.getProgram(tenant.id)).toMatchObject({ enabled: false });
      expect(
        await deps.mcp.callTool({ tenantId: tenant.id, actor: lead }, "reviews_incentive_issue", {
          reviewId,
        }),
      ).toEqual({ issued: false, reason: "program_disabled" });
      expect(couponProvider.issued).toHaveLength(0);

      await deps.mcp.callTool(
        { tenantId: tenant.id, actor: lead },
        "reviews_incentive_program_set",
        program,
      );
      expect(await deps.incentives.getProgram(tenant.id)).toMatchObject(program);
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
        reviews: Array<{
          id: string;
          rating: number;
          incentiveDisclosed: boolean;
          media: Array<{ id: string; kind: string; url?: string }>;
        }>;
      };
      expect(pubBody.reviews[0]).toMatchObject({
        id: reviewId,
        rating: 1,
        incentiveDisclosed: true,
      });
      expect(pubBody.reviews[0]!.media[0]?.url).toContain(`/v1/${tenant.publicKey}/media/`);
      const mediaFetch = await app(new Request(pubBody.reviews[0]!.media[0]!.url!));
      expect(mediaFetch.status).toBe(200);
      expect(mediaFetch.headers.get("content-type")).toBe("video/mp4");
      expect(new Uint8Array(await mediaFetch.arrayBuffer())).toEqual(makeMp4Bytes());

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
        allowedOrigins: [new URL(baseEnv.APP_BASE_URL).origin],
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
        /^https:\/\/reviews\.example\.org\/v1\/collect\/[^?]+\?productId=book-b$/,
      );
      // Opening reviewUrl in a browser returns a rendered HTML review form pre-selecting `book-b`!
      const formHtmlRes = await app(
        new Request(orderStatus.items[1]!.reviewUrl!, {
          headers: { accept: "text/html,application/xhtml+xml" },
        }),
      );
      expect(formHtmlRes.status).toBe(200);
      expect(formHtmlRes.headers.get("content-type")).toContain("text/html");
      const formHtml = await formHtmlRes.text();
      expect(formHtml).toMatch(/name="productId" value="book-b"[^>]* checked>/);
      // The buyer picks the rating: with no `?rating=`, no star value is chosen for them.
      const ratingField = /<fieldset class="stars"[^]*?<\/fieldset>/.exec(formHtml)?.[0] ?? "";
      const ratingInputs = ratingField.match(/<input[^>]*name="rating"[^>]*>/g) ?? [];
      expect(ratingInputs).toHaveLength(5);
      expect(ratingInputs.filter((input) => / checked\b/.test(input))).toEqual([]);
      // Following the form's submit endpoint submits a verified review for `book-b`!
      const baseCollectUrl = orderStatus.items[1]!.reviewUrl!.split("?")[0]!;
      const caSubmitRes = await app(
        new Request(`${baseCollectUrl}/submit`, {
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
        allowedOrigins: [new URL(baseEnv.APP_BASE_URL).origin],
        sessionToken: otherBuyerJwt,
        orderId: "9501",
        fetchImpl: (input, init) => app(new Request(input, init)),
      });
      expect(deniedStatus.ok).toBe(false);

      // 5. Worker dispatches the AUTOMATICALLY enqueued `incentive.issued` and `review.published` webhooks!
      const worker = createReviewsWorkerRunner({
        pool: w.pool,
        clock: w.clock,
        core: deps.core,
        cro: deps.cro,
        requests: null,
        outboundWebhooks: deps.outboundWebhooks,
        incentives: deps.incentives,
      });
      const tick = await worker.runTick();
      expect(tick.outboundWebhooksAttempted).toBe(2);
      expect(deliveredWebhooks).toHaveLength(2);
      expect(deliveredWebhooks.map((d) => d.headers["x-archway-topic"]).toSorted()).toEqual([
        "incentive.issued",
        "review.published",
      ]);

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
      expect(billingSnapshot.subscription.planTier).toBe("scale");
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

  it("dispatches rating-blind Shopify Flow triggers and refuses unconfigured production coupons", async () => {
    const w = await createWorld();
    try {
      const flowPayloads: Array<{ handle: string; payload: Record<string, unknown> }> = [];
      const { buildFlowTriggerPayload, createShopifyFlowSender } =
        await import("../../src/service/shopify-flow.ts");
      const flow = createShopifyFlowSender({
        resolveShopSession: async () => ({
          graphqlEndpoint: "https://flow.myshopify.com/admin/api/{version}/graphql.json",
          accessToken: "shpat_flow",
        }),
        fetchImpl: (async (_url, init) => {
          const parsed = JSON.parse(String(init?.body)) as {
            variables: { handle: string; payload: Record<string, unknown> };
          };
          flowPayloads.push(parsed.variables);
          return Response.json({ data: { flowTriggerReceive: { userErrors: [] } } });
        }) as typeof fetch,
      });
      const payload = buildFlowTriggerPayload({
        handle: "review-published",
        productId: "42",
        customerId: "99",
        reviewId: "rev-1",
        verifiedBuyer: true,
        incentiveDisclosed: false,
        hasMedia: true,
      });
      const sent = await flow.send(
        "00000000-0000-4000-8000-000000000001",
        "review-published",
        payload ?? {},
      );
      expect(sent).toEqual({ ok: true });
      expect(flowPayloads).toEqual([
        {
          handle: "review-published",
          payload: {
            product_id: 42,
            customer_id: 99,
            "Review ID": "rev-1",
            "Verified buyer": true,
            "Incentive disclosed": false,
            "Has media": true,
          },
        },
      ]);

      // Without Shopify or an injected coupon provider, production composition fails closed instead
      // of silently minting fake in-memory coupons!
      const noShopEnv = { ...baseEnv };
      delete (noShopEnv as Record<string, unknown>).SHOPIFY_CLIENT_ID;
      delete (noShopEnv as Record<string, unknown>).SHOPIFY_CLIENT_SECRET;
      const noShopDeps = composeReviewsApp(w.pool, parseRuntimeConfig(noShopEnv), w.clock);
      const t = await noShopDeps.core.createTenant({
        host: "commerce",
        shopKey: "no-coupon.example",
      });
      const disclosureText = renderStructuredIncentiveDisclosure({
        rewardType: "percentage_off",
        rewardValue: 10,
        requireMedia: false,
        presetId: "standard",
      });
      // No coupon program can be turned on where no coupon can be made.
      await expect(
        noShopDeps.incentives.upsertProgram(
          t.id,
          {
            enabled: true,
            rewardType: "percentage_off",
            rewardValue: 10,
            currencyCode: null,
            minOrderCents: null,
            codePrefix: "LIVE",
            expiresInDays: 14,
            requireMedia: false,
            disclosureText,
          },
          lead,
        ),
      ).rejects.toMatchObject({
        code: "invalid_command",
        detail: { reason: "coupon_provider_unavailable" },
      });
      // A row enabled before this check still issues nothing, and leaves no create unresolved.
      await w.pool.query(
        `insert into incentive_program
           (tenant_id, enabled, reward_type, reward_value, currency_code, min_order_cents,
            code_prefix, expires_in_days, require_media, disclosure_text, updated_at)
         values ($1, true, 'percentage_off', 10, null, null, 'LIVE', 14, false, $2, now())`,
        [t.id, disclosureText],
      );
      const { reviewId } = await noShopDeps.core.submitReview(t.id, {
        subject: { kind: "product", productId: "p-1" },
        content: { rating: 4, body: "Great build quality!" },
      });
      await expect(noShopDeps.incentives.issueForReview(t.id, reviewId)).rejects.toMatchObject({
        code: "invalid_command",
        detail: { reason: "coupon_provider_unavailable" },
      });
      const { rows: reservations } = await w.pool.query(
        `select state, unresolved_creates::int as unresolved from incentive_issuance
         where tenant_id = $1 and review_id = $2`,
        [t.id, reviewId],
      );
      expect(reservations).toEqual([{ state: "pending", unresolved: 0 }]);
    } finally {
      await w.close();
    }
  });
  it("upgrades a legacy incentive row on export and always lets it be disabled (R37-05, R37-06)", async () => {
    const w = await createWorld();
    try {
      const deps = composeReviewsApp(w.pool, parseRuntimeConfig(baseEnv), w.clock, {
        confirmOrderOwnership: async () => true,
        couponProvider: createMemoryCouponProvider(),
      });
      const app = createReviewsAppHandler(deps);
      const tenant = await deps.core.createTenant({
        host: "shopify",
        shopKey: "w5-legacy.myshopify.com",
      });
      const legacy = "Reviewer received a coupon for sharing an honest review.";
      const canonical = renderStructuredIncentiveDisclosure({
        rewardType: "percentage_off",
        rewardValue: 10,
        requireMedia: true,
        presetId: "media_required",
      });
      await w.pool.query(
        `insert into incentive_program
           (tenant_id, enabled, reward_type, reward_value, currency_code, min_order_cents,
            code_prefix, expires_in_days, require_media, disclosure_text, updated_at)
         values ($1, true, 'percentage_off', 10, null, null, 'REV10', 30, true, $2, now())`,
        [tenant.id, legacy],
      );

      const configV1 = deps.configV1!;
      const exported = await configV1.exportConfigV1(tenant.id);
      expect(exported.config.resources.incentive_program.disclosure_text).toBe(canonical);
      expect(validateReviewsConfigV1(exported.config)).toMatchObject({ valid: true, issues: [] });
      expect((await configV1.diffConfigV1(tenant.id, exported.config)).has_changes).toBe(false);

      const path = "/v1/admin/incentives/program";
      const body = JSON.stringify({
        enabled: false,
        rewardType: "percentage_off",
        rewardValue: 10,
        currencyCode: null,
        minOrderCents: null,
        codePrefix: "REV10",
        expiresInDays: 30,
        requireMedia: true,
        disclosureText: legacy,
      });
      const res = await app(
        new Request(`${baseEnv.APP_BASE_URL}${path}`, {
          method: "PUT",
          headers: adminHeaders("PUT", path, tenant.id, w.clock.now().getTime(), body),
          body,
        }),
      );
      expect(res.status).toBe(200);
      expect(await deps.incentives.getProgram(tenant.id)).toMatchObject({
        enabled: false,
        disclosureText: canonical,
      });
    } finally {
      await w.close();
    }
  });
  it.each([
    ["100% off", "percentage_off", 100, null, 95],
    ["an amount off of 100001", "fixed_amount_off", 100_001, "USD", 100_000],
  ] as const)(
    "exports, diffs and turns off %s saved under an older cap (R38 P2-04)",
    async (_label, rewardType, rewardValue, currencyCode, capped) => {
      const w = await createWorld();
      try {
        const couponProvider = createMemoryCouponProvider();
        const deps = composeReviewsApp(w.pool, parseRuntimeConfig(baseEnv), w.clock, {
          confirmOrderOwnership: async () => true,
          couponProvider,
        });
        const app = createReviewsAppHandler(deps);
        const configV1 = deps.configV1!;
        const path = "/v1/admin/incentives/program";
        const put = (tenantId: string, body: string) =>
          app(
            new Request(`${baseEnv.APP_BASE_URL}${path}`, {
              method: "PUT",
              headers: adminHeaders("PUT", path, tenantId, w.clock.now().getTime(), body),
              body,
            }),
          );
        for (const enabled of [true, false]) {
          const tenant = await deps.core.createTenant({
            host: "shopify",
            shopKey: `w5-cap-${rewardType}-${enabled}.myshopify.com`,
          });
          const facts = { rewardType, rewardValue, currencyCode, requireMedia: false };
          const stated = renderStructuredIncentiveDisclosure({ ...facts, presetId: "standard" });
          // The database accepts these values. Today's caps (95%, 100000) refuse them on save.
          await w.pool.query(
            `insert into incentive_program
               (tenant_id, enabled, reward_type, reward_value, currency_code, min_order_cents,
                code_prefix, expires_in_days, require_media, disclosure_text, updated_at)
             values ($1, $2, $3, $4, $5, null, 'LEGACY', 30, false, $6, now())`,
            [tenant.id, enabled, rewardType, rewardValue, currencyCode, stated],
          );

          const exported = await configV1.exportConfigV1(tenant.id);
          expect(exported.config.resources.incentive_program).toMatchObject({
            enabled,
            reward_value: capped,
            disclosure_text: renderStructuredIncentiveDisclosure({
              ...facts,
              rewardValue: capped,
              presetId: "standard",
            }),
          });
          expect(validateReviewsConfigV1(exported.config)).toMatchObject({
            valid: true,
            issues: [],
          });
          expect((await configV1.diffConfigV1(tenant.id, exported.config)).has_changes).toBe(false);
          // A new document still may not ask for the old value.
          const section = {
            ...exported.config.resources.incentive_program,
            reward_value: rewardValue,
          };
          const asked = {
            ...exported.config,
            resources: { ...exported.config.resources, incentive_program: section },
          };
          expect(validateReviewsConfigV1(asked).valid).toBe(false);

          // The admin API reads the same capped reward the export states (R39 P1-03).
          const read = await app(
            new Request(`${baseEnv.APP_BASE_URL}${path}`, {
              headers: adminHeaders("GET", path, tenant.id, w.clock.now().getTime()),
            }),
          );
          expect(read.status).toBe(200);
          const stored = (await read.json()) as Awaited<
            ReturnType<typeof deps.incentives.getProgram>
          >;
          expect(stored).toMatchObject({
            enabled,
            rewardValue: capped,
            disclosureText: exported.config.resources.incentive_program.disclosure_text,
          });
          expect(stored.disclosureText).toContain(
            rewardType === "percentage_off" ? "95% off" : "$1,000.00 off",
          );

          if (enabled) {
            // The live provider gets the capped reward too, never the stored 100% or 100001.
            const { reviewId } = await deps.core.submitReview(tenant.id, {
              subject: { kind: "product", productId: "p-cap" },
              content: { rating: 5, body: "Great build quality!" },
            });
            expect(await deps.incentives.issueForReview(tenant.id, reviewId)).toMatchObject({
              issued: true,
              issuance: { rewardValue: capped },
            });
            expect(couponProvider.issued.at(-1)).toMatchObject({
              tenantId: tenant.id,
              rewardType,
              rewardValue: capped,
              currencyCode,
            });
          }

          const disabled = (value: number) =>
            JSON.stringify({
              enabled: false,
              rewardType: stored.rewardType,
              rewardValue: value,
              currencyCode: stored.currencyCode,
              minOrderCents: stored.minOrderCents,
              codePrefix: stored.codePrefix,
              expiresInDays: stored.expiresInDays,
              requireMedia: stored.requireMedia,
              disclosureText: stored.disclosureText,
            });
          // Turning it off works with the stored raw value or the capped one it reads as.
          for (const value of [rewardValue, capped]) {
            const res = await put(tenant.id, disabled(value));
            expect(res.status, await res.clone().text()).toBe(200);
            expect(await deps.incentives.getProgram(tenant.id)).toMatchObject({
              enabled: false,
              rewardValue: capped,
            });
          }
          // Only turning it off is allowed: an enabled save of the old value is still refused.
          const enable = JSON.stringify({
            ...JSON.parse(disabled(capped)),
            enabled: true,
            rewardValue,
          });
          expect((await put(tenant.id, enable)).status).toBe(400);
        }
      } finally {
        await w.close();
      }
    },
  );
});
