import type pg from "pg";
import type { Clock } from "../domain/deadline.ts";
import {
  parseCheckoutBlockRenderRequest,
  type CheckoutBlockRenderRequest,
} from "../domain/checkout-cro.ts";
import { ReviewError } from "../domain/errors.ts";
import { verifyShopifySessionToken } from "../domain/shopify-session-token.ts";
import type { CheckoutCroService } from "../service/checkout-cro.ts";
import { resolveInstalledShopifyTenant } from "../store/checkout-cro.ts";
import { trimTrailingSlashes } from "../domain/base-url.ts";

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

export function createShopifyCheckoutBlocksHandler(deps: ShopifyCheckoutBlocksHandlerDeps) {
  // Session-token (Bearer) endpoints called from sandboxed extension workers, whose Origin varies
  // (`null`, *.shopifycdn.com, shop checkout domains). With no explicit allowlist, answer `*`.
  // Never send credentials headers: the token rides in `Authorization`, not cookies.
  const allowlist = deps.allowedOrigins?.length
    ? new Set(["https://extensions.shopifycdn.com", ...deps.allowedOrigins])
    : null;
  return async (request: Request): Promise<Response> => {
    const origin = request.headers.get("origin");
    const headers = new Headers({
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...(allowlist ? { vary: "Origin" } : {}),
      "access-control-allow-headers": "authorization, content-type",
      "access-control-allow-methods": "POST, OPTIONS",
    });
    if (!allowlist) headers.set("access-control-allow-origin", "*");
    else if (origin && allowlist.has(origin)) headers.set("access-control-allow-origin", origin);
    const respond = (status: number, body: unknown) => Response.json(body, { status, headers });
    const unauthorized = () => respond(401, { error: "unauthorized" });
    if (
      trimTrailingSlashes(new URL(request.url).pathname) !== "/v1/checkout-blocks/shopify-render" ||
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
      const refuseInstalledShop = async (status: number, error: string) =>
        (await resolveInstalledShopifyTenant(deps.pool, verified.shopDomain))
          ? respond(status, { error })
          : unauthorized();
      const parsed = await readBody(request);
      if (parsed.error) {
        return await refuseInstalledShop(
          parsed.error === "payload_too_large" ? 413 : 400,
          parsed.error,
        );
      }
      let renderRequest: CheckoutBlockRenderRequest;
      try {
        renderRequest = parseCheckoutBlockRenderRequest(parsed.body);
      } catch (error) {
        if (!(error instanceof ReviewError)) throw error;
        return await refuseInstalledShop(error.code === "not_found" ? 404 : 400, error.code);
      }
      const rendered = await deps.cro.renderShopifyBlocks(verified.shopDomain, renderRequest);
      if (!rendered) return unauthorized();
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
