import { createHash } from "node:crypto";
import type pg from "pg";
import { mintCollectionLinkToken } from "../domain/collection-link.ts";
import type { Clock } from "../domain/deadline.ts";
import { safeProductDisplayTitle } from "../domain/incentive-disclosure.ts";
import { allowsCapability, type GetEntitlements } from "../domain/billing.ts";
import { isProgramOfferable } from "../domain/incentives.ts";
import type { Keyring } from "../domain/keyring.ts";
import { verifyShopifySessionToken } from "../domain/shopify-session-token.ts";
import type { IncentiveService } from "../service/incentives.ts";
import { withTenantTransaction } from "../store/db.ts";
import {
  findReviewsByOrderAndProducts,
  findTenantIdByHostShop,
  readRequestOrder,
} from "../store/requests.ts";
import { trimTrailingSlashes } from "../domain/base-url.ts";

export interface CustomerAccountReviewsHandlerDeps {
  readonly pool: pg.Pool;
  readonly keyring: Keyring;
  readonly clock: Clock;
  readonly appBaseUrl: string;
  readonly shopifyClientId: string;
  readonly shopifyClientSecret: string;
  readonly incentives?: Pick<IncentiveService, "getProgram" | "canOfferProgram">;
  /** The plan's `incentiveCoupons`, which hosted collection and awards also require. */
  readonly getEntitlements?: GetEntitlements;
  readonly allowedOrigins?: readonly string[];
}

const MAX_PAGE_LIMIT = 50;

/** Strict decimal integer query value; `undefined` when the param is absent, `null` when malformed. */
function parseIntParam(params: URLSearchParams, name: string): number | undefined | null {
  const all = params.getAll(name);
  if (all.length === 0) return undefined;
  if (all.length > 1 || !/^\d{1,9}$/.test(all[0]!)) return null;
  return Number(all[0]);
}

const CUSTOMER_GID = /^gid:\/\/shopify\/Customer\/([1-9]\d*)$/;

function parseCustomerGid(raw: string): string | null {
  const match = CUSTOMER_GID.exec(raw.trim());
  return match ? match[1]! : null;
}

function normalizeCustomerId(raw: string): string {
  return raw.replace(/^gid:\/\/shopify\/Customer\//, "").trim();
}

function normalizeOrderId(raw: string): string {
  return raw.replace(/^gid:\/\/shopify\/Order\//, "").trim();
}

/** Deterministic RFC-4122 UUID for Customer Accounts collection links so `collection_submit_rate` rate-limits consistently per order. */
function deterministicOrderRequestUuid(tenantId: string, orderId: string): string {
  const bytes = createHash("sha256")
    .update(`customer_account_link:${tenantId}:${orderId}`, "utf8")
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

async function installedShopifyTenant(pool: pg.Pool, shopDomain: string): Promise<string | null> {
  const tenantId = await findTenantIdByHostShop(pool, "shopify", shopDomain);
  if (!tenantId) return null;
  const active = await withTenantTransaction(pool, tenantId, async (db) => {
    const res = await db.query(
      `select 1 from host_install i join tenant t on t.id = i.tenant_id
       where i.tenant_id = $1 and i.host = 'shopify' and lower(i.shop_domain) = $2
         and i.install_state = 'installed' and i.uninstalled_at is null
         and t.uninstalled_at is null and t.redact_requested_at is null and t.redacted_at is null`,
      [tenantId, shopDomain],
    );
    return (res.rowCount ?? 0) > 0;
  });
  return active ? tenantId : null;
}

/**
 * Shopify Customer Accounts order-status review status endpoint:
 *   GET /v1/customer-account/orders/:orderId/reviews
 *
 * Verifies the Customer Accounts HS256 session token (requiring authenticated `sub` customer ID),
 * enforces ownership of the order, and returns rating-blind review status for each purchased item
 * plus a signed collection link for unreviewed items (FTC 16 CFR 465).
 */
export function createCustomerAccountReviewsHandler(deps: CustomerAccountReviewsHandlerDeps) {
  // Session-token (Bearer) endpoints called from sandboxed extension workers, whose Origin varies
  // (`null`, *.shopifycdn.com, shop checkout domains). With no explicit allowlist, answer `*`.
  // Never send credentials headers: the token rides in `Authorization`, not cookies.
  const allowlist = deps.allowedOrigins?.length
    ? new Set(["https://extensions.shopifycdn.com", ...deps.allowedOrigins])
    : null;
  const cleanBase = trimTrailingSlashes(deps.appBaseUrl);
  const isHttpsBase = /^https:\/\//i.test(cleanBase);

  return async (request: Request): Promise<Response> => {
    const origin = request.headers.get("origin");
    const headers = new Headers({
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...(allowlist ? { vary: "Origin" } : {}),
      "access-control-allow-headers": "authorization, accept",
      "access-control-allow-methods": "GET, OPTIONS",
    });
    if (!allowlist) headers.set("access-control-allow-origin", "*");
    else if (origin && allowlist.has(origin)) headers.set("access-control-allow-origin", origin);
    const respond = (status: number, body: unknown) => Response.json(body, { status, headers });

    const pathname = trimTrailingSlashes(new URL(request.url).pathname);
    const match = /^\/v1\/customer-account\/orders\/([^/]+)\/reviews$/.exec(pathname);
    if (!match || (request.method !== "GET" && request.method !== "OPTIONS")) {
      return respond(404, { error: "not_found" });
    }
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });

    const token = /^Bearer +([^\s]+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
    if (!token) return respond(401, { error: "unauthorized" });
    const nowSec = Math.floor(deps.clock.now().getTime() / 1000);
    const verified = verifyShopifySessionToken(token, {
      clientId: deps.shopifyClientId,
      clientSecret: deps.shopifyClientSecret,
      nowSec,
      rejectAdminIssuer: true,
    });
    if (!verified.ok || !verified.sub) return respond(401, { error: "unauthorized" });
    const customerId = parseCustomerGid(verified.sub);
    if (!customerId) return respond(401, { error: "unauthorized" });

    let rawOrderId: string;
    try {
      rawOrderId = decodeURIComponent(match[1] ?? "");
    } catch {
      return respond(400, { error: "invalid_order_id" });
    }
    const orderId = normalizeOrderId(rawOrderId);
    if (!orderId || orderId.includes("\0")) return respond(400, { error: "invalid_order_id" });

    const query = new URL(request.url).searchParams;
    const limitParam = parseIntParam(query, "limit");
    if (limitParam === null || limitParam === 0 || (limitParam ?? 0) > MAX_PAGE_LIMIT) {
      return respond(400, { error: "invalid_limit" });
    }
    const offsetParam = parseIntParam(query, "offset");
    if (offsetParam === null) return respond(400, { error: "invalid_offset" });
    const limit = limitParam ?? MAX_PAGE_LIMIT;
    const offset = offsetParam ?? 0;

    try {
      const tenantId = await installedShopifyTenant(deps.pool, verified.shopDomain);
      if (!tenantId) return respond(401, { error: "unauthorized" });

      const result = await withTenantTransaction(deps.pool, tenantId, async (db) => {
        const order = await readRequestOrder(db, tenantId, orderId);
        if (
          !order ||
          order.revokedAt !== null ||
          order.cancelledAt !== null ||
          order.isTestOrder ||
          !order.customerId ||
          normalizeCustomerId(order.customerId) !== customerId
        ) {
          return null;
        }
        // Line items live in our own order row (not a capped upstream read), so paging is exact.
        const totalLineItems = order.items.length;
        const boundedItems = order.items.slice(offset, offset + limit);
        const nextOffset = offset + boundedItems.length < totalLineItems ? offset + limit : null;
        const existingByProduct = await findReviewsByOrderAndProducts(
          db,
          tenantId,
          orderId,
          boundedItems.map((item) => item.productId),
        );
        let cachedLinkToken: string | undefined;
        const linkTokenForOrder = () => {
          cachedLinkToken ??= mintCollectionLinkToken(
            deps.keyring,
            {
              tenantId,
              orderId,
              requestId: deterministicOrderRequestUuid(tenantId, orderId),
              boundIdentity: {
                customerId: order.customerId,
                emailHmac: order.emailHmac,
              },
            },
            nowSec,
          );
          return cachedLinkToken;
        };
        const items = [];
        for (const item of boundedItems) {
          const safeTitle = safeProductDisplayTitle(item.title, "Product");
          const existing = existingByProduct.get(item.productId);
          if (existing && existing.state !== "erased") {
            items.push({
              productId: item.productId,
              title: safeTitle,
              status:
                existing.state === "published" ? ("published" as const) : ("submitted" as const),
            });
          } else {
            const linkToken = linkTokenForOrder();
            items.push({
              productId: item.productId,
              title: safeTitle,
              status: "not_reviewed" as const,
              ...(isHttpsBase
                ? {
                    reviewUrl: `${cleanBase}/v1/collect/${encodeURIComponent(linkToken)}?productId=${encodeURIComponent(item.productId)}`,
                  }
                : {}),
            });
          }
        }
        return { items, totalLineItems, hasMore: nextOffset !== null, nextOffset };
      });
      if (!result) return respond(404, { error: "not_found" });

      // The same offer the collection form makes: the plan allows coupons and the provider can
      // create this one.
      const program = deps.incentives ? await deps.incentives.getProgram(tenantId) : null;
      const incentiveOffered =
        isProgramOfferable(program) &&
        allowsCapability(await deps.getEntitlements?.(tenantId), "incentiveCoupons") &&
        (await deps.incentives?.canOfferProgram(tenantId, program)) === true;
      return respond(200, {
        items: result.items,
        totalLineItems: result.totalLineItems,
        hasMore: result.hasMore,
        nextOffset: result.nextOffset,
        incentiveOffered,
      });
    } catch {
      return respond(500, { error: "internal_error" });
    }
  };
}
