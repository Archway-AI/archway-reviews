/**
 * Review-influenced revenue attribution: the storefront beacon's batch shape, the tenant-scoped
 * token hashes, the order decision and the summary math. Pure, so the store and the service only
 * move data in and out.
 */
import { createHmac, randomUUID } from "node:crypto";
import { ReviewError } from "./errors.ts";
import { isRecord } from "./policy.ts";
import { canonicalUuid, isUuid } from "./uuid.ts";

export const ENGAGEMENT_KINDS = [
  "widget_viewed",
  "filter_used",
  "media_opened",
  "qa_viewed",
  "review_clicked",
] as const;
export type EngagementKind = (typeof ENGAGEMENT_KINDS)[number];

/** Every kind but `widget_viewed`. Only these make an order influenced. */
export const INTERACTION_KINDS = [
  "filter_used",
  "media_opened",
  "qa_viewed",
  "review_clicked",
] as const satisfies readonly EngagementKind[];
export type InteractionKind = (typeof INTERACTION_KINDS)[number];

const DAY_MS = 86_400_000;
export const ATTRIBUTION_WINDOW_DAYS = 7;
export const ATTRIBUTION_WINDOW_MS = ATTRIBUTION_WINDOW_DAYS * DAY_MS;
export const ENGAGEMENT_RETENTION_DAYS = 40;
export const ATTRIBUTED_ORDER_RETENTION_DAYS = 90;
export const MAX_TELEMETRY_EVENTS = 20;
/** The cap the schema puts on `event_count` for one session, product, kind and day. */
export const MAX_EVENT_COUNT = 1000;
/** How far an order may claim to be in the future, and engagement may follow the order. */
export const CLOCK_SKEW_MS = 5 * 60_000;
/** An order older than this is attributed as if placed now. */
export const MAX_ORDER_AGE_MS = 30 * DAY_MS;
export const MAX_SUMMARY_DAYS = 90;
export const ATTRIBUTION_METHOD = "interaction_within_7_days_engaged_line_items";

const SESSION_TOKEN = /^[A-Za-z0-9_-]{16,128}$/;
const CART_TOKEN = /^[A-Za-z0-9_-]{1,128}$/;
const TOPIC_SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const MAX_TOPIC_LENGTH = 48;
const PRODUCT_GID = /^gid:\/\/shopify\/Product\/(\d+)$/;
const CONTROL_CHARS = /\p{Cc}/u;
const MAX_PRODUCT_ID_LENGTH = 255;

const INTERACTION_SET: ReadonlySet<string> = new Set(INTERACTION_KINDS);
const KIND_SET: ReadonlySet<string> = new Set(ENGAGEMENT_KINDS);

export function isEngagementKind(value: unknown): value is EngagementKind {
  return typeof value === "string" && KIND_SET.has(value);
}

export function isInteractionKind(kind: EngagementKind): kind is InteractionKind {
  return INTERACTION_SET.has(kind);
}

export function isSessionToken(value: unknown): value is string {
  return typeof value === "string" && SESSION_TOKEN.test(value);
}

export function isCartToken(value: unknown): value is string {
  return typeof value === "string" && CART_TOKEN.test(value);
}

/**
 * The product id every attribution table stores: `gid://shopify/Product/123` becomes `123`, and a
 * whole number becomes its decimal string. Null for an empty, overlong or control-character id.
 */
export function normalizeProductId(raw: unknown): string | null {
  let value: string;
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw) || raw < 0) return null;
    value = String(raw);
  } else if (typeof raw === "string") {
    value = raw.trim();
  } else {
    return null;
  }
  value = PRODUCT_GID.exec(value)?.[1] ?? value;
  if (value.length === 0 || value.length > MAX_PRODUCT_ID_LENGTH || CONTROL_CHARS.test(value)) {
    return null;
  }
  return value;
}

export interface TelemetryEvent {
  readonly kind: EngagementKind;
  readonly productId: string;
  readonly reviewId: string | null;
  readonly topic: string | null;
}

export interface TelemetryBatch {
  readonly sessionToken: string;
  readonly cartToken: string | null;
  readonly events: readonly TelemetryEvent[];
}

function refuse(field: string): never {
  throw new ReviewError("invalid_command", { field });
}

function parseTelemetryEvent(raw: unknown, index: number): TelemetryEvent {
  if (!isRecord(raw)) refuse(`events[${index}]`);
  if (!isEngagementKind(raw.type)) refuse(`events[${index}].type`);
  const productId = normalizeProductId(raw.productId);
  if (productId === null) refuse(`events[${index}].productId`);
  let reviewId: string | null = null;
  if (raw.reviewId !== undefined && raw.reviewId !== null) {
    if (typeof raw.reviewId !== "string" || !isUuid(raw.reviewId)) {
      refuse(`events[${index}].reviewId`);
    }
    reviewId = canonicalUuid(raw.reviewId);
  }
  let topic: string | null = null;
  if (raw.topic !== undefined && raw.topic !== null) {
    if (
      typeof raw.topic !== "string" ||
      raw.topic.length > MAX_TOPIC_LENGTH ||
      !TOPIC_SLUG.test(raw.topic)
    ) {
      refuse(`events[${index}].topic`);
    }
    topic = raw.topic;
  }
  return { kind: raw.type, productId, reviewId, topic };
}

/**
 * Parses the storefront beacon body. Unknown keys are ignored so a newer widget can send more.
 * Throws `ReviewError("invalid_command")` naming the first bad field.
 */
export function parseTelemetryBatch(raw: unknown): TelemetryBatch {
  if (!isRecord(raw)) refuse("body");
  if (!isSessionToken(raw.sessionToken)) refuse("sessionToken");
  let cartToken: string | null = null;
  if (raw.cartToken !== undefined && raw.cartToken !== null) {
    if (!isCartToken(raw.cartToken)) refuse("cartToken");
    cartToken = raw.cartToken;
  }
  const { events } = raw;
  if (!Array.isArray(events) || events.length < 1 || events.length > MAX_TELEMETRY_EVENTS) {
    refuse("events");
  }
  return {
    sessionToken: raw.sessionToken,
    cartToken,
    events: events.map(parseTelemetryEvent),
  };
}

export type AttributionTokenKind = "session" | "cart";

/**
 * HMAC-SHA256 hex of a storefront token. The tenant id is in the message, so one shopper's hashes
 * differ between shops and cannot be joined across them. No raw token is ever stored.
 */
export function attributionTokenHash(
  key: string,
  tenantId: string,
  kind: AttributionTokenKind,
  token: string,
): string {
  return createHmac("sha256", key).update(`${tenantId}\n${kind}\n${token}`).digest("hex");
}

/** How many events of one kind a batch holds for one product. */
export interface EngagementCount {
  readonly productId: string;
  readonly kind: EngagementKind;
  readonly count: number;
}

/** Sums a batch by (kind, product): one row per pair, as the table's primary key needs. */
export function countEngagement(events: readonly TelemetryEvent[]): EngagementCount[] {
  const counts = new Map<string, EngagementCount>();
  for (const { kind, productId } of events) {
    const key = `${kind}\n${productId}`;
    counts.set(key, { productId, kind, count: (counts.get(key)?.count ?? 0) + 1 });
  }
  return [...counts.values()];
}

/**
 * Covers `CanonicalCroEvent` and the review engagement events: one sink type for the pixel
 * forwarder.
 */
export interface ArchwayCanonicalEvent {
  readonly protocol_version: "archway.event.v1";
  readonly event_id: string;
  readonly tenant_id: string;
  readonly type: "track";
  readonly event_name: string;
  readonly occurred_at: string;
  readonly source: "server";
  readonly identity: {
    readonly instance_id: null;
    readonly session_id: string | null;
    readonly user_id: null;
  };
  readonly properties: Readonly<Record<string, unknown>>;
}

const EVENT_NAMES = {
  widget_viewed: "review_widget_viewed",
  filter_used: "review_filter_used",
  media_opened: "review_media_opened",
  qa_viewed: "review_qa_viewed",
  review_clicked: "review_clicked",
} as const satisfies Record<EngagementKind, string>;

export type ReviewEngagementEventName = (typeof EVENT_NAMES)[EngagementKind];

/** The canonical `archway.event.v1` for one accepted beacon event, stamped with server time. */
export function buildReviewEngagementEvent(input: {
  readonly tenantId: string;
  readonly sessionHash: string;
  readonly event: TelemetryEvent;
  readonly receivedAt: Date;
}): ArchwayCanonicalEvent & { readonly event_name: ReviewEngagementEventName } {
  const { event } = input;
  return {
    protocol_version: "archway.event.v1",
    event_id: randomUUID(),
    tenant_id: input.tenantId,
    type: "track",
    event_name: EVENT_NAMES[event.kind],
    occurred_at: input.receivedAt.toISOString(),
    source: "server",
    identity: { instance_id: null, session_id: input.sessionHash, user_id: null },
    properties: {
      product_id: event.productId,
      ...(event.reviewId !== null ? { review_id: event.reviewId } : {}),
      ...(event.topic !== null ? { topic: event.topic } : {}),
    },
  };
}

const ZERO_DECIMAL_CURRENCIES: ReadonlySet<string> = new Set([
  "BIF",
  "CLP",
  "DJF",
  "GNF",
  "ISK",
  "JPY",
  "KMF",
  "KRW",
  "PYG",
  "RWF",
  "UGX",
  "UYI",
  "VND",
  "VUV",
  "XAF",
  "XOF",
  "XPF",
]);
const THREE_DECIMAL_CURRENCIES: ReadonlySet<string> = new Set([
  "BHD",
  "IQD",
  "JOD",
  "KWD",
  "LYD",
  "OMR",
  "TND",
]);

/** ISO 4217 minor-unit digits of `code`: 0 or 3 for the listed codes, 2 for every other code. */
export function currencyMinorUnits(code: string): 0 | 2 | 3 {
  const upper = code.toUpperCase();
  if (ZERO_DECIMAL_CURRENCIES.has(upper)) return 0;
  return THREE_DECIMAL_CURRENCIES.has(upper) ? 3 : 2;
}

/**
 * One order line. Every `...Cents` amount in attribution (stored, API and card) is in minor units
 * of the order's `currencyCode`, not always hundredths: 1500 JPY is 1500, 19.990 KWD is 19990.
 */
export interface AttributionOrderLine {
  readonly productId: string;
  readonly revenueCents: number;
}

/** What `orders/create` and `orders/paid` carry for attribution. */
export interface ReviewAttributionOrderInput {
  readonly orderId: string;
  readonly orderedAt: Date | null;
  readonly sessionToken: string | null;
  readonly cartToken: string | null;
  readonly currencyCode: string;
  readonly isTestOrder: boolean;
  readonly lines: readonly AttributionOrderLine[];
}

/**
 * The order's own time, `now` when the order has none, and null when the time is invalid, older
 * than `MAX_ORDER_AGE_MS` or later than `now` plus `CLOCK_SKEW_MS`. Such an order is not
 * attributed: using `now` would match engagement that happened after the purchase.
 */
export function effectiveOrderedAt(orderedAt: Date | null, now: Date): Date | null {
  if (orderedAt === null) return now;
  const at = orderedAt.getTime();
  if (Number.isNaN(at)) return null;
  const nowMs = now.getTime();
  return at >= nowMs - MAX_ORDER_AGE_MS && at <= nowMs + CLOCK_SKEW_MS ? orderedAt : null;
}

/** One engagement row the order's session or cart hash matched, inside the window. */
export interface EngagementMatch {
  readonly productId: string;
  readonly kind: EngagementKind;
  readonly bySession: boolean;
}

export type AttributionMatchedBy = "session_attribute" | "cart_token";

export interface OrderAttributionDecision {
  readonly influenced: boolean;
  readonly influencedRevenueCents: number;
  readonly matchedBy: AttributionMatchedBy;
  /** The order's products the session engaged with, sorted. */
  readonly productIds: readonly string[];
}

/**
 * Null when the session engaged with none of the order's products. The order is influenced only
 * when some ordered product was interacted with, and the revenue counts only those products'
 * lines, so a view never claims revenue and an interaction never claims the whole basket.
 */
export function decideOrderAttribution(
  lines: readonly AttributionOrderLine[],
  matches: readonly EngagementMatch[],
): OrderAttributionDecision | null {
  const ordered = new Set(lines.map((line) => line.productId));
  const relevant = matches.filter((match) => ordered.has(match.productId));
  if (relevant.length === 0) return null;
  const interacted = new Set(
    relevant.filter((match) => isInteractionKind(match.kind)).map((match) => match.productId),
  );
  const influencedRevenueCents = lines
    .filter((line) => interacted.has(line.productId))
    .reduce((sum, line) => sum + line.revenueCents, 0);
  return {
    influenced: interacted.size > 0,
    influencedRevenueCents,
    matchedBy: relevant.some((match) => match.bySession) ? "session_attribute" : "cart_token",
    productIds: [...new Set(relevant.map((match) => match.productId))].toSorted(),
  };
}

/** `YYYY-MM-DD` of `date` in UTC. */
export function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** `day` moved by `days` whole UTC days. */
export function addUtcDays(day: string, days: number): string {
  return utcDay(new Date(Date.parse(`${day}T00:00:00.000Z`) + days * DAY_MS));
}

/** One UTC day of `review_attribution_daily_rollup`. */
export interface AttributionRollupRow {
  readonly day: string;
  readonly widgetViews: number;
  readonly viewingSessions: number;
  readonly interactingSessions: number;
  readonly filterUses: number;
  readonly mediaOpens: number;
  readonly qaViews: number;
  readonly reviewClicks: number;
  readonly influencedOrders: number;
  readonly viewOnlyOrders: number;
  /** Currency code to minor units of that currency, influenced orders only. */
  readonly influencedRevenue: Readonly<Record<string, number>>;
}

/**
 * The attribution card and the `reviews_attribution_summary` MCP tool read this shape.
 *
 * Session counts are distinct per UTC day, so a sum over several days counts session-days: a
 * shopper who engaged on two days counts twice. That inflates the denominators of
 * `interactionRate` and `influencedConversionRate`, so the conversion rate reads low, never high.
 * Orders count once each, on the UTC day they were placed.
 */
export interface AttributionSummary {
  readonly days: number;
  readonly from: string;
  readonly to: string;
  readonly widgetViews: number;
  readonly viewingSessions: number;
  readonly interactingSessions: number;
  readonly interactions: {
    readonly filterUses: number;
    readonly mediaOpens: number;
    readonly qaViews: number;
    readonly reviewClicks: number;
  };
  /** interactingSessions / viewingSessions. Null when no session viewed the widget. */
  readonly interactionRate: number | null;
  readonly influencedOrders: number;
  readonly viewOnlyOrders: number;
  /** Minor units of `currencyCode`. Null unless exactly one currency has influenced revenue. */
  readonly influencedRevenueCents: number | null;
  /** Null unless exactly one currency has influenced revenue in the range. */
  readonly currencyCode: string | null;
  /** `cents` is in minor units of `currencyCode`. Sorted largest first. */
  readonly influencedRevenueByCurrency: readonly {
    readonly currencyCode: string;
    readonly cents: number;
  }[];
  /** influencedOrders / interactingSessions. Null when no session interacted. */
  readonly influencedConversionRate: number | null;
  readonly attributionWindowDays: typeof ATTRIBUTION_WINDOW_DAYS;
  readonly method: typeof ATTRIBUTION_METHOD;
}

function rate(numerator: number, denominator: number): number | null {
  return denominator === 0 ? null : Math.round((numerator / denominator) * 10_000) / 10_000;
}

/** Adds up rollup rows for the range `from`..`to`. See `AttributionSummary` on session-days. */
export function summarizeAttribution(
  rows: readonly AttributionRollupRow[],
  range: { readonly days: number; readonly from: string; readonly to: string },
): AttributionSummary {
  let widgetViews = 0;
  let viewingSessions = 0;
  let interactingSessions = 0;
  let filterUses = 0;
  let mediaOpens = 0;
  let qaViews = 0;
  let reviewClicks = 0;
  let influencedOrders = 0;
  let viewOnlyOrders = 0;
  const revenue = new Map<string, number>();
  for (const row of rows) {
    widgetViews += row.widgetViews;
    viewingSessions += row.viewingSessions;
    interactingSessions += row.interactingSessions;
    filterUses += row.filterUses;
    mediaOpens += row.mediaOpens;
    qaViews += row.qaViews;
    reviewClicks += row.reviewClicks;
    influencedOrders += row.influencedOrders;
    viewOnlyOrders += row.viewOnlyOrders;
    for (const [currencyCode, cents] of Object.entries(row.influencedRevenue)) {
      revenue.set(currencyCode, (revenue.get(currencyCode) ?? 0) + cents);
    }
  }
  const byCurrency = [...revenue]
    .map(([currencyCode, cents]) => ({ currencyCode, cents }))
    .toSorted((a, b) => b.cents - a.cents || a.currencyCode.localeCompare(b.currencyCode));
  const single = byCurrency.length === 1 ? byCurrency[0] : undefined;
  return {
    days: range.days,
    from: range.from,
    to: range.to,
    widgetViews,
    viewingSessions,
    interactingSessions,
    interactions: { filterUses, mediaOpens, qaViews, reviewClicks },
    interactionRate: rate(interactingSessions, viewingSessions),
    influencedOrders,
    viewOnlyOrders,
    influencedRevenueCents: single?.cents ?? null,
    currencyCode: single?.currencyCode ?? null,
    influencedRevenueByCurrency: byCurrency,
    influencedConversionRate: rate(influencedOrders, interactingSessions),
    attributionWindowDays: ATTRIBUTION_WINDOW_DAYS,
    method: ATTRIBUTION_METHOD,
  };
}

/** The summary range: a whole number of days from 1 to 90, ending today (UTC). */
export function parseSummaryDays(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > MAX_SUMMARY_DAYS) {
    throw new ReviewError("invalid_command", { field: "days" });
  }
  return raw;
}
