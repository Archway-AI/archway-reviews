import {
  SHOPIFY_DEPLOYMENT,
  createMemoryDeliveryLog,
  createMemoryReplayLedger,
  createWebhookReceiver,
  parseTenantKey,
  tenantKeyToString,
  type DeliveryLog,
  type HostAdapter,
  type ReplayLedger,
  type ShopLifecycleEvent,
  type ShopLifecycleRefused,
  type TenantKey,
  type TokenCustody,
  type WebhookReceiver,
} from "@archwayai/host-kit";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import type pg from "pg";
import { mapShopifySubscriptionStatus } from "../domain/billing.ts";
import type { Clock } from "../domain/deadline.ts";
import { isRecord } from "../domain/policy.ts";
import { findTenantIdByHostShop, type OrderLineItemMeta } from "../store/requests.ts";
import type { CheckoutCroService } from "./checkout-cro.ts";
import type { IncentiveService } from "./incentives.ts";
import type { QaAndAiService } from "./qa-and-ai.ts";
import type { RequestService } from "./requests.ts";
import type { ReviewCore } from "./review-core.ts";
import { planFromShopifySubscriptionName, type BillingService } from "./webhooks-and-billing.ts";

export interface HostWebhookBridgeDeps {
  readonly host: HostAdapter;
  readonly pool: pg.Pool;
  readonly core: ReviewCore;
  readonly requests: RequestService;
  readonly cro: CheckoutCroService;
  readonly qaAndAi?: Pick<QaAndAiService, "eraseQaForEmail" | "eraseQaForCustomer">;
  readonly incentives?: Pick<IncentiveService, "eraseForReview">;
  readonly billing?: Pick<BillingService, "recordSubscriptionUpdate">;
  readonly custody: Pick<TokenCustody, "get">;
  readonly clock: Clock;
  readonly deliveries?: DeliveryLog;
  readonly replays?: ReplayLedger;
  readonly onShopLifecycle?: (event: ShopLifecycleEvent) => Promise<void>;
  readonly onLifecycleRefused?: (refused: ShopLifecycleRefused) => Promise<void>;
  readonly onDataRequest?: (payload: {
    readonly tenantId: string;
    readonly customerId: string;
    readonly dataRequestId?: string;
    readonly reviews: readonly unknown[];
  }) => Promise<void>;
}

function parseJsonObject(rawBody: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(rawBody);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

const EXPERIMENT_ATTR_PREFIX = "archway_exp_";

function extractCheckoutExperiments(order: Record<string, unknown>): Record<string, string> {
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
        } catch {
          // Ignore malformed legacy attribute JSON so independently keyed attributes still decode.
        }
      } else if (attr.name.startsWith(EXPERIMENT_ATTR_PREFIX)) {
        const expId = attr.name.slice(EXPERIMENT_ATTR_PREFIX.length);
        if (expId.length > 0 && attr.value.length > 0) out[expId] = attr.value;
      }
    }
  }
  return out;
}

function parseCents(raw: unknown): number {
  if (typeof raw === "number" && Number.isFinite(raw)) return Math.max(0, Math.round(raw));
  if (typeof raw === "string") {
    const num = Number.parseFloat(raw);
    if (Number.isFinite(num)) return Math.max(0, Math.round(num * 100));
  }
  return 0;
}

function parseOrderLineItems(order: Record<string, unknown>): OrderLineItemMeta[] {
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

function deriveHostTenantKey(host: HostAdapter, tenantId: string): TenantKey {
  if (host.id === "commerce") {
    const res = parseTenantKey({
      kind: "stopgap",
      host: "commerce",
      deployment: host.deployment,
      clientId: tenantId,
    });
    if (!res.ok) throw new Error(`invalid commerce tenant key: ${res.error}`);
    return res.value;
  }
  // Numeric deterministic shop id derived from tenant UUID for host-kit TenantKey compatibility.
  const digest = createHash("sha256").update(tenantId, "utf8").digest();
  const numericId = String((digest.readBigUInt64BE(0) % 9_000_000_000_000_000n) + 1_000_000n);
  const res = parseTenantKey({
    kind: "shop",
    host: "shopify",
    deployment: SHOPIFY_DEPLOYMENT,
    shopId: numericId,
  });
  if (!res.ok) throw new Error(`invalid shopify tenant key: ${res.error}`);
  return res.value;
}

/**
 * Dual-host webhook bridge powered by `@archwayai/host-kit`.
 * Handles Shopify and Archway Commerce webhooks identically:
 * - `orders/create` (stores order request context + attributes Checkout CRO experiments)
 * - `orders/fulfilled` (schedules fallback review request)
 * - `orders/cancelled` (exits open requests with `order_cancelled`)
 * - `fulfillments/update` (acts ONLY on `shipment_status === 'delivered'`, idempotent)
 * - `fulfillment_events/create` (Shopify delivered trigger)
 * - `customers_email_marketing_consent/update` (updates marketing consent)
 * - `customers/redact` (revokes links, erases customer + order-email reviews, scrubs order PII,
 *   writes tombstone suppressions)
 * - `customers/data_request` (compiles reviews export)
 * - `app/uninstalled` (persists the uninstall and cancels queued requests) & `shop/redact`
 *   (both then delegate to the host lifecycle handler)
 */
export function createHostWebhookBridge(deps: HostWebhookBridgeDeps): WebhookReceiver {
  const hostKind = deps.host.id === "commerce" ? "commerce" : "shopify";
  const keyToTenantId = new Map<string, string>();
  const verifiedPayloadEmail = new AsyncLocalStorage<string | null>();

  function resolveReviewsTenantId(tenantKey: TenantKey): string {
    const mapped = keyToTenantId.get(tenantKeyToString(tenantKey));
    if (!mapped) throw new Error("unmapped host tenant key");
    return mapped;
  }

  const receiver = createWebhookReceiver({
    host: deps.host,
    app: "reviews",
    custody: deps.custody,
    deliveries: deps.deliveries ?? createMemoryDeliveryLog(),
    replays: deps.replays ?? createMemoryReplayLedger(),
    now: () => deps.clock.now(),
    tenants: async ({ shop }) => {
      const tenantId = await findTenantIdByHostShop(deps.pool, hostKind, shop);
      if (!tenantId) return undefined;
      const key = deriveHostTenantKey(deps.host, tenantId);
      keyToTenantId.set(tenantKeyToString(key), tenantId);
      return key;
    },
    erase: async (req) => {
      const tenantId = resolveReviewsTenantId(req.tenant);
      if (req.kind === "customer_redact") {
        // Recover stored order emails BEFORE scrubbing, AND merge any email carried on the
        // host-verified customers/redact payload so email-only reviews/questions without an order
        // row are still erased.
        const targets = await deps.requests.recoverRedactionTargets(
          tenantId,
          req.customerId,
          req.ordersToRedact,
        );
        const emails = new Set(targets.emails.map((email) => email.trim().toLowerCase()));
        const payloadEmail = verifiedPayloadEmail.getStore()?.trim().toLowerCase();
        if (payloadEmail) emails.add(payloadEmail);

        const erasedReviewIds = new Set<string>();
        for (const id of await deps.core.eraseReviewsForCustomer(tenantId, req.customerId)) {
          erasedReviewIds.add(id);
        }
        await deps.qaAndAi?.eraseQaForCustomer(tenantId, req.customerId);
        for (const email of emails) {
          for (const id of await deps.core.eraseReviewsForEmail(tenantId, email)) {
            erasedReviewIds.add(id);
          }
          await deps.qaAndAi?.eraseQaForEmail(tenantId, email);
        }
        for (const reviewId of erasedReviewIds) {
          await deps.incentives?.eraseForReview(tenantId, reviewId);
        }
        await deps.requests.handleCustomerRedact(
          tenantId,
          req.customerId,
          [...emails],
          req.ordersToRedact,
        );
      } else {
        const { rows } = await deps.pool.query(
          `select id, product_id as "productId", state, submitted_at as "submittedAt"
           from review
           where tenant_id = $1 and author_customer_id = $2`,
          [tenantId, req.customerId],
        );
        await deps.onDataRequest?.({
          tenantId,
          customerId: req.customerId,
          ...(req.dataRequestId ? { dataRequestId: req.dataRequestId } : {}),
          reviews: rows,
        });
      }
    },
    onShopLifecycle: async (event) => {
      if (event.topic === "app/uninstalled") {
        // Persist the uninstall and stop every queued request before any further dispatch.
        await deps.requests.handleAppUninstalled(resolveReviewsTenantId(event.tenant));
      }
      await deps.onShopLifecycle?.(event);
    },
    onLifecycleRefused: async (refused) => {
      await deps.onLifecycleRefused?.(refused);
    },
    topics: {
      "orders/create": async (event) => {
        const tenantId = resolveReviewsTenantId(event.claimed.tenant);
        const body = parseJsonObject(event.rawBody);
        if (!body || body.id === undefined || body.id === null) return;
        const orderId = String(body.id);
        const customer = isRecord(body.customer) ? body.customer : null;
        const customerId =
          customer && customer.id !== undefined && customer.id !== null
            ? String(customer.id)
            : null;
        const email =
          typeof body.email === "string"
            ? body.email
            : typeof customer?.email === "string"
              ? customer.email
              : null;
        const displayName =
          typeof customer?.first_name === "string" ? customer.first_name.trim() : null;

        await deps.requests.recordOrderCreated(tenantId, {
          orderId,
          customerId,
          email,
          displayName,
          hasMarketingConsent: body.buyer_accepts_marketing === true,
          isTestOrder: body.test === true,
          items: parseOrderLineItems(body),
        });

        const checkoutExperiments = extractCheckoutExperiments(body);
        if (Object.keys(checkoutExperiments).length > 0) {
          const checkoutToken =
            typeof body.checkout_token === "string" && body.checkout_token.length > 0
              ? body.checkout_token
              : null;
          const cartToken =
            typeof body.cart_token === "string" && body.cart_token.length > 0
              ? body.cart_token
              : null;
          const primaryToken = cartToken ?? checkoutToken;
          const alternateCartTokens =
            cartToken && checkoutToken && cartToken !== checkoutToken ? [checkoutToken] : undefined;
          await deps.cro.recordOrderAttribution(tenantId, {
            orderId,
            cartToken: primaryToken,
            ...(alternateCartTokens ? { alternateCartTokens } : {}),
            totalCents: parseCents(body.total_price_cents ?? body.total_price),
            currencyCode:
              typeof body.currency === "string" && /^[A-Z]{3}$/.test(body.currency)
                ? body.currency
                : "USD",
            checkoutExperiments,
          });
        }
      },

      "orders/fulfilled": async (event) => {
        const tenantId = resolveReviewsTenantId(event.claimed.tenant);
        const body = parseJsonObject(event.rawBody);
        if (!body || body.id === undefined || body.id === null) return;
        await deps.requests.handleOrderFulfilled(tenantId, String(body.id));
      },

      "orders/cancelled": async (event) => {
        const tenantId = resolveReviewsTenantId(event.claimed.tenant);
        const body = parseJsonObject(event.rawBody);
        if (!body || body.id === undefined || body.id === null) return;
        await deps.requests.handleOrderCancelled(tenantId, String(body.id));
      },

      "fulfillments/update": async (event) => {
        const tenantId = resolveReviewsTenantId(event.claimed.tenant);
        const body = parseJsonObject(event.rawBody);
        if (!body || body.shipment_status !== "delivered") return;
        const orderId =
          body.order_id !== undefined && body.order_id !== null ? String(body.order_id) : "";
        if (!orderId) return;
        await deps.requests.handleFulfillmentDelivered(tenantId, orderId);
      },

      "fulfillment_events/create": async (event) => {
        const tenantId = resolveReviewsTenantId(event.claimed.tenant);
        const body = parseJsonObject(event.rawBody);
        if (!body || body.status !== "delivered") return;
        const orderId =
          body.order_id !== undefined && body.order_id !== null ? String(body.order_id) : "";
        if (!orderId) return;
        await deps.requests.handleFulfillmentDelivered(tenantId, orderId);
      },

      "customers_email_marketing_consent/update": async (event) => {
        const tenantId = resolveReviewsTenantId(event.claimed.tenant);
        const body = parseJsonObject(event.rawBody);
        if (!body) return;
        const customerId =
          body.customer_id !== undefined && body.customer_id !== null
            ? String(body.customer_id)
            : "";
        if (!customerId) return;
        const consent = isRecord(body.email_marketing_consent)
          ? body.email_marketing_consent.state
          : body.state;
        await deps.requests.handleCustomerConsentUpdate(
          tenantId,
          customerId,
          consent === "subscribed",
        );
      },

      "app_subscriptions/update": async (event) => {
        if (!deps.billing) return;
        const tenantId = resolveReviewsTenantId(event.claimed.tenant);
        const body = parseJsonObject(event.rawBody);
        const sub = body && isRecord(body.app_subscription) ? body.app_subscription : null;
        if (!sub || typeof sub.status !== "string" || typeof sub.name !== "string") return;
        const parsedPlan = planFromShopifySubscriptionName(sub.name);
        if (!parsedPlan) return;
        const status = mapShopifySubscriptionStatus(sub.status);
        const externalSubscriptionId =
          typeof sub.admin_graphql_api_id === "string" && sub.admin_graphql_api_id.trim()
            ? sub.admin_graphql_api_id.trim()
            : null;
        const currentPeriodEnd =
          typeof sub.current_period_end === "string" &&
          !Number.isNaN(Date.parse(sub.current_period_end))
            ? new Date(sub.current_period_end)
            : null;
        await deps.billing.recordSubscriptionUpdate(tenantId, {
          host: hostKind,
          planTier: parsedPlan.planTier,
          billingInterval: parsedPlan.billingInterval,
          status,
          externalSubscriptionId,
          currentPeriodEnd,
        });
      },
    },
  });

  return {
    receive(input) {
      const rawText =
        typeof input.rawBody === "string"
          ? input.rawBody
          : new TextDecoder("utf-8").decode(input.rawBody);
      const parsed = parseJsonObject(rawText);
      const customer = parsed && isRecord(parsed.customer) ? parsed.customer : null;
      const email =
        typeof customer?.email === "string" && customer.email.trim().length > 0
          ? customer.email.trim()
          : null;
      return verifiedPayloadEmail.run(email, () => receiver.receive(input));
    },
  };
}
