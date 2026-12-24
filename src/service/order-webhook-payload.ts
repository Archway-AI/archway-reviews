/**
 * Shared Shopify / Archway Commerce order & fulfillment webhook payload parsers.
 * Used identically by direct host webhooks (`src/service/host-bridge.ts`) and the dedicated
 * flagship Shopify shell S2S bridge (`src/api/shopify-shell-bridge.ts`) so both paths enforce
 * the exact same business rules without drift.
 */
import { isRecord } from "../domain/policy.ts";
import type { OrderLineItemMeta } from "../store/requests.ts";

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

export function parseCents(raw: unknown): number {
  if (typeof raw === "number" && Number.isFinite(raw)) return Math.max(0, Math.round(raw));
  if (typeof raw === "string") {
    const num = Number.parseFloat(raw);
    if (Number.isFinite(num)) return Math.max(0, Math.round(num * 100));
  }
  return 0;
}

export function parseOrderLineItems(order: Record<string, unknown>): OrderLineItemMeta[] {
  if (!Array.isArray(order.line_items)) return [];
  const items: OrderLineItemMeta[] = [];
  for (const raw of order.line_items) {
    if (!isRecord(raw)) continue;
    const productId =
      raw.product_id !== undefined && raw.product_id !== null ? String(raw.product_id) : "";
    const lineItemId = raw.id !== undefined && raw.id !== null ? String(raw.id) : productId;
    if (!productId) continue;
    items.push({
      lineItemId,
      productId,
      title: typeof raw.title === "string" && raw.title.trim() ? raw.title.trim() : "Product",
      imageUrl: typeof raw.image_url === "string" ? raw.image_url : null,
    });
  }
  return items;
}

export interface ParsedOrderCreatedInput {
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

  return {
    orderId,
    customerId,
    email,
    displayName,
    hasMarketingConsent: body.buyer_accepts_marketing === true,
    ...extractSmsContact(customer),
    isTestOrder: body.test === true,
    items: parseOrderLineItems(body),
  };
}

export interface ParsedCheckoutAttribution {
  readonly orderId: string;
  readonly cartToken: string | null;
  readonly alternateCartTokens?: readonly string[];
  readonly totalCents: number;
  readonly currencyCode: string;
  readonly checkoutExperiments: Record<string, string>;
}

export function extractCheckoutAttribution(
  body: Record<string, unknown>,
  orderId: string,
): ParsedCheckoutAttribution | null {
  const checkoutExperiments = extractCheckoutExperiments(body);
  if (Object.keys(checkoutExperiments).length === 0) return null;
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
    totalCents: parseCents(body.total_price_cents ?? body.total_price),
    currencyCode:
      typeof body.currency === "string" && /^[A-Z]{3}$/.test(body.currency) ? body.currency : "USD",
    checkoutExperiments,
  };
}

export function isFulfilledOrderPayload(body: Record<string, unknown>): boolean {
  return (
    body.id !== undefined &&
    body.id !== null &&
    (body.fulfillment_status === "fulfilled" ||
      (Array.isArray(body.fulfillments) && body.fulfillments.length > 0))
  );
}

export function isCancelledOrderPayload(body: Record<string, unknown>): boolean {
  return (
    body.id !== undefined &&
    body.id !== null &&
    (body.cancelled_at != null || body.cancel_reason != null || body.financial_status === "voided")
  );
}

export function extractDeliveredOrderId(
  topic: "fulfillments/update" | "fulfillment_events/create",
  body: Record<string, unknown>,
): string | null {
  if (topic === "fulfillments/update" && body.shipment_status !== "delivered") return null;
  if (topic === "fulfillment_events/create" && body.status !== "delivered") return null;
  if (body.order_id === undefined || body.order_id === null) return null;
  const orderId = String(body.order_id).trim();
  return orderId.length > 0 ? orderId : null;
}
