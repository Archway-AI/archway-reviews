import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createShopifyShellBridgeHandler,
  REVIEWS_SHOPIFY_SHELL_PREFIX,
  signReviewsShopifyShellRequest,
} from "../../src/api/shopify-shell-bridge.ts";
import { ensureManagedShopifyTenant } from "../../src/api/host-oauth.ts";
import {
  parseTelemetryBatch,
  type ArchwayCanonicalEvent,
  type EngagementKind,
} from "../../src/domain/attribution.ts";
import { ReviewError } from "../../src/domain/errors.ts";
import {
  createAttributionService,
  type AttributionService,
} from "../../src/service/attribution.ts";
import {
  eraseReviewAttribution,
  extractReviewAttributionInput,
  recordReviewAttribution,
} from "../../src/service/order-webhook-payload.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createWorld, DAY, MINUTE, type World } from "../support/world.ts";

const KEY = "attribution-session-hash-key-0123456789";
const SESSION_A = "session_aaaaaaaaaaaaaaaa";
const SESSION_B = "session_bbbbbbbbbbbbbbbb";
const SESSION_C = "session_cccccccccccccccc";
const CART = "cart_zzzzzzzz";

let w: World;
let attribution: AttributionService;

beforeAll(async () => {
  w = await createWorld();
  attribution = createAttributionService({ pool: w.pool, clock: w.clock, sessionHashKey: KEY });
});
afterAll(() => w.close());

function batch(
  sessionToken: string,
  events: readonly (readonly [EngagementKind, string])[],
  cartToken?: string,
) {
  return parseTelemetryBatch({
    sessionToken,
    ...(cartToken ? { cartToken } : {}),
    events: events.map(([type, productId]) => ({ type, productId })),
  });
}

function engage(
  service: AttributionService,
  tenantId: string,
  sessionToken: string,
  events: readonly (readonly [EngagementKind, string])[],
  cartToken?: string,
) {
  return service.recordEngagement(tenantId, batch(sessionToken, events, cartToken), w.clock.now());
}

interface OrderLine {
  readonly product: string;
  readonly price: string;
  readonly quantity?: number;
  readonly discount?: string;
}

function order(
  id: number,
  lines: readonly OrderLine[],
  options: {
    readonly session?: string;
    readonly cart?: string;
    readonly currency?: string;
    readonly createdAt?: Date;
    readonly test?: boolean;
  } = {},
) {
  return extractReviewAttributionInput(
    {
      id,
      created_at: (options.createdAt ?? w.clock.now()).toISOString(),
      currency: options.currency ?? "USD",
      ...(options.test ? { test: true } : {}),
      ...(options.cart ? { cart_token: options.cart } : {}),
      note_attributes: options.session
        ? [{ name: "_archway_rev_session", value: options.session }]
        : [],
      line_items: lines.map((line) => ({
        product_id: Number(line.product),
        price: line.price,
        quantity: line.quantity ?? 1,
        total_discount: line.discount ?? "0.00",
      })),
    },
    String(id),
  );
}

async function engagementRows(tenantId: string) {
  const { rows } = await w.pool.query<{ product_id: string; kind: string; event_count: number }>(
    `select product_id, kind, event_count from review_engagement_event
     where tenant_id = $1 order by product_id, kind`,
    [tenantId],
  );
  return rows;
}

async function attributedOrders(tenantId: string) {
  const { rows } = await w.pool.query<{
    order_id: string;
    matched_by: string;
    influenced: boolean;
    influenced_revenue_cents: string;
    currency_code: string;
    product_ids: string[];
  }>(
    `select order_id, matched_by, influenced, influenced_revenue_cents, currency_code, product_ids
     from review_attributed_order where tenant_id = $1 order by order_id`,
    [tenantId],
  );
  return rows.map((row) => ({
    ...row,
    influenced_revenue_cents: Number(row.influenced_revenue_cents),
  }));
}

describe("engagement ingest", () => {
  it("adds repeats to one row per session, product, kind and day", async () => {
    const tenant = await w.tenant();
    await engage(attribution, tenant.id, SESSION_A, [
      ["widget_viewed", "1"],
      ["widget_viewed", "1"],
      ["filter_used", "1"],
      ["widget_viewed", "2"],
    ]);
    await engage(attribution, tenant.id, SESSION_A, [["widget_viewed", "1"]]);
    expect(await engagementRows(tenant.id)).toEqual([
      { product_id: "1", kind: "filter_used", event_count: 1 },
      { product_id: "1", kind: "widget_viewed", event_count: 3 },
      { product_id: "2", kind: "widget_viewed", event_count: 1 },
    ]);
  });

  it("caps a row at 1000 events", async () => {
    const tenant = await w.tenant();
    const twenty = Array.from({ length: 20 }, () => ["media_opened", "9"] as const);
    for (let i = 0; i < 51; i++) await engage(attribution, tenant.id, SESSION_A, twenty);
    expect(await engagementRows(tenant.id)).toEqual([
      { product_id: "9", kind: "media_opened", event_count: 1000 },
    ]);
  });

  it("starts a new row on the next UTC day, by server time", async () => {
    const tenant = await w.tenant();
    await engage(attribution, tenant.id, SESSION_A, [["qa_viewed", "3"]]);
    w.clock.advance(DAY);
    await engage(attribution, tenant.id, SESSION_A, [["qa_viewed", "3"]]);
    const { rows } = await w.pool.query<{ day: string; event_count: number }>(
      "select day::text as day, event_count from review_engagement_event where tenant_id = $1 order by day",
      [tenant.id],
    );
    expect(rows.map((row) => row.event_count)).toEqual([1, 1]);
    expect(new Set(rows.map((row) => row.day)).size).toBe(2);
  });

  it("stores no raw session or cart token, and the hashes differ between shops", async () => {
    const first = await w.tenant();
    const second = await w.tenant();
    for (const tenant of [first, second]) {
      await engage(attribution, tenant.id, SESSION_B, [["review_clicked", "5"]], CART);
      await attribution.recordOrder(
        tenant.id,
        order(777, [{ product: "5", price: "10.00" }], {
          session: SESSION_B,
          cart: CART,
        }),
      );
      await attribution.refreshDailyRollups(tenant.id);
    }
    for (const table of [
      "review_engagement_event",
      "review_attributed_order",
      "review_attribution_daily_rollup",
    ]) {
      const { rows } = await w.pool.query<{ row: string }>(
        `select row_to_json(t)::text as row from ${table} t where tenant_id = any($1::uuid[])`,
        [[first.id, second.id]],
      );
      expect(rows.length).toBe(2);
      for (const { row } of rows) {
        expect(row).not.toContain(SESSION_B);
        expect(row).not.toContain(CART);
      }
    }
    const { rows } = await w.pool.query<{ session_token_hash: string; cart_token_hash: string }>(
      "select session_token_hash, cart_token_hash from review_engagement_event where tenant_id = any($1::uuid[])",
      [[first.id, second.id]],
    );
    expect(new Set(rows.map((row) => row.session_token_hash)).size).toBe(2);
    expect(new Set(rows.map((row) => row.cart_token_hash)).size).toBe(2);
  });

  it("keeps the cart hash once a batch named the cart", async () => {
    const tenant = await w.tenant();
    await engage(attribution, tenant.id, SESSION_C, [["filter_used", "4"]], CART);
    await engage(attribution, tenant.id, SESSION_C, [["filter_used", "4"]]);
    await expect(
      attribution.recordOrder(
        tenant.id,
        order(31, [{ product: "4", price: "1.00" }], { cart: CART }),
      ),
    ).resolves.toEqual({ recorded: true });
  });

  it("sends one canonical event per accepted event and never lets the sink fail the batch", async () => {
    const tenant = await w.tenant();
    const events: ArchwayCanonicalEvent[] = [];
    const recording = createAttributionService({
      pool: w.pool,
      clock: w.clock,
      sessionHashKey: KEY,
      onEvent: (event) => {
        events.push(event);
      },
    });
    await recording.recordEngagement(
      tenant.id,
      parseTelemetryBatch({
        sessionToken: SESSION_A,
        events: [
          { type: "widget_viewed", productId: "gid://shopify/Product/6" },
          {
            type: "review_clicked",
            productId: "6",
            reviewId: "0f8fad5b-d9cb-469f-a165-70867728950e",
            topic: "fit",
          },
        ],
      }),
      w.clock.now(),
    );
    expect(events.map((event) => event.event_name)).toEqual([
      "review_widget_viewed",
      "review_clicked",
    ]);
    const [, clicked] = events;
    expect(clicked).toMatchObject({
      protocol_version: "archway.event.v1",
      tenant_id: tenant.id,
      type: "track",
      occurred_at: w.clock.now().toISOString(),
      source: "server",
      identity: { instance_id: null, user_id: null },
      properties: {
        product_id: "6",
        review_id: "0f8fad5b-d9cb-469f-a165-70867728950e",
        topic: "fit",
      },
    });
    expect(clicked?.identity.session_id).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(events)).not.toContain(SESSION_A);

    for (const onEvent of [
      () => {
        throw new Error("sync sink failure");
      },
      () => Promise.reject(new Error("async sink failure")),
      () => new Promise<void>(() => {}),
    ]) {
      const failing = createAttributionService({
        pool: w.pool,
        clock: w.clock,
        sessionHashKey: KEY,
        onEvent,
      });
      await expect(
        engage(failing, tenant.id, SESSION_A, [["widget_viewed", "6"]]),
      ).resolves.toBeUndefined();
    }
  });

  it("refuses a short hash key", () => {
    expect(() =>
      createAttributionService({ pool: w.pool, clock: w.clock, sessionHashKey: "short" }),
    ).toThrow();
  });
});

describe("order attribution", () => {
  it("attributes an interacted product's lines through the session attribute", async () => {
    const tenant = await w.tenant();
    await engage(attribution, tenant.id, SESSION_A, [
      ["widget_viewed", "1"],
      ["filter_used", "1"],
    ]);
    w.clock.advance(6 * DAY);
    const result = await attribution.recordOrder(
      tenant.id,
      order(
        100,
        [
          { product: "1", price: "19.99", quantity: 2, discount: "5.00" },
          { product: "2", price: "50.00" },
        ],
        { session: SESSION_A },
      ),
    );
    expect(result).toEqual({ recorded: true });
    expect(await attributedOrders(tenant.id)).toEqual([
      {
        order_id: "100",
        matched_by: "session_attribute",
        influenced: true,
        influenced_revenue_cents: 3498,
        currency_code: "USD",
        product_ids: ["1"],
      },
    ]);
  });

  it("attributes through the cart token when the order has no session attribute", async () => {
    const tenant = await w.tenant();
    await engage(attribution, tenant.id, SESSION_B, [["media_opened", "3"]], CART);
    await attribution.recordOrder(
      tenant.id,
      order(200, [{ product: "3", price: "8.00" }], { cart: CART, currency: "CAD" }),
    );
    expect(await attributedOrders(tenant.id)).toMatchObject([
      {
        order_id: "200",
        matched_by: "cart_token",
        influenced: true,
        influenced_revenue_cents: 800,
        currency_code: "CAD",
      },
    ]);
  });

  it("records a view-only order as not influenced, with no revenue", async () => {
    const tenant = await w.tenant();
    await engage(attribution, tenant.id, SESSION_A, [["widget_viewed", "1"]]);
    await attribution.recordOrder(
      tenant.id,
      order(300, [{ product: "1", price: "30.00" }], { session: SESSION_A }),
    );
    expect(await attributedOrders(tenant.id)).toMatchObject([
      { order_id: "300", influenced: false, influenced_revenue_cents: 0, product_ids: ["1"] },
    ]);
  });

  it("counts only the lines of products the session interacted with", async () => {
    const tenant = await w.tenant();
    await engage(attribution, tenant.id, SESSION_A, [
      ["qa_viewed", "1"],
      ["widget_viewed", "2"],
    ]);
    await attribution.recordOrder(
      tenant.id,
      order(
        400,
        [
          { product: "1", price: "10.00" },
          { product: "2", price: "99.00" },
          { product: "1", price: "2.50", quantity: 2 },
        ],
        { session: SESSION_A },
      ),
    );
    expect(await attributedOrders(tenant.id)).toMatchObject([
      {
        order_id: "400",
        influenced: true,
        influenced_revenue_cents: 1500,
        product_ids: ["1", "2"],
      },
    ]);
  });

  it("records nothing when the session engaged only with other products", async () => {
    const tenant = await w.tenant();
    await engage(attribution, tenant.id, SESSION_A, [["review_clicked", "9"]]);
    const result = await attribution.recordOrder(
      tenant.id,
      order(500, [{ product: "1", price: "10.00" }], { session: SESSION_A }),
    );
    expect(result).toEqual({ recorded: false });
    expect(await attributedOrders(tenant.id)).toEqual([]);
  });

  it("records nothing when the engagement is older than 7 days", async () => {
    const tenant = await w.tenant();
    await engage(attribution, tenant.id, SESSION_A, [["filter_used", "1"]]);
    w.clock.advance(7 * DAY + MINUTE);
    const result = await attribution.recordOrder(
      tenant.id,
      order(600, [{ product: "1", price: "10.00" }], { session: SESSION_A }),
    );
    expect(result).toEqual({ recorded: false });
  });

  it("uses the order's own time, so a late delivery still matches the window", async () => {
    const tenant = await w.tenant();
    await engage(attribution, tenant.id, SESSION_A, [["filter_used", "1"]]);
    const placedAt = new Date(w.clock.now().getTime() + DAY);
    w.clock.advance(10 * DAY);
    const result = await attribution.recordOrder(
      tenant.id,
      order(650, [{ product: "1", price: "10.00" }], { session: SESSION_A, createdAt: placedAt }),
    );
    expect(result).toEqual({ recorded: true });
  });

  it("does not attribute an order older than 30 days to engagement that came after it", async () => {
    const tenant = await w.tenant();
    const placedAt = new Date(w.clock.now().getTime() - 45 * DAY);
    w.clock.advance(MINUTE);
    await engage(attribution, tenant.id, SESSION_A, [["filter_used", "1"]]);
    const result = await attribution.recordOrder(
      tenant.id,
      order(660, [{ product: "1", price: "10.00" }], { session: SESSION_A, createdAt: placedAt }),
    );
    expect(result).toEqual({ recorded: false });
    expect(await attributedOrders(tenant.id)).toEqual([]);
  });

  it("does not attribute an order dated in the future", async () => {
    const tenant = await w.tenant();
    await engage(attribution, tenant.id, SESSION_A, [["filter_used", "1"]]);
    const placedAt = new Date(w.clock.now().getTime() + 10 * MINUTE);
    const result = await attribution.recordOrder(
      tenant.id,
      order(661, [{ product: "1", price: "10.00" }], { session: SESSION_A, createdAt: placedAt }),
    );
    expect(result).toEqual({ recorded: false });
  });

  it("uses now for an order with no timestamp", async () => {
    const tenant = await w.tenant();
    await engage(attribution, tenant.id, SESSION_A, [["filter_used", "1"]]);
    const input = {
      ...order(662, [{ product: "1", price: "10.00" }], { session: SESSION_A }),
      orderedAt: null,
    };
    expect(await attribution.recordOrder(tenant.id, input)).toEqual({ recorded: true });
  });

  it("stores revenue in the minor units of the order currency", async () => {
    const tenant = await w.tenant();
    await engage(attribution, tenant.id, SESSION_A, [["filter_used", "1"]]);
    await engage(attribution, tenant.id, SESSION_B, [["filter_used", "1"]]);
    await engage(attribution, tenant.id, SESSION_C, [["filter_used", "1"]]);
    const lines = [{ product: "1", price: "1500" }];
    await attribution.recordOrder(
      tenant.id,
      order(670, lines, { session: SESSION_A, currency: "JPY" }),
    );
    await attribution.recordOrder(
      tenant.id,
      order(671, [{ product: "1", price: "19.990" }], { session: SESSION_B, currency: "KWD" }),
    );
    await attribution.recordOrder(
      tenant.id,
      order(672, [{ product: "1", price: "19.99" }], { session: SESSION_C, currency: "USD" }),
    );
    expect(
      (await attributedOrders(tenant.id)).map((row) => [
        row.currency_code,
        row.influenced_revenue_cents,
      ]),
    ).toEqual([
      ["JPY", 1500],
      ["KWD", 19_990],
      ["USD", 1999],
    ]);
  });

  it("removes an order's attribution and recounts its rollup day", async () => {
    w.clock.set("2026-12-10T12:00:00.000Z");
    const tenant = await w.tenant();
    await engage(attribution, tenant.id, SESSION_A, [["filter_used", "1"]]);
    await engage(attribution, tenant.id, SESSION_B, [["filter_used", "1"]]);
    await attribution.recordOrder(
      tenant.id,
      order(680, [{ product: "1", price: "10.00" }], { session: SESSION_A }),
    );
    await attribution.recordOrder(
      tenant.id,
      order(681, [{ product: "1", price: "5.00" }], { session: SESSION_B }),
    );
    expect(await attribution.summary(tenant.id, 1)).toMatchObject({
      influencedOrders: 2,
      influencedRevenueCents: 1500,
    });

    expect(await attribution.removeOrders(tenant.id, ["680", "no-such-order"])).toEqual({
      removed: 1,
    });
    expect((await attributedOrders(tenant.id)).map((row) => row.order_id)).toEqual(["681"]);
    // Read the rollup as stored, with no refresh in between.
    const { rows } = await w.pool.query<{ influenced_orders: number; influenced_revenue: object }>(
      `select influenced_orders, influenced_revenue from review_attribution_daily_rollup
       where tenant_id = $1`,
      [tenant.id],
    );
    expect(rows).toEqual([{ influenced_orders: 1, influenced_revenue: { USD: 500 } }]);
    expect(await attribution.removeOrders(tenant.id, ["680"])).toEqual({ removed: 0 });
    expect(await attribution.removeOrders(tenant.id, [])).toEqual({ removed: 0 });
  });

  it("never attributes a cancelled or voided order", async () => {
    const tenant = await w.tenant();
    await engage(attribution, tenant.id, SESSION_A, [["filter_used", "1"]]);
    const payload = (id: number, extra: Record<string, unknown> = {}) =>
      extractReviewAttributionInput(
        {
          id,
          created_at: w.clock.now().toISOString(),
          currency: "USD",
          note_attributes: [{ name: "_archway_rev_session", value: SESSION_A }],
          line_items: [{ product_id: 1, price: "10.00", quantity: 1, total_discount: "0.00" }],
          ...extra,
        },
        String(id),
      );
    const cancelled = payload(690, { cancelled_at: w.clock.now().toISOString() });
    const voided = payload(691, { financial_status: "voided" });
    expect(await attribution.recordOrder(tenant.id, cancelled)).toEqual({ recorded: false });
    expect(await attribution.recordOrder(tenant.id, voided)).toEqual({ recorded: false });
    expect(await attributedOrders(tenant.id)).toEqual([]);
    expect(await attribution.recordOrder(tenant.id, payload(692))).toEqual({ recorded: true });
  });

  it("counts an order delivered twice once", async () => {
    const tenant = await w.tenant();
    await engage(attribution, tenant.id, SESSION_A, [["filter_used", "1"]]);
    const input = order(700, [{ product: "1", price: "10.00" }], { session: SESSION_A });
    expect(await attribution.recordOrder(tenant.id, input)).toEqual({ recorded: true });
    expect(await attribution.recordOrder(tenant.id, input)).toEqual({ recorded: false });
    expect(await attributedOrders(tenant.id)).toHaveLength(1);
  });

  it("skips test orders and orders with no session or cart", async () => {
    const tenant = await w.tenant();
    await engage(attribution, tenant.id, SESSION_A, [["filter_used", "1"]], CART);
    const lines = [{ product: "1", price: "10.00" }];
    expect(
      await attribution.recordOrder(
        tenant.id,
        order(800, lines, { session: SESSION_A, test: true }),
      ),
    ).toEqual({ recorded: false });
    expect(await attribution.recordOrder(tenant.id, order(801, lines))).toEqual({
      recorded: false,
    });
    expect(await attributedOrders(tenant.id)).toEqual([]);
  });

  it("never fails the webhook when attribution throws", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(
        recordReviewAttribution(
          {
            recordOrder: () => Promise.reject(new Error("database down")),
          },
          "tenant",
          { id: 1 },
          "1",
        ),
      ).resolves.toBeUndefined();
      expect(error).toHaveBeenCalledWith("Review attribution failed");
    } finally {
      error.mockRestore();
    }
  });
});

describe("rollups and summary", () => {
  it("sums engagement and orders per UTC day, with rates and multi-currency nulls", async () => {
    w.clock.set("2026-12-10T12:00:00.000Z");
    const tenant = await w.tenant();
    // Day 1: A views and filters, B only views, C opens media without a view.
    await engage(attribution, tenant.id, SESSION_A, [
      ["widget_viewed", "1"],
      ["widget_viewed", "1"],
      ["filter_used", "1"],
    ]);
    await engage(attribution, tenant.id, SESSION_B, [["widget_viewed", "1"]]);
    await engage(attribution, tenant.id, SESSION_C, [["media_opened", "2"]]);
    await attribution.recordOrder(
      tenant.id,
      order(1, [{ product: "1", price: "20.00" }], { session: SESSION_A }),
    );
    await attribution.recordOrder(
      tenant.id,
      order(2, [{ product: "1", price: "20.00" }], { session: SESSION_B }),
    );
    const dayOne = w.clock.now();

    // Day 2: A comes back, views and reads Q&A, and orders in EUR.
    w.clock.advance(DAY);
    await engage(attribution, tenant.id, SESSION_A, [
      ["widget_viewed", "1"],
      ["qa_viewed", "1"],
    ]);
    await attribution.recordOrder(
      tenant.id,
      order(3, [{ product: "1", price: "15.00" }], { session: SESSION_A, currency: "EUR" }),
    );

    const both = await attribution.summary(tenant.id, 2);
    expect(both).toEqual({
      days: 2,
      from: "2026-12-10",
      to: "2026-12-11",
      widgetViews: 4,
      viewingSessions: 3,
      interactingSessions: 3,
      interactions: { filterUses: 1, mediaOpens: 1, qaViews: 1, reviewClicks: 0 },
      interactionRate: 1,
      influencedOrders: 2,
      viewOnlyOrders: 1,
      influencedRevenueCents: null,
      currencyCode: null,
      influencedRevenueByCurrency: [
        { currencyCode: "USD", cents: 2000 },
        { currencyCode: "EUR", cents: 1500 },
      ],
      influencedConversionRate: 0.6667,
      attributionWindowDays: 7,
      method: "interaction_within_7_days_engaged_line_items",
    });

    const today = await attribution.summary(tenant.id, 1);
    expect(today).toMatchObject({
      from: "2026-12-11",
      to: "2026-12-11",
      viewingSessions: 1,
      interactingSessions: 1,
      influencedOrders: 1,
      influencedRevenueCents: 1500,
      currencyCode: "EUR",
      influencedConversionRate: 1,
    });

    // An order placed on day 1 that arrives today refreshes day 1 again.
    w.clock.advance(MINUTE);
    await attribution.recordOrder(
      tenant.id,
      order(4, [{ product: "2", price: "4.00" }], { session: SESSION_C, createdAt: dayOne }),
    );
    expect(await attribution.summary(tenant.id, 2)).toMatchObject({
      influencedOrders: 3,
      influencedRevenueByCurrency: [
        { currencyCode: "USD", cents: 2400 },
        { currencyCode: "EUR", cents: 1500 },
      ],
    });
  });

  it("refreshes only days that changed, and repeats to the same rows", async () => {
    w.clock.set("2026-12-10T12:00:00.000Z");
    const tenant = await w.tenant();
    await engage(attribution, tenant.id, SESSION_A, [["filter_used", "1"]]);
    expect(await attribution.refreshDailyRollups(tenant.id)).toEqual({ refreshedDays: 1 });
    const before = await attribution.summary(tenant.id, 7);
    w.clock.advance(10 * MINUTE);
    // The first pass rereads the 5 minutes before the last refresh, for late commits.
    expect(await attribution.refreshDailyRollups(tenant.id)).toEqual({ refreshedDays: 1 });
    expect(await attribution.refreshDailyRollups(tenant.id)).toEqual({ refreshedDays: 0 });
    expect(await attribution.summary(tenant.id, 7)).toEqual(before);
  });

  it("still rolls up today after a cancelled order recounts yesterday", async () => {
    w.clock.set("2026-12-10T12:00:00.000Z");
    const tenant = await w.tenant();
    await engage(attribution, tenant.id, SESSION_A, [["filter_used", "1"]]);
    await attribution.recordOrder(
      tenant.id,
      order(901, [{ product: "1", price: "10.00" }], { session: SESSION_A }),
    );
    expect(await attribution.refreshDailyRollups(tenant.id)).toEqual({ refreshedDays: 1 });

    // Today: engagement and an order that no refresh has read yet.
    w.clock.advance(DAY);
    await engage(attribution, tenant.id, SESSION_B, [["filter_used", "1"]]);
    await attribution.recordOrder(
      tenant.id,
      order(902, [{ product: "1", price: "7.00" }], { session: SESSION_B }),
    );
    // An hour later yesterday's order is cancelled, and its recount stamps yesterday's rollup.
    w.clock.advance(60 * MINUTE);
    expect(await attribution.removeOrders(tenant.id, ["901"])).toEqual({ removed: 1 });

    expect(await attribution.summary(tenant.id, 1)).toMatchObject({
      from: "2026-12-11",
      interactingSessions: 1,
      influencedOrders: 1,
      influencedRevenueCents: 700,
    });
    expect(await attribution.summary(tenant.id, 2)).toMatchObject({
      interactingSessions: 2,
      influencedOrders: 1,
      influencedRevenueCents: 700,
    });
  });

  describe("per-tenant rollup watermark", () => {
    async function watermark(tenantId: string): Promise<Date | null> {
      const { rows } = await w.pool.query<{ watermark: Date }>(
        "select watermark_at as watermark from attribution_rollup_state where tenant_id = $1",
        [tenantId],
      );
      return rows[0]?.watermark ?? null;
    }

    async function rollupDays(tenantId: string) {
      const { rows } = await w.pool.query<{
        day: string;
        refreshedAt: Date;
        influencedOrders: number;
        interactingSessions: number;
      }>(
        `select day::text as day, refreshed_at as "refreshedAt",
           influenced_orders as "influencedOrders", interacting_sessions as "interactingSessions"
         from review_attribution_daily_rollup where tenant_id = $1 order by day`,
        [tenantId],
      );
      return rows;
    }

    it("stores the watermark on the first pass, and the next pass refreshes no day", async () => {
      w.clock.set("2026-12-10T12:00:00.000Z");
      const tenant = await w.tenant();
      await engage(attribution, tenant.id, SESSION_A, [["filter_used", "1"]]);
      expect(await watermark(tenant.id)).toBeNull();
      expect(await attribution.refreshDailyRollups(tenant.id)).toEqual({ refreshedDays: 1 });
      const stored = await watermark(tenant.id);
      expect(stored).not.toBeNull();
      expect(stored!.getTime()).toBeLessThanOrEqual(w.clock.now().getTime());

      // A row stamped before the watermark is never read again. The old pass rescanned 40 days
      // on every tick and would have rolled this day up.
      await w.pool.query(
        `insert into review_engagement_event
           (tenant_id, day, session_token_hash, product_id, kind, event_count, first_at, last_at,
            received_at)
         values ($1, '2026-11-20', repeat('a', 64), '1', 'widget_viewed', 1, $2, $2, $2)`,
        [tenant.id, new Date("2026-11-20T12:00:00.000Z")],
      );
      expect(await attribution.refreshDailyRollups(tenant.id)).toEqual({ refreshedDays: 0 });
      w.clock.advance(MINUTE);
      expect(await attribution.refreshDailyRollups(tenant.id)).toEqual({ refreshedDays: 0 });
      expect((await rollupDays(tenant.id)).map((row) => row.day)).toEqual(["2026-12-10"]);
    });

    it("never moves the watermark back when a pass that started earlier saves last", async () => {
      w.clock.set("2026-12-10T12:00:00.000Z");
      const tenant = await w.tenant();
      await engage(attribution, tenant.id, SESSION_A, [["filter_used", "1"]]);
      await attribution.refreshDailyRollups(tenant.id);
      const stored = await watermark(tenant.id);
      expect(stored).not.toBeNull();

      // A concurrent pass that read its clock an hour earlier commits after the first one.
      w.clock.set("2026-12-10T11:00:00.000Z");
      await attribution.refreshDailyRollups(tenant.id);
      expect(await watermark(tenant.id)).toEqual(stored);
    });

    it("refreshes only the day of a new event or a new attributed order", async () => {
      w.clock.set("2026-12-10T12:00:00.000Z");
      const tenant = await w.tenant();
      await engage(attribution, tenant.id, SESSION_A, [["filter_used", "1"]]);
      const placedOnDayOne = w.clock.now();
      expect(await attribution.refreshDailyRollups(tenant.id)).toEqual({ refreshedDays: 1 });
      // Once its 5 minutes pass, a day is read once more for late commits, then never again.
      w.clock.advance(10 * MINUTE);
      expect(await attribution.refreshDailyRollups(tenant.id)).toEqual({ refreshedDays: 1 });
      expect(await attribution.refreshDailyRollups(tenant.id)).toEqual({ refreshedDays: 0 });

      w.clock.advance(2 * DAY);
      await engage(attribution, tenant.id, SESSION_B, [["qa_viewed", "1"]]);
      expect(await attribution.refreshDailyRollups(tenant.id)).toEqual({ refreshedDays: 1 });
      const [dayOne] = await rollupDays(tenant.id);

      // An order placed on day one arrives now: only day one is recounted.
      w.clock.advance(MINUTE);
      await attribution.recordOrder(
        tenant.id,
        order(950, [{ product: "1", price: "9.00" }], {
          session: SESSION_A,
          createdAt: placedOnDayOne,
        }),
      );
      expect(await attribution.refreshDailyRollups(tenant.id)).toEqual({ refreshedDays: 1 });
      const days = await rollupDays(tenant.id);
      expect(days.map((row) => [row.day, row.influencedOrders])).toEqual([
        ["2026-12-10", 1],
        ["2026-12-12", 0],
      ]);
      expect(days[0]!.refreshedAt.getTime()).toBeGreaterThan(dayOne!.refreshedAt.getTime());
    });

    it("recounts a cancelled order's older day at once and leaves the watermark alone", async () => {
      w.clock.set("2026-12-10T12:00:00.000Z");
      const tenant = await w.tenant();
      await engage(attribution, tenant.id, SESSION_A, [["filter_used", "1"]]);
      await attribution.recordOrder(
        tenant.id,
        order(960, [{ product: "1", price: "10.00" }], { session: SESSION_A }),
      );
      expect(await attribution.refreshDailyRollups(tenant.id)).toEqual({ refreshedDays: 1 });
      w.clock.advance(10 * MINUTE);
      expect(await attribution.refreshDailyRollups(tenant.id)).toEqual({ refreshedDays: 1 });

      w.clock.advance(3 * DAY);
      await engage(attribution, tenant.id, SESSION_B, [["filter_used", "1"]]);
      await attribution.recordOrder(
        tenant.id,
        order(961, [{ product: "1", price: "7.00" }], { session: SESSION_B }),
      );
      expect(await attribution.refreshDailyRollups(tenant.id)).toEqual({ refreshedDays: 1 });
      const before = await watermark(tenant.id);

      w.clock.advance(60 * MINUTE);
      await engage(attribution, tenant.id, SESSION_C, [["media_opened", "1"]]);
      expect(await attribution.removeOrders(tenant.id, ["960"])).toEqual({ removed: 1 });
      expect(await watermark(tenant.id)).toEqual(before);
      expect((await rollupDays(tenant.id)).map((row) => [row.day, row.influencedOrders])).toEqual([
        ["2026-12-10", 0],
        ["2026-12-13", 1],
      ]);

      // Today's new engagement is still rolled up; the recounted older day is not read again.
      expect(await attribution.refreshDailyRollups(tenant.id)).toEqual({ refreshedDays: 1 });
      expect(
        (await rollupDays(tenant.id)).map((row) => [row.day, row.interactingSessions]),
      ).toEqual([
        ["2026-12-10", 1],
        ["2026-12-13", 2],
      ]);
    });

    it("keeps the watermark while a capped pass leaves a backlog, then advances it", async () => {
      w.clock.set("2026-12-10T12:00:00.000Z");
      const tenant = await w.tenant();
      // A worker outage: orders placed on 60 different days, each attributed within 30 days.
      await w.pool.query(
        `insert into review_attributed_order
           (tenant_id, order_id, ordered_at, matched_by, influenced, influenced_revenue_cents,
            currency_code, product_ids, attributed_at)
         select $1, 'backlog-' || k, placed, 'session_attribute', true, 100, 'USD', '{1}',
           least($2::timestamptz - interval '1 hour', placed + interval '25 days')
         from generate_series(0, 59) as k,
           lateral (select $2::timestamptz - make_interval(days => k) as placed) p`,
        [tenant.id, w.clock.now()],
      );
      expect(await attribution.refreshDailyRollups(tenant.id)).toEqual({ refreshedDays: 45 });
      expect(await watermark(tenant.id)).toBeNull();
      w.clock.advance(MINUTE);
      expect(await attribution.refreshDailyRollups(tenant.id)).toEqual({ refreshedDays: 15 });
      expect(await watermark(tenant.id)).not.toBeNull();
      expect(await rollupDays(tenant.id)).toHaveLength(60);
      w.clock.advance(MINUTE);
      expect(await attribution.refreshDailyRollups(tenant.id)).toEqual({ refreshedDays: 0 });
    });
  });

  it("refuses a range that is not 1 to 90 whole days", async () => {
    const tenant = await w.tenant();
    for (const days of [0, 91, 1.5, Number.NaN]) {
      await expect(attribution.summary(tenant.id, days)).rejects.toMatchObject({
        code: "invalid_command",
      });
    }
    await expect(attribution.summary(tenant.id, 0)).rejects.toBeInstanceOf(ReviewError);
  });
});

describe("retention", () => {
  it("deletes engagement after 40 days and attributed orders after 90", async () => {
    w.clock.set("2026-12-01T12:00:00.000Z");
    const tenant = await w.tenant();
    await engage(attribution, tenant.id, SESSION_A, [["filter_used", "1"]]);
    await attribution.recordOrder(
      tenant.id,
      order(1, [{ product: "1", price: "1.00" }], { session: SESSION_A }),
    );

    w.clock.advance(40 * DAY);
    expect(await attribution.purgeExpired(tenant.id)).toEqual({
      engagementRows: 0,
      attributedOrders: 0,
    });
    w.clock.advance(DAY);
    expect(await attribution.purgeExpired(tenant.id)).toEqual({
      engagementRows: 1,
      attributedOrders: 0,
    });
    expect(await attributedOrders(tenant.id)).toHaveLength(1);
    w.clock.advance(50 * DAY);
    expect(await attribution.purgeExpired(tenant.id)).toEqual({
      engagementRows: 0,
      attributedOrders: 1,
    });
    expect(await engagementRows(tenant.id)).toEqual([]);
    expect(await attributedOrders(tenant.id)).toEqual([]);
  });
});

describe("as the strict reviews_app role", () => {
  let appPool: pg.Pool;
  beforeAll(async () => {
    appPool = await reviewsAppPool(w.pool);
  });
  afterAll(() => appPool.end());

  it.each(["commerce", "shopify"] as const)(
    "honors stored order exclusions and waits for a racing cancellation under RLS on %s",
    async (host) => {
      const { id } = await w.core.createTenant({
        host,
        shopKey: `attribution-${host}.example.com`,
      });
      const other = await w.tenant();
      const strict = createAttributionService({
        pool: appPool,
        clock: w.clock,
        sessionHashKey: KEY,
      });
      for (const key of [id, other.id])
        await engage(strict, key, SESSION_A, [["review_clicked", "11"]]);
      const record = (n: number, tenantId = id) =>
        strict.recordOrder(
          tenantId,
          order(n, [{ product: "11", price: "6.95" }], { session: SESSION_A }),
        );
      await w.pool.query(
        `insert into review_request_order
           (tenant_id, order_id, created_at, updated_at, revoked_at, is_test_order)
         values ($1,'30',$2,$2,null,false), ($1,'31',$2,$2,$2,false), ($1,'32',$2,$2,null,true)`,
        [id, w.clock.now()],
      );
      expect(await record(31)).toEqual({ recorded: false });
      expect(await record(32)).toEqual({ recorded: false });
      let pending: Promise<unknown> | undefined;
      await withTenantTransaction(appPool, id, async (db) => {
        await db.query(
          "update review_request_order set cancelled_at=$2 where tenant_id=$1 and order_id='30'",
          [id, w.clock.now()],
        );
        pending = record(30);
        await expect
          .poll(
            async () =>
              (
                await db.query(
                  "select 1 from pg_locks where not granted and pg_backend_pid()=any(pg_blocking_pids(pid)) limit 1",
                )
              ).rowCount,
          )
          .toBe(1);
      });
      expect(await pending).toEqual({ recorded: false });
      expect(await record(30)).toEqual({ recorded: false });
      expect(await record(30, other.id)).toEqual({ recorded: true });
      expect(await strict.summary(id, 30)).toMatchObject({ influencedOrders: 0 });
      expect(await strict.summary(other.id, 30)).toMatchObject({
        influencedOrders: 1,
        influencedRevenueCents: 695,
      });
    },
  );

  it("ingests, attributes once, rolls up, summarizes and purges under RLS", async () => {
    w.clock.set("2026-12-01T12:00:00.000Z");
    const tenant = await w.tenant();
    const other = await w.tenant();
    const strict = createAttributionService({ pool: appPool, clock: w.clock, sessionHashKey: KEY });
    await engage(strict, tenant.id, SESSION_A, [["filter_used", "1"]], CART);
    await engage(strict, tenant.id, SESSION_A, [["filter_used", "1"]]);
    const input = order(9, [{ product: "1", price: "12.00" }], { session: SESSION_A });
    expect(await strict.recordOrder(tenant.id, input)).toEqual({ recorded: true });
    expect(await strict.recordOrder(tenant.id, input)).toEqual({ recorded: false });
    // The other tenant cannot see the first tenant's engagement.
    expect(await strict.recordOrder(other.id, input)).toEqual({ recorded: false });

    expect(await strict.summary(tenant.id, 30)).toMatchObject({
      interactingSessions: 1,
      interactions: { filterUses: 2 },
      influencedOrders: 1,
      influencedRevenueCents: 1200,
      currencyCode: "USD",
    });
    expect(await strict.summary(other.id, 30)).toMatchObject({
      interactingSessions: 0,
      influencedOrders: 0,
    });

    w.clock.advance(91 * DAY);
    expect(await strict.purgeExpired(tenant.id)).toEqual({
      engagementRows: 1,
      attributedOrders: 1,
    });
  });
});

describe("the Shopify shell bridge order hook", () => {
  it("attributes orders/create and orders/paid of one order once", async () => {
    w.clock.set("2026-12-01T12:00:00.000Z");
    const secret = "shell-bridge-secret-0123456789abcdef";
    const shopDomain = "w2b-attribution.myshopify.com";
    const tenantId = await ensureManagedShopifyTenant(w.pool, shopDomain, w.clock.now());
    if (!tenantId) throw new Error("no tenant");
    await engage(attribution, tenantId, SESSION_A, [["review_clicked", "11"]]);
    const handler = createShopifyShellBridgeHandler({
      secret,
      pool: w.pool,
      clock: w.clock,
      core: {} as never,
      requests: { recordOrderCreated: async () => {} } as never,
      cro: { recordOrderAttribution: async () => ({ recorded: 0 }) } as never,
      attribution,
    });
    const orderBody = JSON.stringify({
      id: 4242,
      order_number: 1,
      created_at: w.clock.now().toISOString(),
      currency: "USD",
      note_attributes: [{ name: "_archway_rev_session", value: SESSION_A }],
      line_items: [{ id: 1, product_id: 11, price: "7.25", quantity: 2, total_discount: "0.50" }],
    });
    let nonce = 0;
    const send = (topic: string) => {
      const pathname = `${REVIEWS_SHOPIFY_SHELL_PREFIX}/order-event`;
      const rawBody = JSON.stringify({ shopDomain, shopId: "777001", topic, body: orderBody });
      const timestamp = String(Math.floor(w.clock.now().getTime() / 1000));
      const nonceHex = (nonce += 1).toString(16).padStart(32, "0");
      return handler(
        new Request(`https://reviews.example.org${pathname}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-archway-timestamp": timestamp,
            "x-archway-nonce": nonceHex,
            "x-archway-signature": signReviewsShopifyShellRequest(secret, {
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
    expect((await send("orders/create")).status).toBe(200);
    expect((await send("orders/paid")).status).toBe(200);
    expect(await attributedOrders(tenantId)).toMatchObject([
      { order_id: "4242", influenced: true, influenced_revenue_cents: 1400 },
    ]);
  });

  async function bridgeFixture(shopDomain: string, shopId: string) {
    w.clock.set("2026-12-01T12:00:00.000Z");
    const secret = "shell-bridge-secret-0123456789abcdef";
    const tenantId = await ensureManagedShopifyTenant(w.pool, shopDomain, w.clock.now());
    if (!tenantId) throw new Error("no tenant");
    await engage(attribution, tenantId, SESSION_A, [["review_clicked", "11"]]);
    await engage(attribution, tenantId, SESSION_B, [["review_clicked", "11"]]);
    await attribution.recordOrder(
      tenantId,
      order(5001, [{ product: "11", price: "10.00" }], { session: SESSION_A }),
    );
    await attribution.recordOrder(
      tenantId,
      order(5002, [{ product: "11", price: "20.00" }], { session: SESSION_B }),
    );
    await attribution.refreshDailyRollups(tenantId);
    const handler = createShopifyShellBridgeHandler({
      secret,
      pool: w.pool,
      clock: w.clock,
      core: {
        redactionOrderIds: async () => [],
        eraseReviewsForCustomer: async () => [],
        eraseReviewsForEmail: async () => [],
        eraseReviewsForOrders: async () => [],
        finalizePendingErasures: async () => {},
      } as never,
      requests: {
        handleOrderCancelled: async () => {},
        recoverRedactionTargets: async () => ({ orderIds: [], emails: [] }),
        handleCustomerRedact: async (
          _tenantId: string,
          _customerId: string,
          _emails: string[],
          orderIds: string[],
          hooks: { onOrdersScrubbed: (db: unknown, ids: string[]) => Promise<void> },
        ) => {
          await withTenantTransaction(w.pool, tenantId, (db) =>
            hooks.onOrdersScrubbed(db, orderIds),
          );
          return { scrubbedOrderIds: orderIds };
        },
      } as never,
      cro: { recordOrderAttribution: async () => ({ recorded: 0 }) } as never,
      attribution,
    });
    let nonce = 0;
    const send = (action: string, payload: Record<string, unknown>) => {
      const pathname = `${REVIEWS_SHOPIFY_SHELL_PREFIX}/${action}`;
      const rawBody = JSON.stringify({ shopDomain, shopId, ...payload });
      const timestamp = String(Math.floor(w.clock.now().getTime() / 1000));
      const nonceHex = (nonce += 1).toString(16).padStart(32, "0");
      return handler(
        new Request(`https://reviews.example.org${pathname}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-archway-timestamp": timestamp,
            "x-archway-nonce": nonceHex,
            "x-archway-signature": signReviewsShopifyShellRequest(secret, {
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
    const rollupOrders = async () => {
      const { rows } = await w.pool.query<{ influenced_orders: number }>(
        "select influenced_orders from review_attribution_daily_rollup where tenant_id = $1",
        [tenantId],
      );
      return rows.map((row) => row.influenced_orders);
    };
    return { tenantId, send, rollupOrders };
  }

  it("drops a cancelled order's attribution and recounts the rollup", async () => {
    const { tenantId, send, rollupOrders } = await bridgeFixture(
      "w2b-cancel.myshopify.com",
      "777002",
    );
    expect(await rollupOrders()).toEqual([2]);
    const cancelled = await send("order-event", {
      topic: "orders/cancelled",
      body: JSON.stringify({ id: 5001, cancelled_at: w.clock.now().toISOString() }),
    });
    expect(cancelled.status).toBe(200);
    expect((await attributedOrders(tenantId)).map((row) => row.order_id)).toEqual(["5002"]);
    expect(await rollupOrders()).toEqual([1]);
  });

  it("deletes a redacted customer's attributed orders and recounts the rollup", async () => {
    const { tenantId, send, rollupOrders } = await bridgeFixture(
      "w2b-redact.myshopify.com",
      "777003",
    );
    const redacted = await send("redact-customer", {
      customerId: "9001",
      email: "buyer@example.com",
      ordersToRedact: ["5001"],
    });
    expect(redacted.status).toBe(200);
    expect((await attributedOrders(tenantId)).map((row) => row.order_id)).toEqual(["5002"]);
    expect(await rollupOrders()).toEqual([1]);
  });
});

describe("tenant lifecycle", () => {
  async function rollupRows(tenantId: string) {
    const { rows } = await w.pool.query<{
      day: string;
      interacting_sessions: number;
      influenced_orders: number;
      refreshed_at: Date;
    }>(
      `select day::text as day, interacting_sessions, influenced_orders, refreshed_at
       from review_attribution_daily_rollup where tenant_id = $1 order by day`,
      [tenantId],
    );
    return rows;
  }

  async function snapshot(tenantId: string) {
    return {
      engagement: await engagementRows(tenantId),
      orders: await attributedOrders(tenantId),
      rollups: await rollupRows(tenantId),
    };
  }

  const ordersByDay = async (tenantId: string) =>
    (await rollupRows(tenantId)).map((row) => [row.day, row.influenced_orders]);

  const setLifecycle = (tenantId: string, state: "uninstalled" | "redacting") =>
    w.pool.query(
      state === "uninstalled"
        ? "update tenant set uninstalled_at = $2 where id = $1"
        : "update tenant set uninstalled_at = $2, redact_requested_at = $2 where id = $1",
      [tenantId, w.clock.now()],
    );

  for (const lifecycle of ["uninstalled", "redacting"] as const) {
    it(`writes nothing and forwards no event for a ${lifecycle} tenant`, async () => {
      w.clock.set("2026-12-10T12:00:00.000Z");
      const tenant = await w.tenant();
      const events: ArchwayCanonicalEvent[] = [];
      const recording = createAttributionService({
        pool: w.pool,
        clock: w.clock,
        sessionHashKey: KEY,
        onEvent: (event) => {
          events.push(event);
        },
      });
      await engage(recording, tenant.id, SESSION_A, [["filter_used", "1"]]);
      await recording.recordOrder(
        tenant.id,
        order(910, [{ product: "1", price: "10.00" }], { session: SESSION_A }),
      );
      await recording.refreshDailyRollups(tenant.id);
      const before = await snapshot(tenant.id);
      expect(before.orders).toHaveLength(1);
      expect(events).toHaveLength(1);

      await setLifecycle(tenant.id, lifecycle);
      w.clock.advance(MINUTE);
      await engage(recording, tenant.id, SESSION_B, [["review_clicked", "1"]]);
      expect(
        await recording.recordOrder(
          tenant.id,
          order(911, [{ product: "1", price: "5.00" }], { session: SESSION_A }),
        ),
      ).toEqual({ recorded: false });
      expect(await recording.removeOrders(tenant.id, ["910"])).toEqual({ removed: 0 });
      expect(await recording.refreshDailyRollups(tenant.id)).toEqual({ refreshedDays: 0 });
      w.clock.advance(91 * DAY);
      expect(await recording.purgeExpired(tenant.id)).toEqual({
        engagementRows: 0,
        attributedOrders: 0,
      });
      expect(events).toHaveLength(1);
      expect(await snapshot(tenant.id)).toEqual(before);
    });
  }

  /** Engagement on day 1, an order on day 2, and both days rolled up. */
  async function twoDays() {
    w.clock.set("2026-12-10T12:00:00.000Z");
    const tenant = await w.tenant();
    await engage(attribution, tenant.id, SESSION_A, [["filter_used", "1"]]);
    w.clock.advance(DAY);
    await attribution.recordOrder(
      tenant.id,
      order(920, [{ product: "1", price: "10.00" }], { session: SESSION_A }),
    );
    await attribution.refreshDailyRollups(tenant.id);
    expect(await ordersByDay(tenant.id)).toEqual([
      ["2026-12-10", 0],
      ["2026-12-11", 1],
    ]);
    return tenant;
  }

  const erase = (tenantId: string, orderIds: readonly string[]) =>
    withTenantTransaction(w.pool, tenantId, (db) =>
      eraseReviewAttribution(db, tenantId, orderIds, w.clock.now()),
    );

  it("erases a redacted customer's orders for an uninstalled tenant", async () => {
    const tenant = await twoDays();
    await setLifecycle(tenant.id, "uninstalled");
    await erase(tenant.id, ["920"]);
    expect(await attributedOrders(tenant.id)).toEqual([]);
    expect(await ordersByDay(tenant.id)).toEqual([
      ["2026-12-10", 0],
      ["2026-12-11", 0],
    ]);
  });

  it("writes no rollup row of zeros while the tenant is being redacted", async () => {
    const tenant = await twoDays();
    await setLifecycle(tenant.id, "redacting");
    await erase(tenant.id, ["920"]);
    expect(await attributedOrders(tenant.id)).toEqual([]);
    // Day 1 keeps its engagement. Day 2 had only the erased order, so its row is gone.
    const rows = await rollupRows(tenant.id);
    expect(rows.map((row) => [row.day, row.interacting_sessions])).toEqual([["2026-12-10", 1]]);
  });
});
