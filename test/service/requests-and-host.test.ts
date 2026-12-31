import { randomUUID } from "node:crypto";
import {
  Secret,
  commerceHost,
  createFetchRouter,
  createMemoryTokenCustody,
  shopifyHost,
  type TokenCustody,
} from "@archwayai/host-kit";
import { signedWebhook } from "@archwayai/host-kit/testing";
import { createCollectionService } from "../../src/service/collection.ts";
import { createPgSendIdempotencyStore } from "../../src/service/sender-stores.ts";
import { CaptureMailProvider, type SendIdempotencyStore } from "@archwayai/sender-port";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as requestStore from "../../src/store/requests.ts";
import { verifyCollectionLinkToken } from "../../src/domain/collection-link.ts";
import { emailHmac } from "../../src/domain/email.ts";
import { derivedKeyring, encryptTenantText } from "../../src/domain/keyring.ts";
import { REVIEWS_PROFILE_SCHEMA_VERSION } from "../../src/domain/reviews-profile.ts";
import { createCheckoutCroService } from "../../src/service/checkout-cro.ts";
import { receiveEmailOptOut } from "../../src/service/email-opt-out.ts";
import { createHostWebhookBridge } from "../../src/service/host-bridge.ts";
import { createRequestService } from "../../src/service/requests.ts";
import { CaptureSmsProvider } from "../../src/service/sms-providers.ts";
import { checkFulfillmentConsent } from "../support/fulfillment-consent.ts";
import { createWorld, DAY, lead, type World } from "../support/world.ts";
import { createHostAdminStub, custodyHolding, heldToken } from "../support/host-probe.ts";
import { createQueryCounter } from "../support/query-counter.ts";
import { webhookLedgers } from "../support/webhook-ledgers.ts";

const SHOPIFY_SECRET = "shpss_test_webhook_secret_32bytes";

/** Capture provider that also keeps each message's HTML body. */
class HtmlCaptureMailProvider extends CaptureMailProvider {
  readonly htmls: string[] = [];
  override async sendRaw(payload: Parameters<CaptureMailProvider["sendRaw"]>[0]) {
    this.htmls.push(payload.html);
    return super.sendRaw(payload);
  }
}

async function seedDelivered(
  requests: ReturnType<typeof createRequestService>,
  tenantId: string,
  orderId: string,
  email: string,
  customerId: string | null = null,
) {
  await requests.recordOrderCreated(tenantId, {
    orderId,
    customerId,
    email,
    displayName: "Buyer",
    hasMarketingConsent: true,
    isTestOrder: false,
    items: [
      {
        lineItemId: `li-${orderId}`,
        productId: `prod-${orderId}`,
        title: "Book",
        imageUrl: null,
      },
    ],
  });
  await requests.handleFulfillmentDelivered(tenantId, orderId);
}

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

  it("schedules delivered + N days, falls back to fulfilled + M days, enforces 7-day dedup, reminders without engagement, and all exit reasons", async () => {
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

    // 1. Delivered order -> scheduled at delivered + 7 days, sent via workflow-kit, reminder sent without engagement
    await requests.recordOrderCreated(tenantId, {
      orderId: "ord-deliv-1",
      customerId: "cust-1",
      email: "buyer1@example.com",
      displayName: "Buyer One",
      hasMarketingConsent: true,
      isTestOrder: false,
      items: [{ lineItemId: "li-1", productId: "prod-1", title: "Stoneware Mug", imageUrl: null }],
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

    // Reminder for ord-deliv-1 was due at +7 days too. buyer1 never opened or clicked (a privacy
    // proxy hides both), and the reminder still goes out.
    const health = await requests.healthCard(tenantId);
    expect(health.byState.sent).toBe(2);
    expect(health.byExitReason.no_engagement).toBeUndefined();
    expect(capture.sent.filter((m) => m.toEmail === "buyer1@example.com")).toHaveLength(2);
    expect(health.byExitReason.recent_request).toBe(1);

    // 2. Order with no delivery status -> fulfilled fallback (+14 days)
    await requests.recordOrderCreated(tenantId, {
      orderId: "ord-fallback-3",
      customerId: "cust-3",
      email: "buyer3@example.com",
      displayName: "Buyer Three",
      hasMarketingConsent: true,
      isTestOrder: false,
      items: [{ lineItemId: "li-3", productId: "prod-1", title: "Stoneware Mug", imageUrl: null }],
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

    const testOrder = {
      orderId: "ord-test",
      customerId: "cust-7",
      email: "tester@example.com",
      displayName: "Test",
      hasMarketingConsent: true,
      isTestOrder: true,
      items: [{ lineItemId: "li-7", productId: "prod-1", title: "Book", imageUrl: null }],
    };
    await requests.recordOrderCreated(tenantId, testOrder);
    // A replay with the test flag omitted is normalized to false by both adapters.
    await requests.recordOrderCreated(tenantId, { ...testOrder, isTestOrder: false });
    await requests.handleFulfillmentDelivered(tenantId, "ord-test");

    // buyer3 opened the first email; a one-click unsubscribe still stops the reminder.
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
    expect(capture.sent.some((mail) => mail.toEmail === testOrder.email)).toBe(false);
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
      ...webhookLedgers(w),
    });

    // Seed the checkout exposure for cart_wh_1 so server-truthful attribution reconciles against it.
    await w.pool.query(
      `insert into checkout_cro_exposure
         (tenant_id, experiment_id, cart_token, variant_key, slot, currency_code, subtotal_cents, exposed_at)
       values ($1, 'exp_checkout_reviews_banner_v1', 'cart_wh_1', 'rating_plus_trust_grid', 'before_express_checkout', 'USD', 5900, $2)`,
      [tenantId, w.clock.now()],
    );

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

    const daily = async (id: string) =>
      (
        await w.pool.query(
          "select sessions, orders, revenue_cents from checkout_cro_daily_rollup where tenant_id=$1 and experiment_id='exp_checkout_reviews_banner_v1'",
          [id],
        )
      ).rows;
    await cro.refreshDailyRollups(tenantId);
    expect(await daily(tenantId)).toEqual([{ sessions: 1, orders: 1, revenue_cents: "5900" }]);
    w.clock.advance(25 * DAY);

    await requests.handleOrderCancelled(tenantId, "9001");
    expect(await daily(tenantId)).toEqual([{ sessions: 1, orders: 0, revenue_cents: null }]);
    await cro.refreshDailyRollups(tenantId, { fullBackfill: true });
    expect(await daily(tenantId)).toEqual([{ sessions: 1, orders: 0, revenue_cents: null }]);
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
    expect(await daily(tenantId)).toEqual([]);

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
      ...webhookLedgers(w),
    });
    await w.pool.query(
      `insert into checkout_cro_exposure
         (tenant_id, experiment_id, cart_token, variant_key, slot, currency_code, subtotal_cents, exposed_at)
       values ($1, 'exp_checkout_reviews_banner_v1', 'cm_cart_1', 'control', 'before_express_checkout', 'USD', 4500, $2)`,
      [commerceTenant.id, w.clock.now()],
    );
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
    const cmId = commerceTenant.id;
    await cro.refreshDailyRollups(cmId);
    expect(await daily(cmId)).toEqual([{ sessions: 1, orders: 1, revenue_cents: "4500" }]);
    await requests.handleOrderCancelled(cmId, "cm_ord_1");
    await requests.handleOrderCancelled(cmId, "cm_ord_1");
    expect(
      await cro.recordOrderAttribution(cmId, {
        cartToken: "cm_cart_1",
        currencyCode: "USD",
        totalCents: 4500,
        orderId: "cm_ord_1",
        checkoutExperiments: { exp_checkout_reviews_banner_v1: "control" },
      }),
    ).toEqual({ recorded: 0 });
    expect(await daily(cmId)).toEqual([{ sessions: 1, orders: 0, revenue_cents: null }]);
    expect(
      (await cro.experimentLiftReport(cmId, "exp_checkout_reviews_banner_v1")).variants[0],
    ).toMatchObject({ sessions: 1, orders: 0, completionRate: 0 });
  });
});

describe("Hardening H2: redact recovery, uninstall, durable re-enqueue, single-connection pools, buyer lock, reminders, consent", () => {
  // Every test gets its own database: workers claim due runs across all tenants and the clock is shared.
  let w: World;
  beforeEach(async () => {
    w = await createWorld();
  });
  afterEach(() => w.close());

  async function enableRequests(tenantId: string, consentMode = "subscribed_only", sms = false) {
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
        consentMode,
        senderName: "Test Store",
        senderDomain: "mail.test-store.example.com",
        postalAddress: "100 Main St, Austin, TX 78701",
        senderAdapter: "capture",
        ...(sms ? { sms: { enabled: true } } : {}),
      },
    };
    const plan = await w.core.planProfile(tenantId, proposal);
    await w.core.applyProfile(tenantId, proposal, plan, lead);
  }

  const hardeningKeyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");

  function hardeningRequests(
    capture: CaptureMailProvider,
    pool: pg.Pool = w.pool,
    idempotencyStore?: SendIdempotencyStore,
    smsProvider?: CaptureSmsProvider,
  ) {
    return createRequestService({
      pool,
      clock: w.clock,
      keyring: hardeningKeyring,
      ...(idempotencyStore ? { idempotencyStore } : {}),
      ...(smsProvider ? { smsProvider } : {}),
      core: w.core,
      mailProvider: capture,
      senderHmacSecret: "sender-hmac-secret-32bytes-test!",
      appBaseUrl: "https://reviews.example.com",
    });
  }

  function bridgeFor(
    shop: string,
    requests: ReturnType<typeof createRequestService>,
    overrides: Pick<
      Parameters<typeof createHostWebhookBridge>[0],
      "fetchImpl" | "resolveShopSession"
    > & {
      commerceSecret?: string;
      custody?: TokenCustody;
      router?: ReturnType<typeof createFetchRouter>;
    } = {},
  ) {
    const {
      commerceSecret,
      custody = createMemoryTokenCustody(),
      router = createFetchRouter(),
      ...admin
    } = overrides;
    const shopify = shopifyHost({
      clientId: "client-id-1",
      clientSecret: new Secret(SHOPIFY_SECRET),
      scopes: ["read_orders", "read_customers", "read_fulfillments"],
      appOrigin: "https://reviews.example.com",
      router,
    });
    const host = commerceSecret
      ? commerceHost({
          deployment: "api.commerce.example.com",
          origin: "https://api.commerce.example.com",
          appOrigin: "https://reviews.example.com",
          scopes: ["read_orders", "read_customers"],
          router: createFetchRouter(),
          credentialsFor: (domain) =>
            domain === shop
              ? { clientId: "cm-client-1", clientSecret: new Secret(commerceSecret) }
              : undefined,
        })
      : shopify;
    const cro = createCheckoutCroService({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
      tenantSecret: () => "cro-secret-hardening",
    });
    return createHostWebhookBridge({
      ...admin,
      host,
      pool: w.pool,
      core: w.core,
      requests,
      cro,
      custody,
      clock: w.clock,
      ...webhookLedgers(w),
    });
  }

  function orderDelivery(
    host: "shopify" | "commerce",
    shop: string,
    requests: ReturnType<typeof createRequestService>,
  ) {
    const secret = host === "shopify" ? SHOPIFY_SECRET : "cm_per_shop_secret_32bytes_test!";
    const bridge = bridgeFor(shop, requests, host === "shopify" ? {} : { commerceSecret: secret });
    return async function deliver(topic: string, body: Record<string, unknown>) {
      const event = signedWebhook({
        secret,
        topic,
        shopDomain: shop,
        webhookId: randomUUID(),
        triggeredAt: w.clock.now(),
        body,
      });
      expect((await bridge.receive({ rawBody: event.body, headers: event.headers })).status).toBe(
        200,
      );
    };
  }

  it.each(["shopify", "commerce"] as const)(
    "starts the %s fallback only for the locked revision of a full snapshot",
    async (host) => {
      const shop = host + "-interleaved.myshopify.com";
      const { id } = await w.core.createTenant({ host, shopKey: shop });
      await enableRequests(id);
      const capture = new CaptureMailProvider();
      const requests = hardeningRequests(capture);
      const deliver = orderDelivery(host, shop, requests);
      const mug = { id: 11, product_id: 100 };
      const original = {
        id: 601,
        email: "buyer-601@example.com",
        buyer_accepts_marketing: true,
        line_items: [mug],
      };
      const revised = { ...original, line_items: [mug, { id: 12, product_id: 200 }] };
      await deliver("orders/create", original);
      const interleaved = orderDelivery(host, shop, {
        ...requests,
        async handleOrderFulfilled(...args) {
          await deliver("orders/fulfilled", { ...revised, fulfillment_status: "partial" });
          await requests.handleOrderFulfilled(...args);
        },
      });
      await interleaved("orders/fulfilled", { ...original, fulfillment_status: "fulfilled" });
      const locked = await w.pool.query(
        `select fulfilled_at, jsonb_array_length(items) as lines from review_request_order
         where tenant_id=$1 and order_id='601'`,
        [id],
      );
      expect(locked.rows).toEqual([{ fulfilled_at: null, lines: 2 }]);
      w.clock.advance(15 * DAY);
      await requests.processDueJobs("held");
      expect(capture.sent).toHaveLength(0);
      await deliver("orders/fulfilled", { ...revised, fulfillment_status: "fulfilled" });
      w.clock.advance(14 * DAY);
      await requests.processDueJobs("complete");
      expect(capture.sent.map((m) => m.toEmail)).toEqual(["buyer-601@example.com"]);
    },
  );

  it.each(["shopify", "commerce"] as const)(
    "keeps a duplicate full %s legacy fulfillment idempotent without using it as delivery proof",
    async (host) => {
      const shop = host + "-legacy.myshopify.com";
      const { id } = await w.core.createTenant({ host, shopKey: shop });
      await enableRequests(id);
      const capture = new CaptureMailProvider();
      const requests = hardeningRequests(capture);
      const deliver = orderDelivery(host, shop, requests);
      const order = {
        id: 602,
        email: "buyer-602@example.com",
        buyer_accepts_marketing: true,
        line_items: [{ product_id: 100, title: "Mug" }],
      };
      const variants = {
        ...order,
        id: 603,
        email: "buyer-603@example.com",
        line_items: [200, 201].map((variant_id) => ({ product_id: 100, variant_id })),
      };
      for (const snapshot of [order, variants]) {
        await deliver("orders/create", snapshot);
        await deliver("fulfillments/update", {
          order_id: snapshot.id,
          shipment_status: "delivered",
        });
        for (let i = 0; i < 2; i++)
          await deliver("orders/fulfilled", { ...snapshot, fulfillment_status: "fulfilled" });
      }
      w.clock.advance(7 * DAY);
      await requests.processDueJobs("early");
      expect(capture.sent).toHaveLength(0);
      w.clock.advance(7 * DAY);
      await requests.processDueJobs("fallback");
      expect(capture.sent.map((m) => m.toEmail).toSorted()).toEqual([
        "buyer-602@example.com",
        "buyer-603@example.com",
      ]);
    },
  );

  it.each(["shopify", "commerce"] as const)(
    "waits for a complete %s shipment or order fulfillment across partial delivery retries",
    async (host) => {
      const shop = host + "-shipping.myshopify.com";
      const { id: tenantId } = await w.core.createTenant({ host, shopKey: shop });
      await enableRequests(tenantId);
      const capture = new CaptureMailProvider();
      const requests = hardeningRequests(capture);
      const deliver = orderDelivery(host, shop, requests);
      const book = { id: 11, product_id: 100, quantity: 2 };
      const mug = { id: 12, product_id: 200, quantity: 1 };
      for (const id of [201, 202, 203]) {
        await deliver("orders/create", {
          id,
          email: `buyer-${id}@example.com`,
          buyer_accepts_marketing: true,
          line_items: id === 203 ? [book] : [book, mug],
        });
      }
      const shipment = (order_id: number, line_items: unknown[]) =>
        deliver("fulfillments/update", { order_id, shipment_status: "delivered", line_items });

      for (let retry = 0; retry < 2; retry++) {
        await shipment(201, [book]);
        await shipment(201, [mug]);
        await deliver("fulfillment_events/create", { order_id: 201, status: "delivered" });
        await deliver("orders/fulfilled", {
          id: 202,
          fulfillment_status: "partial",
          fulfillments: [{ line_items: [mug] }],
        });
        await deliver("orders/fulfilled", { id: 202, fulfillments: [{ line_items: [mug] }] });
        await shipment(203, [{ ...book, quantity: 1 }]);
        await deliver("fulfillments/update", {
          order_id: 203,
          shipment_status: "delivered",
          fulfillment_status: "partial",
          line_items: [book],
        });
        await shipment(203, [book, book]);
        await shipment(203, []);
        await shipment(203, [{ ...book, quantity: -1 }]);
        await deliver("fulfillments/update", { order_id: 203, shipment_status: "delivered" });
      }
      const triggers = await w.pool.query(
        `select order_id, delivered_at, fulfilled_at from review_request_order
         where tenant_id=$1 order by order_id`,
        [tenantId],
      );
      expect(triggers.rows).toEqual(
        ["201", "202", "203"].map((order_id) => ({
          order_id,
          delivered_at: null,
          fulfilled_at: null,
        })),
      );
      w.clock.advance(15 * DAY);
      await requests.processDueJobs("partial");
      expect(capture.sent).toHaveLength(0);

      for (let retry = 0; retry < 2; retry++) {
        await deliver("orders/fulfilled", { id: 201, fulfillment_status: "fulfilled" });
        await shipment(202, [mug, book]);
        await shipment(203, [book]);
      }
      w.clock.advance(7 * DAY);
      await requests.processDueJobs("complete");
      expect(capture.sent.map((m) => m.toEmail).toSorted()).toEqual([
        "buyer-202@example.com",
        "buyer-203@example.com",
      ]);
      w.clock.advance(7 * DAY);
      await requests.processDueJobs("fallback");
      expect(capture.sent.map((m) => m.toEmail).toSorted()).toEqual([
        "buyer-201@example.com",
        "buyer-202@example.com",
        "buyer-202@example.com",
        "buyer-203@example.com",
        "buyer-203@example.com",
      ]);
    },
  );

  it.each(["shopify", "commerce"] as const)(
    "holds uncertain %s deliveries until explicit full fulfillment",
    async (host) => {
      const shop = host + "-uncertain.myshopify.com";
      const { id: tenantId } = await w.core.createTenant({ host, shopKey: shop });
      await enableRequests(tenantId);
      const capture = new CaptureMailProvider();
      const requests = hardeningRequests(capture);
      const deliver = orderDelivery(host, shop, requests);
      const mug = { id: 11, product_id: 100, quantity: 1 };
      const snapshot = (id: number, line_items: unknown[]) =>
        deliver("orders/create", {
          id,
          email: `buyer-${id}@example.com`,
          buyer_accepts_marketing: true,
          line_items,
        });
      const shipment = (order_id: number, fields: Record<string, unknown> = {}) =>
        deliver("fulfillments/update", { order_id, shipment_status: "delivered", ...fields });

      await requests.recordOrderCreated(tenantId, {
        orderId: "401",
        email: "buyer-401@example.com",
        hasMarketingConsent: true,
        isTestOrder: false,
        items: [{ lineItemId: "11", productId: "100", title: "Legacy mug", imageUrl: null }],
      });
      await shipment(401);
      await shipment(401, { line_items: [mug] });
      await snapshot(402, [mug, { id: 12, product_id: null, quantity: 2 }]);
      await shipment(402, { line_items: [mug] });
      await shipment(402);
      await snapshot(403, [{ product_id: 100, quantity: 1 }]);
      await shipment(403, { line_items: [{ id: 100, quantity: 1 }] });
      await shipment(403);
      await snapshot(404, [mug]);
      await snapshot(404, [{ id: 12, product_id: null }]);
      await shipment(404, { line_items: [mug] });
      await snapshot(405, [mug]);
      await shipment(405, { status: "cancelled" });
      await snapshot(406, [mug]);
      await shipment(406, { financial_status: "voided" });
      await snapshot(407, [mug]);
      await snapshot(407, []);
      await shipment(407);
      const ids = [401, 402, 403, 404, 405, 406, 407];
      const held = await w.pool.query(
        `select order_id from review_request_order where tenant_id=$1 and delivered_at is null
           and fulfilled_at is null and jsonb_array_length(items) = 1 order by order_id`,
        [tenantId],
      );
      expect(held.rows.map((row) => row.order_id)).toEqual(ids.map(String));
      w.clock.advance(15 * DAY);
      await requests.processDueJobs("held");
      expect(capture.sent).toHaveLength(0);
      for (const id of ids)
        await deliver("orders/fulfilled", { id, fulfillment_status: "fulfilled" });
      w.clock.advance(14 * DAY);
      await requests.processDueJobs("fallback");
      expect(capture.sent.map((m) => m.toEmail).toSorted()).toEqual(
        ids.map((id) => `buyer-${id}@example.com`),
      );
    },
  );

  it.each(["shopify", "commerce"] as const)(
    "keeps changed lines and consent withdrawal in a partial %s fulfillment snapshot",
    async (host) => {
      const shop = host + "-partial-snapshot.myshopify.com";
      const { id: tenantId } = await w.core.createTenant({ host, shopKey: shop });
      await enableRequests(tenantId);
      const capture = new CaptureMailProvider();
      const requests = hardeningRequests(capture);
      const deliver = orderDelivery(host, shop, requests);
      const mug = { id: 11, product_id: 100 };
      const book = { id: 12, product_id: 200 };
      const original = {
        id: 501,
        email: "buyer-501@example.com",
        buyer_accepts_marketing: true,
        line_items: [mug],
      };
      await deliver("orders/create", original);
      const changed = { ...original, line_items: [mug, book], fulfillment_status: "partial" };
      await deliver("orders/fulfilled", { ...changed, buyer_accepts_marketing: false });
      await deliver("fulfillments/update", {
        order_id: 501,
        shipment_status: "delivered",
        line_items: [mug],
      });
      const state = await w.pool.query(
        `select has_marketing_consent, jsonb_array_length(items) as lines, delivered_at, fulfilled_at
          from review_request_order where tenant_id=$1 and order_id='501'`,
        [tenantId],
      );
      expect(state.rows).toEqual([
        { has_marketing_consent: false, lines: 2, delivered_at: null, fulfilled_at: null },
      ]);
      await deliver("orders/fulfilled", { ...changed, fulfillment_status: "fulfilled" });

      await deliver("orders/create", { ...original, id: 502, email: "buyer-502@example.com" });
      await deliver("orders/fulfilled", {
        id: 502,
        buyer_accepts_marketing: false,
        fulfillment_status: "partial",
      });
      await deliver("orders/create", { ...original, id: 503, email: "buyer-503@example.com" });
      await deliver("orders/fulfilled", {
        id: 503,
        order_number: 503,
        fulfillment_status: "partial",
      });
      for (const order_id of [502, 503]) {
        await deliver("fulfillments/update", { order_id, shipment_status: "delivered" });
      }
      w.clock.advance(14 * DAY);
      await requests.processDueJobs("withdrawn");
      expect(capture.sent.map((mail) => mail.toEmail)).toEqual(["buyer-503@example.com"]);
      expect((await requests.healthCard(tenantId)).byExitReason.no_consent).toBe(2);
    },
  );

  it.each(["shopify", "commerce"] as const)(
    "applies fulfillment consent independently for email and SMS on %s",
    async (host) => {
      const shop = host + "-fulfillment-consent.myshopify.com";
      const { id } = await w.core.createTenant({ host, shopKey: shop });
      const mail = new CaptureMailProvider();
      const sms = new CaptureSmsProvider();
      const requests = hardeningRequests(mail, w.pool, undefined, sms);
      await checkFulfillmentConsent(
        w,
        id,
        requests,
        mail,
        sms,
        orderDelivery(host, shop, requests),
      );
    },
  );

  it.each(["shopify", "commerce"] as const)(
    "keeps %s requests and reminders independent of refund snapshots and ratings",
    async (host) => {
      const shop = host + "-financial.myshopify.com";
      const { id: tenantId } = await w.core.createTenant({ host, shopKey: shop });
      await enableRequests(tenantId);
      const capture = new CaptureMailProvider();
      const requests = hardeningRequests(capture);
      const deliver = orderDelivery(host, shop, requests);
      const snapshot = (id: number, financial_status: string, rating: number) =>
        deliver("orders/create", {
          id,
          financial_status,
          rating,
          email: `buyer-${id}@example.com`,
          buyer_accepts_marketing: id !== 304,
          line_items: [{ id: 11, product_id: 100 }],
        });

      for (const [id, status] of [
        [301, "paid"],
        [302, "partially_refunded"],
        [303, "refunded"],
        [304, "refunded"],
      ] as const) {
        await snapshot(id, "paid", 5);
        await deliver("fulfillments/update", { order_id: id, shipment_status: "delivered" });
        await snapshot(id, status, 1);
      }
      for (const step of ["first", "reminder"]) {
        w.clock.advance(7 * DAY);
        await requests.processDueJobs(step);
        expect(capture.sent).toHaveLength(step === "first" ? 3 : 6);
        expect(
          capture.sent
            .slice(-3)
            .map((m) => m.toEmail)
            .toSorted(),
        ).toEqual(["buyer-301@example.com", "buyer-302@example.com", "buyer-303@example.com"]);
        await snapshot(303, "refunded", 5);
        await deliver("fulfillments/update", { order_id: 303, shipment_status: "delivered" });
      }
      w.clock.advance(7 * DAY);
      await requests.processDueJobs("replay");
      expect(capture.sent).toHaveLength(6);
      const { rows } = await w.pool.query(
        `select order_id, step, state, exit_reason from request where tenant_id=$1 order by order_id, step`,
        [tenantId],
      );
      expect(rows).toEqual([
        ...["301", "302", "303"].flatMap((order_id) =>
          ["first", "reminder"].map((step) => ({
            order_id,
            step,
            state: "sent",
            exit_reason: null,
          })),
        ),
        { order_id: "304", step: "first", state: "not_requested", exit_reason: "no_consent" },
      ]);
    },
  );

  it.each(["shopify", "commerce"] as const)(
    "honors cancellation in a %s order snapshot across late active snapshots and delivery retries",
    async (host) => {
      const shop = host + "-order-replay.myshopify.com";
      const { id: tenantId } = await w.core.createTenant({ host, shopKey: shop });
      await enableRequests(tenantId, "subscribed_only", true);
      const capture = new CaptureMailProvider();
      const requests = hardeningRequests(capture);
      const deliver = orderDelivery(host, shop, requests);
      const snapshot = (id: number, fields: Record<string, unknown> = {}) =>
        deliver("orders/create", {
          id,
          customer: { id, phone: "+12025550143", sms_marketing_consent: { state: "subscribed" } },
          email: `buyer-${id}@example.com`,
          buyer_accepts_marketing: true,
          line_items: [{ id: 12, product_id: 48, title: "Book" }],
          ...fields,
        });
      const trigger = (id: number) =>
        deliver("fulfillments/update", { order_id: id, shipment_status: "delivered" });

      const phoneStored = async () =>
        (
          await w.pool.query(
            "select recipient_phone_enc is not null as present from review_request_order where tenant_id=$1 and order_id='101'",
            [tenantId],
          )
        ).rows[0]?.present;
      await snapshot(101);
      expect(await phoneStored()).toBe(true);
      await trigger(101);
      expect(await phoneStored()).toBe(true);
      expect((await requests.healthCard(tenantId)).byState.scheduled).toBe(1);
      await snapshot(101, { cancelled_at: w.clock.now().toISOString() });
      expect(await phoneStored()).toBe(false);
      await snapshot(102, { financial_status: "voided" });
      await snapshot(103, { cancel_reason: "customer" });
      await snapshot(106);
      await deliver("orders/fulfilled", {
        id: 106,
        fulfillment_status: "fulfilled",
        financial_status: "voided",
      });
      await snapshot(109);
      await deliver("orders/fulfilled", {
        id: 109,
        fulfillment_status: "partial",
        fulfillments: [{ line_items: [{ id: 12 }] }],
        financial_status: "voided",
      });
      for (const id of [101, 102, 103, 104, 106, 109]) {
        await snapshot(id);
        await trigger(id);
        await trigger(id);
      }
      expect(await phoneStored()).toBe(false);
      const other = await w.core.createTenant({ host, shopKey: host + "-other.myshopify.com" });
      await enableRequests(other.id);
      await seedDelivered(requests, other.id, "107", "other@example.com");
      const cancelledFirst = {
        id: 107,
        line_items: [{ id: 5, product_id: 6 }],
        cancel_reason: "customer",
        email: "excluded@example.com",
      };
      await deliver("orders/cancelled", cancelledFirst);
      await deliver("orders/cancelled", cancelledFirst);
      await deliver("orders/cancelled", { id: 108, cancelled_at: w.clock.now().toISOString() });
      // Direct Shopify must still require a recorded order, even for a full cancellation.
      const marker = await w.pool.query(
        `select cancelled_at is not null as cancelled,recipient_email_enc is null as private
        from review_request_order where tenant_id=$1 and order_id='107'`,
        [tenantId],
      );
      expect(marker.rows).toEqual(host === "commerce" ? [{ cancelled: true, private: true }] : []);
      if (host === "commerce") {
        await snapshot(107);
        await trigger(107);
        await snapshot(108);
        await trigger(108);
      }
      const health = await requests.healthCard(tenantId);
      const { rows } = await w.pool.query(
        `select order_id from review_request_order where tenant_id=$1 and cancelled_at is not null
           and recipient_phone_enc is null order by order_id`,
        [tenantId],
      );
      expect(rows.map((row) => row.order_id)).toEqual([
        "101",
        "102",
        "103",
        "106",
        ...(host === "commerce" ? ["107", "108"] : []),
        "109",
      ]);
      if (process.env.REVIEWS_JOURNEY_BENCH === "1") {
        await snapshot(105);
        await requests.handleOrderCancelled(tenantId, "105");
        const counter = createQueryCounter(w.pool);
        const measured = hardeningRequests(capture, counter.pool);
        const samples = [];
        const cpu = process.cpuUsage();
        for (let i = 0; i < 101; i++) {
          const start = performance.now();
          await measured.handleOrderCancelled(tenantId, "105");
          await measured.handleFulfillmentDelivered(tenantId, "105");
          samples.push(performance.now() - start);
        }
        const used = process.cpuUsage(cpu);
        const times = samples.toSorted((a, b) => a - b);
        console.info(
          JSON.stringify({
            phase: "cancel-delivery-replay",
            host,
            pairs: times.length,
            statements: counter.sqlCount(),
            includingTransactions: counter.statements.length,
            cpuUs: used.user + used.system,
            peakRssKb: process.resourceUsage().maxRSS,
            p50Ms: times[50],
            p95Ms: times[95],
            p99Ms: times[99],
            samples,
          }),
        );
        expect((await requests.healthCard(tenantId)).byState.scheduled).toBe(
          health.byState.scheduled,
        );
      }
      w.clock.advance(15 * DAY);
      await requests.processDueJobs("replay");
      expect(capture.sent.map((mail) => mail.toEmail).toSorted()).toEqual([
        "buyer-104@example.com",
        "other@example.com",
      ]);
      expect(health.byState.scheduled).toBe(1);
      expect(health.byExitReason.order_cancelled).toBe(1);
    },
  );

  it("[5.8] customers/redact recovers order emails before scrubbing: erases email-only reviews, tombstones, and revokes links", async () => {
    const shop = "redact-recover.myshopify.com";
    const { id: tenantId } = await w.tenant(shop);
    await enableRequests(tenantId);
    const requests = hardeningRequests(new CaptureMailProvider());
    const bridge = bridgeFor(shop, requests);

    await seedDelivered(requests, tenantId, "ord-redact-1", "Robin@Example.com", "601");
    // An on-site review left with ONLY the order email (no customer id) must also be erased.
    const { reviewId: emailOnly } = await w.core.submitReview(tenantId, {
      subject: { kind: "product", productId: "prod-onsite" },
      content: { title: "Nice", body: "Lovely little book for bedtime.", rating: 4 },
      author: { displayName: "Robin", email: "robin@example.com" },
    });

    const redact = signedWebhook({
      secret: SHOPIFY_SECRET,
      topic: "customers/redact",
      shopDomain: shop,
      webhookId: "wh-redact-recover",
      body: {
        shop_id: 1,
        shop_domain: shop,
        customer: { id: 601, email: "robin@example.com" },
        orders_to_redact: ["ord-redact-1"],
      },
    });
    const res = await bridge.receive({ rawBody: redact.body, headers: redact.headers });
    expect(res.status).toBe(200);

    const review = await w.pool.query<{ state: string }>("select state from review where id = $1", [
      emailOnly,
    ]);
    expect(review.rows[0]?.state).toBe("erased");

    const order = await w.pool.query<{ revoked: boolean; enc: string | null }>(
      `select revoked_at is not null as revoked, recipient_email_enc as enc
       from review_request_order where tenant_id = $1 and order_id = $2`,
      [tenantId, "ord-redact-1"],
    );
    expect(order.rows[0]).toEqual({ revoked: true, enc: null });

    const tomb = await w.pool.query<{ reason: string }>(
      "select reason from mail_suppression_v2 where tenant_id = $1",
      [tenantId],
    );
    expect(tomb.rows.map((r) => r.reason)).toContain("erased_tombstone");

    const open = await w.pool.query<{ state: string; exit_reason: string | null }>(
      "select state, exit_reason from request where tenant_id = $1 and order_id = $2",
      [tenantId, "ord-redact-1"],
    );
    expect(open.rows).toEqual([{ state: "not_requested", exit_reason: "suppressed" }]);
  });

  it("[5.9] app/uninstalled persists tenant.uninstalled_at, cancels queued requests, and never dispatches after", async () => {
    const shop = "uninstall-persist.myshopify.com";
    const { id: tenantId } = await w.tenant(shop);
    await enableRequests(tenantId);
    const capture = new CaptureMailProvider();
    const requests = hardeningRequests(capture);
    const hostAdmin = createHostAdminStub();
    const bridge = bridgeFor(shop, requests, {
      custody: custodyHolding(heldToken(shop, w.clock.now())),
      router: hostAdmin.router,
    });
    await seedDelivered(requests, tenantId, "ord-uninst-1", "uninst@example.com");
    const lateOrder = {
      orderId: "ord-uninst-2",
      customerId: null,
      email: "uninst2@example.com",
      displayName: "Buyer",
      hasMarketingConsent: true,
      isTestOrder: false,
      items: [
        { lineItemId: "li-uninst-2", productId: "prod-uninst-2", title: "Book", imageUrl: null },
      ],
    };
    await requests.recordOrderCreated(tenantId, lateOrder);

    const uninstall = signedWebhook({
      secret: SHOPIFY_SECRET,
      topic: "app/uninstalled",
      shopDomain: shop,
      webhookId: "wh-uninstall-1",
      body: { id: 42, domain: shop, myshopify_domain: shop },
    });
    const deliver = () => bridge.receive({ rawBody: uninstall.body, headers: uninstall.headers });
    const uninstalled = async () =>
      (
        await w.pool.query<{ uninstalled: boolean }>(
          "select uninstalled_at is not null as uninstalled from tenant where id = $1",
          [tenantId],
        )
      ).rows[0]?.uninstalled;

    hostAdmin.answer(503);
    expect(await deliver()).toMatchObject({
      status: 503,
      outcome: "handler_failed",
      detail: "host_status_unknown",
    });
    expect(await uninstalled()).toBe(false);
    hostAdmin.answer(200);
    expect(await deliver()).toMatchObject({ status: 200 });
    expect(await uninstalled()).toBe(false);

    const replay = signedWebhook({
      secret: SHOPIFY_SECRET,
      topic: "app/uninstalled",
      shopDomain: shop,
      webhookId: "wh-uninstall-2",
      body: { id: 42, domain: shop, myshopify_domain: shop },
    });
    hostAdmin.answer(401);
    const res = await bridge.receive({ rawBody: replay.body, headers: replay.headers });
    expect(res.status).toBe(200);
    expect(await uninstalled()).toBe(true);
    const req = await w.pool.query<{ state: string; exit_reason: string }>(
      "select state, exit_reason from request where tenant_id = $1",
      [tenantId],
    );
    expect(req.rows).toEqual([{ state: "not_requested", exit_reason: "paused" }]);

    await expect(
      requests.recordOrderCreated(tenantId, { ...lateOrder, orderId: "ord-uninst-3" }),
    ).rejects.toMatchObject({ code: "illegal_transition", detail: { reason: "tenant_inactive" } });

    // A fulfillment after the uninstall schedules no request, so nothing is ever dispatched.
    await requests.handleFulfillmentDelivered(tenantId, "ord-uninst-2");
    w.clock.advance(8 * DAY);
    await requests.processDueJobs("worker-uninstall");
    expect(capture.sent).toHaveLength(0);
    const late = await w.pool.query<{ exit_reason: string }>(
      "select exit_reason from request where tenant_id = $1 and order_id = 'ord-uninst-2'",
      [tenantId],
    );
    expect(late.rows).toEqual([]);
  });

  it("[5.10] a delivered-webhook retry re-enqueues a scheduled request whose workflow enqueue was lost", async () => {
    const { id: tenantId } = await w.tenant("reenqueue.myshopify.com");
    await enableRequests(tenantId);
    const capture = new CaptureMailProvider();
    const requests = hardeningRequests(capture);
    await seedDelivered(requests, tenantId, "ord-reenq-1", "reenq@example.com");

    // Simulate a crash between the request-row commit and `runner.start`.
    await w.pool.query("delete from workflow_runs where workspace_id = $1", [tenantId]);
    await requests.handleFulfillmentDelivered(tenantId, "ord-reenq-1");

    const runs = await w.pool.query<{ wake_at: Date }>(
      "select wake_at from workflow_runs where workspace_id = $1",
      [tenantId],
    );
    const scheduled = await w.pool.query<{ scheduled_at: Date }>(
      "select scheduled_at from request where tenant_id = $1 and step = 'first'",
      [tenantId],
    );
    expect(runs.rows).toHaveLength(1);
    expect(runs.rows[0]!.wake_at.getTime()).toBe(scheduled.rows[0]!.scheduled_at.getTime());

    // A second retry stays idempotent (one run), and the healed run actually sends.
    await requests.handleFulfillmentDelivered(tenantId, "ord-reenq-1");
    expect(
      (await w.pool.query("select 1 from workflow_runs where workspace_id = $1", [tenantId]))
        .rowCount,
    ).toBe(1);
    w.clock.advance(7 * DAY);
    await requests.processDueJobs("worker-reenqueue");
    expect(capture.sent.map((m) => m.toEmail)).toEqual(["reenq@example.com"]);
  });

  it("[5.11] evaluates suppressions on the active transaction client so a max:1 pool never deadlocks", async () => {
    const { id: tenantId } = await w.tenant("single-conn.myshopify.com");
    await enableRequests(tenantId);
    const single = new pg.Pool({
      connectionString: (w.pool as unknown as { options: { connectionString: string } }).options
        .connectionString,
      max: 1,
      connectionTimeoutMillis: 3_000,
    });
    try {
      const capture = new CaptureMailProvider();
      const requests = hardeningRequests(capture, single);
      await seedDelivered(requests, tenantId, "ord-single-1", "single@example.com");
      w.clock.advance(7 * DAY);
      await requests.processDueJobs("worker-single");
      expect(capture.sent.map((m) => m.toEmail)).toEqual(["single@example.com"]);
    } finally {
      await single.end();
    }
  });

  it("[5.12] two concurrent workers for different orders of the same buyer dispatch exactly one mail", async () => {
    const { id: tenantId } = await w.tenant("buyer-lock.myshopify.com");
    await enableRequests(tenantId);
    const capture = new CaptureMailProvider();
    const requests = hardeningRequests(capture);
    await seedDelivered(requests, tenantId, "ord-lock-a", "same-buyer@example.com");
    await seedDelivered(requests, tenantId, "ord-lock-b", "same-buyer@example.com");
    w.clock.advance(7 * DAY);

    await Promise.all([
      requests.processDueJobs("worker-lock-1", 1),
      requests.processDueJobs("worker-lock-2", 1),
    ]);
    expect(capture.sent.filter((m) => m.toEmail === "same-buyer@example.com")).toHaveLength(1);
    const health = await requests.healthCard(tenantId);
    expect(health.byState.sent).toBe(1);
    expect(health.byExitReason.recent_request).toBe(1);
  });

  it("[5.19] reminders resolve the first request id from Postgres, surviving a process restart", async () => {
    const { id: tenantId } = await w.tenant("reminder-restart.myshopify.com");
    await enableRequests(tenantId);
    const capture = new HtmlCaptureMailProvider();
    const before = hardeningRequests(capture);
    await seedDelivered(before, tenantId, "ord-rem-1", "reminded@example.com");
    w.clock.advance(7 * DAY);
    await before.processDueJobs("worker-before");
    await before.recordEngagement(tenantId, "ord-rem-1", "opened");

    // A fresh service instance has an empty process-local cache, as after a restart.
    const after = hardeningRequests(capture);
    w.clock.advance(7 * DAY);
    await after.processDueJobs("worker-after");
    expect(capture.sent).toHaveLength(2);

    const first = await w.pool.query<{ id: string }>(
      "select id from request where tenant_id = $1 and order_id = $2 and step = 'first'",
      [tenantId, "ord-rem-1"],
    );
    const reminderHtml = capture.htmls[1]!;
    // The order CTA follows any product-specific links.
    const token = [...reminderHtml.matchAll(/\/v1\/collect\/([^"?]+)[?"]/g)].at(-1)?.[1];
    expect(token).toBeTruthy();
    const claims = verifyCollectionLinkToken(
      hardeningKeyring,
      token!,
      Math.floor(w.clock.now().getTime() / 1000),
    );
    expect(claims).toMatchObject({ ok: true, requestId: first.rows[0]!.id });
  });

  it("records opening the review form as a click without blocking form load, while W0-A reminds unreviewed orders without an engagement gate", async () => {
    const { id: tenantId } = await w.tenant("reminder-click.myshopify.com");
    await enableRequests(tenantId);
    const capture = new HtmlCaptureMailProvider();
    const requests = hardeningRequests(capture);
    await seedDelivered(requests, tenantId, "ord-click", "opened@example.com");
    await seedDelivered(requests, tenantId, "ord-quiet", "quiet@example.com");
    w.clock.advance(7 * DAY);
    await requests.processDueJobs("worker-click");
    const sentTo = () => capture.sent.map((mail) => mail.toEmail).toSorted();
    expect(sentTo()).toEqual(["opened@example.com", "quiet@example.com"]);

    const mail = capture.sent.findIndex(({ toEmail }) => toEmail === "opened@example.com");
    // The order CTA follows any product-specific links.
    const token = [...capture.htmls[mail]!.matchAll(/\/v1\/collect\/([^"?]+)[?"]/g)].at(-1)![1]!;
    const form = (pool: pg.Pool) =>
      createCollectionService({ pool, clock: w.clock, keyring: hardeningKeyring, core: w.core });

    // The form opens while the click still waits for a connection, and also when it gets none.
    const gate = new AbortController();
    const connection = new Promise<never>((_, reject) => {
      gate.signal.addEventListener("abort", () => reject(new Error("no connection")));
    });
    let connections = 0;
    const busy: pg.Pool = Object.create(w.pool, {
      connect: {
        value: () => (++connections > 1 ? connection : w.pool.connect()),
      },
    });
    const complaint = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await form(busy).loadFormByToken(token)).toMatchObject({ orderId: "ord-click" });
    expect(complaint).not.toHaveBeenCalled();
    gate.abort();
    await vi.waitFor(() => expect(complaint).toHaveBeenCalledOnce());
    complaint.mockRestore();

    const firstClickAt = w.clock.now();
    await form(w.pool).loadFormByToken(token);
    await vi.waitFor(async () => {
      const { rows } = await w.pool.query<{ order_id: string; clicked_at: Date }>(
        "select order_id, clicked_at from request where tenant_id = $1 and clicked_at is not null",
        [tenantId],
      );
      expect(rows).toEqual([{ order_id: "ord-click", clicked_at: firstClickAt }]);
    });

    // Repeat form opens preserve the first clicked_at timestamp.
    w.clock.advance(DAY);
    await form(w.pool).loadFormByToken(token);
    await vi.waitFor(async () => {
      const { rows } = await w.pool.query<{ order_id: string; clicked_at: Date }>(
        "select order_id, clicked_at from request where tenant_id = $1 and clicked_at is not null",
        [tenantId],
      );
      expect(rows).toEqual([{ order_id: "ord-click", clicked_at: firstClickAt }]);
    });

    w.clock.advance(6 * DAY);
    await requests.processDueJobs("worker-click");
    expect(sentTo()).toEqual([
      "opened@example.com",
      "opened@example.com",
      "quiet@example.com",
      "quiet@example.com",
    ]);
    expect((await requests.healthCard(tenantId)).byExitReason.no_engagement).toBeUndefined();
  });

  it("orders one-click acknowledgement against the final reminder decision", async () => {
    const { id: tenantId } = await w.tenant();
    await enableRequests(tenantId);
    const events: string[] = [];
    class Recorder extends CaptureMailProvider {
      override sendRaw(payload: Parameters<CaptureMailProvider["sendRaw"]>[0]) {
        events.push("provider started");
        return super.sendRaw(payload);
      }
    }
    const capture = new Recorder();
    const requests = hardeningRequests(capture);
    await seedDelivered(requests, tenantId, "one", "one@example.com");
    w.clock.advance(7 * DAY);
    await requests.processDueJobs("first");
    await requests.recordEngagement(tenantId, "one", "opened");
    const url = capture.sent[0]!.headers["List-Unsubscribe"]!.slice(1, -1);
    const token = new URL(url).searchParams.get("token")!;
    events.length = 0;
    w.clock.advance(7 * DAY);

    // Pause after the real suppression query has returned, while the reminder still
    // owns the dispatch claim. Observe either a committed withdrawal or its lock wait.
    const check = requestStore.isSuppressedInDb;
    let receipt: Promise<void> | undefined;
    const spy = vi.spyOn(requestStore, "isSuppressedInDb").mockImplementation(async (...args) => {
      const result = await check(...args);
      const [db] = args;
      if (
        !receipt &&
        args[4] &&
        (
          await db.query(
            "select 1 from mail_send_idempotency where tenant_id=$1 and record->>'state'='dispatching'",
            [tenantId],
          )
        ).rowCount
      ) {
        receipt = requests.handleOneClickUnsubscribe(token).then((reply) => {
          if (reply.ok) events.push("withdrawal acknowledged");
        });
        const deadline = Date.now() + 3000;
        while (!events.length) {
          const waiting = await db.query(
            "select 1 from pg_locks where not granted and pg_backend_pid()=any(pg_blocking_pids(pid)) limit 1",
          );
          if (waiting.rowCount) break;
          if (Date.now() > deadline) throw new Error("No withdrawal or lock wait observed");
        }
      }
      return result;
    });
    try {
      await requests.processDueJobs("reminder");
      await receipt;
    } finally {
      spy.mockRestore();
    }
    expect(events).toEqual(["provider started", "withdrawal acknowledged"]);
    await seedDelivered(requests, tenantId, "later", "one@example.com");
    w.clock.advance(8 * DAY);
    await requests.processDueJobs("after-unsubscribe");
    expect(capture.sent).toHaveLength(2);
  });

  it("stores no address for a multi-recipient or display-name order email", async () => {
    const { id: tenantId } = await w.tenant();
    const requests = hardeningRequests(new CaptureMailProvider());
    const malformed = [
      "a@example.com,b@example.com",
      "Eve <eve@example.com>",
      "eve@example.com\r\nBcc: x@example.com",
    ];
    for (const [i, email] of malformed.entries()) {
      await requests.recordOrderCreated(tenantId, {
        orderId: `bad-${i}`,
        email,
        hasMarketingConsent: true,
        isTestOrder: false,
        items: [],
      });
    }
    await seedDelivered(requests, tenantId, "good", "  Good@Example.com ");
    const { rows } = await w.pool.query<{
      orderId: string;
      emailHmac: string | null;
      enc: string | null;
    }>(
      `select order_id as "orderId", email_hmac as "emailHmac", recipient_email_enc as enc
       from review_request_order where tenant_id = $1 order by order_id`,
      [tenantId],
    );
    expect(rows.filter((r) => r.orderId.startsWith("bad-"))).toEqual(
      malformed.map((_, i) => ({ orderId: `bad-${i}`, emailHmac: null, enc: null })),
    );
    const good = rows.find((r) => r.orderId === "good");
    expect(good?.emailHmac).toEqual(expect.any(String));
    expect(good?.enc).toEqual(expect.any(String));
  });

  it("never hands a stored multi-recipient address to the invitation sender", async () => {
    const { id: tenantId } = await w.tenant();
    await enableRequests(tenantId);
    const capture = new CaptureMailProvider();
    const requests = hardeningRequests(capture);
    const email = "a@example.com,b@example.com";
    const hashed = emailHmac(hardeningKeyring, tenantId, email);
    const encrypted = encryptTenantText(hardeningKeyring, tenantId, "order_pii", email);
    await requestStore.upsertRequestOrder(w.pool, {
      tenantId,
      orderId: "smuggled",
      customerId: "buyer",
      emailHmac: hashed.hmac,
      emailKeyId: hashed.keyId,
      recipientEmailEnc: encrypted.ciphertext,
      recipientEmailEncKeyId: encrypted.keyId,
      authorDisplayName: null,
      hasMarketingConsent: true,
      isTestOrder: false,
      items: [{ lineItemId: "li-1", productId: "prod-1", title: "Book", imageUrl: null }],
      now: w.clock.now(),
    });
    await requests.handleFulfillmentDelivered(tenantId, "smuggled");
    w.clock.advance(7 * DAY);
    await requests.processDueJobs("smuggled-worker");
    expect(capture.sent).toHaveLength(0);
  });

  it("does not retarget a scheduled invitation to a replacement address", async () => {
    const { id: tenantId } = await w.tenant();
    await enableRequests(tenantId);
    const capture = new CaptureMailProvider();
    const requests = hardeningRequests(capture);
    await seedDelivered(requests, tenantId, "changed", "original@example.com", "buyer");
    await requests.recordOrderCreated(tenantId, {
      orderId: "changed",
      email: "other@example.com",
      customerId: "buyer",
      hasMarketingConsent: true,
      isTestOrder: false,
      items: [],
    });
    w.clock.advance(7 * DAY);
    await requests.processDueJobs("changed-address");
    expect(capture.sent).toHaveLength(0);
    const result = await w.pool.query(
      "select exit_reason,sent_at from request where tenant_id=$1",
      [tenantId],
    );
    expect(result.rows).toEqual([{ exit_reason: "suppressed", sent_at: null }]);
  });

  it("keeps a complaint pause when preparing the next invitation", async () => {
    const { id: tenantId } = await w.tenant();
    await enableRequests(tenantId);
    const capture = new CaptureMailProvider();
    const requests = hardeningRequests(capture);
    for (let i = 0; i < 3; i++)
      await seedDelivered(requests, tenantId, "sent-" + i, "buyer" + i + "@example.com");
    w.clock.advance(7 * DAY);
    await requests.processDueJobs("sent");
    expect(capture.sent).toHaveLength(3);
    for (const sent of capture.sent) {
      await requests.sender.handleFeedback({
        workspaceId: tenantId,
        email: sent.toEmail,
        kind: "complaint",
        provider: "capture",
        providerMessageId: sent.providerMessageId,
        reputationPool: "marketing",
      });
    }
    const status = await requests.sender.checkMailability({
      workspaceId: tenantId,
      email: "next@example.com",
      stream: "reviews_request",
      hasMarketingConsent: true,
    });
    expect(status).toEqual({ mailable: false, reason: "paused_deliverability" });
    await seedDelivered(requests, tenantId, "next", "next@example.com");
    w.clock.advance(7 * DAY);
    await requests.processDueJobs("after-pause");
    expect(capture.sent).toHaveLength(3);
    const denied = await w.pool.query(
      "select exit_reason,sent_at from request where tenant_id=$1 and order_id='next'",
      [tenantId],
    );
    expect(denied.rows).toEqual([{ exit_reason: "paused", sent_at: null }]);
  });

  async function replayReceipt(tenantId: string, status: string) {
    const { rows } = await w.pool.query(
      "select scoped_key from mail_send_idempotency where tenant_id=$1",
      [tenantId],
    );
    expect(rows).toHaveLength(1);
    const restarted = createPgSendIdempotencyStore(w.pool, w.clock);
    const replay = await restarted.runOnce(rows[0].scoped_key, async () => {
      throw new Error("unexpected second dispatch");
    });
    expect(replay).toMatchObject({ ok: false, status });
  }

  it("releases the order before awaiting a provider and withholds later mail", async () => {
    const { id: tenantId } = await w.tenant();
    await enableRequests(tenantId);
    const workspaceId = randomUUID();
    const customerId = randomUUID();
    let accepted = false;
    class WaitingProvider extends CaptureMailProvider {
      override async sendRaw(payload: Parameters<CaptureMailProvider["sendRaw"]>[0]) {
        const sent = await super.sendRaw(payload);
        const result = await receiveEmailOptOut(
          w.pool,
          { tenantId, workspaceId },
          {
            schema: "archway.email.opt_out.v1",
            workspaceId,
            customerId,
            eventId: randomUUID(),
          },
          w.clock,
        );
        accepted = result === "applied";
        return sent;
      }
    }
    const capture = new WaitingProvider();
    const requests = hardeningRequests(capture);
    await seedDelivered(requests, tenantId, "started", "started@example.com", customerId);
    w.clock.advance(7 * DAY);
    await requests.processDueJobs("delivery");
    expect(accepted).toBe(true);
    await seedDelivered(requests, tenantId, "later", "started@example.com", customerId);
    w.clock.advance(8 * DAY);
    await requests.processDueJobs("after-withdrawal");
    expect(capture.sent).toHaveLength(1);
    const { rows } = await w.pool.query(
      "select record->'result'->>'status' as status from mail_send_idempotency where tenant_id=$1",
      [tenantId],
    );
    expect(rows).toEqual([{ status: "sent" }]);
  });

  it("keeps a real provider failure unknown without trying delivery a second time", async () => {
    const { id: tenantId } = await w.tenant();
    await enableRequests(tenantId);
    class LostResponse extends CaptureMailProvider {
      override async sendRaw(
        payload: Parameters<CaptureMailProvider["sendRaw"]>[0],
      ): Promise<never> {
        await super.sendRaw(payload);
        throw new Error("Provider response lost");
      }
    }
    const capture = new LostResponse();
    const requests = hardeningRequests(capture);
    await seedDelivered(requests, tenantId, "unknown", "unknown@example.com", randomUUID());
    w.clock.advance(7 * DAY);
    await requests.processDueJobs("lost-response");
    w.clock.advance(DAY);
    await requests.processDueJobs("retry");
    expect(capture.sent).toHaveLength(1);
    const { rows } = await w.pool.query(
      "select record->>'state' as state from mail_send_idempotency where tenant_id=$1",
      [tenantId],
    );
    expect(rows).toEqual([{ state: "unknown" }]);
    await replayReceipt(tenantId, "unknown");
  });

  it.each(["existing_customer_optout", "subscribed_only"])(
    "honors a withdrawal after the dispatch claim and before provider initiation (%s)",
    async (mode) => {
      const { id: tenantId } = await w.tenant();
      await enableRequests(tenantId, mode);
      const workspaceId = randomUUID();
      const customerId = randomUUID();
      const capture = new CaptureMailProvider();
      const store = createPgSendIdempotencyStore(w.pool, w.clock);
      let applied = false;
      const requests = hardeningRequests(capture, w.pool, {
        runOnce(key, run) {
          return store.runOnce(key, (ctx) =>
            run({
              ...ctx,
              async markDispatchStarted(params) {
                await ctx.markDispatchStarted(params);
                const result = await receiveEmailOptOut(
                  w.pool,
                  { tenantId, workspaceId },
                  {
                    schema: "archway.email.opt_out.v1",
                    workspaceId,
                    customerId,
                    eventId: randomUUID(),
                  },
                  w.clock,
                );
                applied = result === "applied";
              },
            }),
          );
        },
      });
      await seedDelivered(requests, tenantId, "claim", "claim@example.com", customerId);
      w.clock.advance(7 * DAY);
      await requests.processDueJobs("withdraw-at-claim");
      expect(applied).toBe(true);
      expect(capture.sent).toHaveLength(0);
      const reason = mode === "subscribed_only" ? "no_consent" : "suppressed";
      const { rows } = await w.pool.query(
        "select state,exit_reason,sent_at from request where tenant_id=$1",
        [tenantId],
      );
      expect(rows).toEqual([{ state: "not_requested", exit_reason: reason, sent_at: null }]);
      const receipt = await w.pool.query(
        "select record from mail_send_idempotency where tenant_id=$1",
        [tenantId],
      );
      await replayReceipt(tenantId, "suppressed");
      expect(receipt.rows).toEqual([
        {
          record: expect.objectContaining({
            state: "completed",
            countsForDeliverability: false,
            result: expect.objectContaining({ ok: false, status: "suppressed" }),
          }),
        },
      ]);
      const run = await w.pool.query(
        "select output_json from workflow_runs where workspace_id=$1",
        [tenantId],
      );
      expect(run.rows).toEqual([{ output_json: { action: "exit", reason } }]);
    },
  );

  it.each([
    ["existing_customer_optout", false, "suppressed"],
    ["existing_customer_optout", true, "suppressed"],
    ["subscribed_only", false, "no_consent"],
    ["subscribed_only", true, "suppressed"],
  ] as const)(
    "honors a relay opt-out on dispatch replay (%s, stale order update %s)",
    async (consentMode, staleOrder, reason) => {
      const { id: tenantId } = await w.tenant();
      await enableRequests(tenantId, consentMode);
      const capture = new CaptureMailProvider();
      const requests = hardeningRequests(capture);
      const customerId = randomUUID();
      const workspaceId = randomUUID();
      const email = "opt-out@example.com";
      await seedDelivered(requests, tenantId, "before", email, customerId);
      w.clock.advance(7 * DAY);

      // Resume from the durable eligibility checkpoint, including the first-send dedup claim.
      const checkpoint = await w.pool.query(
        `insert into workflow_steps (run_id, step_id, status, output_json, completed_at)
         select run_id, 'evaluate_eligibility', 'completed', '{"action":"send","itemCount":1}', $2
         from workflow_runs where workspace_id = $1`,
        [tenantId, w.clock.now()],
      );
      expect(checkpoint.rowCount).toBe(1);
      await w.pool.query("update request set sent_at = $2 where tenant_id = $1", [
        tenantId,
        w.clock.now(),
      ]);
      const event = {
        schema: "archway.email.opt_out.v1",
        eventId: randomUUID(),
        workspaceId,
        customerId,
      };
      const receive = () => receiveEmailOptOut(w.pool, { tenantId, workspaceId }, event, w.clock);
      expect(await receive()).toBe("applied");
      if (staleOrder) {
        await requests.recordOrderCreated(tenantId, {
          orderId: "before",
          customerId,
          email,
          hasMarketingConsent: true,
          isTestOrder: false,
          items: [],
        });
      }
      await requests.processDueJobs("resume");
      expect(capture.sent).toHaveLength(0);
      const { rows } = await w.pool.query(
        "select state, exit_reason, sent_at from request where tenant_id = $1",
        [tenantId],
      );
      expect(rows).toEqual([{ state: "not_requested", exit_reason: reason, sent_at: null }]);
      const run = await w.pool.query(
        "select output_json from workflow_runs where workspace_id = $1",
        [tenantId],
      );
      expect(run.rows).toEqual([{ output_json: { action: "exit", reason } }]);

      w.clock.advance(1000);
      await requests.handleCustomerConsentUpdate(tenantId, customerId, true, w.clock.now());
      expect(await receive()).toBe("duplicate");
      await seedDelivered(requests, tenantId, "after", email, customerId);
      w.clock.advance(7 * DAY);
      await requests.processDueJobs("after-opt-in");
      expect(capture.sent.map((message) => message.toEmail)).toEqual([email]);
    },
  );

  it("[5.20] marketing opt-back-in clears host_consent suppressions but keeps unsubscribe/bounce/complaint/erasure", async () => {
    const { id: tenantId } = await w.tenant("consent-optin.myshopify.com");
    const requests = hardeningRequests(new CaptureMailProvider());
    const reasons = async (customerId: string) =>
      (
        await w.pool.query<{ reason: string }>(
          "select reason::text as reason from suppression where tenant_id = $1 and customer_id = $2 order by reason::text",
          [tenantId, customerId],
        )
      ).rows.map((r) => r.reason);

    await requests.handleCustomerConsentUpdate(tenantId, "c-optin", false, null);
    for (const reason of ["unsubscribe", "bounce", "complaint"]) {
      await w.pool.query(
        "insert into suppression (tenant_id, customer_id, reason, at) values ($1, $2, $3, $4)",
        [tenantId, "c-optin", reason, w.clock.now()],
      );
    }
    expect(await reasons("c-optin")).toEqual([
      "bounce",
      "complaint",
      "host_consent",
      "unsubscribe",
    ]);
    w.clock.advance(1000);
    await requests.handleCustomerConsentUpdate(tenantId, "c-optin", true, w.clock.now());
    expect(await reasons("c-optin")).toEqual(["bounce", "complaint", "unsubscribe"]);

    // An erased (redacted) customer opting back in keeps the erasure suppression.
    await requests.recordOrderCreated(tenantId, {
      orderId: "ord-erased-optin",
      customerId: "c-erased",
      email: "erased@example.com",
      hasMarketingConsent: true,
      isTestOrder: false,
      items: [],
    });
    await requests.recoverRedactionTargets(tenantId, "c-erased");
    await requests.handleCustomerRedact(tenantId, "c-erased", null);
    w.clock.advance(1000);
    await requests.handleCustomerConsentUpdate(tenantId, "c-erased", true, w.clock.now());
    expect(await reasons("c-erased")).toEqual(["host_consent"]);
  });

  it("honors a verified withdrawal before the first order without trusting the event for identity", async () => {
    const { id: tenantId } = await w.tenant();
    await enableRequests(tenantId);
    const capture = new CaptureMailProvider();
    const requests = hardeningRequests(capture);
    const customerId = randomUUID();
    const binding = { tenantId, workspaceId: randomUUID(), customerId };
    const event = {
      schema: "archway.email.opt_out.v1",
      eventId: randomUUID(),
      workspaceId: binding.workspaceId,
      customerId,
    };
    const receive = () => receiveEmailOptOut(w.pool, binding, event, w.clock);
    await expect(
      receiveEmailOptOut(w.pool, { ...binding, customerId: randomUUID() }, event, w.clock),
    ).rejects.toMatchObject({ code: "invalid_reference" });
    const upper = { ...event, customerId: customerId.toUpperCase() };
    expect(await receiveEmailOptOut(w.pool, binding, upper, w.clock)).toBe("applied");
    expect(await receive()).toBe("duplicate");
    await seedDelivered(requests, tenantId, "first", "early@example.com", customerId);
    await seedDelivered(requests, tenantId, "control", "control@example.com", randomUUID());
    w.clock.advance(7 * DAY);
    await requests.processDueJobs("early-withdrawal");
    expect(capture.sent.map((mail) => mail.toEmail)).toEqual(["control@example.com"]);
    await w.pool.query("update tenant set uninstalled_at = now() where id=$1", [tenantId]);
    await expect(
      receiveEmailOptOut(w.pool, binding, { ...event, eventId: randomUUID() }, w.clock),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(
      (await w.pool.query("select 1 from email_opt_out_inbox where tenant_id=$1", [tenantId]))
        .rowCount,
    ).toBe(1);
  });

  it("accepts withdrawals after uninstall until shop redaction begins", async () => {
    const shop = "withdraw-after-uninstall.myshopify.com";
    const { id: tenantId } = await w.core.createTenant({ host: "commerce", shopKey: shop });
    const requests = hardeningRequests(new CaptureMailProvider());
    const secret = "cm_per_shop_secret_32bytes_test!";
    const bridge = bridgeFor(shop, requests, { commerceSecret: secret });
    await requests.handleAppUninstalled(tenantId);
    async function withdraw() {
      const customerId = randomUUID();
      const delivery = signedWebhook({
        secret,
        topic: "customers_email_marketing_consent/update",
        shopDomain: shop,
        webhookId: randomUUID(),
        triggeredAt: w.clock.now(),
        body: { customer_id: customerId, email_marketing_consent: { state: "unsubscribed" } },
      });
      const response = await bridge.receive({ rawBody: delivery.body, headers: delivery.headers });
      expect(response.status).toBe(200);
      return (
        await w.pool.query(
          "select 1 from suppression where tenant_id=$1 and customer_id=$2 and reason='host_consent'",
          [tenantId, customerId],
        )
      ).rowCount;
    }
    expect(await withdraw()).toBe(1);
    await w.pool.query("update tenant set redact_requested_at = now() where id=$1", [tenantId]);
    expect(await withdraw()).toBe(0);
  });

  it("keeps a pre-order withdrawal when a Commerce opt-in arrives after uninstall", async () => {
    const shop = "consent-commerce.myshopify.com";
    const { id: tenantId } = await w.core.createTenant({ host: "commerce", shopKey: shop });
    await enableRequests(tenantId);
    const capture = new CaptureMailProvider();
    const requests = hardeningRequests(capture);
    const secret = "cm_per_shop_secret_32bytes_test!";
    const bridge = bridgeFor(shop, requests, { commerceSecret: secret });
    const customerId = randomUUID();
    const workspaceId = randomUUID();
    const event = {
      schema: "archway.email.opt_out.v1",
      eventId: randomUUID(),
      workspaceId,
      customerId,
    };
    await receiveEmailOptOut(w.pool, { tenantId, workspaceId, customerId }, event, w.clock);
    await requests.handleAppUninstalled(tenantId);
    w.clock.advance(1000);
    const delivery = signedWebhook({
      secret,
      topic: "customers_email_marketing_consent/update",
      shopDomain: shop,
      triggeredAt: w.clock.now(),
      body: {
        customer_id: customerId,
        email_marketing_consent: {
          state: "subscribed",
          consent_updated_at: w.clock.now().toISOString(),
        },
      },
    });
    const response = await bridge.receive({ rawBody: delivery.body, headers: delivery.headers });
    expect(response.status).toBe(200);
    const result = await w.pool.query(
      "select 1 from suppression where tenant_id=$1 and customer_id=$2 and reason='host_consent'",
      [tenantId, customerId],
    );
    expect(result.rowCount).toBe(1);
  });

  it("matches an uppercase Commerce withdrawal to the original customer before dispatch", async () => {
    const shop = "consent-commerce.myshopify.com";
    const { id: tenantId } = await w.core.createTenant({ host: "commerce", shopKey: shop });
    await enableRequests(tenantId);
    const capture = new CaptureMailProvider();
    const requests = hardeningRequests(capture);
    const secret = "cm_per_shop_secret_32bytes_test!";
    const bridge = bridgeFor(shop, requests, { commerceSecret: secret });
    const customerId = "af2a31ad-ead1-4678-a80b-3e328f1c496a";
    const email = "consent@example.com";
    await seedDelivered(requests, tenantId, "withdrawn", email, customerId);
    await seedDelivered(requests, tenantId, "other", "eligible@example.com", randomUUID());
    const delivery = signedWebhook({
      secret,
      topic: "customers_email_marketing_consent/update",
      shopDomain: shop,
      triggeredAt: w.clock.now(),
      body: {
        customer_id: customerId.toUpperCase(),
        email_marketing_consent: { state: "unsubscribed" },
      },
    });
    const response = await bridge.receive({ rawBody: delivery.body, headers: delivery.headers });
    expect(response.status).toBe(200);
    w.clock.advance(7 * DAY);
    await requests.processDueJobs("uppercase-withdrawal");
    expect(capture.sent.map((mail) => mail.toEmail)).toEqual(["eligible@example.com"]);
  });

  it("keeps a relay withdrawal until Commerce proves a later opt-in", async () => {
    const shop = "consent-commerce.myshopify.com";
    const { id: tenantId } = await w.core.createTenant({ host: "commerce", shopKey: shop });
    await enableRequests(tenantId);
    const capture = new CaptureMailProvider();
    const requests = hardeningRequests(capture);
    const secret = "cm_per_shop_secret_32bytes_test!";
    const bridge = bridgeFor(shop, requests, { commerceSecret: secret });
    const customerId = randomUUID();
    const email = "consent@example.com";
    await seedDelivered(requests, tenantId, "withdrawn", email, customerId);
    const workspaceId = randomUUID();
    const event = {
      schema: "archway.email.opt_out.v1",
      eventId: randomUUID(),
      workspaceId,
      customerId,
    };
    const withdraw = () => receiveEmailOptOut(w.pool, { tenantId, workspaceId }, event, w.clock);
    const stale = w.clock.now();
    w.clock.advance(1000);
    expect(await withdraw()).toBe("applied");
    const withdrawn = w.clock.now();
    w.clock.advance(1000);
    const state = async () =>
      (
        await w.pool.query(
          `select has_marketing_consent as consent,
             (select count(*)::int from suppression where tenant_id=$1 and customer_id=$2
               and reason='host_consent') as suppressed
           from review_request_order where tenant_id=$1 and customer_id=$2`,
          [tenantId, customerId],
        )
      ).rows;
    const blocked = [{ consent: false, suppressed: 1 }];
    async function subscribe(consentUpdatedAt: string | null | undefined) {
      const delivery = signedWebhook({
        secret,
        topic: "customers_email_marketing_consent/update",
        shopDomain: shop,
        triggeredAt: w.clock.now(),
        body: {
          customer_id: customerId,
          email_marketing_consent: { state: "subscribed", consent_updated_at: consentUpdatedAt },
        },
      });
      return bridge.receive({ rawBody: delivery.body, headers: delivery.headers });
    }
    for (const proof of [
      stale.toISOString(),
      withdrawn.toISOString(),
      undefined,
      null,
      "invalid",
      new Date(w.clock.now().getTime() + DAY).toISOString(),
    ]) {
      expect((await subscribe(proof)).status).toBe(200);
      expect(await state()).toEqual(blocked);
    }
    for (const proof of [null, stale, withdrawn, new Date("invalid")]) {
      await requests.handleCustomerConsentUpdate(tenantId, customerId, true, proof);
      expect(await state()).toEqual(blocked);
    }
    w.clock.advance(7 * DAY);
    await requests.processDueJobs("withdrawn");
    expect(capture.sent).toHaveLength(0);
    expect((await subscribe(w.clock.now().toISOString())).status).toBe(200);
    expect(await withdraw()).toBe("duplicate");
    expect(await state()).toEqual([{ consent: true, suppressed: 0 }]);
    await seedDelivered(requests, tenantId, "resubscribed", email, customerId);
    w.clock.advance(7 * DAY);
    await requests.processDueJobs("resubscribed");
    expect(capture.sent.map((message) => message.toEmail)).toEqual([email]);
  });

  it("verifies Shopify opt-in against the exact customer in the tenant's Admin session", async () => {
    const shop = "consent-proof.myshopify.com";
    const { id: tenantId } = await w.tenant(shop);
    const requests = hardeningRequests(new CaptureMailProvider());
    const customerId = "9007199254740993";
    const gid = `gid://shopify/Customer/${customerId}`;
    await requests.handleCustomerConsentUpdate(tenantId, customerId, false, null);
    const stale = w.clock.now().toISOString();
    w.clock.advance(1000);
    const fresh = w.clock.now().toISOString();
    let marketingUpdatedAt: string | null = stale;
    let marketingState = "SUBSCRIBED";
    let sessionAvailable = true;
    let id = gid;
    let reads = 0;
    const bridge = bridgeFor(shop, requests, {
      resolveShopSession: async (tenant) =>
        sessionAvailable && tenant === tenantId
          ? {
              graphqlEndpoint: `https://${shop}/admin/api/{version}/graphql.json`,
              accessToken: "test",
            }
          : null,
      fetchImpl: async (_, init) => {
        const { query, variables } = JSON.parse(String(init?.body));
        expect(variables.id).toBe(gid);
        expect(query).toContain("marketingUpdatedAt");
        reads++;
        return Response.json({
          data: { customer: { id, defaultEmailAddress: { marketingState, marketingUpdatedAt } } },
        });
      },
    });
    async function subscribe(customer: string | number = customerId) {
      const delivery = signedWebhook({
        secret: SHOPIFY_SECRET,
        topic: "customers_email_marketing_consent/update",
        shopDomain: shop,
        triggeredAt: w.clock.now(),
        body: { customer_id: customer, state: "subscribed", consent_updated_at: fresh },
      });
      const response = await bridge.receive({ rawBody: delivery.body, headers: delivery.headers });
      expect(response.status).toBe(200);
      const result = await w.pool.query(
        "select 1 from suppression where tenant_id=$1 and customer_id=$2",
        [tenantId, customerId],
      );
      return result.rowCount;
    }
    expect(await subscribe(Number(customerId))).toBe(1);
    expect(reads).toBe(0);
    expect(await subscribe()).toBe(1);
    marketingUpdatedAt = null;
    expect(await subscribe()).toBe(1);
    marketingUpdatedAt = fresh;
    id = "gid://shopify/Customer/99";
    expect(await subscribe()).toBe(1);
    id = gid;
    marketingState = "UNSUBSCRIBED";
    expect(await subscribe()).toBe(1);
    marketingState = "SUBSCRIBED";
    expect(await subscribe()).toBe(0);
    expect(reads).toBe(5);

    const optOut = signedWebhook({
      secret: SHOPIFY_SECRET,
      topic: "customers_email_marketing_consent/update",
      shopDomain: shop,
      body: { customer_id: customerId, email_marketing_consent: { state: "unsubscribed" } },
    });
    const deliver = () => bridge.receive({ rawBody: optOut.body, headers: optOut.headers });
    marketingState = "UNSUBSCRIBED";
    sessionAvailable = false;
    expect((await deliver()).status).toBe(500);
    sessionAvailable = true;
    marketingState = "";
    expect((await deliver()).status).toBe(500);
    marketingState = "UNSUBSCRIBED";
    expect((await deliver()).status).toBe(200);
    expect((await deliver()).status).toBe(200);
    expect(reads).toBe(7);
    const suppressions = await w.pool.query(
      "select reason from suppression where tenant_id=$1 and customer_id=$2",
      [tenantId, customerId],
    );
    expect(suppressions.rows).toEqual([{ reason: "host_consent" }]);
  });

  it("drops SMS consent and the stored phone on every order of a customer who withdraws SMS consent", async () => {
    const shop = "sms-consent.myshopify.com";
    const { id: tenantId } = await w.tenant(shop);
    await enableRequests(tenantId, "subscribed_only", true);
    const requests = hardeningRequests(new CaptureMailProvider());
    const bridge = bridgeFor(shop, requests);
    const customerId = "706405506930370";
    const otherCustomerId = "706405506930371";
    for (const [orderId, customer] of [
      ["sms-a", customerId],
      ["sms-b", customerId],
      ["sms-other", otherCustomerId],
    ] as const) {
      await requests.recordOrderCreated(tenantId, {
        orderId,
        customerId: customer,
        phone: "+15550100001",
        hasSmsConsent: true,
        hasMarketingConsent: false,
        isTestOrder: false,
        items: [],
      });
    }
    const state = async () =>
      (
        await w.pool.query(
          `select order_id as "orderId", has_sms_consent as consent,
             recipient_phone_enc is not null as phone, recipient_phone_enc_key_id is not null as key
           from review_request_order where tenant_id = $1 order by order_id`,
          [tenantId],
        )
      ).rows;
    const kept = { consent: true, phone: true, key: true };
    const dropped = { consent: false, phone: false, key: false };
    async function deliver(body: Record<string, unknown>) {
      const delivery = signedWebhook({
        secret: SHOPIFY_SECRET,
        topic: "customers_marketing_consent/update",
        shopDomain: shop,
        webhookId: randomUUID(),
        triggeredAt: w.clock.now(),
        body,
      });
      const response = await bridge.receive({ rawBody: delivery.body, headers: delivery.headers });
      expect(response.status).toBe(200);
    }

    // Neither an opt-in nor an email-consent body sent under this topic changes anything.
    await deliver({ id: Number(customerId), sms_marketing_consent: { state: "subscribed" } });
    await deliver({ customer_id: customerId, email_marketing_consent: { state: "unsubscribed" } });
    await deliver({ customer_id: customerId, state: "unsubscribed" });
    expect(await state()).toEqual([
      { orderId: "sms-a", ...kept },
      { orderId: "sms-b", ...kept },
      { orderId: "sms-other", ...kept },
    ]);

    await deliver({
      id: Number(customerId),
      phone: "+15550100001",
      sms_marketing_consent: { state: "unsubscribed", opt_in_level: "single_opt_in" },
    });
    expect(await state()).toEqual([
      { orderId: "sms-a", ...dropped },
      { orderId: "sms-b", ...dropped },
      { orderId: "sms-other", ...kept },
    ]);

    await deliver({
      customer_id: otherCustomerId,
      sms_marketing_consent: { state: "not_subscribed" },
    });
    expect((await state()).at(-1)).toEqual({ orderId: "sms-other", ...dropped });
  });
});
