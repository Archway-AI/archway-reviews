/**
 * Dedicated server-to-server lifecycle and GDPR bridge for the flagship Shopify App
 * (`https://growthkit.archwayai.com`). Uses its own shared secret (`REVIEWS_SHOPIFY_SHELL_SECRET`),
 * never sharing the flagship app's `SHOPIFY_API_SECRET`.
 *
 * Signature format matches the Estate shell bridge transport:
 * `v2=<hex>` HMAC-SHA256 over
 * `["reviews-shopify-shell-v1", "POST", pathname, timestamp, nonce, rawBody].join("\n")`.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import type pg from "pg";
import { trimTrailingSlashes } from "../domain/base-url.ts";
import type { Clock } from "../domain/deadline.ts";
import { ReviewError } from "../domain/errors.ts";
import { isRecord } from "../domain/policy.ts";
import type { AttributionService } from "../service/attribution.ts";
import type { CheckoutCroService } from "../service/checkout-cro.ts";
import type { IncentiveService } from "../service/incentives.ts";
import type { SamplingService } from "../service/sampling.ts";
import {
  extractCheckoutAttribution,
  extractDeliveredOrderId,
  extractOrderCreatedInput,
  isCancelledOrderPayload,
  isFulfilledOrderPayload,
  isOrderPayload,
  eraseReviewAttribution,
  recordReviewAttribution,
  removeReviewAttribution,
} from "../service/order-webhook-payload.ts";
import type { QaAndAiService } from "../service/qa-and-ai.ts";
import type { RatingSyncService } from "../service/rating-sync.ts";
import type { RequestService } from "../service/requests.ts";
import type { ReviewCore } from "../service/review-core.ts";
import type { VideoProcessingService } from "../service/video-processing.ts";
import { withTenantTransaction, type Db } from "../store/db.ts";
import { lockTenantState } from "../store/tenants.ts";
import { scrubDeliveriesForErasure } from "../store/webhooks-and-billing.ts";

export const REVIEWS_SHOPIFY_SHELL_CONTEXT = "reviews-shopify-shell-v1";
export const REVIEWS_SHOPIFY_SHELL_PREFIX = "/v1/host/shopify/shell";
export const REVIEWS_SHOPIFY_SHELL_ORDER_TOPICS = [
  "orders/create",
  "orders/paid",
  "orders/fulfilled",
  "orders/cancelled",
  "fulfillments/update",
  "fulfillment_events/create",
] as const;
export type ReviewsShopifyShellOrderTopic = (typeof REVIEWS_SHOPIFY_SHELL_ORDER_TOPICS)[number];

const MAX_BODY_BYTES = 64 * 1024;
const MAX_ORDER_EVENT_BODY_BYTES = 256 * 1024;
const TOLERANCE_SECONDS = 300;
const MAX_NONCES = 50_000;
const MAX_ORDERS = 10_000;
const TIMESTAMP_RE = /^\d{1,12}$/;
const NONCE_RE = /^[a-f0-9]{32,128}$/;
const SIGNATURE_RE = /^v2=[a-f0-9]{64}$/;
const SHOP_DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/;
const SHOP_ID_RE = /^[1-9]\d{0,19}$/;
const CUSTOMER_GID_RE = /^gid:\/\/shopify\/Customer\/([1-9]\d{0,19})$/;
const CUSTOMER_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const CONTROL_CHARS_RE = /\p{Cc}/u;

const SECURITY_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "private, no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
} as const;

export function signReviewsShopifyShellRequest(
  secret: string,
  input: {
    readonly pathname: string;
    readonly timestamp: string;
    readonly nonce: string;
    readonly rawBody: string | Uint8Array;
  },
): string {
  const hmac = createHmac("sha256", secret);
  hmac.update(
    [REVIEWS_SHOPIFY_SHELL_CONTEXT, "POST", input.pathname, input.timestamp, input.nonce, ""].join(
      "\n",
    ),
  );
  hmac.update(input.rawBody);
  return `v2=${hmac.digest("hex")}`;
}

export interface ShopifyShellBridgeHandlerDeps {
  readonly secret: string;
  readonly pool: pg.Pool;
  readonly clock: Clock;
  readonly core: ReviewCore;
  readonly requests: RequestService;
  readonly cro: CheckoutCroService;
  /** Review-influenced revenue attribution for `orders/create` and `orders/paid`. Never fails them. */
  readonly attribution?: Pick<AttributionService, "recordOrder" | "removeOrders">;
  readonly qaAndAi?: Pick<QaAndAiService, "eraseQaForEmail" | "eraseQaForCustomer">;
  readonly incentives?: Pick<IncentiveService, "eraseForReview">;
  /** Deletes the sampling roster rows of a redacted customer's addresses. */
  readonly sampling?: Pick<SamplingService, "eraseForEmails">;
  readonly videoProcessing?: Pick<
    VideoProcessingService,
    "eraseVideoAssetsForReview" | "drainPendingVideoCleanups"
  >;
  readonly ratingSync?: Pick<RatingSyncService, "drainOutbox">;
  readonly deleteHostGrant?: (tenantId: string) => Promise<boolean>;
}

function respond(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: SECURITY_HEADERS });
}

async function readBoundedBytes(request: Request, maxBytes: number): Promise<Uint8Array | null> {
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > maxBytes)) {
    return null;
  }
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks, total);
  } finally {
    reader.releaseLock();
  }
}

function isReviewsOrderTopic(raw: unknown): raw is ReviewsShopifyShellOrderTopic {
  return (
    typeof raw === "string" &&
    (REVIEWS_SHOPIFY_SHELL_ORDER_TOPICS as readonly string[]).includes(raw)
  );
}

function isTenantInactiveError(error: unknown): boolean {
  return (
    error instanceof ReviewError &&
    error.code === "illegal_transition" &&
    isRecord(error.detail) &&
    error.detail.reason === "tenant_inactive"
  );
}

function parseShopIdentity(body: Record<string, unknown>): {
  readonly shopDomain: string;
  readonly shopId: string;
} | null {
  const shopDomain =
    typeof body.shopDomain === "string" ? body.shopDomain.trim().toLowerCase() : "";
  const shopId = typeof body.shopId === "string" ? body.shopId.trim() : "";
  if (
    shopDomain.length === 0 ||
    shopDomain.length > 253 ||
    !SHOP_DOMAIN_RE.test(shopDomain) ||
    !SHOP_ID_RE.test(shopId)
  ) {
    return null;
  }
  return { shopDomain, shopId };
}

function parseCustomerId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  const canonical = CUSTOMER_GID_RE.exec(trimmed)?.[1] ?? trimmed;
  return CUSTOMER_ID_RE.test(canonical) ? canonical : null;
}

function parseOptionalEmail(raw: unknown): string | null | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string" || CONTROL_CHARS_RE.test(raw)) return null;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.length === 0 || trimmed.length > 320) return null;
  return trimmed;
}

function parseOrdersToRedact(raw: unknown): readonly string[] | null {
  if (!Array.isArray(raw) || raw.length > MAX_ORDERS) return null;
  const out: string[] = [];
  for (const item of raw) {
    if (
      typeof item !== "string" ||
      item.length === 0 ||
      item.length > 128 ||
      item !== item.trim() ||
      CONTROL_CHARS_RE.test(item)
    ) {
      return null;
    }
    out.push(item);
  }
  return out;
}

async function resolveTenantId(
  pool: pg.Pool,
  shopId: string,
  shopDomain: string,
): Promise<string | undefined> {
  const { rows } = await pool.query<{ tenant_id: string | null }>(
    "select public.resolve_shopify_tenant_by_identity($1, $2) as tenant_id",
    [shopId, shopDomain],
  );
  return rows[0]?.tenant_id ?? undefined;
}

async function bindShopIdIfDefault(
  pool: pg.Pool,
  tenantId: string,
  shopId: string,
  now: Date,
): Promise<void> {
  await withTenantTransaction(pool, tenantId, async (db) => {
    await db.query(
      `update host_install
       set deployment = $2, updated_at = $3
       where tenant_id = $1 and host = 'shopify' and deployment = 'default'`,
      [tenantId, shopId, now],
    );
  });
}

export function createShopifyShellBridgeHandler(
  deps: ShopifyShellBridgeHandlerDeps,
): (request: Request) => Promise<Response> {
  const usedSignatures = new Map<string, number>();

  return async (request) => {
    if (request.method !== "POST") return respond(405, { error: "method_not_allowed" });
    const pathname = trimTrailingSlashes(new URL(request.url).pathname);
    if (!pathname.startsWith(`${REVIEWS_SHOPIFY_SHELL_PREFIX}/`)) {
      return respond(404, { error: "not_found" });
    }
    const action = pathname.slice(REVIEWS_SHOPIFY_SHELL_PREFIX.length + 1);
    if (
      action !== "uninstall" &&
      action !== "redact-shop" &&
      action !== "redact-customer" &&
      action !== "data-request" &&
      action !== "order-event"
    ) {
      return respond(404, { error: "not_found" });
    }

    const contentType = request.headers.get("content-type")?.toLowerCase() ?? "";
    if (!contentType.startsWith("application/json")) {
      return respond(415, { error: "unsupported_media_type" });
    }

    const timestamp = request.headers.get("x-archway-timestamp") ?? "";
    const nonce = request.headers.get("x-archway-nonce") ?? "";
    const signature = request.headers.get("x-archway-signature") ?? "";
    if (!TIMESTAMP_RE.test(timestamp) || !NONCE_RE.test(nonce) || !SIGNATURE_RE.test(signature)) {
      return respond(401, { error: "invalid_signature" });
    }

    const nowSec = deps.clock.now().getTime() / 1000;
    if (Math.abs(nowSec - Number(timestamp)) > TOLERANCE_SECONDS) {
      return respond(401, { error: "stale_timestamp" });
    }

    const rawBytes = await readBoundedBytes(
      request,
      action === "order-event" ? MAX_ORDER_EVENT_BODY_BYTES : MAX_BODY_BYTES,
    );
    if (!rawBytes) return respond(413, { error: "payload_too_large" });

    const expected = signReviewsShopifyShellRequest(deps.secret, {
      pathname,
      timestamp,
      nonce,
      rawBody: rawBytes,
    });
    if (!timingSafeEqual(Buffer.from(expected), Buffer.from(signature))) {
      return respond(401, { error: "invalid_signature" });
    }

    for (const [seenSig, expiresAt] of usedSignatures) {
      if (expiresAt > nowSec && usedSignatures.size < MAX_NONCES) break;
      usedSignatures.delete(seenSig);
    }
    if (usedSignatures.has(signature)) {
      return respond(401, { error: "replayed_request" });
    }
    usedSignatures.set(signature, nowSec + 2 * TOLERANCE_SECONDS);

    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(rawBytes));
    } catch {
      return respond(400, { error: "invalid_request" });
    }
    if (!isRecord(parsed)) return respond(400, { error: "invalid_request" });

    const identity = parseShopIdentity(parsed);
    if (!identity) return respond(400, { error: "invalid_request" });

    if (action === "order-event") {
      const topic = parsed.topic;
      if (!isReviewsOrderTopic(topic) || typeof parsed.body !== "string") {
        return respond(400, { error: "invalid_request" });
      }
      let orderBody: unknown;
      try {
        orderBody = JSON.parse(parsed.body);
      } catch {
        return respond(400, { error: "invalid_order_body" });
      }
      if (!isRecord(orderBody)) {
        return respond(400, { error: "invalid_order_body" });
      }

      const tenantId = await resolveTenantId(deps.pool, identity.shopId, identity.shopDomain);
      if (!tenantId) return respond(200, { status: "skipped_unknown_shop" });
      await bindShopIdIfDefault(deps.pool, tenantId, identity.shopId, deps.clock.now());

      const isActive = await withTenantTransaction(deps.pool, tenantId, async (db) => {
        const { rows } = await db.query<{ active: boolean }>(
          "select uninstalled_at is null and redact_requested_at is null and redacted_at is null as active from tenant where id = $1",
          [tenantId],
        );
        return rows[0]?.active === true;
      });
      if (!isActive) return respond(200, { status: "skipped_inactive_shop", tenantId });

      try {
        if (topic === "orders/create" || topic === "orders/paid") {
          if (!isOrderPayload(orderBody)) return respond(200, { status: "ignored", tenantId });
          const orderInput = extractOrderCreatedInput(orderBody);
          await deps.requests.recordOrderCreated(tenantId, orderInput);
          const attribution = extractCheckoutAttribution(orderBody, orderInput.orderId);
          if (attribution) {
            await deps.cro.recordOrderAttribution(tenantId, attribution);
          }
          await recordReviewAttribution(deps.attribution, tenantId, orderBody, orderInput.orderId);
          return respond(200, { status: "accepted", tenantId, orderId: orderInput.orderId });
        }

        if (topic === "orders/fulfilled") {
          if (!isFulfilledOrderPayload(orderBody)) {
            return respond(200, { status: "ignored", tenantId });
          }
          const orderId = String(orderBody.id);
          // Seed the order context idempotently when Shopify sends the full order payload so orders
          // placed right before Reviews was turned on still schedule review requests on fulfillment.
          if (isOrderPayload(orderBody)) {
            const orderInput = extractOrderCreatedInput(orderBody);
            await deps.requests.recordOrderCreated(tenantId, orderInput);
          }
          await deps.requests.handleOrderFulfilled(tenantId, orderId);
          return respond(200, { status: "accepted", tenantId, orderId });
        }

        if (topic === "orders/cancelled") {
          if (!isCancelledOrderPayload(orderBody)) {
            return respond(200, { status: "ignored", tenantId });
          }
          const orderId = String(orderBody.id);
          await deps.requests.handleOrderCancelled(tenantId, orderId);
          await removeReviewAttribution(deps.attribution, tenantId, orderId);
          return respond(200, { status: "accepted", tenantId, orderId });
        }

        const orderId = extractDeliveredOrderId(topic, orderBody);
        if (!orderId) return respond(200, { status: "ignored", tenantId });
        await deps.requests.handleFulfillmentDelivered(tenantId, orderId);
        return respond(200, { status: "accepted", tenantId, orderId });
      } catch (error) {
        if (isTenantInactiveError(error)) {
          return respond(200, { status: "skipped_inactive_shop", tenantId });
        }
        throw error;
      }
    }

    if (action === "uninstall") {
      const tenantId = await resolveTenantId(deps.pool, identity.shopId, identity.shopDomain);
      if (!tenantId) return respond(200, { status: "skipped_unknown_shop" });
      await bindShopIdIfDefault(deps.pool, tenantId, identity.shopId, deps.clock.now());
      await deps.requests.handleAppUninstalled(tenantId);
      return respond(200, { status: "uninstalled", tenantId });
    }

    if (action === "redact-shop") {
      if (typeof parsed.confirmedNotLive !== "boolean") {
        return respond(400, { error: "invalid_request" });
      }
      const tenantId = await resolveTenantId(deps.pool, identity.shopId, identity.shopDomain);
      if (!tenantId) return respond(200, { status: "skipped_unknown_shop" });
      await bindShopIdIfDefault(deps.pool, tenantId, identity.shopId, deps.clock.now());
      const alreadyUninstalled = await withTenantTransaction(deps.pool, tenantId, async (db) => {
        const { rows } = await db.query<{ uninstalled: boolean }>(
          "select uninstalled_at is not null as uninstalled from tenant where id = $1",
          [tenantId],
        );
        return rows[0]?.uninstalled === true;
      });
      if (!alreadyUninstalled) {
        // A delayed shop/redact must never purge an active or reinstalled shop unless the shell
        // confirmed with Shopify that the grant is not live.
        if (!parsed.confirmedNotLive) {
          return respond(409, { error: "shop_is_active" });
        }
        await deps.requests.handleAppUninstalled(tenantId);
      }
      const accepted = await deps.core.requestTenantRedaction(tenantId);
      if (!accepted) {
        return respond(503, { error: "tenant_not_uninstalled" });
      }
      const { videoProcessing, ratingSync, deleteHostGrant } = deps;
      await deps.core.processTenantRedaction(tenantId, {
        ...(deleteHostGrant ? { deleteHostGrant: () => deleteHostGrant(tenantId) } : {}),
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
      return respond(200, { status: "redacted", tenantId });
    }

    if (action === "redact-customer") {
      const customerId = parseCustomerId(parsed.customerId);
      const email = parseOptionalEmail(parsed.email);
      const ordersToRedact = parseOrdersToRedact(parsed.ordersToRedact);
      if (!customerId || email === null || !ordersToRedact) {
        return respond(400, { error: "invalid_request" });
      }
      const tenantId = await resolveTenantId(deps.pool, identity.shopId, identity.shopDomain);
      if (!tenantId) return respond(200, { status: "skipped_unknown_shop", erasedReviews: 0 });
      await bindShopIdIfDefault(deps.pool, tenantId, identity.shopId, deps.clock.now());

      const targets = await deps.requests.recoverRedactionTargets(
        tenantId,
        customerId,
        ordersToRedact,
      );
      const orderIds = [...new Set([...ordersToRedact, ...targets.orderIds])];
      const emails = new Set(targets.emails.map((entry) => entry.trim().toLowerCase()));
      if (email) emails.add(email);

      let deletedCro = false;
      const scrubOrderRecords = async (
        db: Db,
        redactedOrderIds: readonly string[],
        reviewIds: readonly string[] = [],
      ) => {
        // Tenant row before the delivery rows; `eraseReviewAttribution` locks it too.
        await lockTenantState(db, tenantId);
        await scrubDeliveriesForErasure(
          db,
          tenantId,
          { reviewIds, customerId, orderIds: redactedOrderIds },
          deps.clock.now(),
        );
        if (redactedOrderIds.length === 0) return;
        await eraseReviewAttribution(db, tenantId, redactedOrderIds, deps.clock.now());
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
      for (const addr of emails) {
        for (const id of await deps.core.eraseReviewsForEmail(tenantId, addr)) {
          erasedReviewIds.add(id);
        }
        await deps.qaAndAi?.eraseQaForEmail(tenantId, addr);
      }
      for (const id of await deps.core.eraseReviewsForOrders(tenantId, redactedOrderIds)) {
        erasedReviewIds.add(id);
      }
      await deps.sampling?.eraseForEmails(tenantId, [...emails]);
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
      return respond(200, {
        status: "redacted",
        tenantId,
        erasedReviews: erasedReviewIds.size,
      });
    }

    // action === "data-request"
    const customerId = parseCustomerId(parsed.customerId);
    if (!customerId) return respond(400, { error: "invalid_request" });
    const tenantId = await resolveTenantId(deps.pool, identity.shopId, identity.shopDomain);
    if (!tenantId) return respond(200, { status: "skipped_unknown_shop", reviews: [] });
    await bindShopIdIfDefault(deps.pool, tenantId, identity.shopId, deps.clock.now());
    const reviews = await withTenantTransaction(deps.pool, tenantId, async (db) => {
      const res = await db.query(
        `select
           r.id,
           r.product_id as "productId",
           r.order_id as "orderId",
           r.state,
           r.author_display_name as "authorDisplayName",
           r.submitted_at as "submittedAt",
           v.rating,
           v.title,
           v.body
         from review r
         join review_revision v
           on v.tenant_id = r.tenant_id
          and v.review_id = r.id
          and v.n = r.current_revision
         where r.tenant_id = $1
           and r.author_customer_id = $2
           and r.state <> 'erased'
         order by r.submitted_at asc, r.id asc`,
        [tenantId, customerId],
      );
      return res.rows;
    });
    return respond(200, { status: "ok", tenantId, reviews });
  };
}
