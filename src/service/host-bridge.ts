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
import { withTenantTransaction } from "../store/db.ts";
import {
  findTenantIdByHostShop,
  isTenantUninstalled,
  type OrderLineItemMeta,
} from "../store/requests.ts";
import type { CheckoutCroService } from "./checkout-cro.ts";
import {
  DEFAULT_ADMIN_API_VERSION,
  postAdminGraphql,
  type ResolveShopSession,
} from "./host-rating-adapters.ts";
import type { IncentiveService } from "./incentives.ts";
import type { QaAndAiService } from "./qa-and-ai.ts";
import type { RequestService } from "./requests.ts";
import type { ReviewCore } from "./review-core.ts";
import { planFromShopifySubscriptionName, type BillingService } from "./webhooks-and-billing.ts";

const ACTIVE_SUBSCRIPTIONS_QUERY = `query ArchwayVerifyActiveSubscriptions {
  currentAppInstallation {
    activeSubscriptions {
      id
      name
      status
      test
      currentPeriodEnd
    }
  }
}`;

interface ActiveSubscriptionsPayload {
  readonly currentAppInstallation?: {
    readonly activeSubscriptions?: readonly {
      readonly id?: string | null;
      readonly name?: string | null;
      readonly status?: string | null;
      readonly test?: boolean | null;
      readonly currentPeriodEnd?: string | null;
    }[];
  } | null;
}

export interface HostWebhookBridgeDeps {
  readonly host: HostAdapter;
  readonly pool: pg.Pool;
  readonly core: ReviewCore;
  readonly requests: RequestService;
  readonly cro: CheckoutCroService;
  readonly qaAndAi?: Pick<QaAndAiService, "eraseQaForEmail" | "eraseQaForCustomer">;
  readonly incentives?: Pick<IncentiveService, "eraseForReview">;
  readonly billing?: Pick<BillingService, "recordSubscriptionUpdate">;
  readonly resolveShopSession?: ResolveShopSession;
  readonly billingTestMode?: boolean;
  readonly fetchImpl?: typeof fetch;
  readonly apiVersion?: string;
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
  const fetchImpl = deps.fetchImpl ?? fetch;
  const apiVersion = deps.apiVersion ?? DEFAULT_ADMIN_API_VERSION;

  async function redactShopTenant(tenantId: string): Promise<void> {
    const uninstalled = await withTenantTransaction(deps.pool, tenantId, (db) =>
      isTenantUninstalled(db, tenantId),
    );
    if (!uninstalled) return;

    // 1. Erase every non-erased review, drain outbox markers, and finalize scrubbing + media deletes.
    const reviewIds = await withTenantTransaction(deps.pool, tenantId, async (db) => {
      const { rows } = await db.query<{ id: string }>(
        "select id from review where tenant_id = $1 and state <> 'erased'",
        [tenantId],
      );
      return rows.map((r) => r.id);
    });
    for (const reviewId of reviewIds) {
      await deps.core.eraseReview(tenantId, reviewId);
      await deps.incentives?.eraseForReview(tenantId, reviewId);
    }
    const now = deps.clock.now();
    await withTenantTransaction(deps.pool, tenantId, async (db) => {
      await db.query(
        "update outbox set done_at = coalesce(done_at, $2) where tenant_id = $1 and done_at is null",
        [tenantId, now],
      );
    });
    for (let pass = 0; pass < 100; pass++) {
      const finalized = await deps.core.finalizePendingErasures(tenantId, 500);
      if (finalized.length === 0) break;
    }

    // 2. Scrub / delete all tenant operational & PII tables under FORCE RLS.
    await withTenantTransaction(deps.pool, tenantId, async (db) => {
      await db.query("delete from product_answer where tenant_id = $1", [tenantId]);
      await db.query("delete from product_question where tenant_id = $1", [tenantId]);
      await db.query("delete from product_ai_summary where tenant_id = $1", [tenantId]);
      await db.query("delete from outbound_webhook_delivery where tenant_id = $1", [tenantId]);
      await db.query("delete from outbound_webhook_endpoint where tenant_id = $1", [tenantId]);
      await db.query("delete from checkout_cro_order_attribution where tenant_id = $1", [tenantId]);
      await db.query("delete from checkout_cro_exposure where tenant_id = $1", [tenantId]);
      await db.query("delete from checkout_cro_daily_rollup where tenant_id = $1", [tenantId]);
      await db.query("delete from feed_token where tenant_id = $1", [tenantId]);
      await db.query("delete from mail_send_idempotency where tenant_id = $1", [tenantId]);
      await db.query("delete from mail_feedback_dedupe where tenant_id = $1", [tenantId]);
      await db.query("delete from mail_suppression_v2 where tenant_id = $1", [tenantId]);
      await db.query("delete from suppression where tenant_id = $1", [tenantId]);
      await db.query("delete from collection_submit_rate where tenant_id = $1", [tenantId]);
      await db.query("delete from request where tenant_id = $1", [tenantId]);
      await db.query("delete from review_request_order where tenant_id = $1", [tenantId]);
      await db.query("delete from incentive_issuance where tenant_id = $1", [tenantId]);
      await db.query("delete from incentive_program where tenant_id = $1", [tenantId]);
      await db.query("delete from review_attribute where tenant_id = $1", [tenantId]);
      await db.query("delete from remoderation_item where tenant_id = $1", [tenantId]);
      await db.query("delete from import_batch where tenant_id = $1", [tenantId]);
      await db.query("delete from product_rating_summary where tenant_id = $1", [tenantId]);
      await db.query("delete from store_rating_summary where tenant_id = $1", [tenantId]);
      await db.query("delete from escalation where tenant_id = $1", [tenantId]);
    });
  }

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
        if (req.ordersToRedact && req.ordersToRedact.length > 0) {
          for (const id of await deps.core.eraseReviewsForOrders(tenantId, req.ordersToRedact)) {
            erasedReviewIds.add(id);
          }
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

        const orderIds = req.ordersToRedact ?? [];
        const reviewIdList = [...erasedReviewIds];
        const deletedCro = await withTenantTransaction(deps.pool, tenantId, async (db) => {
          await db.query(
            `update outbound_webhook_delivery
             set payload_json = '{}'::jsonb,
                 status = case when status in ('pending', 'failed') then 'dead_letter' else status end
             where tenant_id = $1
               and (
                 payload_json->>'customerId' = $2
                 or payload_json->>'reviewId' = any($3::text[])
                 or payload_json->>'orderId' = any($4::text[])
               )`,
            [tenantId, req.customerId, reviewIdList, [...orderIds]],
          );
          if (orderIds.length === 0) return false;
          const delAttr = await db.query<{ cartToken: string | null }>(
            `delete from checkout_cro_order_attribution
             where tenant_id = $1 and order_id = any($2::text[])
             returning cart_token as "cartToken"`,
            [tenantId, [...orderIds]],
          );
          const cartTokens = [
            ...new Set(delAttr.rows.map((r) => r.cartToken).filter((t): t is string => Boolean(t))),
          ];
          if (cartTokens.length > 0) {
            await db.query(
              `delete from checkout_cro_exposure
               where tenant_id = $1 and cart_token = any($2::text[])`,
              [tenantId, cartTokens],
            );
          }
          return (delAttr.rowCount ?? 0) > 0;
        });
        if (deletedCro) {
          await deps.cro.refreshDailyRollups(tenantId);
        }
        // Finalize any erased reviews that have zero open outbox jobs right away.
        await deps.core.finalizePendingErasures(tenantId);
      } else {
        const rows = await withTenantTransaction(deps.pool, tenantId, async (db) => {
          const res = await db.query(
            `select id, product_id as "productId", state, submitted_at as "submittedAt"
             from review
             where tenant_id = $1 and author_customer_id = $2`,
            [tenantId, req.customerId],
          );
          return res.rows;
        });
        await deps.onDataRequest?.({
          tenantId,
          customerId: req.customerId,
          ...(req.dataRequestId ? { dataRequestId: req.dataRequestId } : {}),
          reviews: rows,
        });
      }
    },
    onShopLifecycle: async (event) => {
      const tenantId = resolveReviewsTenantId(event.tenant);
      if (event.topic === "app/uninstalled") {
        // Ignore a spoofed/stale uninstall event if host-kit confirmed the install is still live.
        const hostStatus = (event as { hostAnswer?: { status?: string } }).hostAnswer?.status;
        if (hostStatus !== "live") {
          await deps.requests.handleAppUninstalled(tenantId);
        }
      } else if (event.topic === "shop/redact") {
        await redactShopTenant(tenantId);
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
        const isFulfilledPayload =
          body.fulfillment_status === "fulfilled" ||
          (Array.isArray(body.fulfillments) && body.fulfillments.length > 0);
        if (!isFulfilledPayload) return;
        await deps.requests.handleOrderFulfilled(tenantId, String(body.id));
      },

      "orders/cancelled": async (event) => {
        const tenantId = resolveReviewsTenantId(event.claimed.tenant);
        const body = parseJsonObject(event.rawBody);
        if (!body || body.id === undefined || body.id === null) return;
        const isCancelledPayload =
          body.cancelled_at != null ||
          body.cancel_reason != null ||
          body.financial_status === "voided";
        if (!isCancelledPayload) return;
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
        if (sub.test === true && deps.billingTestMode !== true) return;
        const parsedPlan = planFromShopifySubscriptionName(sub.name);
        if (!parsedPlan) return;
        let status = mapShopifySubscriptionStatus(sub.status);
        let planTier = parsedPlan.planTier;
        let billingInterval = parsedPlan.billingInterval;
        let externalSubscriptionId =
          typeof sub.admin_graphql_api_id === "string" && sub.admin_graphql_api_id.trim()
            ? sub.admin_graphql_api_id.trim()
            : null;
        let currentPeriodEnd =
          typeof sub.current_period_end === "string" &&
          !Number.isNaN(Date.parse(sub.current_period_end))
            ? new Date(sub.current_period_end)
            : null;

        // Shopify does not sign `X-Shopify-Shop-Domain`; when an authoritative OAuth session exists
        // for the resolved tenant, verify subscription truth directly against Shopify Admin GraphQL.
        if (hostKind === "shopify" && deps.resolveShopSession) {
          const session = await deps.resolveShopSession(tenantId);
          if (session) {
            const data = await postAdminGraphql<ActiveSubscriptionsPayload>(
              fetchImpl,
              session,
              apiVersion,
              ACTIVE_SUBSCRIPTIONS_QUERY,
              {},
            );
            const activeSubs = data.currentAppInstallation?.activeSubscriptions ?? [];
            const matched = activeSubs.find(
              (entry) =>
                (externalSubscriptionId !== null && entry.id === externalSubscriptionId) ||
                (externalSubscriptionId === null && entry.name === sub.name),
            );
            if (status === "active" || status === "trial") {
              if (!matched) return;
              if (matched.test === true && deps.billingTestMode !== true) return;
              const verifiedPlan = matched.name
                ? planFromShopifySubscriptionName(matched.name)
                : null;
              if (!verifiedPlan) return;
              planTier = verifiedPlan.planTier;
              billingInterval = verifiedPlan.billingInterval;
              status = mapShopifySubscriptionStatus(matched.status ?? sub.status);
              externalSubscriptionId = matched.id ?? externalSubscriptionId;
              currentPeriodEnd =
                typeof matched.currentPeriodEnd === "string" &&
                !Number.isNaN(Date.parse(matched.currentPeriodEnd))
                  ? new Date(matched.currentPeriodEnd)
                  : currentPeriodEnd;
            } else if (
              (status === "cancelled" || status === "frozen") &&
              matched &&
              mapShopifySubscriptionStatus(matched.status ?? "") === "active"
            ) {
              // Refute spoofed cancellation/freeze when Shopify reports the subscription still active.
              return;
            }
          }
        }

        await deps.billing.recordSubscriptionUpdate(tenantId, {
          host: hostKind,
          planTier,
          billingInterval,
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
