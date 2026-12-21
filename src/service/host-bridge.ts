import {
  SHOPIFY_DEPLOYMENT,
  createWebhookReceiver,
  parseTenantKey,
  sameTenant,
  type DeliveryLog,
  type HostAdapter,
  type ReplayLedger,
  type ShopDomain,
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
import { ReviewError } from "../domain/errors.ts";
import { isRecord } from "../domain/policy.ts";
import { canonicalUuid, isUuid } from "../domain/uuid.ts";
import { withTenantTransaction, type Db } from "../store/db.ts";
import { findTenantIdByHostShop, type OrderLineItemMeta } from "../store/requests.ts";
import { deletePreRedactionGrant } from "../store/token-custody.ts";
import { scrubDeliveriesForErasure } from "../store/webhooks-and-billing.ts";
import type { CheckoutCroService } from "./checkout-cro.ts";
import {
  DEFAULT_ADMIN_API_VERSION,
  postAdminGraphql,
  type ResolveShopSession,
} from "./host-rating-adapters.ts";
import type { IncentiveService } from "./incentives.ts";
import type { QaAndAiService } from "./qa-and-ai.ts";
import type { RatingSyncService } from "./rating-sync.ts";
import type { RequestService } from "./requests.ts";
import type { ReviewCore } from "./review-core.ts";
import type { VideoProcessingService } from "./video-processing.ts";
import { planFromShopifySubscriptionName, type BillingService } from "./webhooks-and-billing.ts";

const CUSTOMER_CONSENT_QUERY = `query ArchwayCustomerConsent($id: ID!) {
  customer(id: $id) {
    id
    defaultEmailAddress { marketingState marketingUpdatedAt }
  }
}`;

interface CustomerConsentPayload {
  readonly customer?: {
    readonly id: string;
    readonly defaultEmailAddress?: {
      readonly marketingState?: string | null;
      readonly marketingUpdatedAt?: string | null;
    } | null;
  } | null;
}

const ORDER_OWNERSHIP_QUERY = `query ArchwayOrderOwnership($id: ID!) {
  order(id: $id) { id }
}`;

interface OrderOwnershipPayload {
  readonly order?: { readonly id?: string | null } | null;
}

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
  readonly videoProcessing?: Pick<
    VideoProcessingService,
    "eraseVideoAssetsForReview" | "drainPendingVideoCleanups"
  >;
  readonly ratingSync?: Pick<RatingSyncService, "drainOutbox">;
  readonly billing?: Pick<BillingService, "recordSubscriptionUpdate">;
  readonly resolveShopSession?: ResolveShopSession;
  /** Replaces the Admin API order lookup that binds a Shopify order delivery to its shop. */
  readonly confirmOrderOwnership?: (tenantId: string, orderId: string) => Promise<boolean>;
  readonly billingTestMode?: boolean;
  readonly fetchImpl?: typeof fetch;
  readonly apiVersion?: string;
  readonly custody: Pick<TokenCustody, "get"> & Partial<Pick<TokenCustody, "delete">>;
  /** Optional resolver returning the canonical OAuth `TenantKey` persisted for this tenant. */
  readonly resolveTenantKey?: (tenantId: string, shop: ShopDomain) => Promise<TenantKey | null>;
  readonly clock: Clock;
  /** Durable in production (`src/store/webhook-ledger.ts`). The kit's memory adapters are for tests. */
  readonly deliveries: DeliveryLog;
  readonly replays: ReplayLedger;
  readonly onShopLifecycle?: (event: ShopLifecycleEvent) => Promise<void>;
  readonly onLifecycleRefused?: (refused: ShopLifecycleRefused) => Promise<void>;
  readonly onDataRequest?: (payload: {
    readonly tenantId: string;
    readonly customerId: string;
    readonly dataRequestId?: string;
    readonly reviews: readonly unknown[];
  }) => Promise<void>;
}

/**
 * A delivery the bridge cannot act on yet. The receiver answers 503 with `code` as the detail, so
 * the host sends it again later.
 */
export class RetryableWebhookError extends Error {
  override readonly name = "RetryableWebhookError";
  readonly code: RetryableWebhookCode;
  constructor(code: RetryableWebhookCode) {
    super(code);
    this.code = code;
  }
}

const RETRYABLE_WEBHOOK_CODES = [
  "host_status_unknown",
  "tenant_not_uninstalled",
  "billing_session_unavailable",
  "order_session_unavailable",
] as const;
type RetryableWebhookCode = (typeof RETRYABLE_WEBHOOK_CODES)[number];

const isRetryableWebhookCode = (detail: string | undefined) =>
  RETRYABLE_WEBHOOK_CODES.some((code) => code === detail);

const isTenantInactive = (error: unknown) =>
  error instanceof ReviewError &&
  error.code === "illegal_transition" &&
  isRecord(error.detail) &&
  error.detail.reason === "tenant_inactive";

function ignoringInactiveTenant<E>(handler: (event: E) => Promise<void>) {
  return async (event: E) => {
    try {
      await handler(event);
    } catch (error) {
      if (!isTenantInactive(error)) throw error;
    }
  };
}

/** An order payload carries line items or an order number. A shop or customer payload has neither. */
const isOrderPayload = (body: Record<string, unknown>) =>
  body.id !== undefined &&
  body.id !== null &&
  (Array.isArray(body.line_items) || typeof body.order_number === "number");

interface DeliveryScope {
  readonly payloadEmail: string | null;
  tenant?: {
    readonly id: string;
    /** Names this tenant alone in the delivery log and the replay ledger. */
    readonly key: TenantKey;
    /** The key token custody holds the tenant's OAuth grant under. */
    readonly custodyKey: TenantKey;
  };
}

function parseJsonObject(rawBody: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(rawBody);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function consentTimestamp(value: unknown): Date | null {
  // Date.parse alone accepts local times and normalizes impossible dates.
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(
      value,
    )
  ) {
    return null;
  }
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  const day = value.slice(0, 10);
  return new Date(day).toISOString().startsWith(day) ? date : null;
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
        } catch {}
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
 * - `app/uninstalled` (persists the uninstall and cancels queued requests, only when the host
 *   answers `not_live` for the held token) & `shop/redact` (never for a `live` shop). An `unknown`
 *   host answer for a tenant not yet recorded as uninstalled is answered 503, so the host retries.
 *   Both then delegate to the host lifecycle handler.
 */
export function createHostWebhookBridge(deps: HostWebhookBridgeDeps): WebhookReceiver {
  const hostKind = deps.host.id === "commerce" ? "commerce" : "shopify";
  function hostCustomerId(id: string): string {
    return hostKind === "commerce" && isUuid(id) ? canonicalUuid(id) : id;
  }

  const deliveryScope = new AsyncLocalStorage<DeliveryScope>();
  const fetchImpl: typeof fetch = deps.fetchImpl ?? ((input, init) => fetch(input, init));
  const apiVersion = deps.apiVersion ?? DEFAULT_ADMIN_API_VERSION;

  async function redactShopTenant(tenantId: string, tenant: TenantKey): Promise<void> {
    const accepted = await deps.core.requestTenantRedaction(tenantId);
    if (!accepted) throw new RetryableWebhookError("tenant_not_uninstalled");
    const { videoProcessing, custody, ratingSync } = deps;
    const deleteGrant = custody.delete?.bind(custody);
    await deps.core.processTenantRedaction(tenantId, {
      ...(deleteGrant
        ? {
            deleteHostGrant: () =>
              deletePreRedactionGrant(
                { pool: deps.pool, custody: { get: (g) => custody.get(g), delete: deleteGrant } },
                tenantId,
                { tenant, app: "reviews" },
              ),
          }
        : {}),
      onReviewErased: async (reviewId) => {
        await deps.incentives?.eraseForReview(tenantId, reviewId);
        await videoProcessing?.eraseVideoAssetsForReview(tenantId, reviewId);
      },
      ...(videoProcessing
        ? { drainVideoCleanups: () => videoProcessing.drainPendingVideoCleanups(tenantId) }
        : {}),
      ...(ratingSync
        ? {
            drainCacheInvalidations: async () => {
              await ratingSync.drainOutbox(tenantId, { onlyCacheInvalidations: true });
            },
          }
        : {}),
    });
  }

  function resolvedTenant(tenantKey: TenantKey) {
    const resolved = deliveryScope.getStore()?.tenant;
    if (!resolved || !sameTenant(resolved.key, tenantKey)) {
      throw new Error("unmapped host tenant key");
    }
    return resolved;
  }

  const resolveReviewsTenantId = (tenantKey: TenantKey) => resolvedTenant(tenantKey).id;

  async function tenantIsUninstalled(tenantId: string): Promise<boolean> {
    return withTenantTransaction(deps.pool, tenantId, async (db) => {
      const { rows } = await db.query<{ uninstalled: boolean }>(
        "select uninstalled_at is not null as uninstalled from tenant where id = $1",
        [tenantId],
      );
      return rows[0]?.uninstalled === true;
    });
  }

  async function shopifyTenantKey(tenantId: string): Promise<TenantKey | null> {
    const deployment = await withTenantTransaction(deps.pool, tenantId, async (db) => {
      const { rows } = await db.query<{ deployment: string }>(
        `select deployment from host_install where tenant_id = $1 and host = 'shopify' limit 1`,
        [tenantId],
      );
      return rows[0]?.deployment;
    });
    if (!deployment) return null;
    const parsed = parseTenantKey({
      kind: "shop",
      host: "shopify",
      deployment: SHOPIFY_DEPLOYMENT,
      shopId: deployment,
    });
    return parsed.ok ? parsed.value : null;
  }

  /**
   * Shopify signs the body but not the shop header, and a header-only host proof does not bind the
   * payload to a shop. A new order is acted on only after the resolved tenant's own host confirms
   * it. Later order events only touch orders already recorded for the tenant, and Shopify order
   * ids are global, so a recorded row is the binding and needs no Admin API call (which would also
   * miss orders older than the `read_orders` 60-day window). Without a wired session resolver
   * (unit wiring) new Shopify orders pass unchecked.
   */
  async function orderBelongsToTenant(
    event: { readonly claimed: { readonly proof: string } },
    tenantId: string,
    orderId: string,
    stage: "new" | "recorded" = "new",
  ): Promise<boolean> {
    if (hostKind !== "shopify") return event.claimed.proof === "signature";
    if (stage === "recorded") {
      const { rowCount } = await withTenantTransaction(deps.pool, tenantId, (db) =>
        db.query(`select 1 from review_request_order where tenant_id = $1 and order_id = $2`, [
          tenantId,
          orderId,
        ]),
      );
      return (rowCount ?? 0) > 0;
    }
    if (deps.confirmOrderOwnership) return deps.confirmOrderOwnership(tenantId, orderId);
    if (!deps.resolveShopSession) return true;
    if (!/^[1-9]\d*$/.test(orderId)) return false;
    const session = await deps.resolveShopSession(tenantId);
    if (!session) throw new RetryableWebhookError("order_session_unavailable");
    const id = `gid://shopify/Order/${orderId}`;
    const data = await postAdminGraphql<OrderOwnershipPayload>(
      fetchImpl,
      session,
      apiVersion,
      ORDER_OWNERSHIP_QUERY,
      { id },
    );
    return data.order?.id === id;
  }

  const receiver = createWebhookReceiver({
    host: deps.host,
    app: "reviews",
    custody: {
      get: (grant) =>
        deps.custody.get({ ...grant, tenant: resolvedTenant(grant.tenant).custodyKey }),
    },
    deliveries: deps.deliveries,
    replays: deps.replays,
    now: () => deps.clock.now(),
    tenants: async ({ shop }) => {
      const scope = deliveryScope.getStore();
      if (!scope) throw new Error("webhook delivery scope is missing");
      const tenantId = await findTenantIdByHostShop(deps.pool, hostKind, shop);
      if (!tenantId) return undefined;
      const oauthKey =
        (await deps.resolveTenantKey?.(tenantId, shop)) ??
        (hostKind === "shopify" ? await shopifyTenantKey(tenantId) : null);
      const derivedKey = deriveHostTenantKey(deps.host, tenantId);
      const key = hostKind === "commerce" ? derivedKey : (oauthKey ?? derivedKey);
      scope.tenant = { id: tenantId, key, custodyKey: oauthKey ?? key };
      return key;
    },
    erase: async (req) => {
      const customerId = hostCustomerId(req.customerId);
      const tenantId = resolveReviewsTenantId(req.tenant);
      if (req.kind === "customer_redact") {
        const targets = await deps.requests.recoverRedactionTargets(
          tenantId,
          customerId,
          req.ordersToRedact,
        );
        const orderIds = [...new Set([...(req.ordersToRedact ?? []), ...targets.orderIds])];
        const emails = new Set(targets.emails.map((email) => email.trim().toLowerCase()));
        const payloadEmail = deliveryScope.getStore()?.payloadEmail?.trim().toLowerCase();
        if (payloadEmail) emails.add(payloadEmail);

        let deletedCro = false;
        const scrubOrderRecords = async (
          db: Db,
          redactedOrderIds: readonly string[],
          reviewIds: readonly string[] = [],
        ) => {
          await scrubDeliveriesForErasure(
            db,
            tenantId,
            { reviewIds, customerId, orderIds: redactedOrderIds },
            deps.clock.now(),
          );
          if (redactedOrderIds.length === 0) return;
          const delAttr = await db.query<{ cartToken: string | null }>(
            `delete from checkout_cro_order_attribution
             where tenant_id = $1 and order_id = any($2::text[])
             returning cart_token as "cartToken"`,
            [tenantId, [...redactedOrderIds]],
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
          deletedCro ||= (delAttr.rowCount ?? 0) > 0;
        };

        const { scrubbedOrderIds } = await deps.requests.handleCustomerRedact(
          tenantId,
          customerId,
          [...emails],
          orderIds,
          { onOrdersScrubbed: scrubOrderRecords },
        );
        const redactedOrderIds = [
          ...new Set([
            ...orderIds,
            ...scrubbedOrderIds,
            ...(await deps.core.redactionOrderIds(tenantId, customerId, [...emails])),
          ]),
        ];

        const erasedReviewIds = new Set<string>();
        for (const id of await deps.core.eraseReviewsForCustomer(tenantId, customerId)) {
          erasedReviewIds.add(id);
        }
        await deps.qaAndAi?.eraseQaForCustomer(tenantId, customerId);
        for (const email of emails) {
          for (const id of await deps.core.eraseReviewsForEmail(tenantId, email)) {
            erasedReviewIds.add(id);
          }
          await deps.qaAndAi?.eraseQaForEmail(tenantId, email);
        }
        for (const id of await deps.core.eraseReviewsForOrders(tenantId, redactedOrderIds)) {
          erasedReviewIds.add(id);
        }
        for (const reviewId of erasedReviewIds) {
          await deps.incentives?.eraseForReview(tenantId, reviewId);
          await deps.videoProcessing?.eraseVideoAssetsForReview(tenantId, reviewId);
        }
        if (erasedReviewIds.size > 0) {
          await deps.videoProcessing?.drainPendingVideoCleanups(tenantId).catch(() => {});
        }
        await withTenantTransaction(deps.pool, tenantId, (db) =>
          scrubOrderRecords(db, redactedOrderIds, [...erasedReviewIds]),
        );
        if (deletedCro) {
          await deps.cro.refreshDailyRollups(tenantId);
        }
        await deps.core.finalizePendingErasures(tenantId);
      } else {
        const rows = await withTenantTransaction(deps.pool, tenantId, async (db) => {
          const res = await db.query(
            `select id, product_id as "productId", state, submitted_at as "submittedAt"
             from review
             where tenant_id = $1 and author_customer_id = $2`,
            [tenantId, customerId],
          );
          return res.rows;
        });
        await deps.onDataRequest?.({
          tenantId,
          customerId,
          ...(req.dataRequestId ? { dataRequestId: req.dataRequestId } : {}),
          reviews: rows,
        });
      }
    },
    onShopLifecycle: async (event) => {
      const { id: tenantId, custodyKey } = resolvedTenant(event.tenant);
      const hostStatus = event.hostAnswer.status;
      if (hostStatus === "unknown" && !(await tenantIsUninstalled(tenantId))) {
        throw new RetryableWebhookError("host_status_unknown");
      }
      if (event.topic === "app/uninstalled") {
        if (hostStatus === "not_live") await deps.requests.handleAppUninstalled(tenantId);
      } else if (hostStatus !== "live") {
        await redactShopTenant(tenantId, custodyKey);
      }
      await deps.onShopLifecycle?.({ ...event, tenant: custodyKey });
    },
    onLifecycleRefused: async (refused) => {
      await deps.onLifecycleRefused?.({
        ...refused,
        tenant: resolvedTenant(refused.tenant).custodyKey,
      });
    },
    topics: {
      "orders/create": ignoringInactiveTenant(async (event) => {
        const tenantId = resolveReviewsTenantId(event.claimed.tenant);
        const body = parseJsonObject(event.rawBody);
        if (!body || !isOrderPayload(body)) return;
        const orderId = String(body.id);
        if (!(await orderBelongsToTenant(event, tenantId, orderId))) return;
        const customer = isRecord(body.customer) ? body.customer : null;
        const customerId =
          customer && customer.id !== undefined && customer.id !== null
            ? hostCustomerId(String(customer.id))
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
      }),

      "orders/fulfilled": async (event) => {
        const tenantId = resolveReviewsTenantId(event.claimed.tenant);
        const body = parseJsonObject(event.rawBody);
        if (!body || body.id === undefined || body.id === null) return;
        const isFulfilledPayload =
          body.fulfillment_status === "fulfilled" ||
          (Array.isArray(body.fulfillments) && body.fulfillments.length > 0);
        if (!isFulfilledPayload) return;
        const orderId = String(body.id);
        if (!(await orderBelongsToTenant(event, tenantId, orderId, "recorded"))) return;
        await deps.requests.handleOrderFulfilled(tenantId, orderId);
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
        const orderId = String(body.id);
        if (!(await orderBelongsToTenant(event, tenantId, orderId, "recorded"))) return;
        await deps.requests.handleOrderCancelled(tenantId, orderId);
      },

      "fulfillments/update": async (event) => {
        const tenantId = resolveReviewsTenantId(event.claimed.tenant);
        const body = parseJsonObject(event.rawBody);
        if (!body || body.shipment_status !== "delivered") return;
        const orderId =
          body.order_id !== undefined && body.order_id !== null ? String(body.order_id) : "";
        if (!orderId || !(await orderBelongsToTenant(event, tenantId, orderId, "recorded"))) return;
        await deps.requests.handleFulfillmentDelivered(tenantId, orderId);
      },

      "fulfillment_events/create": async (event) => {
        const tenantId = resolveReviewsTenantId(event.claimed.tenant);
        const body = parseJsonObject(event.rawBody);
        if (!body || body.status !== "delivered") return;
        const orderId =
          body.order_id !== undefined && body.order_id !== null ? String(body.order_id) : "";
        if (!orderId || !(await orderBelongsToTenant(event, tenantId, orderId, "recorded"))) return;
        await deps.requests.handleFulfillmentDelivered(tenantId, orderId);
      },

      "customers_email_marketing_consent/update": async (event) => {
        const tenantId = resolveReviewsTenantId(event.claimed.tenant);
        const body = parseJsonObject(event.rawBody);
        if (!body) return;
        const rawId = body.customer_id;
        if (typeof rawId !== "string" && !Number.isSafeInteger(rawId)) return;
        const customerId = hostCustomerId(String(rawId));
        if (!customerId) return;
        const consent = isRecord(body.email_marketing_consent)
          ? body.email_marketing_consent
          : body;
        if (typeof consent.state !== "string") return;
        const subscribed = consent.state === "subscribed";
        let updatedAt = consent.consent_updated_at;
        // Shopify signs the body but not the shop header. Treat it only as
        // a request to verify this exact customer through the tenant's session.
        if (hostKind === "shopify") {
          if (!/^[1-9]\d*$/.test(customerId)) return;
          const session = await deps.resolveShopSession?.(tenantId);
          if (!session) throw new Error("Customer consent verification unavailable");
          const id = `gid://shopify/Customer/${customerId}`;
          const { customer } = await postAdminGraphql<CustomerConsentPayload>(
            fetchImpl,
            session,
            apiVersion,
            CUSTOMER_CONSENT_QUERY,
            { id },
          );
          const email = customer?.defaultEmailAddress;
          if (customer?.id !== id) return;
          if (!email?.marketingState) {
            if (!subscribed) throw new Error("Customer withdrawal verification unavailable");
            return;
          }
          if ((email.marketingState === "SUBSCRIBED") !== subscribed) return;
          updatedAt = email.marketingUpdatedAt;
        } else if (event.claimed.proof !== "signature") {
          return;
        }
        await deps.requests.handleCustomerConsentUpdate(
          tenantId,
          customerId,
          subscribed,
          consentTimestamp(updatedAt),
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

        if (status === "pending") return;
        if (hostKind === "commerce") {
          if (event.claimed.proof !== "signature") return;
        } else {
          if (!deps.resolveShopSession) return;
          const session = await deps.resolveShopSession(tenantId);
          if (!session) throw new RetryableWebhookError("billing_session_unavailable");
          const data = await postAdminGraphql<ActiveSubscriptionsPayload>(
            fetchImpl,
            session,
            apiVersion,
            ACTIVE_SUBSCRIPTIONS_QUERY,
            {},
          );
          const activeSubs = data.currentAppInstallation?.activeSubscriptions ?? [];
          const claimedId = externalSubscriptionId;
          const matched = activeSubs.find((entry) =>
            claimedId === null ? entry.name === sub.name : entry.id === claimedId,
          );
          if (matched) {
            if (matched.test === true && deps.billingTestMode !== true) return;
            const verifiedPlan = matched.name
              ? planFromShopifySubscriptionName(matched.name)
              : null;
            if (!verifiedPlan || typeof matched.id !== "string" || !matched.status) return;
            planTier = verifiedPlan.planTier;
            billingInterval = verifiedPlan.billingInterval;
            status = mapShopifySubscriptionStatus(matched.status);
            externalSubscriptionId = matched.id;
            currentPeriodEnd =
              typeof matched.currentPeriodEnd === "string" &&
              !Number.isNaN(Date.parse(matched.currentPeriodEnd))
                ? new Date(matched.currentPeriodEnd)
                : null;
            if (status === "pending") return;
          } else if ((status !== "cancelled" && status !== "frozen") || claimedId === null) {
            return;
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
    async receive(input) {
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
      const response = await deliveryScope.run({ payloadEmail: email }, () =>
        receiver.receive(input),
      );
      return response.outcome === "handler_failed" && isRetryableWebhookCode(response.detail)
        ? { ...response, status: 503 }
        : response;
    },
  };
}
