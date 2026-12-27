import { randomSecret, signedWebhook } from "@archwayai/host-kit/testing";
import { CaptureMailProvider } from "@archwayai/sender-port";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createReviewsAppHandler } from "../../src/api/app.ts";
import { ensureManagedShopifyTenant } from "../../src/api/host-oauth.ts";
import {
  REVIEWS_SHOPIFY_SHELL_PREFIX,
  signReviewsShopifyShellRequest,
} from "../../src/api/shopify-shell-bridge.ts";
import { signAdminS2SRequest } from "../../src/domain/s2s-auth.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp, createNodeReviewsServer } from "../../src/runtime/server.ts";
import { createMemoryCouponProvider } from "../../src/service/incentives.ts";
import { createMemoryBillingProvider } from "../../src/service/webhooks-and-billing.ts";
import { createWorld, lead, reviewInput, type World } from "../support/world.ts";

const APP = "https://reviews.example.org";
const adminSecret = randomSecret();
const shellSecret = "shell-bridge-secret-0123456789abcdef";
const commerceCredentials = {
  "w2b-commerce.myshopify.com": { clientId: "commerce-a", clientSecret: randomSecret() },
  "w2b-control.myshopify.com": { clientId: "commerce-b", clientSecret: randomSecret() },
};
const config = parseRuntimeConfig({
  COMMERCE_CLIENT_ID: "commerce-client",
  COMMERCE_CLIENT_SECRET: randomSecret(),
  COMMERCE_API_ORIGIN: "https://commerce.example.org",
  COMMERCE_SHOP_CREDENTIALS_JSON: JSON.stringify(commerceCredentials),
  DATABASE_URL: "postgresql://localhost/reviews",
  APP_BASE_URL: APP,
  KEYRING_JSON: JSON.stringify({ primary: randomBytes(32).toString("base64") }),
  KEYRING_PRIMARY_KEY_ID: "primary",
  CHECKOUT_SIGNING_SECRET: randomSecret(),
  SENDER_HMAC_SECRET: randomSecret(),
  ADMIN_HMAC_SECRET: adminSecret,
  REVIEWS_SHOPIFY_SHELL_SECRET: shellSecret,
});
const SESSION = "session_wiringwiringwiring";

/** The whole path through the composed app: beacon, `orders/create`, the admin summary. */
describe("Wave 2-B attribution wiring through the composed app", () => {
  const mailProvider = new CaptureMailProvider();
  let w: World;
  let deps: ReturnType<typeof composeReviewsApp>;
  let app: (request: Request) => Promise<Response>;
  let tenantId: string;
  let publicKey: string;
  const shopDomain = "w2b-wiring.myshopify.com";

  beforeAll(async () => {
    w = await createWorld();
    deps = composeReviewsApp(w.pool, config, w.clock, {
      mailProvider,
      couponProvider: createMemoryCouponProvider(),
      billingProvider: createMemoryBillingProvider(),
    });
    app = createReviewsAppHandler(deps);
    const id = await ensureManagedShopifyTenant(w.pool, shopDomain, w.clock.now());
    if (!id) throw new Error("no tenant");
    tenantId = id;
    const { rows } = await w.pool.query<{ key: string }>(
      "select public_key as key from tenant where id = $1",
      [tenantId],
    );
    publicKey = rows[0]?.key ?? "";
  });
  afterAll(() => w.close());

  const beacon = (events: unknown[], key = publicKey) =>
    app(
      new Request(`${APP}/v1/${key}/telemetry`, {
        method: "POST",
        headers: { "content-type": "text/plain;charset=UTF-8" },
        body: JSON.stringify({ sessionToken: SESSION, events }),
      }),
    );

  let nonce = 0;
  const orderEvent = (topic: string, body: unknown) => {
    const pathname = `${REVIEWS_SHOPIFY_SHELL_PREFIX}/order-event`;
    const rawBody = JSON.stringify({
      shopDomain,
      shopId: "777002",
      topic,
      body: JSON.stringify(body),
    });
    const timestamp = String(Math.floor(w.clock.now().getTime() / 1000));
    const nonceHex = (nonce += 1).toString(16).padStart(32, "0");
    return app(
      new Request(`${APP}${pathname}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-archway-timestamp": timestamp,
          "x-archway-nonce": nonceHex,
          "x-archway-signature": signReviewsShopifyShellRequest(shellSecret, {
            pathname,
            timestamp,
            nonce: nonceHex,
            rawBody,
          }),
        },
        body: rawBody,
      }),
    );
  };

  const summary = async (days = 30, storeId = tenantId) => {
    const pathnameAndQuery = `/v1/admin/attribution/summary?days=${days}`;
    const timestamp = Math.floor(w.clock.now().getTime() / 1000);
    const signature = signAdminS2SRequest({
      secret: adminSecret,
      timestamp,
      method: "GET",
      pathnameAndQuery,
      rawBody: "",
      tenantId: storeId,
      actorId: lead.id,
      actorKind: "person",
      role: "lead",
    });
    return app(
      new Request(`${APP}${pathnameAndQuery}`, {
        headers: {
          "x-archway-timestamp": String(timestamp),
          "x-archway-tenant": storeId,
          "x-archway-actor": lead.id,
          "x-archway-actor-kind": "person",
          "x-archway-role": "lead",
          "x-archway-admin-signature": signature,
        },
      }),
    );
  };

  it("counts an interacted order's engaged line items once, and nothing for a view-only product", async () => {
    expect((await beacon([{ type: "widget_viewed", productId: "11" }])).status).toBe(204);
    expect((await beacon([{ type: "filter_used", productId: "11", topic: "fit" }])).status).toBe(
      204,
    );
    expect((await beacon([{ type: "widget_viewed", productId: "22" }])).status).toBe(204);
    expect((await beacon([{ type: "bogus", productId: "11" }])).status).toBe(400);
    expect((await beacon([{ type: "widget_viewed", productId: "11" }], "pk_unknown")).status).toBe(
      404,
    );
    w.clock.advance(60 * 60_000);
    const order = {
      id: 9001,
      order_number: 1001,
      created_at: w.clock.now().toISOString(),
      currency: "USD",
      note_attributes: [{ name: "_archway_rev_session", value: SESSION }],
      line_items: [
        { id: 1, product_id: 11, price: "20.00", quantity: 2, total_discount: "5.00" },
        { id: 2, product_id: 22, price: "100.00", quantity: 1, total_discount: "0.00" },
        { id: 3, product_id: 33, price: "9.00", quantity: 1, total_discount: "0.00" },
      ],
    };
    expect((await orderEvent("orders/create", order)).status).toBe(200);
    expect((await orderEvent("orders/paid", order)).status).toBe(200);

    const response = await summary();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      days: 30,
      widgetViews: 2,
      viewingSessions: 1,
      interactingSessions: 1,
      interactions: { filterUses: 1, mediaOpens: 0, qaViews: 0, reviewClicks: 0 },
      interactionRate: 1,
      influencedOrders: 1,
      // Only product 11 was interacted with: 2 x 20.00 - 5.00. Products 22 and 33 do not count.
      influencedRevenueCents: 3500,
      currencyCode: "USD",
      influencedConversionRate: 1,
      attributionWindowDays: 7,
      method: "interaction_within_7_days_engaged_line_items",
    });
    expect((await summary(0)).status).toBe(400);
  });

  it("does not attribute an order placed after the 7-day window", async () => {
    w.clock.advance(8 * 24 * 60 * 60_000);
    const order = {
      id: 9002,
      order_number: 1002,
      created_at: w.clock.now().toISOString(),
      currency: "USD",
      note_attributes: [{ name: "archway_rev_session", value: SESSION }],
      line_items: [{ id: 4, product_id: 11, price: "20.00", quantity: 1, total_discount: "0" }],
    };
    expect((await orderEvent("orders/create", order)).status).toBe(200);
    const { rows } = await w.pool.query<{ id: string }>(
      "select order_id as id from review_attributed_order where tenant_id = $1 order by order_id",
      [tenantId],
    );
    expect(rows).toEqual([{ id: "9001" }]);
  });

  it("lets any storefront origin preflight and post the beacon through the Node server", async () => {
    const http = createNodeReviewsServer({ ...deps, host: "127.0.0.1", port: 0 });
    const { port } = await http.start();
    try {
      const url = `http://127.0.0.1:${port}/v1/${publicKey}/telemetry`;
      const preflight = await fetch(url, {
        method: "OPTIONS",
        headers: {
          origin: "https://shop.example",
          "access-control-request-method": "POST",
          "access-control-request-headers": "content-type",
        },
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
      expect(preflight.headers.get("access-control-allow-methods")).toBe("POST, OPTIONS");
      const posted = await fetch(url, {
        method: "POST",
        headers: { origin: "https://shop.example", "content-type": "application/json" },
        body: JSON.stringify({
          sessionToken: SESSION,
          events: [{ type: "qa_viewed", productId: "11" }],
        }),
      });
      expect(posted.status).toBe(204);
      expect(posted.headers.get("access-control-allow-origin")).toBe("*");
      // The admin summary never gets a wildcard origin.
      const admin = await fetch(`http://127.0.0.1:${port}/v1/admin/attribution/summary`, {
        headers: { origin: "https://shop.example" },
      });
      expect(admin.status).toBe(401);
      expect(admin.headers.get("access-control-allow-origin")).toBeNull();
    } finally {
      await http.close();
    }
  });

  it("forwards beacon events and checkout_block_viewed to the pixel ingest, and none in shadow mode", async () => {
    const pilotProfile = JSON.parse(
      readFileSync(
        join(import.meta.dirname, "..", "..", "examples", "magic-story-pilot.reviews-profile.json"),
        "utf8",
      ),
    ) as Record<string, unknown>;
    const run = async (shadow: boolean) => {
      const sent: { events: { event_name: string }[] }[] = [];
      const pixelConfig = parseRuntimeConfig({
        DATABASE_URL: "postgresql://localhost/reviews",
        APP_BASE_URL: APP,
        KEYRING_JSON: JSON.stringify({ primary: randomBytes(32).toString("base64") }),
        KEYRING_PRIMARY_KEY_ID: "primary",
        CHECKOUT_SIGNING_SECRET: randomSecret(),
        SENDER_HMAC_SECRET: randomSecret(),
        ADMIN_HMAC_SECRET: adminSecret,
        ARCHWAY_PIXEL_INGEST_URL: "https://pixel.example.org/ingest",
        ...(shadow ? { REVIEWS_SHADOW_MODE: "true" } : {}),
      });
      const composed = composeReviewsApp(w.pool, pixelConfig, w.clock, {
        couponProvider: createMemoryCouponProvider(),
        billingProvider: createMemoryBillingProvider(),
        pixelIngestResolveHostIps: async () => ["93.184.216.34"],
        pixelIngestTransport: async (request) => {
          sent.push(JSON.parse(String(request.body)) as (typeof sent)[number]);
          return { status: 202 };
        },
      });
      const { id } = await composed.core.createTenant({
        host: "commerce",
        shopKey: `pixel-${shadow ? "shadow" : "live"}.example.com`,
      });
      const plan = await composed.core.planProfile(id, pilotProfile);
      await composed.core.applyProfile(id, pilotProfile, plan, lead);
      await composed.billing.recordSubscriptionUpdate(id, { planTier: "growth", status: "active" });
      for (let i = 0; i < 3; i++) {
        const { reviewId } = await composed.core.submitReview(
          id,
          reviewInput({
            content: { title: "Loved it", body: "Keeps my tea warm for hours.", rating: 5 },
            author: { customerId: `px-${i}`, displayName: "Jo", email: `px-${i}@example.com` },
            order: { orderId: `px-order-${i}`, lineItemId: `px-li-${i}` },
            verification: {
              status: "verified_buyer",
              method: "signed_link",
              verifiedAt: w.clock.now(),
            },
          }),
        );
        await composed.core.decide(
          id,
          reviewId,
          { action: "publish", revision: 1 },
          lead,
          `px-publish-${shadow}-${i}`,
        );
      }
      await composed.cro.refreshStoreSummary(id);
      const rendered = await composed.cro.renderBlocks(id, {
        slot: "before_express_checkout",
        cartToken: "cart-pixel",
        cartLines: [],
        subtotal: 5000,
        currencyCode: "USD",
      });
      const { rows } = await w.pool.query<{ key: string }>(
        "select public_key as key from tenant where id = $1",
        [id],
      );
      const handler = createReviewsAppHandler(composed);
      const posted = await handler(
        new Request(`${APP}/v1/${rows[0]?.key}/telemetry`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            sessionToken: SESSION,
            events: [{ type: "review_clicked", productId: "11" }],
          }),
        }),
      );
      expect(posted.status).toBe(204);
      // The forwarder sends in the background.
      await new Promise((resolve) => setTimeout(resolve, 50));
      return {
        blocks: rendered.blocks.length,
        names: sent.flatMap((b) => b.events.map((e) => e.event_name)),
      };
    };
    const live = await run(false);
    expect(live.blocks).toBeGreaterThan(0);
    expect(live.names).toContain("checkout_block_viewed");
    expect(live.names.some((name) => name !== "checkout_block_viewed")).toBe(true);
    expect((await run(true)).names).toEqual([]);
  });

  it("lists the reviews_attribution_summary MCP tool", async () => {
    const tools = await deps.mcp.listTools();
    expect(JSON.stringify(tools)).toContain("reviews_attribution_summary");
  });

  const influencedTotals = async (storeId = tenantId) => {
    const response = await summary(30, storeId);
    expect(response.status).toBe(200);
    const { influencedOrders, influencedRevenueCents } = (await response.json()) as {
      influencedOrders: number;
      influencedRevenueCents: number | null;
    };
    return { influencedOrders, influencedRevenueCents };
  };

  it("keeps revenue out of the summary when orders/paid replays after cancellation", async () => {
    expect((await beacon([{ type: "review_clicked", productId: "44" }])).status).toBe(204);
    const input = {
      id: 9003,
      order_number: 1003,
      created_at: w.clock.now().toISOString(),
      currency: "USD",
      note_attributes: [{ name: "_archway_rev_session", value: SESSION }],
      line_items: [{ id: 5, product_id: 44, price: "12.00", quantity: 1, total_discount: "0" }],
    };
    const paid = async () => {
      w.clock.advance(60_000);
      const response = await orderEvent("orders/paid", input);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        status: "accepted",
        orderId: String(input.id),
      });
    };
    const baseline = await influencedTotals();
    await paid();
    expect(await influencedTotals()).toEqual({
      influencedOrders: baseline.influencedOrders + 1,
      influencedRevenueCents: (baseline.influencedRevenueCents ?? 0) + 1200,
    });
    const cancelled = await orderEvent("orders/cancelled", {
      id: input.id,
      cancelled_at: w.clock.now().toISOString(),
    });
    expect(cancelled.status).toBe(200);
    expect(await influencedTotals()).toEqual(baseline);
    if (process.env.REVIEWS_PAID_REPLAY_BENCH === "1") {
      const samples = [];
      for (let i = -5; i < 101; i++) {
        const start = performance.now();
        await paid();
        if (i >= 0) samples.push(performance.now() - start);
      }
      console.info(JSON.stringify({ phase: "cancelled-paid-replay", samples }));
    } else {
      await paid();
    }
    const replayed = await w.pool.query(
      "select 1 from review_attributed_order where tenant_id=$1 and order_id=$2",
      [tenantId, String(input.id)],
    );
    expect(replayed.rowCount).toBe(0);
    expect(await influencedTotals()).toEqual(baseline);
  });

  const commerceStore = async (shopKey: keyof typeof commerceCredentials) => {
    const store = await deps.core.createTenant({ host: "commerce", shopKey });
    const clicked = await beacon([{ type: "review_clicked", productId: "44" }], store.publicKey);
    expect(clicked.status).toBe(204);
    return {
      id: store.id,
      totals: () => influencedTotals(store.id),
      async deliver(topic: "orders/create" | "orders/cancelled", payload: Record<string, unknown>) {
        const { body, headers } = signedWebhook({
          secret: commerceCredentials[shopKey].clientSecret,
          shopDomain: shopKey,
          topic,
          body: payload,
          triggeredAt: w.clock.now(),
        });
        const response = await app(
          new Request(`${APP}/v1/webhooks/commerce`, { method: "POST", body, headers }),
        );
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ outcome: "processed" });
      },
    };
  };

  it("keeps cancelled orders out of signed Commerce replays without affecting another store", async () => {
    const cancelled = await commerceStore("w2b-commerce.myshopify.com");
    const control = await commerceStore("w2b-control.myshopify.com");
    const order = {
      id: 9004,
      created_at: w.clock.now().toISOString(),
      currency: "USD",
      note_attributes: [{ name: "_archway_rev_session", value: SESSION }],
      line_items: [{ id: 5, product_id: 44, price: "12.00", quantity: 1, total_discount: "0" }],
    };
    const counted = { influencedOrders: 1, influencedRevenueCents: 1200 };
    const empty = { influencedOrders: 0, influencedRevenueCents: null };
    for (const store of [cancelled, control]) {
      await store.deliver("orders/create", order);
      expect(await store.totals()).toEqual(counted);
    }
    w.clock.advance(60_000);
    const cancelledAt = w.clock.now().toISOString();
    await cancelled.deliver("orders/cancelled", { id: order.id, cancelled_at: cancelledAt });
    expect(await cancelled.totals()).toEqual(empty);
    expect(await control.totals()).toEqual(counted);

    // Full and timestamp-only cancellations can precede the first delivery.
    const sparse = { ...order, id: 9006 };
    await cancelled.deliver("orders/cancelled", { id: sparse.id, cancelled_at: cancelledAt });
    await cancelled.deliver("orders/cancelled", { id: 9007, cancelled_at: "not a date" });
    const markers = await w.pool.query(
      "select order_id, recipient_email_enc, recipient_phone_enc from review_request_order where tenant_id=$1 and order_id in ('9006','9007')",
      [cancelled.id],
    );
    expect(markers.rows).toEqual([
      { order_id: "9006", recipient_email_enc: null, recipient_phone_enc: null },
    ]);
    const delayed = { ...order, id: 9005 };
    await cancelled.deliver("orders/cancelled", { ...delayed, cancelled_at: cancelledAt });
    w.clock.advance(60_000);
    await cancelled.deliver("orders/create", order);
    expect(await cancelled.totals()).toEqual(empty);
    w.clock.advance(60_000);
    await cancelled.deliver("orders/create", delayed);
    await cancelled.deliver("orders/create", sparse);
    const { rows } = await w.pool.query(
      `select tenant_id, order_id from review_attributed_order where tenant_id = any($1::uuid[])`,
      [[cancelled.id, control.id]],
    );
    expect(rows).toEqual([{ tenant_id: control.id, order_id: String(order.id) }]);
    expect(await cancelled.totals()).toEqual(empty);
    expect(await control.totals()).toEqual(counted);
    expect(mailProvider.sent).toHaveLength(0);
  });
});
