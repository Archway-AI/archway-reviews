import { randomSecret, signedWebhook } from "@archwayai/host-kit/testing";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createReviewsAppHandler } from "../../src/api/app.ts";
import { createReviewsMcpServer } from "../../src/api/mcp.ts";
import { resolveEntitlements } from "../../src/domain/billing.ts";
import { mintCollectionLinkToken } from "../../src/domain/collection-link.ts";
import { isRecord } from "../../src/domain/policy.ts";
import { parseProfile } from "../../src/domain/reviews-profile.ts";
import { signAdminS2SRequest } from "../../src/domain/s2s-auth.ts";
import { signShopifySessionToken } from "../../src/domain/shopify-session-token.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp, createNodeReviewsServer } from "../../src/runtime/server.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { agent, createWorld, lead, reviewInput } from "../support/world.ts";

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
  it("accepts a signed multilingual Yotpo Q&A batch over 1 MiB through both HTTP routes", async () => {
    const w = await createWorld();
    const deps = composeReviewsApp(w.pool, parseRuntimeConfig(baseEnv), w.clock);
    const http = createNodeReviewsServer({ ...deps, host: "127.0.0.1", port: 0 });
    try {
      const shopKey = "threads.myshopify.com";
      const tenant = await deps.core.createTenant({ host: "shopify", shopKey });
      await deps.billing.recordSubscriptionUpdate(tenant.id, {
        planTier: "enterprise",
        status: "active",
      });
      const { port } = await http.start();
      const batch = {
        host: "shopify",
        shopKey,
        account: "migration",
        productId: "bottle",
        sourceProductId: "sku-bottle",
        questionCount: 50,
        answerCount: 250,
        questions: Array.from({ length: 50 }, (_, i) => ({
          id: String(i + 1),
          authorEmail: "buyer@example.org",
          visibility: "public",
          createdAt: "2025-03-02T01:00:00.000Z",
          body: "可以用它来泡茶吗？",
          answers: Array.from({ length: 5 }, (_reply, j) => ({
            id: String(i * 5 + j + 1),
            visibility: "public",
            authorKind: "merchant",
            createdAt: "2025-03-02T02:00:00.000Z",
            body: "茶".repeat(1560),
          })),
        })),
      };
      const post = async (mode: string, planHash?: string) => {
        const path = "/v1/admin/qa/imports/yotpo/" + mode;
        const body = JSON.stringify({ batch, planHash });
        expect(Buffer.byteLength(body)).toBeGreaterThan(1024 * 1024);
        const response = await fetch(`http://127.0.0.1:${port}${path}`, {
          method: "POST",
          headers: adminHeaders("POST", path, tenant.id, w.clock.now().getTime(), body),
          body,
        });
        expect(response.status).toBe(200);
        return response.json();
      };
      const preview = await post("preview");
      expect(preview).toMatchObject({ wouldCreate: 50, inserted: 0, planHash: expect.any(String) });
      if (!isRecord(preview) || typeof preview.planHash !== "string")
        throw new Error("Missing plan hash");
      expect(await post("apply", preview.planHash)).toMatchObject({
        inserted: 50,
        answersInserted: 250,
      });
    } finally {
      await http.close();
      await w.close();
    }
  });

  it.each(["shopify", "commerce"] as const)(
    "serves published width evidence through read-only MCP on %s",
    async (host) => {
      const w = await createWorld();
      try {
        const deps = composeReviewsApp(w.pool, parseRuntimeConfig(baseEnv), w.clock);
        const { core, mcp, billing } = deps;
        const { id } = await core.createTenant({ host, shopKey: "fit.example.org" });
        const tool = "reviews_fit_evidence";
        const read = (args: Record<string, unknown> = {}) =>
          mcp.callTool({ tenantId: id, actor: agent }, tool, { productId: "boots", ...args });
        expect(mcp.listTools().find((t) => t.name === tool)).toMatchObject({
          readOnly: true,
          personOnly: false,
        });
        await billing.recordSubscriptionUpdate(id, { planTier: "starter", status: "active" });
        await expect(read()).rejects.toMatchObject({
          code: "plan_upgrade_required",
          detail: { capability: "mcpAccess" },
        });
        const plan = resolveEntitlements({ planTier: "enterprise", status: "active" });
        const limited = createReviewsMcpServer({
          ...deps,
          getEntitlements: async () => ({
            ...plan,
            capabilities: { ...plan.capabilities, qaAndAi: false },
          }),
        });
        await expect(
          limited.callTool({ tenantId: id, actor: agent }, tool, { productId: "boots" }),
        ).rejects.toMatchObject({
          code: "plan_upgrade_required",
          detail: { capability: "qaAndAi" },
        });
        await billing.recordSubscriptionUpdate(id, { planTier: "enterprise", status: "active" });
        for (const args of [
          { language: "de" },
          { language: null },
          { minRating: 4 },
          { variantId: "" },
          { productId: "not a key" },
          { audience: "merchant" },
          { tenantId: id },
        ]) {
          await expect(read(args)).rejects.toMatchObject({ code: "invalid_command" });
        }
        const ids: string[] = [];
        for (const [index, body] of [
          "Runs narrow.",
          "The width was perfect.",
          "Runs narrow.",
          "The width was perfect.",
        ].entries()) {
          const { reviewId } = await core.submitReview(
            id,
            reviewInput({
              subject: { kind: "product", productId: "boots", variantId: "v1" },
              author: { displayName: "Do not return this name" },
              content: { rating: index % 2 === 0 ? 1 : 5, body },
              language: "en",
            }),
          );
          if (index < 3)
            await core.decide(
              id,
              reviewId,
              { action: "publish", revision: 1 },
              lead,
              "publish-" + index,
            );
          ids.push(reviewId);
        }
        w.clock.advance(1000);
        const report = await read();
        expect(report).toMatchObject({
          untrustedUserContent: true,
          data: {
            status: "mixed",
            current: {
              sampled: 3,
              matched: 3,
              mentions: { narrow: 2, standard: 1 },
              citations: expect.arrayContaining(
                ids
                  .slice(0, 3)
                  .map((reviewId) => expect.objectContaining({ reviewId, revision: 1 })),
              ),
            },
          },
        });
        expect(JSON.stringify(report)).not.toMatch(
          /recurringVariants|Do not return this name|rating/,
        );
        expect(JSON.stringify(report)).not.toContain(ids[3]!);
        expect(await read({ variantId: "v1" })).toEqual(report);
        const path = "/v1/mcp";
        const body = JSON.stringify({
          jsonrpc: "2.0",
          id: 17,
          method: "tools/call",
          params: { name: tool, arguments: { productId: "boots", variantId: "v1" } },
        });
        const response = await createReviewsAppHandler(deps)(
          new Request(baseEnv.APP_BASE_URL + path, {
            method: "POST",
            headers: adminHeaders("POST", path, id, w.clock.now().getTime(), body),
            body,
          }),
        );
        expect(response.status).toEqual(200);
        expect(await response.json()).toEqual({
          id: 17,
          jsonrpc: "2.0",
          result: {
            content: [{ type: "text", text: JSON.stringify(report) }],
            structuredContent: report,
          },
        });
        expect(await read({ variantId: "v2" })).toMatchObject({
          data: { status: "insufficient", current: { sampled: 0, citations: [] } },
        });
        const spanish = await core.submitReview(
          id,
          reviewInput({
            subject: { kind: "product", productId: "boots", variantId: "v1" },
            content: { rating: 5, body: "La puntera es estrecha." },
            language: "es",
          }),
        );
        await core.decide(
          id,
          spanish.reviewId,
          { action: "publish", revision: 1 },
          lead,
          "publish-es",
        );
        const localized = await read({ language: "es", variantId: "v1" });
        expect(localized).toMatchObject({
          untrustedUserContent: true,
          data: {
            language: "es",
            status: "insufficient",
            current: {
              sampled: 1,
              citations: [
                { reviewId: spanish.reviewId, quote: "La puntera es estrecha.", signal: "narrow" },
              ],
            },
          },
        });
        expect(JSON.stringify(localized)).not.toContain("recurringVariants");
        expect(await read({ language: "en" })).toEqual(report);
        await core.eraseReview(id, ids[0]!);
        const after = await read();
        expect(after).toMatchObject({
          data: { status: "insufficient", fallback: "read_reviews", current: { sampled: 2 } },
        });
        expect(JSON.stringify(after)).not.toContain(ids[0]!);
      } finally {
        await w.close();
      }
    },
  );

  it("routes bare-hostname Shopify session tokens, checkout_token orders/create attribution, expanded imports, Q&A, attributes, AI and GDPR Q&A erasure", async () => {
    const w = await createWorld();
    try {
      const config = parseRuntimeConfig(baseEnv);
      const deps = composeReviewsApp(w.pool, config, w.clock, {
        confirmOrderOwnership: async () => true,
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
      await deps.billing.recordSubscriptionUpdate(tenant.id, {
        planTier: "scale",
        status: "active",
      });

      // Apply pilot profile for Shopify host.
      const baseProfile = parseProfile(
        JSON.parse(
          readFileSync(
            new URL("../../examples/northwind-goods.reviews-profile.json", import.meta.url),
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

      // Seed 3 published verified reviews (5, 4, 2 stars) so AI summary & Checkout CRO both have
      // live data: the profile's rating banner counts only verified buyers (`verifiedOnly`).
      const reviewIds: string[] = [];
      for (const [idx, rating] of [5, 4, 2].entries()) {
        const { reviewId } = await deps.core.submitReview(
          tenant.id,
          reviewInput({
            subject: { kind: "product", productId: "book-1" },
            content: { title: `Title ${idx}`, body: `Detailed review body ${idx}`, rating },
            author: { displayName: `Buyer ${idx}` },
            order: { orderId: `wave4-order-${idx}` },
            verification: {
              status: "verified_buyer",
              method: "signed_link",
              verifiedAt: w.clock.now(),
            },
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
      // No allowlist is configured, so the public endpoint answers any origin.
      expect(renderRes.headers.get("access-control-allow-origin")).toBe("*");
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
          note_attributes: Object.entries(
            JSON.parse(rendered.cartAttributes.checkout_experiments!) as Record<string, string>,
          ).map(([expId, variant]) => ({
            name: `archway_exp_${expId}`,
            value: variant,
          })),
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

      // 5. Public Q&A honeypot + rate limit -> admin queue discovery -> merchant & verified-buyer answers
      //    -> GDPR customers/redact erases BOTH email-only questions (even with no order row) AND buyer answers.
      const honeypotRes = await app(
        new Request(
          `${baseEnv.APP_BASE_URL}/v1/public/${tenant.publicKey}/products/book-1/questions`,
          {
            method: "POST",
            headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.2" },
            body: JSON.stringify({
              body: "Spam link question",
              website: "https://spam.invalid",
            }),
          },
        ),
      );
      expect(honeypotRes.status).toBe(202);

      // Submit a question from a customer with NO order record (email-only Q&A owner).
      const emailOnlyQRes = await app(
        new Request(
          `${baseEnv.APP_BASE_URL}/v1/public/${tenant.publicKey}/products/book-1/questions`,
          {
            method: "POST",
            headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.3" },
            body: JSON.stringify({
              body: "Does this hardcover edition come gift-wrapped automatically?",
              authorDisplayName: "NoOrderUser",
              email: "no-order-qa@example.org",
            }),
          },
        ),
      );
      expect(emailOnlyQRes.status).toBe(201);
      const emailOnlyQuestion = (await emailOnlyQRes.json()) as { id: string };

      const qRes = await app(
        new Request(
          `${baseEnv.APP_BASE_URL}/v1/public/${tenant.publicKey}/products/book-1/questions`,
          {
            method: "POST",
            headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.4" },
            body: JSON.stringify({
              body: "Is this hardcover edition printed on archival paper?",
              authorDisplayName: "Sam",
              email: "other-asker@example.org",
            }),
          },
        ),
      );
      expect(qRes.status).toBe(201);
      const question = (await qRes.json()) as { id: string };

      // Public Q&A rate-limiting returns 429 once the per-shop/IP budget is exceeded.
      let rateLimitedStatus = 0;
      for (let i = 0; i < 12; i++) {
        const res = await app(
          new Request(
            `${baseEnv.APP_BASE_URL}/v1/public/${tenant.publicKey}/products/book-1/questions`,
            {
              method: "POST",
              headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.99" },
              body: JSON.stringify({ body: `Rate limit probe question #${i}` }),
            },
          ),
        );
        if (res.status === 429) {
          rateLimitedStatus = res.status;
          break;
        }
      }
      expect(rateLimitedStatus).toBe(429);

      // Admin pending-question queue discovers pending submissions via HTTP and MCP before moderation.
      const pendingPath = "/v1/admin/qa/questions?state=pending&productId=book-1";
      const pendingHttpRes = await app(
        new Request(`${baseEnv.APP_BASE_URL}${pendingPath}`, {
          method: "GET",
          headers: adminHeaders("GET", pendingPath, tenant.id, w.clock.now().getTime()),
        }),
      );
      expect(pendingHttpRes.status).toBe(200);
      const pendingHttp = (await pendingHttpRes.json()) as Array<{ id: string }>;
      expect(pendingHttp.map((q) => q.id)).toEqual(
        expect.arrayContaining([question.id, emailOnlyQuestion.id]),
      );

      const pendingMcp = (await deps.mcp.callTool(
        { tenantId: tenant.id, actor: lead },
        "reviews_qa_queue",
        { state: "pending", productId: "book-1" },
      )) as { untrustedUserContent: true; data: Array<{ id: string }> };
      expect(pendingMcp.untrustedUserContent).toBe(true);
      expect(pendingMcp.data.map((q) => q.id)).toEqual(
        expect.arrayContaining([question.id, emailOnlyQuestion.id]),
      );

      await deps.mcp.callTool({ tenantId: tenant.id, actor: lead }, "reviews_qa_moderate", {
        questionId: question.id,
        state: "published",
      });
      await deps.mcp.callTool({ tenantId: tenant.id, actor: lead }, "reviews_qa_moderate", {
        questionId: emailOnlyQuestion.id,
        state: "published",
      });
      await deps.mcp.callTool({ tenantId: tenant.id, actor: lead }, "reviews_qa_answer", {
        questionId: question.id,
        body: "Yes, every hardcover book uses thick archival-grade matte paper.",
      });

      // Verified buyer (customer 777 from order 9001) answers SOMEONE ELSE'S published question via signed token.
      w.clock.advance(1000);
      const buyerToken = mintCollectionLinkToken(
        config.keyring,
        {
          tenantId: tenant.id,
          orderId: "9001",
          requestId: "req-buyer-qa",
          boundIdentity: { customerId: "777", emailHmac: null },
        },
        Math.floor(w.clock.now().getTime() / 1000),
      );
      const buyerAnswerRes = await app(
        new Request(
          `${baseEnv.APP_BASE_URL}/v1/collect/${encodeURIComponent(buyerToken)}/questions/${question.id}/answers`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              body: "I bought this last week and the matte pages feel thick and durable.",
            }),
          },
        ),
      );
      expect(buyerAnswerRes.status).toBe(201);
      expect(await buyerAnswerRes.json()).toMatchObject({
        authorKind: "verified_buyer",
        authorDisplayName: "Sam",
      });

      const qaList = (await deps.mcp.callTool(
        { tenantId: tenant.id, actor: lead },
        "reviews_qa_list",
        { productId: "book-1" },
      )) as { data: Array<{ id: string; answers: Array<{ authorKind: string }> }> };
      expect(
        qaList.data.find((q) => q.id === question.id)?.answers.map((a) => a.authorKind),
      ).toEqual(["merchant", "verified_buyer"]);

      // GDPR customers/redact for customer 777 (who answered someone else's question) erases their answer!
      const redactBuyerWh = signedWebhook({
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
      const redactBuyerRes = await app(
        new Request(`${baseEnv.APP_BASE_URL}/v1/webhooks/shopify`, {
          method: "POST",
          headers: redactBuyerWh.headers,
          body: redactBuyerWh.body,
        }),
      );
      expect(redactBuyerRes.status).toBe(200);

      // GDPR customers/redact for a customer with NO stored order erases their email-only Q&A question!
      const redactNoOrderWh = signedWebhook({
        secret: shopifySecret,
        shopDomain,
        topic: "customers/redact",
        webhookId: "wh-wave4-redact-2",
        body: {
          shop_id: 1,
          shop_domain: shopDomain,
          customer: { id: 888, email: "no-order-qa@example.org" },
          orders_to_redact: [],
        },
      });
      const redactNoOrderRes = await app(
        new Request(`${baseEnv.APP_BASE_URL}/v1/webhooks/shopify`, {
          method: "POST",
          headers: redactNoOrderWh.headers,
          body: redactNoOrderWh.body,
        }),
      );
      expect(redactNoOrderRes.status).toBe(200);

      const qaAfterRedact = await deps.qaAndAi.listPublishedQa(tenant.id, "book-1");
      // The no-order customer's question is erased, and customer 777's verified-buyer answer is erased,
      // leaving only the other asker's question + the merchant's answer.
      expect(qaAfterRedact).toHaveLength(1);
      expect(qaAfterRedact[0]!.id).toBe(question.id);
      expect(qaAfterRedact[0]!.answers).toHaveLength(1);
      expect(qaAfterRedact[0]!.answers[0]!.authorKind).toBe("merchant");
    } finally {
      await w.close();
    }
  });
});
