import { randomSecret, signedWebhook } from "@archwayai/host-kit/testing";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createReviewsAppHandler } from "../../src/api/app.ts";
import { parseProfile } from "../../src/domain/reviews-profile.ts";
import { signAdminS2SRequest } from "../../src/domain/s2s-auth.ts";
import { signShopifySessionToken } from "../../src/domain/shopify-session-token.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp } from "../../src/runtime/server.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { createWorld, lead, reviewInput } from "../support/world.ts";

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
  SHOPIFY_CLIENT_ID: "shopify-app-id",
  SHOPIFY_CLIENT_SECRET: shopifySecret,
};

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

describe("Wave 4 unified router, MCP, Shopify checkout attribution and GDPR Q&A wiring", () => {
  it("routes bare-hostname Shopify session tokens, checkout_token orders/create attribution, expanded imports, Q&A, attributes, AI and GDPR Q&A erasure", async () => {
    const w = await createWorld();
    try {
      const deps = composeReviewsApp(w.pool, parseRuntimeConfig(baseEnv), w.clock, {
        aiSummarizeProvider: async (reviews) => ({
          modelId: "test-balanced-model",
          summaryText: `Customers across ${reviews.length} reviews praise quality while noting minor shipping delays.`,
          positiveThemes: ["High print quality"],
          criticalThemes: ["Occasional shipping delay"],
        }),
        aiDraftProvider: async () => "Thank you for sharing your honest feedback with us!",
      });
      const app = createReviewsAppHandler(deps);
      const shopDomain = "w4-pilot.myshopify.com";
      const tenant = await deps.core.createTenant({ host: "shopify", shopKey: shopDomain });
      await withTenantTransaction(w.pool, tenant.id, (db) =>
        db.query(
          `insert into host_install (tenant_id, host, shop_domain, installed_at, updated_at)
           values ($1, 'shopify', $2, now(), now())`,
          [tenant.id, shopDomain],
        ),
      );

      // Apply pilot profile for Shopify host.
      const baseProfile = parseProfile(
        JSON.parse(
          readFileSync(
            new URL("../../examples/magic-story-pilot.reviews-profile.json", import.meta.url),
            "utf8",
          ),
        ),
      );
      const profile = {
        ...baseProfile,
        host: { ...baseProfile.host, kind: "shopify", shopDomain },
      };
      const plan = await deps.core.planProfile(tenant.id, profile);
      await deps.core.applyProfile(tenant.id, profile, plan, lead);

      // Seed 3 published reviews (5, 4, 2 stars) so AI summary & Checkout CRO both have live data.
      const reviewIds: string[] = [];
      for (const [idx, rating] of [5, 4, 2].entries()) {
        const { reviewId } = await deps.core.submitReview(
          tenant.id,
          reviewInput({
            subject: { kind: "product", productId: "book-1" },
            content: { title: `Title ${idx}`, body: `Detailed review body ${idx}`, rating },
            author: { displayName: `Buyer ${idx}` },
          }),
        );
        await deps.core.decide(
          tenant.id,
          reviewId,
          { action: "publish", revision: 1 },
          lead,
          `pub-${idx}`,
        );
        reviewIds.push(reviewId);
      }

      // 1. Shopify Checkout UI Extension with bare hostname `dest` + `checkout_token` orders/create attribution.
      const nowSec = Math.floor(w.clock.now().getTime() / 1000);
      const bareDestToken = signShopifySessionToken(
        { aud: "shopify-app-id", dest: shopDomain, exp: nowSec + 120, iat: nowSec },
        shopifySecret,
      );
      const checkoutToken = "chk_shopify_token_1";
      const renderRes = await app(
        new Request(`${baseEnv.APP_BASE_URL}/v1/checkout-blocks/shopify-render`, {
          method: "POST",
          headers: {
            origin: "https://extensions.shopifycdn.com",
            authorization: `Bearer ${bareDestToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            slot: "before_express_checkout",
            cartToken: checkoutToken,
            cartLines: [{ productId: "book-1", quantity: 1 }],
            subtotal: 5500,
            currencyCode: "USD",
          }),
        }),
      );
      expect(renderRes.status).toBe(200);
      expect(renderRes.headers.get("access-control-allow-origin")).toBe(
        "https://extensions.shopifycdn.com",
      );
      const rendered = (await renderRes.json()) as {
        blocks: unknown[];
        cartAttributes: { checkout_experiments?: string };
      };
      expect(rendered.blocks.length).toBeGreaterThan(0);
      expect(rendered.cartAttributes.checkout_experiments).toBeTruthy();

      // Deliver signed Shopify `orders/create` carrying BOTH `cart_token` (storefront cart) and
      // `checkout_token` (Shopify Plus Checkout UI Extension) — attribution must still match `checkout_token`!
      const orderWh = signedWebhook({
        secret: shopifySecret,
        shopDomain,
        topic: "orders/create",
        webhookId: "wh-wave4-order-1",
        body: {
          id: 9001,
          cart_token: "storefront_cart_other_token",
          checkout_token: checkoutToken,
          total_price: "55.00",
          currency: "USD",
          email: "qa-buyer@example.org",
          customer: { id: 777, first_name: "Sam" },
          note_attributes: [
            { name: "checkout_experiments", value: rendered.cartAttributes.checkout_experiments },
          ],
          line_items: [{ id: 1, product_id: "book-1", title: "Book 1" }],
        },
      });
      const orderRes = await app(
        new Request(`${baseEnv.APP_BASE_URL}/v1/webhooks/shopify`, {
          method: "POST",
          headers: orderWh.headers,
          body: orderWh.body,
        }),
      );
      expect(orderRes.status).toBe(200);
      const expId = profile.checkoutCro.experiments[0]!.experimentId;
      const report = await deps.cro.experimentLiftReport(tenant.id, expId);
      const totalOrders = report.variants.reduce((acc, v) => acc + v.orders, 0);
      expect(totalOrders).toBe(1);

      // 2. Expanded importers routed through POST /v1/admin/imports and MCP.
      const importBody = JSON.stringify({
        format: "loox",
        payload:
          "id,status,rating,email,nickname,review,date,productId\nlx-1,active,5,loox@example.org,Alex,Loved this book!,2026-12-01T12:00:00Z,book-1\n",
      });
      const importRes = await app(
        new Request(`${baseEnv.APP_BASE_URL}/v1/admin/imports`, {
          method: "POST",
          headers: adminHeaders(
            "POST",
            "/v1/admin/imports",
            tenant.id,
            w.clock.now().getTime(),
            importBody,
          ),
          body: importBody,
        }),
      );
      expect(importRes.status).toBe(200);
      expect(await importRes.json()).toMatchObject({
        source: "import_loox",
        counts: { total: 1, created: 1 },
      });

      const mcpJunip = await deps.mcp.callTool(
        { tenantId: tenant.id, actor: lead },
        "reviews_import_csv",
        {
          format: "junip",
          payload:
            "id,state,rating,title,body,created_at,product_id,customer_name,customer_email\njn-1,approved,4,Nice,Very nice gift.,2026-12-01T13:00:00Z,book-1,Pat,junip@example.org\n",
        },
      );
      expect(mcpJunip).toMatchObject({ source: "import_junip", counts: { total: 1, created: 1 } });

      // 3. Attributes route on /v1/admin/reviews/:reviewId/attributes (must not hit adminModeration 404).
      const attrPath = `/v1/admin/reviews/${reviewIds[0]}/attributes`;
      const attrBody = JSON.stringify({
        attributes: [
          { attributeKey: "age_range", attributeLabel: "Age Range", valueText: "3-5 years" },
          {
            attributeKey: "quality",
            attributeLabel: "Quality",
            valueText: "Excellent",
            numericScale: 5,
          },
        ],
      });
      const putAttrRes = await app(
        new Request(`${baseEnv.APP_BASE_URL}${attrPath}`, {
          method: "PUT",
          headers: adminHeaders("PUT", attrPath, tenant.id, w.clock.now().getTime(), attrBody),
          body: attrBody,
        }),
      );
      expect(putAttrRes.status).toBe(200);
      const pubAttrRes = await app(
        new Request(
          `${baseEnv.APP_BASE_URL}/v1/public/${tenant.publicKey}/products/book-1/attributes`,
        ),
      );
      expect(pubAttrRes.status).toBe(200);
      expect(await pubAttrRes.json()).toMatchObject([
        { attributeKey: "age_range", totalResponses: 1 },
        { attributeKey: "quality", totalResponses: 1, averageScale: 5 },
      ]);

      // 4. Governed AI summary + draft reply via HTTP + MCP.
      const sumPath = "/v1/admin/ai/products/book-1/summary";
      const sumRes = await app(
        new Request(`${baseEnv.APP_BASE_URL}${sumPath}`, {
          method: "POST",
          headers: adminHeaders("POST", sumPath, tenant.id, w.clock.now().getTime()),
        }),
      );
      expect(sumRes.status).toBe(200);
      const pubSumRes = await app(
        new Request(
          `${baseEnv.APP_BASE_URL}/v1/public/${tenant.publicKey}/products/book-1/summary-ai`,
        ),
      );
      expect(pubSumRes.status).toBe(200);
      expect(await pubSumRes.json()).toMatchObject({
        productId: "book-1",
        minRatingSeen: 2,
        maxRatingSeen: 5,
      });

      const draftPath = `/v1/admin/ai/reviews/${reviewIds[0]}/draft-reply`;
      const draftRes = await app(
        new Request(`${baseEnv.APP_BASE_URL}${draftPath}`, {
          method: "POST",
          headers: adminHeaders("POST", draftPath, tenant.id, w.clock.now().getTime()),
        }),
      );
      expect(draftRes.status).toBe(200);
      expect(await draftRes.json()).toMatchObject({ requiresHumanApproval: true });

      // 5. Public Q&A submit -> admin moderate & answer -> MCP list -> GDPR customers/redact erases Q&A.
      const qRes = await app(
        new Request(
          `${baseEnv.APP_BASE_URL}/v1/public/${tenant.publicKey}/products/book-1/questions`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              body: "Is this hardcover edition printed on archival paper?",
              authorDisplayName: "Sam",
              email: "qa-buyer@example.org",
            }),
          },
        ),
      );
      expect(qRes.status).toBe(201);
      const question = (await qRes.json()) as { id: string };

      await deps.mcp.callTool({ tenantId: tenant.id, actor: lead }, "reviews_qa_moderate", {
        questionId: question.id,
        state: "published",
      });
      await deps.mcp.callTool({ tenantId: tenant.id, actor: lead }, "reviews_qa_answer", {
        questionId: question.id,
        body: "Yes, every hardcover book uses thick archival-grade matte paper.",
      });
      const qaList = (await deps.mcp.callTool(
        { tenantId: tenant.id, actor: lead },
        "reviews_qa_list",
        { productId: "book-1" },
      )) as Array<{ id: string; answers: unknown[] }>;
      expect(qaList).toHaveLength(1);
      expect(qaList[0]!.answers).toHaveLength(1);

      // GDPR customers/redact erases the customer's Q&A question too!
      const redactWh = signedWebhook({
        secret: shopifySecret,
        shopDomain,
        topic: "customers/redact",
        webhookId: "wh-wave4-redact-1",
        body: {
          shop_id: 1,
          shop_domain: shopDomain,
          customer: { id: 777, email: "qa-buyer@example.org" },
          orders_to_redact: [9001],
        },
      });
      const redactRes = await app(
        new Request(`${baseEnv.APP_BASE_URL}/v1/webhooks/shopify`, {
          method: "POST",
          headers: redactWh.headers,
          body: redactWh.body,
        }),
      );
      expect(redactRes.status).toBe(200);
      const qaAfterRedact = await deps.qaAndAi.listPublishedQa(tenant.id, "book-1");
      expect(qaAfterRedact).toEqual([]);
    } finally {
      await w.close();
    }
  });
});
