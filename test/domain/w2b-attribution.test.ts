import { describe, expect, it } from "vitest";
import {
  CLOCK_SKEW_MS,
  currencyMinorUnits,
  effectiveOrderedAt,
  MAX_ORDER_AGE_MS,
  normalizeProductId,
  parseTelemetryBatch,
  summarizeAttribution,
  type AttributionRollupRow,
} from "../../src/domain/attribution.ts";
import { ReviewError } from "../../src/domain/errors.ts";
import {
  decimalToMinorUnits,
  extractReviewAttributionInput,
} from "../../src/service/order-webhook-payload.ts";

const SESSION = "sess_0123456789abcdef";
const DAY_MS = 86_400_000;

function refusal(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error instanceof ReviewError ? { code: error.code, detail: error.detail } : error;
  }
  return "no error";
}

describe("normalizeProductId", () => {
  it("reduces a Shopify product gid to its number and trims", () => {
    expect(normalizeProductId("gid://shopify/Product/123")).toBe("123");
    expect(normalizeProductId("  sku-9 ")).toBe("sku-9");
    expect(normalizeProductId(4567)).toBe("4567");
  });

  it("refuses empty, overlong and control-character ids", () => {
    expect(normalizeProductId("   ")).toBeNull();
    expect(normalizeProductId("x".repeat(256))).toBeNull();
    expect(normalizeProductId("a\u0007b")).toBeNull();
    expect(normalizeProductId(null)).toBeNull();
    expect(normalizeProductId(-1)).toBeNull();
  });
});

describe("parseTelemetryBatch", () => {
  const event = { type: "filter_used", productId: "gid://shopify/Product/42" };

  it("parses a batch, normalizes product gids and ignores unknown keys", () => {
    expect(
      parseTelemetryBatch({
        sessionToken: SESSION,
        cartToken: "cart_1",
        future: true,
        events: [
          { ...event, extra: "ignored" },
          {
            type: "review_clicked",
            productId: "42",
            reviewId: "A1B2C3D4-0000-4000-8000-000000000001",
            topic: "battery-life",
          },
        ],
      }),
    ).toEqual({
      sessionToken: SESSION,
      cartToken: "cart_1",
      events: [
        { kind: "filter_used", productId: "42", reviewId: null, topic: null },
        {
          kind: "review_clicked",
          productId: "42",
          reviewId: "a1b2c3d4-0000-4000-8000-000000000001",
          topic: "battery-life",
        },
      ],
    });
  });

  it.each([
    ["a short session token", { sessionToken: "short", events: [event] }, "sessionToken"],
    [
      "a session token with a bad character",
      { sessionToken: `${SESSION}!`, events: [event] },
      "sessionToken",
    ],
    [
      "a bad cart token",
      { sessionToken: SESSION, cartToken: "a?key=b", events: [event] },
      "cartToken",
    ],
    ["no events", { sessionToken: SESSION, events: [] }, "events"],
    [
      "more than 20 events",
      { sessionToken: SESSION, events: Array.from({ length: 21 }, () => event) },
      "events",
    ],
    [
      "an unknown kind",
      { sessionToken: SESSION, events: [{ type: "page_viewed", productId: "1" }] },
      "events[0].type",
    ],
    [
      "a bad product id",
      { sessionToken: SESSION, events: [{ type: "qa_viewed", productId: "" }] },
      "events[0].productId",
    ],
    [
      "a review id that is not a UUID",
      { sessionToken: SESSION, events: [{ ...event, reviewId: "r-1" }] },
      "events[0].reviewId",
    ],
    [
      "a topic that is not a slug",
      { sessionToken: SESSION, events: [{ ...event, topic: "Battery Life" }] },
      "events[0].topic",
    ],
    [
      "a topic over 48 characters",
      { sessionToken: SESSION, events: [{ ...event, topic: "a".repeat(49) }] },
      "events[0].topic",
    ],
  ])("refuses %s", (_label, body, field) => {
    expect(refusal(() => parseTelemetryBatch(body))).toEqual({
      code: "invalid_command",
      detail: { field },
    });
  });

  it("accepts exactly 20 events", () => {
    const batch = parseTelemetryBatch({
      sessionToken: SESSION,
      events: Array.from({ length: 20 }, () => event),
    });
    expect(batch.events).toHaveLength(20);
    expect(batch.cartToken).toBeNull();
  });
});

function day(overrides: Partial<AttributionRollupRow> & { day: string }): AttributionRollupRow {
  return {
    widgetViews: 0,
    viewingSessions: 0,
    interactingSessions: 0,
    filterUses: 0,
    mediaOpens: 0,
    qaViews: 0,
    reviewClicks: 0,
    influencedOrders: 0,
    viewOnlyOrders: 0,
    influencedRevenue: {},
    ...overrides,
  };
}

describe("summarizeAttribution", () => {
  const range = { days: 2, from: "2026-12-01", to: "2026-12-02" };

  it("adds the days, rounds rates to 4 decimals and reports one currency", () => {
    const summary = summarizeAttribution(
      [
        day({
          day: "2026-12-01",
          widgetViews: 10,
          viewingSessions: 2,
          interactingSessions: 1,
          filterUses: 3,
          mediaOpens: 1,
          influencedOrders: 1,
          viewOnlyOrders: 2,
          influencedRevenue: { USD: 1250 },
        }),
        day({
          day: "2026-12-02",
          widgetViews: 5,
          viewingSessions: 1,
          interactingSessions: 2,
          qaViews: 4,
          reviewClicks: 2,
          influencedRevenue: { USD: 750 },
        }),
      ],
      range,
    );
    expect(summary).toEqual({
      days: 2,
      from: "2026-12-01",
      to: "2026-12-02",
      widgetViews: 15,
      viewingSessions: 3,
      interactingSessions: 3,
      interactions: { filterUses: 3, mediaOpens: 1, qaViews: 4, reviewClicks: 2 },
      interactionRate: 1,
      influencedOrders: 1,
      viewOnlyOrders: 2,
      influencedRevenueCents: 2000,
      currencyCode: "USD",
      influencedRevenueByCurrency: [{ currencyCode: "USD", cents: 2000 }],
      influencedConversionRate: 0.3333,
      attributionWindowDays: 7,
      method: "interaction_within_7_days_engaged_line_items",
    });
  });

  it("reports null revenue for several currencies and sorts them by cents", () => {
    const summary = summarizeAttribution(
      [
        day({ day: "2026-12-01", influencedRevenue: { EUR: 500, USD: 900 } }),
        day({ day: "2026-12-02", influencedRevenue: { EUR: 600 } }),
      ],
      range,
    );
    expect(summary.influencedRevenueCents).toBeNull();
    expect(summary.currencyCode).toBeNull();
    expect(summary.influencedRevenueByCurrency).toEqual([
      { currencyCode: "EUR", cents: 1100 },
      { currencyCode: "USD", cents: 900 },
    ]);
  });

  it("reports null rates and revenue when nothing happened", () => {
    const summary = summarizeAttribution([], range);
    expect(summary.interactionRate).toBeNull();
    expect(summary.influencedConversionRate).toBeNull();
    expect(summary.influencedRevenueCents).toBeNull();
    expect(summary.currencyCode).toBeNull();
    expect(summary.influencedRevenueByCurrency).toEqual([]);
  });
});

describe("extractReviewAttributionInput", () => {
  it("reads the hidden session attribute, the cart token and line revenue in exact cents", () => {
    expect(
      extractReviewAttributionInput(
        {
          id: 1001,
          created_at: "2026-12-01T10:00:00Z",
          cart_token: "cart_abc",
          currency: "EUR",
          note_attributes: [
            { name: "gift", value: "no" },
            { name: "_archway_rev_session", value: SESSION },
          ],
          line_items: [
            { product_id: 42, price: "19.99", quantity: 3, total_discount: "0.97" },
            { product_id: "gid://shopify/Product/7", price: "0.10", quantity: 3 },
            { product_id: 8, price: "5.00", quantity: 1, total_discount: "9.00" },
            { product_id: null, price: "1.00", quantity: 1 },
          ],
        },
        "1001",
      ),
    ).toEqual({
      orderId: "1001",
      orderedAt: new Date("2026-12-01T10:00:00Z"),
      sessionToken: SESSION,
      cartToken: "cart_abc",
      currencyCode: "EUR",
      isTestOrder: false,
      lines: [
        { productId: "42", revenueCents: 5900 },
        { productId: "7", revenueCents: 30 },
        { productId: "8", revenueCents: 0 },
      ],
    });
  });

  it("accepts the session from an attributes object and defaults what is missing", () => {
    const input = extractReviewAttributionInput(
      { id: 5, test: true, currency: "usd", attributes: { archway_rev_session: SESSION } },
      "5",
    );
    expect(input).toMatchObject({
      orderedAt: null,
      sessionToken: SESSION,
      cartToken: null,
      currencyCode: "USD",
      isTestOrder: true,
      lines: [],
    });
  });

  it("ignores a session attribute that is not a session token", () => {
    const input = extractReviewAttributionInput(
      { id: 6, note_attributes: [{ name: "archway_rev_session", value: "x" }] },
      "6",
    );
    expect(input.sessionToken).toBeNull();
  });

  it("parses decimal amounts without float drift", () => {
    expect(decimalToMinorUnits("0.29", "USD")).toBe(29);
    expect(decimalToMinorUnits("1.005", "USD")).toBe(101);
    expect(decimalToMinorUnits(0.1 + 0.2, "USD")).toBe(30);
    expect(decimalToMinorUnits("12", "USD")).toBe(1200);
    expect(decimalToMinorUnits("-1.00", "USD")).toBeNull();
    expect(decimalToMinorUnits("1e3", "USD")).toBeNull();
  });

  it("converts to the minor units of the order currency", () => {
    expect(decimalToMinorUnits("1500", "JPY")).toBe(1500);
    expect(decimalToMinorUnits("1500.50", "JPY")).toBe(1501);
    expect(decimalToMinorUnits("19.990", "KWD")).toBe(19_990);
    expect(decimalToMinorUnits("19.9995", "KWD")).toBe(20_000);
    expect(decimalToMinorUnits("19.99", "USD")).toBe(1999);
    expect(decimalToMinorUnits("9007199254740.991", "KWD")).toBe(Number.MAX_SAFE_INTEGER);
    expect(decimalToMinorUnits("9007199254740.992", "KWD")).toBeNull();
  });

  it("prices line items in the order currency", () => {
    const body = (currency: string, price: string) => ({
      id: 7,
      currency,
      note_attributes: [{ name: "archway_rev_session", value: SESSION }],
      line_items: [{ product_id: 1, price, quantity: 2, total_discount: "0" }],
    });
    expect(extractReviewAttributionInput(body("JPY", "1500"), "7").lines).toEqual([
      { productId: "1", revenueCents: 3000 },
    ]);
    expect(extractReviewAttributionInput(body("KWD", "19.990"), "7").lines).toEqual([
      { productId: "1", revenueCents: 39_980 },
    ]);
    expect(extractReviewAttributionInput(body("USD", "19.99"), "7").lines).toEqual([
      { productId: "1", revenueCents: 3998 },
    ]);
  });
});

describe("currencyMinorUnits", () => {
  it("is 0 for zero-decimal, 3 for three-decimal and 2 for every other currency", () => {
    for (const code of ["JPY", "KRW", "VND", "CLP", "ISK", "XOF", "UYI"]) {
      expect(currencyMinorUnits(code)).toBe(0);
    }
    for (const code of ["KWD", "BHD", "JOD", "OMR", "TND", "IQD", "LYD"]) {
      expect(currencyMinorUnits(code)).toBe(3);
    }
    for (const code of ["USD", "EUR", "CAD", "GBP", "XYZ"]) {
      expect(currencyMinorUnits(code)).toBe(2);
    }
  });
});

describe("effectiveOrderedAt", () => {
  const now = new Date("2026-12-10T12:00:00.000Z");
  const ago = (ms: number) => new Date(now.getTime() - ms);

  it("keeps a plausible order time and uses now only when there is none", () => {
    expect(effectiveOrderedAt(ago(DAY_MS), now)).toEqual(ago(DAY_MS));
    expect(effectiveOrderedAt(null, now)).toEqual(now);
    expect(effectiveOrderedAt(new Date(now.getTime() + CLOCK_SKEW_MS), now)).toEqual(
      new Date(now.getTime() + CLOCK_SKEW_MS),
    );
  });

  it("is null for an order older than the maximum age or from the future", () => {
    expect(effectiveOrderedAt(ago(MAX_ORDER_AGE_MS), now)).toEqual(ago(MAX_ORDER_AGE_MS));
    expect(effectiveOrderedAt(ago(MAX_ORDER_AGE_MS + 1), now)).toBeNull();
    expect(effectiveOrderedAt(ago(45 * DAY_MS), now)).toBeNull();
    expect(effectiveOrderedAt(new Date(now.getTime() + CLOCK_SKEW_MS + 1), now)).toBeNull();
    expect(effectiveOrderedAt(new Date("nope"), now)).toBeNull();
  });
});
