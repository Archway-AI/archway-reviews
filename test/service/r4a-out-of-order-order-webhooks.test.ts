import { Secret, createMemoryTokenCustody, shopifyHost } from "@archwayai/host-kit";
import { signedWebhook, type WebhookFixtureInput } from "@archwayai/host-kit/testing";
import { CaptureMailProvider } from "@archwayai/sender-port";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { REVIEWS_PROFILE_SCHEMA_VERSION } from "../../src/domain/reviews-profile.ts";
import { createCheckoutCroService } from "../../src/service/checkout-cro.ts";
import {
  createHostWebhookBridge,
  createPendingOrderEventReconciler,
} from "../../src/service/host-bridge.ts";
import type { ResolveShopSession } from "../../src/service/host-rating-adapters.ts";
import { createRequestService } from "../../src/service/requests.ts";
import { createSetupStatusService } from "../../src/service/setup-status.ts";
import { createHostAdminStub } from "../support/host-probe.ts";
import { webhookLedgers } from "../support/webhook-ledgers.ts";
import { createWorld, lead, type World } from "../support/world.ts";

const SECRET = "shpss_r4a_out_of_order_secret_0123";
const APP_ORIGIN = "https://reviews.example.com";

/** Shopify's Admin API for one shop: which orders it owns, and whether it answers at all. */
function fakeAdmin() {
  const owned = new Map<string, Record<string, unknown>>();
  const state = { down: false, calls: 0 };
  const fetchImpl: typeof fetch = async (_url, init) => {
    state.calls += 1;
    if (state.down) return Response.json({}, { status: 503 });
    const { query, variables } = JSON.parse(String(init?.body)) as {
      query: string;
      variables: { id: string };
    };
    const order = owned.get(variables.id) ?? null;
    if (query.includes("ReviewsOrderForLedger")) return Response.json({ data: { order } });
    return Response.json({ data: { order: order ? { id: variables.id } : null } });
  };
  return { owned, state, fetchImpl };
}

/** An Admin API order as `ReviewsOrderForLedger` returns it. */
const adminOrder = (orderId: string) => ({
  id: `gid://shopify/Order/${orderId}`,
  createdAt: "2026-11-30T10:00:00Z",
  test: false,
  cancelledAt: null,
  email: "buyer@example.com",
  customerAcceptsMarketing: true,
  displayFulfillmentStatus: "FULFILLED",
  customer: { id: "gid://shopify/Customer/77", firstName: "Ada" },
  fulfillments: [{ createdAt: "2026-11-30T12:00:00Z", status: "SUCCESS" }],
  lineItems: {
    pageInfo: { hasNextPage: false, endCursor: null },
    nodes: [
      {
        id: `gid://shopify/LineItem/${orderId}1`,
        quantity: 1,
        title: "Book",
        product: { id: `gid://shopify/Product/${orderId}9` },
        variant: null,
        image: null,
      },
    ],
  },
});

const orderBody = (orderId: string, extra: Record<string, unknown> = {}) => ({
  id: Number(orderId),
  email: "buyer@example.com",
  buyer_accepts_marketing: true,
  customer: { id: 77, first_name: "Ada" },
  line_items: [
    { id: Number(`${orderId}1`), product_id: Number(`${orderId}9`), quantity: 1, title: "Book" },
  ],
  ...extra,
});

describe("R4-A: Shopify order webhooks that arrive before orders/create", () => {
  let w: World;
  let hostAdmin: ReturnType<typeof createHostAdminStub>;
  let shopCounter = 0;
  const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");

  beforeAll(async () => {
    w = await createWorld();
    hostAdmin = createHostAdminStub();
  });
  afterAll(() => w.close());

  async function newStore() {
    shopCounter += 1;
    const shop = `r4a-order-${shopCounter}.myshopify.com`;
    const { id: tenantId } = await w.tenant(shop);
    const proposal = {
      schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
      requestPolicy: {
        enabled: true,
        delayBasis: "delivered",
        delayDays: 7,
        fallbackDays: 14,
        reminders: 0,
        reminderDelayDays: 7,
        dedupWindowDays: 7,
        consentMode: "existing_customer_optout",
        excludedProductIds: [],
        senderName: "Test Store",
        senderDomain: "mail.test-store.example.com",
        postalAddress: "100 Main St, Austin, TX 78701",
        senderAdapter: "capture",
      },
    };
    const plan = await w.core.planProfile(tenantId, proposal);
    await w.core.applyProfile(tenantId, proposal, plan, lead);

    const admin = fakeAdmin();
    const resolveShopSession: ResolveShopSession = async () => ({
      graphqlEndpoint: `https://${shop}/admin/api/{version}/graphql.json`,
      accessToken: "shpat_r4a_out_of_order",
    });
    const requests = createRequestService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      mailProvider: new CaptureMailProvider(),
      senderHmacSecret: "sender-hmac-secret-32bytes-test!",
      appBaseUrl: APP_ORIGIN,
    });
    const common = {
      pool: w.pool,
      clock: w.clock,
      requests,
      resolveShopSession,
      fetchImpl: admin.fetchImpl,
    };
    const bridge = createHostWebhookBridge({
      ...common,
      host: shopifyHost({
        clientId: "client-id-r4a-order",
        clientSecret: new Secret(SECRET),
        scopes: ["read_orders"],
        appOrigin: APP_ORIGIN,
        router: hostAdmin.router,
      }),
      core: w.core,
      cro: createCheckoutCroService({
        pool: w.pool,
        clock: w.clock,
        core: w.core,
        tenantSecret: () => "cro-secret-r4a-order",
      }),
      custody: createMemoryTokenCustody(),
      ...webhookLedgers(w),
    });
    let delivery = 0;
    const deliver = async (
      topic: string,
      body: Record<string, unknown>,
      extra: Partial<WebhookFixtureInput> = {},
    ) => {
      delivery += 1;
      // Each delivery a second later, so buffered events have a clear order.
      w.clock.advance(1000);
      const hook = signedWebhook({
        secret: SECRET,
        topic,
        shopDomain: shop,
        webhookId: `wh-${shopCounter}-${delivery}`,
        body,
        ...extra,
      });
      return bridge.receive({ rawBody: hook.body, headers: hook.headers });
    };
    const reconciler = createPendingOrderEventReconciler(common);
    return { shop, tenantId, admin, deliver, bridge, reconciler };
  }

  const db = <T extends Record<string, unknown>>(sql: string, params: unknown[]) =>
    w.pool.query<T>(sql, params).then((r) => r.rows);

  const pendingEvents = (tenantId: string, orderId: string) =>
    db<{ topic: string; reconciled: boolean; attempts: number; payload_json: unknown }>(
      `select topic, reconciled_at is not null as reconciled, attempts, payload_json
       from pending_host_order_event where tenant_id = $1 and order_id = $2 order by received_at`,
      [tenantId, orderId],
    );

  const firstRequests = (tenantId: string, orderId: string) =>
    db<{ state: string; exit_reason: string | null }>(
      `select state::text, exit_reason from request
       where tenant_id = $1 and order_id = $2 and step = 'first'`,
      [tenantId, orderId],
    );

  const allRequests = (tenantId: string, orderId: string) =>
    db<{ step: string }>(`select step::text from request where tenant_id = $1 and order_id = $2`, [
      tenantId,
      orderId,
    ]);

  const orderRow = (tenantId: string, orderId: string) =>
    db<{ cancelled_at: Date | null; delivered_at: Date | null }>(
      `select cancelled_at, delivered_at from review_request_order
       where tenant_id = $1 and order_id = $2`,
      [tenantId, orderId],
    );

  it("fulfillment_events/create before orders/create: buffers the delivery, then schedules on create", async () => {
    const { tenantId, admin, deliver } = await newStore();
    admin.owned.set("gid://shopify/Order/5101", adminOrder("5101"));
    expect(
      (await deliver("fulfillment_events/create", { order_id: 5101, status: "delivered" })).status,
    ).toBe(200);
    expect(await orderRow(tenantId, "5101")).toEqual([]);
    expect(await pendingEvents(tenantId, "5101")).toEqual([
      {
        topic: "fulfillment_events/create",
        reconciled: false,
        attempts: 0,
        payload_json: { kind: "delivered", quantities: [] },
      },
    ]);

    expect((await deliver("orders/create", orderBody("5101"))).status).toBe(200);
    expect((await orderRow(tenantId, "5101"))[0]?.delivered_at).not.toBeNull();
    expect(await firstRequests(tenantId, "5101")).toEqual([
      { state: "scheduled", exit_reason: null },
    ]);
    expect((await pendingEvents(tenantId, "5101")).map((e) => e.reconciled)).toEqual([true]);
  });

  it("orders/fulfilled before orders/create: records a confirmed snapshot at once, or buffers it while Shopify is down", async () => {
    const { tenantId, admin, deliver } = await newStore();
    admin.owned.set("gid://shopify/Order/5201", adminOrder("5201"));
    await deliver("orders/fulfilled", orderBody("5201", { fulfillment_status: "fulfilled" }));
    expect(await firstRequests(tenantId, "5201")).toEqual([
      { state: "scheduled", exit_reason: null },
    ]);
    expect(await pendingEvents(tenantId, "5201")).toEqual([]);

    admin.owned.set("gid://shopify/Order/5202", adminOrder("5202"));
    admin.state.down = true;
    const res = await deliver(
      "orders/fulfilled",
      orderBody("5202", { fulfillment_status: "fulfilled" }),
    );
    expect(res.status).toBe(200);
    expect(await orderRow(tenantId, "5202")).toEqual([]);
    expect((await pendingEvents(tenantId, "5202")).map((e) => e.payload_json)).toEqual([
      { kind: "fulfilled" },
    ]);
    admin.state.down = false;
    await deliver("orders/create", orderBody("5202"));
    expect(await firstRequests(tenantId, "5202")).toEqual([
      { state: "scheduled", exit_reason: null },
    ]);
  });

  it("orders/cancelled before orders/create: never schedules a review request", async () => {
    const { tenantId, admin, deliver } = await newStore();
    admin.owned.set("gid://shopify/Order/5301", adminOrder("5301"));
    await deliver("orders/cancelled", {
      id: 5301,
      cancelled_at: "2026-11-30T11:00:00Z",
      cancel_reason: "customer",
    });
    await deliver("fulfillment_events/create", { order_id: 5301, status: "delivered" });
    await deliver("orders/create", orderBody("5301"));
    await deliver("orders/fulfilled", orderBody("5301", { fulfillment_status: "fulfilled" }));

    expect((await orderRow(tenantId, "5301"))[0]?.cancelled_at).not.toBeNull();
    const requests = await firstRequests(tenantId, "5301");
    expect(requests.filter((r) => r.state === "scheduled")).toEqual([]);
    expect((await pendingEvents(tenantId, "5301")).map((e) => [e.topic, e.reconciled])).toEqual([
      ["orders/cancelled", true],
      ["fulfillment_events/create", true],
    ]);
  });

  it("duplicate deliveries buffer once and schedule exactly one request", async () => {
    const { tenantId, admin, deliver } = await newStore();
    admin.owned.set("gid://shopify/Order/5401", adminOrder("5401"));
    const delivered = { order_id: 5401, status: "delivered" };
    await deliver("fulfillment_events/create", delivered, { eventId: "evt-5401" });
    await deliver("fulfillment_events/create", delivered, { eventId: "evt-5401" });
    expect(await pendingEvents(tenantId, "5401")).toHaveLength(1);
    await deliver("orders/create", orderBody("5401"));
    await deliver("orders/create", orderBody("5401"));
    await deliver("fulfillment_events/create", delivered, { eventId: "evt-5401" });
    expect(await firstRequests(tenantId, "5401")).toEqual([
      { state: "scheduled", exit_reason: null },
    ]);
  });

  it("drops an event for an order Shopify says belongs to another shop", async () => {
    const { tenantId, deliver } = await newStore();
    await deliver("fulfillment_events/create", { order_id: 5501, status: "delivered" });
    await deliver("orders/cancelled", { id: 5501, cancelled_at: "2026-11-30T11:00:00Z" });
    expect(await pendingEvents(tenantId, "5501")).toEqual([]);
  });

  it("worker reconciliation recovers a missed orders/create from the Admin API and replays its events", async () => {
    const { tenantId, admin, deliver, reconciler } = await newStore();
    admin.owned.set("gid://shopify/Order/5601", adminOrder("5601"));
    await deliver("fulfillment_events/create", { order_id: 5601, status: "delivered" });
    expect(await orderRow(tenantId, "5601")).toEqual([]);

    expect(await reconciler.reconcilePendingOrderEvents(tenantId)).toEqual({
      ordersRecovered: 1,
      eventsReplayed: 1,
      eventsExhausted: 0,
    });
    expect(await firstRequests(tenantId, "5601")).toEqual([
      { state: "scheduled", exit_reason: null },
    ]);
    expect(await reconciler.reconcilePendingOrderEvents(tenantId)).toEqual({
      ordersRecovered: 0,
      eventsReplayed: 0,
      eventsExhausted: 0,
    });
  });

  it("gives a buffered event up after 10 failed passes or 72 hours", async () => {
    const { tenantId, admin, deliver, reconciler } = await newStore();
    admin.owned.set("gid://shopify/Order/5701", adminOrder("5701"));
    await deliver("fulfillment_events/create", { order_id: 5701, status: "delivered" });
    admin.owned.delete("gid://shopify/Order/5701");
    for (let pass = 0; pass < 12; pass++) await reconciler.reconcilePendingOrderEvents(tenantId);
    expect(await pendingEvents(tenantId, "5701")).toMatchObject([
      { reconciled: false, attempts: 10 },
    ]);

    admin.owned.set("gid://shopify/Order/5702", adminOrder("5702"));
    await deliver("fulfillment_events/create", { order_id: 5702, status: "delivered" });
    w.clock.advance(73 * 3_600_000);
    const calls = admin.state.calls;
    await reconciler.reconcilePendingOrderEvents(tenantId);
    expect(admin.state.calls).toBe(calls);
    expect(await orderRow(tenantId, "5702")).toEqual([]);
  });

  it("a cancellation reconciliation verifies with Shopify stops a later stale orders/create and orders/fulfilled", async () => {
    const { tenantId, admin, deliver, reconciler } = await newStore();
    admin.owned.set("gid://shopify/Order/5801", {
      ...adminOrder("5801"),
      cancelledAt: "2026-11-30T11:00:00Z",
    });
    await deliver("orders/cancelled", {
      id: 5801,
      cancelled_at: "2026-11-30T11:00:00Z",
      cancel_reason: "customer",
    });
    expect(await orderRow(tenantId, "5801")).toEqual([]);

    expect(await reconciler.reconcilePendingOrderEvents(tenantId)).toEqual({
      ordersRecovered: 0,
      eventsReplayed: 0,
      eventsExhausted: 0,
    });
    expect(await orderRow(tenantId, "5801")).toEqual([
      { cancelled_at: new Date("2026-11-30T11:00:00Z"), delivered_at: null },
    ]);
    expect((await pendingEvents(tenantId, "5801")).map((e) => e.reconciled)).toEqual([true]);

    // Shopify retries the create it sent before the cancellation, then reports the fulfillment.
    await deliver("orders/create", orderBody("5801"));
    await deliver("orders/fulfilled", orderBody("5801", { fulfillment_status: "fulfilled" }));
    await deliver("fulfillment_events/create", { order_id: 5801, status: "delivered" });
    expect((await orderRow(tenantId, "5801"))[0]?.cancelled_at).toEqual(
      new Date("2026-11-30T11:00:00Z"),
    );
    expect(await allRequests(tenantId, "5801")).toEqual([]);
  });

  it("an event out of background retries is no longer polled, is counted, and still replays on orders/create", async () => {
    const { tenantId, admin, deliver, reconciler } = await newStore();
    const setup = createSetupStatusService({ pool: w.pool, clock: w.clock });
    admin.owned.set("gid://shopify/Order/5901", adminOrder("5901"));
    await deliver("fulfillment_events/create", { order_id: 5901, status: "delivered" });
    // Shopify's Admin API does not show the order yet, so every background pass fails.
    admin.owned.delete("gid://shopify/Order/5901");
    const summaries = [];
    for (let pass = 0; pass < 10; pass++)
      summaries.push(await reconciler.reconcilePendingOrderEvents(tenantId));
    expect(summaries.map((s) => s.eventsExhausted)).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0, 1]);
    expect(await pendingEvents(tenantId, "5901")).toMatchObject([
      { reconciled: false, attempts: 10 },
    ]);

    const calls = admin.state.calls;
    expect(await reconciler.reconcilePendingOrderEvents(tenantId)).toEqual({
      ordersRecovered: 0,
      eventsReplayed: 0,
      eventsExhausted: 1,
    });
    expect(admin.state.calls).toBe(calls);
    expect((await setup.setupStatus(tenantId)).pendingOrderEvents).toEqual({ exhausted: 1 });

    admin.owned.set("gid://shopify/Order/5901", adminOrder("5901"));
    await deliver("orders/create", orderBody("5901"));
    expect((await orderRow(tenantId, "5901"))[0]?.delivered_at).not.toBeNull();
    expect(await firstRequests(tenantId, "5901")).toEqual([
      { state: "scheduled", exit_reason: null },
    ]);
    expect((await pendingEvents(tenantId, "5901")).map((e) => e.reconciled)).toEqual([true]);
    expect((await setup.setupStatus(tenantId)).pendingOrderEvents).toEqual({ exhausted: 0 });
  });
  it("an unverified orders/cancelled still stops a stale orders/create 4 days later and stays counted", async () => {
    const { tenantId, admin, deliver, reconciler } = await newStore();
    const setup = createSetupStatusService({ pool: w.pool, clock: w.clock });
    // Shopify's Admin API is down, so neither the webhook nor reconciliation can verify the order.
    admin.state.down = true;
    await deliver("orders/cancelled", {
      id: 6001,
      cancelled_at: "2026-11-30T11:00:00Z",
      cancel_reason: "customer",
    });
    expect((await pendingEvents(tenantId, "6001")).map((e) => e.payload_json)).toEqual([
      { kind: "cancelled" },
    ]);
    for (let pass = 0; pass < 3; pass++) await reconciler.reconcilePendingOrderEvents(tenantId);

    w.clock.advance(96 * 3_600_000);
    // Background reconciliation stops polling it, but it stays surfaced for an operator.
    const calls = admin.state.calls;
    expect((await reconciler.reconcilePendingOrderEvents(tenantId)).eventsExhausted).toBe(1);
    expect(admin.state.calls).toBe(calls);
    expect((await setup.setupStatus(tenantId)).pendingOrderEvents).toEqual({ exhausted: 1 });

    admin.state.down = false;
    admin.owned.set("gid://shopify/Order/6001", adminOrder("6001"));
    await deliver("orders/create", orderBody("6001"));
    await deliver("orders/fulfilled", orderBody("6001", { fulfillment_status: "fulfilled" }));
    await deliver("fulfillment_events/create", { order_id: 6001, status: "delivered" });
    expect((await orderRow(tenantId, "6001"))[0]?.cancelled_at).not.toBeNull();
    expect(await allRequests(tenantId, "6001")).toEqual([]);
    expect((await pendingEvents(tenantId, "6001")).map((e) => e.reconciled)).toEqual([true]);
    expect((await setup.setupStatus(tenantId)).pendingOrderEvents).toEqual({ exhausted: 0 });
  });

  it("an unverified cancellation buffered by orders/fulfilled also survives 96 hours", async () => {
    const { tenantId, admin, deliver } = await newStore();
    admin.state.down = true;
    await deliver(
      "orders/fulfilled",
      orderBody("6002", { cancelled_at: "2026-11-30T11:00:00Z", fulfillment_status: "fulfilled" }),
    );
    expect((await pendingEvents(tenantId, "6002")).map((e) => [e.topic, e.payload_json])).toEqual([
      ["orders/fulfilled", { kind: "cancelled" }],
    ]);
    w.clock.advance(96 * 3_600_000);
    admin.state.down = false;
    admin.owned.set("gid://shopify/Order/6002", adminOrder("6002"));
    await deliver("orders/create", orderBody("6002"));
    await deliver("orders/fulfilled", orderBody("6002", { fulfillment_status: "fulfilled" }));
    expect((await orderRow(tenantId, "6002"))[0]?.cancelled_at).not.toBeNull();
    expect(await allRequests(tenantId, "6002")).toEqual([]);
  });
});
