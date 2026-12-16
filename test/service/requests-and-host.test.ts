import {
  Secret,
  commerceHost,
  createFetchRouter,
  createMemoryTokenCustody,
  shopifyHost,
} from "@archwayai/host-kit";
import { signedWebhook } from "@archwayai/host-kit/testing";
import { CaptureMailProvider } from "@archwayai/sender-port";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { REVIEWS_PROFILE_SCHEMA_VERSION } from "../../src/domain/reviews-profile.ts";
import { createCheckoutCroService } from "../../src/service/checkout-cro.ts";
import { createHostWebhookBridge } from "../../src/service/host-bridge.ts";
import { createRequestService } from "../../src/service/requests.ts";
import { createWorld, DAY, lead, type World } from "../support/world.ts";

const SHOPIFY_SECRET = "shpss_test_webhook_secret_32bytes";

describe("Unit R2: dual-host webhooks, durable review requests, reminders, dedup & RFC 8058 unsubscribe", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  async function enableRequests(tenantId: string) {
    const proposal = {
      schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
      requestPolicy: {
        enabled: true,
        delayBasis: "delivered",
        delayDays: 7,
        fallbackDays: 14,
        reminders: 1,
        reminderDelayDays: 7,
        dedupWindowDays: 7,
        consentMode: "subscribed_only",
        excludedProductIds: ["prod-excluded"],
        senderName: "Test Store",
        senderDomain: "mail.test-store.example.com",
        postalAddress: "100 Main St, Austin, TX 78701",
        senderAdapter: "capture",
      },
    };
    const plan = await w.core.planProfile(tenantId, proposal);
    await w.core.applyProfile(tenantId, proposal, plan, lead);
  }

  it("schedules delivered + N days, falls back to fulfilled + M days, enforces 7-day dedup, reminders, no_engagement, and all exit reasons", async () => {
    const { id: tenantId } = await w.tenant("req-shop.myshopify.com");
    await enableRequests(tenantId);

    const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
    const capture = new CaptureMailProvider();
    const requests = createRequestService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      mailProvider: capture,
      senderHmacSecret: "sender-hmac-secret-32bytes-test!",
      appBaseUrl: "https://reviews.example.com",
    });

    // 1. Delivered order -> scheduled at delivered + 7 days, sent via workflow-kit, reminder stops on no_engagement
    await requests.recordOrderCreated(tenantId, {
      orderId: "ord-deliv-1",
      customerId: "cust-1",
      email: "buyer1@example.com",
      displayName: "Buyer One",
      hasMarketingConsent: true,
      isTestOrder: false,
      items: [{ lineItemId: "li-1", productId: "prod-1", title: "Storybook", imageUrl: null }],
    });
    await requests.handleFulfillmentDelivered(tenantId, "ord-deliv-1");
    // Repeat delivered webhook is a no-op!
    await requests.handleFulfillmentDelivered(tenantId, "ord-deliv-1");

    // Verify workflow_runs stored ZERO plaintext PII!
    const wfRows = await w.pool.query<{ input_json: unknown }>(
      "select input_json from workflow_runs where workspace_id = $1",
      [tenantId],
    );
    expect(JSON.stringify(wfRows.rows)).not.toContain("buyer1@example.com");

    // Advance 6 days -> nothing sent yet
    w.clock.advance(6 * DAY);
    await requests.processDueJobs("worker-1");
    expect(capture.sent).toHaveLength(0);

    // Advance 1 more day (day 7) -> first request sent with RFC 8058 headers!
    w.clock.advance(DAY);
    await requests.processDueJobs("worker-1");
    expect(capture.sent).toHaveLength(1);
    expect(capture.sent[0]!.toEmail).toBe("buyer1@example.com");
    expect(capture.sent[0]!.headers["List-Unsubscribe"]).toContain("https://reviews.example.com");
    expect(capture.sent[0]!.headers["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");

    // Second order for SAME email within 7-day dedup window -> not_requested (recent_request)!
    await requests.recordOrderCreated(tenantId, {
      orderId: "ord-dedup-2",
      customerId: "cust-1",
      email: "buyer1@example.com",
      displayName: "Buyer One",
      hasMarketingConsent: true,
      isTestOrder: false,
      items: [{ lineItemId: "li-2", productId: "prod-2", title: "Second Book", imageUrl: null }],
    });
    await requests.handleFulfillmentDelivered(tenantId, "ord-dedup-2");
    w.clock.advance(7 * DAY);
    await requests.processDueJobs("worker-1");

    // Reminder for ord-deliv-1 was due at +7 days too, and buyer1 never opened/clicked -> `no_engagement`!
    const health = await requests.healthCard(tenantId);
    expect(health.byState.sent).toBe(1);
    expect(health.byExitReason.no_engagement).toBe(1);
    expect(health.byExitReason.recent_request).toBe(1);

    // 2. Order with no delivery status -> fulfilled fallback (+14 days)
    await requests.recordOrderCreated(tenantId, {
      orderId: "ord-fallback-3",
      customerId: "cust-3",
      email: "buyer3@example.com",
      displayName: "Buyer Three",
      hasMarketingConsent: true,
      isTestOrder: false,
      items: [{ lineItemId: "li-3", productId: "prod-1", title: "Storybook", imageUrl: null }],
    });
    await requests.handleOrderFulfilled(tenantId, "ord-fallback-3");
    w.clock.advance(14 * DAY);
    await requests.processDueJobs("worker-1");
    expect(capture.sent.some((m) => m.toEmail === "buyer3@example.com")).toBe(true);

    // 3. Test no_consent, test_order, product_excluded, order_cancelled, and one-click unsubscribe
    await requests.recordOrderCreated(tenantId, {
      orderId: "ord-noconsent",
      customerId: "cust-4",
      email: "noconsent@example.com",
      displayName: "No Consent",
      hasMarketingConsent: false,
      isTestOrder: false,
      items: [{ lineItemId: "li-4", productId: "prod-1", title: "Book", imageUrl: null }],
    });
    await requests.handleFulfillmentDelivered(tenantId, "ord-noconsent");

    await requests.recordOrderCreated(tenantId, {
      orderId: "ord-cancelled",
      customerId: "cust-5",
      email: "cancelled@example.com",
      displayName: "Cancelled",
      hasMarketingConsent: true,
      isTestOrder: false,
      items: [{ lineItemId: "li-5", productId: "prod-1", title: "Book", imageUrl: null }],
    });
    await requests.handleFulfillmentDelivered(tenantId, "ord-cancelled");
    await requests.handleOrderCancelled(tenantId, "ord-cancelled");

    await requests.recordOrderCreated(tenantId, {
      orderId: "ord-excluded",
      customerId: "cust-6",
      email: "excluded@example.com",
      displayName: "Excluded",
      hasMarketingConsent: true,
      isTestOrder: false,
      items: [
        { lineItemId: "li-6", productId: "prod-excluded", title: "Gift Card", imageUrl: null },
      ],
    });
    await requests.handleFulfillmentDelivered(tenantId, "ord-excluded");

    await requests.recordOrderCreated(tenantId, {
      orderId: "ord-test",
      customerId: "cust-7",
      email: "tester@example.com",
      displayName: "Test",
      hasMarketingConsent: true,
      isTestOrder: true,
      items: [{ lineItemId: "li-7", productId: "prod-1", title: "Book", imageUrl: null }],
    });
    await requests.handleFulfillmentDelivered(tenantId, "ord-test");

    // Record open engagement on buyer3 so reminder WOULD send, then one-click unsubscribe stops it!
    await requests.recordEngagement(tenantId, "ord-fallback-3", "opened");
    const unsubHeader = capture.sent.find((m) => m.toEmail === "buyer3@example.com")!.headers[
      "List-Unsubscribe"
    ]!;
    const urlMatch = /<([^>]+)>/.exec(unsubHeader);
    expect(urlMatch).not.toBeNull();
    const unsubToken = new URL(urlMatch![1]!).searchParams.get("token");
    expect(unsubToken).toBeTruthy();
    const unsubRes = await requests.handleOneClickUnsubscribe(unsubToken!);
    expect(unsubRes.ok).toBe(true);

    w.clock.advance(8 * DAY);
    await requests.processDueJobs("worker-1");
    expect(capture.sent.filter((m) => m.toEmail === "buyer3@example.com")).toHaveLength(1);

    const finalHealth = await requests.healthCard(tenantId);
    expect(finalHealth.byExitReason.no_consent).toBe(1);
    expect(finalHealth.byExitReason.order_cancelled).toBe(1);
    expect(finalHealth.byExitReason.product_excluded).toBe(1);
    expect(finalHealth.byExitReason.test_order).toBe(1);
    expect(finalHealth.byExitReason.suppressed).toBeGreaterThanOrEqual(1);
  });

  it("routes signed Shopify/Commerce webhooks via @archwayai/host-kit including orders/create CRO attribution and customers/redact erasure", async () => {
    const shop = "host-bridge-shop.myshopify.com";
    const { id: tenantId } = await w.tenant(shop);
    await enableRequests(tenantId);

    const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
    const capture = new CaptureMailProvider();
    const cro = createCheckoutCroService({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
      tenantSecret: () => "cro-secret-bridge",
    });
    const requests = createRequestService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      mailProvider: capture,
      senderHmacSecret: "sender-hmac-secret-32bytes-test!",
      appBaseUrl: "https://reviews.example.com",
    });

    const host = shopifyHost({
      clientId: "client-id-1",
      clientSecret: new Secret(SHOPIFY_SECRET),
      scopes: ["read_orders", "read_customers", "read_fulfillments"],
      appOrigin: "https://reviews.example.com",
      router: createFetchRouter(),
    });

    const bridge = createHostWebhookBridge({
      host,
      pool: w.pool,
      core: w.core,
      requests,
      cro,
      custody: createMemoryTokenCustody(),
      clock: w.clock,
    });

    // 1. Signed Shopify orders/create with checkout_experiments note_attribute
    const orderWebhook = signedWebhook({
      secret: SHOPIFY_SECRET,
      topic: "orders/create",
      shopDomain: shop,
      webhookId: "wh-order-1",
      body: {
        id: 9001,
        test: false,
        total_price: "59.00",
        currency: "USD",
        cart_token: "cart_wh_1",
        email: "alice@example.com",
        buyer_accepts_marketing: true,
        customer: { id: 501, first_name: "Alice" },
        line_items: [{ id: 11, product_id: 777, title: "Hero Book" }],
        note_attributes: [
          {
            name: "checkout_experiments",
            value: JSON.stringify({ exp_checkout_reviews_banner_v1: "rating_plus_trust_grid" }),
          },
        ],
      },
    });
    const orderResp = await bridge.receive({
      rawBody: orderWebhook.body,
      headers: orderWebhook.headers,
    });
    expect(orderResp.status).toBe(200);
    expect(orderResp.outcome).toBe("processed");

    // Verify CRO attribution received the order!
    const report = await cro.experimentLiftReport(tenantId, "exp_checkout_reviews_banner_v1");
    expect(report.variants.find((v) => v.variantKey === "rating_plus_trust_grid")?.orders).toBe(1);
    expect(
      report.variants.find((v) => v.variantKey === "rating_plus_trust_grid")?.revenueCents,
    ).toBe(5900);

    // 2. Seed a review for customer 501, then send signed customers/redact -> erases review & scrubs order email!
    const { reviewId } = await w.core.submitReview(tenantId, {
      subject: { kind: "product", productId: "777" },
      content: { title: "Great", body: "Really loved this book!", rating: 5 },
      author: { customerId: "501", displayName: "Alice", email: "alice@example.com" },
    });
    const redactWebhook = signedWebhook({
      secret: SHOPIFY_SECRET,
      topic: "customers/redact",
      shopDomain: shop,
      webhookId: "wh-redact-1",
      body: {
        shop_id: 1,
        shop_domain: shop,
        customer: { id: 501, email: "alice@example.com" },
        orders_to_redact: [9001],
      },
    });
    const redactResp = await bridge.receive({
      rawBody: redactWebhook.body,
      headers: redactWebhook.headers,
    });
    expect(redactResp.status).toBe(200);
    expect(redactResp.outcome).toBe("processed");

    const revState = await w.pool.query<{ state: string }>(
      "select state from review where id = $1",
      [reviewId],
    );
    expect(revState.rows[0]?.state).toBe("erased");

    // 3. Dual-host proof: Archway Commerce host adapter processes orders/create + fulfillments/update identically!
    const commerceShop = "pilot-commerce-store.myshopify.com";
    const commerceSecret = "cm_per_shop_secret_32bytes_test!";
    const commerceTenant = await w.core.createTenant({ host: "commerce", shopKey: commerceShop });
    await enableRequests(commerceTenant.id);
    const cmHost = commerceHost({
      deployment: "api.commerce.example.com",
      origin: "https://api.commerce.example.com",
      appOrigin: "https://reviews.example.com",
      scopes: ["read_orders", "read_customers"],
      router: createFetchRouter(),
      credentialsFor: (s) =>
        s === commerceShop
          ? { clientId: "cm-client-1", clientSecret: new Secret(commerceSecret) }
          : undefined,
    });
    const cmBridge = createHostWebhookBridge({
      host: cmHost,
      pool: w.pool,
      core: w.core,
      requests,
      cro,
      custody: createMemoryTokenCustody(),
      clock: w.clock,
    });
    const cmOrder = signedWebhook({
      secret: commerceSecret,
      topic: "orders/create",
      shopDomain: commerceShop,
      body: {
        id: "cm_ord_1",
        test: false,
        total_price_cents: 4500,
        currency: "USD",
        cart_token: "cm_cart_1",
        email: "cmbuyer@example.com",
        buyer_accepts_marketing: true,
        customer: { id: "cm_cust_1", first_name: "Casey" },
        line_items: [{ id: "cm_li_1", product_id: "cm_prod_1", title: "Commerce Book" }],
        checkout_experiments: { exp_checkout_reviews_banner_v1: "control" },
      },
    });
    const cmOrderResp = await cmBridge.receive({
      rawBody: cmOrder.body,
      headers: cmOrder.headers,
    });
    expect(cmOrderResp.status).toBe(200);
    const cmDeliv = signedWebhook({
      secret: commerceSecret,
      topic: "fulfillments/update",
      shopDomain: commerceShop,
      body: { order_id: "cm_ord_1", shipment_status: "delivered" },
    });
    const cmDelivResp = await cmBridge.receive({
      rawBody: cmDeliv.body,
      headers: cmDeliv.headers,
    });
    expect(cmDelivResp.status).toBe(200);
    const cmHealth = await requests.healthCard(commerceTenant.id);
    expect(cmHealth.byState.scheduled).toBe(1);
  });
});
