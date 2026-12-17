import { ReviewError } from "../domain/errors.ts";
import { isRecord } from "../domain/policy.ts";
import { isUuid } from "../domain/uuid.ts";
import { HostAdapterError } from "../service/host-rating-adapters.ts";
import type {
  RetailSyndicationDeliveryService,
  SyndicationDeliveryStatus,
} from "../service/retail-syndication-delivery.ts";
import type { ShopAppSyncService } from "../service/shop-app-sync.ts";
import { decodePathSegment, jsonResponse, reviewErrorResponse } from "./admin-moderation.ts";
import type { AdminAuthContext } from "./admin-profile.ts";

export interface RetailSyndicationHandlerDeps {
  readonly retailSyndicationDelivery?: RetailSyndicationDeliveryService;
  readonly shopAppSync?: ShopAppSyncService;
  /** Host-supplied auth seam. Tenant and actor never come from the request body. */
  readonly authenticate: (request: Request) => Promise<AdminAuthContext | null>;
}

/** Matches the Node server's JSON body cap, so the handler fails closed on its own too. */
export const MAX_ADMIN_JSON_BYTES = 1024 * 1024;

type Route =
  | { readonly route: "targets" }
  | { readonly route: "disable"; readonly targetId: string }
  | { readonly route: "deliveries" }
  | { readonly route: "dispatch" }
  | { readonly route: "gsr" }
  | { readonly route: "shopAppSync" }
  | { readonly route: "shopAppIngest" };

function route(method: string, path: string): Route | null {
  switch (path) {
    case "/v1/admin/syndication/targets":
      return method === "GET" || method === "PUT" ? { route: "targets" } : null;
    case "/v1/admin/syndication/deliveries":
      return method === "GET" || method === "POST" ? { route: "deliveries" } : null;
    case "/v1/admin/syndication/deliveries/dispatch":
      return method === "POST" ? { route: "dispatch" } : null;
    case "/v1/admin/syndication/gsr-eligibility":
      return method === "GET" ? { route: "gsr" } : null;
    case "/v1/admin/shop-app/sync":
      return method === "POST" ? { route: "shopAppSync" } : null;
    case "/v1/admin/shop-app/ingest":
      return method === "POST" ? { route: "shopAppIngest" } : null;
  }
  const match = /^\/v1\/admin\/syndication\/targets\/([^/]+)\/disable$/.exec(path);
  const targetId = match ? decodePathSegment(match[1] ?? "") : null;
  return method === "POST" && targetId ? { route: "disable", targetId } : null;
}

/** A JSON object body of at most `MAX_ADMIN_JSON_BYTES`. An empty body reads as `{}`. */
async function readBoundedJson(
  request: Request,
): Promise<Record<string, unknown> | "too_large" | "invalid"> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    if (request.body) {
      for await (const chunk of request.body) {
        size += chunk.byteLength;
        if (size > MAX_ADMIN_JSON_BYTES) return "too_large";
        chunks.push(chunk);
      }
    }
    if (size === 0) return {};
    const parsed: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size)),
    );
    return isRecord(parsed) ? parsed : "invalid";
  } catch {
    return "invalid";
  }
}

function intParam(value: string | null): number | undefined {
  if (value === null) return undefined;
  if (!/^\d{1,6}$/.test(value)) throw new ReviewError("invalid_command");
  return Number(value);
}

function errorResponse(error: unknown): Response {
  // The host session is missing or the host refused the write: the sync did not happen.
  if (error instanceof HostAdapterError) {
    return jsonResponse(502, { error: "host_request_failed", code: error.code });
  }
  return reviewErrorResponse(error);
}

/**
 * Person-only admin routes for Wave 9b retail syndication and Shop App sync:
 * - GET  /v1/admin/syndication/targets
 * - PUT  /v1/admin/syndication/targets                       (credential never returned)
 * - POST /v1/admin/syndication/targets/:targetId/disable
 * - GET  /v1/admin/syndication/deliveries?targetId=&status=&limit=
 * - POST /v1/admin/syndication/deliveries                    (201 new, 200 duplicate batchKey)
 * - POST /v1/admin/syndication/deliveries/dispatch           ({ limit? })
 * - GET  /v1/admin/syndication/gsr-eligibility
 * - POST /v1/admin/shop-app/sync                              ({ productId })
 * - POST /v1/admin/shop-app/ingest                            ({ reviews })
 * A route whose service is not configured answers 404.
 */
export function createRetailSyndicationHandler(deps: RetailSyndicationHandlerDeps) {
  const { retailSyndicationDelivery: delivery, shopAppSync } = deps;

  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const matched = route(request.method, url.pathname.replace(/\/+$/, ""));
    const shopAppRoute = matched?.route === "shopAppSync" || matched?.route === "shopAppIngest";
    if (!matched || (shopAppRoute ? !shopAppSync : !delivery)) {
      return jsonResponse(404, { error: "not_found" });
    }
    // Refuse a declared oversize body before the authenticator buffers a copy to verify it.
    if (Number(request.headers.get("content-length")) > MAX_ADMIN_JSON_BYTES) {
      return jsonResponse(413, { error: "payload_too_large" });
    }
    try {
      const auth = await deps.authenticate(request);
      if (!auth) return jsonResponse(401, { error: "unauthorized" });
      const { tenantId, actor } = auth;
      if (actor.kind !== "person") throw new ReviewError("actor_not_allowed");

      let body: Record<string, unknown> = {};
      if (request.method !== "GET") {
        const read = await readBoundedJson(request);
        if (read === "too_large") return jsonResponse(413, { error: "payload_too_large" });
        if (read === "invalid") throw new ReviewError("invalid_command");
        body = read;
      }

      switch (matched.route) {
        case "targets":
          if (request.method === "GET") {
            return jsonResponse(200, { targets: await delivery!.listTargets(tenantId) });
          }
          return jsonResponse(200, { target: await delivery!.upsertTarget(tenantId, body) });
        case "disable":
          if (!isUuid(matched.targetId)) throw new ReviewError("not_found");
          return jsonResponse(200, {
            target: await delivery!.disableTarget(tenantId, matched.targetId),
          });
        case "deliveries": {
          if (request.method === "GET") {
            const targetId = url.searchParams.get("targetId");
            const status = url.searchParams.get("status");
            const limit = intParam(url.searchParams.get("limit"));
            return jsonResponse(200, {
              deliveries: await delivery!.listDeliveries(tenantId, {
                ...(targetId !== null ? { targetId } : {}),
                ...(status !== null ? { status: status as SyndicationDeliveryStatus } : {}),
                ...(limit !== undefined ? { limit } : {}),
              }),
            });
          }
          if (typeof body.targetId !== "string" || typeof body.batchKey !== "string") {
            throw new ReviewError("invalid_command");
          }
          const queued = await delivery!.enqueueDelivery(tenantId, body.targetId, {
            batchKey: body.batchKey,
          });
          return jsonResponse(queued.duplicate ? 200 : 201, queued);
        }
        case "dispatch": {
          if (body.limit !== undefined && typeof body.limit !== "number") {
            throw new ReviewError("invalid_command");
          }
          return jsonResponse(200, await delivery!.dispatchDueDeliveries(tenantId, body.limit));
        }
        case "gsr":
          return jsonResponse(200, await delivery!.evaluateGoogleSellerRatings(tenantId));
        case "shopAppSync":
          if (typeof body.productId !== "string") throw new ReviewError("invalid_command");
          return jsonResponse(
            200,
            await shopAppSync!.syncProductReviewsToShopApp(tenantId, body.productId),
          );
        case "shopAppIngest":
          return jsonResponse(200, await shopAppSync!.ingestShopAppReviews(tenantId, body.reviews));
      }
    } catch (error) {
      return errorResponse(error);
    }
  };
}
