/**
 * Shared Shopify / Archway Commerce order & fulfillment webhook payload parsers.
 * Used identically by direct host webhooks (`src/service/host-bridge.ts`) and the dedicated
 * flagship Shopify shell S2S bridge (`src/api/shopify-shell-bridge.ts`) so both paths enforce
 * the exact same business rules without drift.
 */
import {
  CLOCK_SKEW_MS,
  currencyMinorUnits,
  MAX_ORDER_AGE_MS,
  isCartToken,
  isSessionToken,
  normalizeProductId,
  type AttributionOrderLine,
  type ReviewAttributionOrderInput,
} from "../domain/attribution.ts";
import { parseCanonicalTimestamp } from "../domain/canonical-migration.ts";
import { isSafeKey } from "../domain/safe-key.ts";
import { isRecord } from "../domain/policy.ts";
import { removeAttributedOrders } from "../store/attribution.ts";
import type { Db } from "../store/db.ts";
import type { OrderLineItemMeta } from "../store/requests.ts";
import { lockTenantState } from "../store/tenants.ts";
import type { AttributionService } from "./attribution.ts";

const EXPERIMENT_ATTR_PREFIX = "archway_exp_";

/** An order payload carries line items or an order number. A shop or customer payload has neither. */
export function isOrderPayload(body: Record<string, unknown>): boolean {
  return (
    body.id !== undefined &&
    body.id !== null &&
    (Array.isArray(body.line_items) || typeof body.order_number === "number")
  );
}

export function extractCheckoutExperiments(order: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  if (isRecord(order.checkout_experiments)) {
    for (const [k, v] of Object.entries(order.checkout_experiments)) {
      if (typeof v === "string" && v.length > 0) out[k] = v;
    }
  }
  if (Array.isArray(order.note_attributes)) {
    for (const attr of order.note_attributes) {
      if (!isRecord(attr) || typeof attr.name !== "string" || typeof attr.value !== "string") {
        continue;
      }
      if (attr.name === "checkout_experiments") {
        try {
          const parsed: unknown = JSON.parse(attr.value);
          if (isRecord(parsed)) {
            for (const [k, v] of Object.entries(parsed)) {
              if (typeof v === "string" && v.length > 0) out[k] = v;
            }
          }
        } catch {}
      } else if (attr.name.startsWith(EXPERIMENT_ATTR_PREFIX)) {
        const expId = attr.name.slice(EXPERIMENT_ATTR_PREFIX.length);
        if (expId.length > 0 && attr.value.length > 0) out[expId] = attr.value;
      }
    }
  }
  return out;
}

function checkoutTotal(body: Record<string, unknown>, currencyCode: string): number | null {
  const explicit = body.total_price_cents;
  if (explicit == null) return decimalToMinorUnits(body.total_price, currencyCode);
  const units =
    typeof explicit === "string" && /^\d{1,16}$/.test(explicit) ? Number(explicit) : explicit;
  return typeof units === "number" && Number.isSafeInteger(units) && units >= 0 ? units : null;
}

function hostId(value: unknown): string | null {
  if (typeof value === "string" && isSafeKey(value)) return value;
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? String(value)
    : null;
}

function lineQuantity(value: unknown): number | null {
  if (value === undefined) return 1;
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

export function parseOrderLineItems(order: Record<string, unknown>): OrderLineItemMeta[] {
  if (!Array.isArray(order.line_items)) return [];
  const items: OrderLineItemMeta[] = [];
  for (const raw of order.line_items) {
    if (!isRecord(raw)) continue;
    const productId = hostId(raw.product_id);
    if (!productId) continue;
    const lineItemId = hostId(raw.id);
    const variantId = hostId(raw.variant_id);
    items.push({
      ...(variantId ? { variantId } : {}),
      lineItemId: lineItemId ?? productId,
      quantity: lineItemId ? lineQuantity(raw.quantity) : null,
      productId,
      title: typeof raw.title === "string" && raw.title.trim() ? raw.title.trim() : "Product",
      imageUrl: typeof raw.image_url === "string" ? raw.image_url : null,
    });
  }
  // Keep displayable products, but never infer shipment coverage from a filtered order.
  return items.length === order.line_items.length
    ? items
    : items.map((item) => ({ ...item, quantity: null }));
}

export interface ParsedOrderCreatedInput {
  readonly incompleteShipment?: true;
  readonly cancelled?: true;
  readonly orderId: string;
  readonly customerId: string | null;
  readonly email: string | null;
  readonly displayName: string | null;
  readonly hasMarketingConsent: boolean;
  readonly phone: string | null;
  readonly hasSmsConsent: boolean;
  readonly isTestOrder: boolean;
  readonly items: readonly OrderLineItemMeta[];
}

/**
 * Shopify's explicit SMS marketing consent belongs to the customer's phone, so only
 * `customer.phone` is read. The order-level phone may be another number and never stands in. A
 * payload without the field (Archway Commerce today) yields no phone and no consent.
 */
function extractSmsContact(customer: Record<string, unknown> | null): {
  readonly phone: string | null;
  readonly hasSmsConsent: boolean;
} {
  const consent = isRecord(customer?.sms_marketing_consent) ? customer.sms_marketing_consent : null;
  return {
    phone: typeof customer?.phone === "string" ? customer.phone : null,
    hasSmsConsent: consent?.state === "subscribed",
  };
}

export function extractOrderCreatedInput(
  body: Record<string, unknown>,
  normalizeCustomerId: (id: string) => string = (id) => id,
): ParsedOrderCreatedInput {
  const orderId = String(body.id);
  const customer = isRecord(body.customer) ? body.customer : null;
  const customerId =
    customer && customer.id !== undefined && customer.id !== null
      ? normalizeCustomerId(String(customer.id))
      : null;
  const email =
    typeof body.email === "string"
      ? body.email
      : typeof customer?.email === "string"
        ? customer.email
        : null;
  const displayName = typeof customer?.first_name === "string" ? customer.first_name.trim() : null;

  const items = parseOrderLineItems(body);
  return {
    orderId,
    ...(body.line_items !== undefined && !items.length ? { incompleteShipment: true } : {}),
    ...(isCancelledOrderPayload(body) ? { cancelled: true } : {}),
    customerId,
    email,
    displayName,
    hasMarketingConsent: body.buyer_accepts_marketing === true,
    ...extractSmsContact(customer),
    isTestOrder: body.test === true,
    items,
  };
}

export interface ParsedCheckoutAttribution {
  readonly orderId: string;
  readonly cartToken: string | null;
  readonly alternateCartTokens?: readonly string[];
  readonly totalCents: number;
  /** `subtotal_price` (after discounts, before shipping, duties and taxes) in minor units. */
  readonly subtotalMinor: number | null;
  readonly currencyCode: string;
  readonly checkoutExperiments: Record<string, string>;
}

export function extractCheckoutAttribution(
  body: Record<string, unknown>,
  orderId: string,
): ParsedCheckoutAttribution | null {
  if (
    body.test === true ||
    body.cancelled_at != null ||
    body.cancel_reason != null ||
    body.financial_status === "voided" ||
    typeof body.currency !== "string" ||
    !/^[A-Z]{3}$/.test(body.currency)
  )
    return null;
  const checkoutExperiments = extractCheckoutExperiments(body);
  if (Object.keys(checkoutExperiments).length === 0) return null;
  const totalCents = checkoutTotal(body, body.currency);
  if (totalCents === null) return null;
  const checkoutToken =
    typeof body.checkout_token === "string" && body.checkout_token.length > 0
      ? body.checkout_token
      : null;
  const cartToken =
    typeof body.cart_token === "string" && body.cart_token.length > 0 ? body.cart_token : null;
  const primaryToken = cartToken ?? checkoutToken;
  const alternateCartTokens =
    cartToken && checkoutToken && cartToken !== checkoutToken ? [checkoutToken] : undefined;
  return {
    orderId,
    cartToken: primaryToken,
    ...(alternateCartTokens ? { alternateCartTokens } : {}),
    totalCents,
    subtotalMinor: decimalToMinorUnits(body.subtotal_price, body.currency),
    currencyCode: body.currency,
    checkoutExperiments,
  };
}

function orderCurrencyCode(body: Record<string, unknown>): string {
  return typeof body.currency === "string" && /^[A-Z]{3}$/.test(body.currency)
    ? body.currency
    : "USD";
}

const REVIEW_SESSION_ATTRIBUTES: ReadonlySet<string> = new Set([
  "archway_rev_session",
  // Shopify hides attributes whose name starts with `_` from the shopper at checkout.
  "_archway_rev_session",
]);

/** The review session token from `note_attributes` or `attributes`, in either Shopify shape. */
function reviewSessionToken(body: Record<string, unknown>): string | null {
  const candidates: unknown[] = [];
  for (const list of [body.note_attributes, body.attributes]) {
    if (Array.isArray(list)) {
      for (const attr of list) {
        if (!isRecord(attr)) continue;
        const name = attr.name ?? attr.key;
        if (typeof name === "string" && REVIEW_SESSION_ATTRIBUTES.has(name)) {
          candidates.push(attr.value);
        }
      }
    } else if (isRecord(list)) {
      for (const name of REVIEW_SESSION_ATTRIBUTES) candidates.push(list[name]);
    }
  }
  const token = candidates.find(isSessionToken);
  return token ?? null;
}

const DECIMAL = /^(\d{1,15})(?:\.(\d+))?$/;

/**
 * A non-negative decimal amount in integer minor units of `currencyCode` (2 digits for USD, 0 for
 * JPY, 3 for KWD), rounded half up on the next digit. Exact string math, no floats: `"19.99"` USD
 * is 1999 and `"1500"` JPY is 1500. Null for anything that is not such an amount.
 */
export function decimalToMinorUnits(raw: unknown, currencyCode: string): number | null {
  const text = typeof raw === "number" && Number.isFinite(raw) ? String(raw) : raw;
  if (typeof text !== "string") return null;
  const match = DECIMAL.exec(text.trim());
  if (!match) return null;
  const digits = currencyMinorUnits(currencyCode);
  const fraction = (match[2] ?? "").padEnd(digits + 1, "0");
  const base = BigInt(`${match[1]}${fraction.slice(0, digits)}`);
  const minor = base + (Number(fraction[digits]) >= 5 ? 1n : 0n);
  return minor <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(minor) : null;
}

function attributionLines(
  body: Record<string, unknown>,
  currencyCode: string,
): AttributionOrderLine[] {
  if (!Array.isArray(body.line_items)) return [];
  const lines: AttributionOrderLine[] = [];
  for (const raw of body.line_items) {
    if (!isRecord(raw)) continue;
    const productId = normalizeProductId(raw.product_id);
    if (productId === null) continue;
    const price = decimalToMinorUnits(raw.price, currencyCode) ?? 0;
    const quantity =
      typeof raw.quantity === "number" && Number.isSafeInteger(raw.quantity) && raw.quantity > 0
        ? raw.quantity
        : 0;
    const discount = decimalToMinorUnits(raw.total_discount, currencyCode) ?? 0;
    lines.push({ productId, revenueCents: Math.max(0, price * quantity - discount) });
  }
  return lines;
}

function orderTimestamp(body: Record<string, unknown>): Date | null {
  for (const raw of [body.created_at, body.processed_at]) {
    if (typeof raw !== "string") continue;
    const at = new Date(raw);
    if (!Number.isNaN(at.getTime())) return at;
  }
  return null;
}

/**
 * Attributes an order to review engagement for both webhook paths. A failure is logged and
 * swallowed: attribution is reporting, and must never make the host redeliver an order.
 */
export async function recordReviewAttribution(
  attribution: Pick<AttributionService, "recordOrder"> | undefined,
  tenantId: string,
  body: Record<string, unknown>,
  orderId: string,
): Promise<void> {
  if (!attribution) return;
  try {
    await attribution.recordOrder(tenantId, extractReviewAttributionInput(body, orderId));
  } catch {
    console.error("Review attribution failed");
  }
}

/**
 * Drops a cancelled order's attributed revenue for both webhook paths. A failure is logged and
 * swallowed, like `recordReviewAttribution`.
 */
export async function removeReviewAttribution(
  attribution: Pick<AttributionService, "removeOrders"> | undefined,
  tenantId: string,
  orderId: string,
): Promise<void> {
  if (!attribution) return;
  try {
    await attribution.removeOrders(tenantId, [orderId]);
  } catch {
    console.error("Review attribution removal failed");
  }
}

/**
 * Deletes the attributed rows of redacted orders inside the redaction's own transaction, and
 * recounts their rollup days. Not swallowed: a failure must fail the redaction so it retries.
 * GDPR erasure runs for an uninstalled tenant too. For a tenant being redacted it writes no
 * rollup row of zeros, so nothing is left behind once `shop/redact` has cleared the tenant.
 */
export async function eraseReviewAttribution(
  db: Db,
  tenantId: string,
  orderIds: readonly string[],
  now: Date,
): Promise<void> {
  const state = await lockTenantState(db, tenantId);
  if (state === undefined) return;
  await removeAttributedOrders(db, {
    tenantId,
    orderIds,
    refreshedAt: now,
    maxOrderAgeMs: MAX_ORDER_AGE_MS,
    skewMs: CLOCK_SKEW_MS,
    skipEmptyDays: state === "redacting",
  });
}

/**
 * What review attribution reads from an `orders/create` or `orders/paid` payload. A cancelled or
 * voided order has no lines, so it is never attributed, even when its delivery arrives after the
 * `orders/cancelled` one.
 */
export function extractReviewAttributionInput(
  body: Record<string, unknown>,
  orderId: string,
): ReviewAttributionOrderInput {
  const currencyCode = orderCurrencyCode(body);
  const cancelled = body.cancelled_at != null || body.financial_status === "voided";
  return {
    orderId,
    orderedAt: orderTimestamp(body),
    sessionToken: reviewSessionToken(body),
    cartToken: isCartToken(body.cart_token) ? body.cart_token : null,
    currencyCode,
    isTestOrder: body.test === true,
    lines: cancelled ? [] : attributionLines(body, currencyCode),
  };
}

/** Record changed lines and withdrawals even when the order cannot yet trigger a request. */
export function extractOrderFulfillment(
  body: Record<string, unknown>,
  normalizeCustomerId?: (id: string) => string,
) {
  const orderId = hostId(body.id);
  if (!orderId) return null;
  const cancelled = isCancelledOrderPayload(body);
  const fulfilled = body.fulfillment_status === "fulfilled";
  const customer = isRecord(body.customer) ? body.customer : null;
  const emailConsentProvided = body.buyer_accepts_marketing !== undefined;
  const smsConsentProvided = customer?.sms_marketing_consent !== undefined;
  const hasSnapshot =
    body.line_items !== undefined ||
    ((body.buyer_accepts_marketing === false || smsConsentProvided) &&
      (body.fulfillment_status !== undefined || isOrderPayload(body)));
  if (!cancelled && !fulfilled && !hasSnapshot) return null;
  const snapshot = hasSnapshot
    ? {
        ...extractOrderCreatedInput(body, normalizeCustomerId),
        fulfillmentSnapshot: { emailConsentProvided, smsConsentProvided },
      }
    : null;
  return { orderId, cancelled, fulfilled, snapshot };
}

export function isCancelledOrderPayload(body: Record<string, unknown>): boolean {
  return (
    body.id !== undefined &&
    body.id !== null &&
    (body.cancelled_at != null || body.cancel_reason != null || body.financial_status === "voided")
  );
}

/**
 * An authenticated cancellation can precede order creation. Only remember a
 * sparse notification with a usable order key and explicit cancellation time.
 * Direct Shopify webhooks still need a previously recorded order.
 */
export function canRememberCancellation(body: Record<string, unknown>): boolean {
  if (isOrderPayload(body)) return true;
  const id = body.id;
  const hasKey =
    typeof id === "string"
      ? isSafeKey(id)
      : typeof id === "number" && Number.isSafeInteger(id) && id > 0;
  return (
    hasKey &&
    typeof body.cancelled_at === "string" &&
    parseCanonicalTimestamp(body.cancelled_at) !== null
  );
}

export function extractDeliveredShipment(
  topic: "fulfillments/update" | "fulfillment_events/create",
  body: Record<string, unknown>,
): { orderId: string; quantities: ReadonlyMap<string, number> } | null {
  if (topic === "fulfillments/update" && body.shipment_status !== "delivered") return null;
  if (topic === "fulfillment_events/create" && body.status !== "delivered") return null;
  if (body.fulfillment_status !== undefined && body.fulfillment_status !== "fulfilled") return null;
  if (body.cancelled_at != null || body.cancel_reason != null || body.financial_status === "voided")
    return null;
  if (body.status !== undefined && body.status !== "success" && body.status !== "delivered")
    return null;
  if (body.shipment_status !== undefined && body.shipment_status !== "delivered") return null;
  const orderId = hostId(body.order_id);
  if (!orderId) return null;

  const quantities = new Map<string, number>();
  if (body.line_items === undefined) return { orderId, quantities };
  if (!Array.isArray(body.line_items) || body.line_items.length === 0) return null;
  for (const line of body.line_items) {
    if (!isRecord(line)) return null;
    const key = hostId(line.id);
    const quantity = lineQuantity(line.quantity);
    if (!key || quantity === null || quantities.has(key)) return null;
    quantities.set(key, quantity);
  }
  return { orderId, quantities };
}
