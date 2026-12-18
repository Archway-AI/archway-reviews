import type pg from "pg";
import type { Clock } from "../domain/deadline.ts";
import { ReviewError } from "../domain/errors.ts";
import { verifyShopifySessionToken } from "../domain/shopify-session-token.ts";
import type { CheckoutCroService } from "../service/checkout-cro.ts";
import { withTenantTransaction } from "../store/db.ts";
import { findTenantIdByHostShop } from "../store/requests.ts";

export interface ShopifyCheckoutBlocksHandlerDeps {
  cro: CheckoutCroService;
  pool: pg.Pool;
  shopifyClientId: string;
  shopifyClientSecret: string;
  clock?: Clock;
  allowedOrigins?: readonly string[];
}

const MAX_BODY_BYTES = 256 * 1024;

async function readBody(request: Request) {
  const reader = request.body?.getReader();
  if (!reader) return { error: "invalid_json" } as const;
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) {
        void reader.cancel().catch(() => {});
        return { error: "payload_too_large" } as const;
      }
      if (value.byteLength) chunks.push(value);
    }
    const json = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size));
    return { body: JSON.parse(json) as unknown };
  } catch {
    return { error: "invalid_json" } as const;
  } finally {
    reader.releaseLock();
  }
}

async function installedTenant(pool: pg.Pool, shopDomain: string) {
  const tenantId = await findTenantIdByHostShop(pool, "shopify", shopDomain);
  if (!tenantId) return;
  // Shop lookup alone also matches provisioned and formerly installed tenants.
  return withTenantTransaction(pool, tenantId, async (db) => {
    const result = await db.query(
      `select 1 from host_install i join tenant t on t.id = i.tenant_id
       where i.tenant_id = $1 and i.host = 'shopify' and lower(i.shop_domain) = $2
         and i.install_state = 'installed' and i.uninstalled_at is null
         and t.uninstalled_at is null`,
      [tenantId, shopDomain],
    );
    return result.rowCount ? tenantId : undefined;
  });
}

export function createShopifyCheckoutBlocksHandler(deps: ShopifyCheckoutBlocksHandlerDeps) {
  const origins = new Set(["https://extensions.shopifycdn.com", ...(deps.allowedOrigins ?? [])]);
  return async (request: Request): Promise<Response> => {
    const origin = request.headers.get("origin");
    const headers = new Headers({
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      vary: "Origin",
      "access-control-allow-headers": "authorization, content-type",
      "access-control-allow-methods": "POST, OPTIONS",
    });
    if (origin && origins.has(origin)) headers.set("access-control-allow-origin", origin);
    const respond = (status: number, body: unknown) => Response.json(body, { status, headers });
    const unauthorized = () => respond(401, { error: "unauthorized" });
    if (
      new URL(request.url).pathname.replace(/\/+$/, "") !== "/v1/checkout-blocks/shopify-render" ||
      (request.method !== "POST" && request.method !== "OPTIONS")
    ) {
      return respond(404, { error: "not_found" });
    }
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });

    const token = /^Bearer +([^\s]+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
    if (!token) return unauthorized();
    const verified = verifyShopifySessionToken(token, {
      clientId: deps.shopifyClientId,
      clientSecret: deps.shopifyClientSecret,
      nowSec: Math.floor((deps.clock?.now().getTime() ?? Date.now()) / 1000),
      rejectAdminIssuer: true,
    });
    if (!verified.ok) return unauthorized();
    try {
      const tenantId = await installedTenant(deps.pool, verified.shopDomain);
      if (!tenantId) return unauthorized();
      const parsed = await readBody(request);
      if (parsed.error)
        return respond(parsed.error === "payload_too_large" ? 413 : 400, { error: parsed.error });
      const rendered = await deps.cro.renderBlocks(tenantId, parsed.body);
      const experiment = rendered.meta.experiment;
      const cartAttributes = experiment
        ? {
            checkout_experiments: JSON.stringify({
              [experiment.experimentId]: experiment.variantKey,
            }),
          }
        : {};
      return respond(200, { ...rendered, cartAttributes });
    } catch (error) {
      if (error instanceof ReviewError) {
        return respond(error.code === "not_found" ? 404 : 400, { error: error.code });
      }
      return respond(500, { error: "internal_error" });
    }
  };
}
