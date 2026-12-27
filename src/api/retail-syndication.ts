import { requireLead } from "../domain/actor.ts";
import { requireSyndicationChannel, type GetEntitlements } from "../domain/billing.ts";
import { ReviewError } from "../domain/errors.ts";
import { isRecord } from "../domain/policy.ts";
import { isSyndicationChannel } from "../domain/syndication-feed.ts";
import { parseStrictIsoTimestamp } from "../domain/strict-iso-timestamp.ts";
import { canonicalUuid, isUuid } from "../domain/uuid.ts";
import { HostAdapterError } from "../service/host-rating-adapters.ts";
import {
  isDeliveryStatus,
  type RetailSyndicationDeliveryService,
} from "../service/retail-syndication-delivery.ts";
import type { ShopAppSyncService } from "../service/shop-app-sync.ts";
import {
  decodePathSegment,
  intParam,
  jsonResponse,
  reviewErrorResponse,
} from "./admin-moderation.ts";
import type { AdminAuthContext } from "./admin-profile.ts";
import { trimTrailingSlashes } from "../domain/base-url.ts";

export interface RetailSyndicationHandlerDeps {
  readonly retailSyndicationDelivery?: RetailSyndicationDeliveryService;
  readonly shopAppSync?: ShopAppSyncService;
  /** Host-supplied auth seam. Tenant and actor never come from the request body. */
  readonly authenticate: (request: Request) => Promise<AdminAuthContext | null>;
  readonly getEntitlements?: GetEntitlements;
}

export const MAX_ADMIN_JSON_BYTES = 1024 * 1024;

type Route =
  | {
      route: "targets" | "deliveries" | "dispatch" | "gsr" | "analytics";
      service: RetailSyndicationDeliveryService;
    }
  | { route: "disable"; targetId: string; service: RetailSyndicationDeliveryService }
  | { route: "shopAppSync" | "shopAppIngest" | "shopIntake"; service: ShopAppSyncService };

function route(
  method: string,
  path: string,
  delivery: RetailSyndicationDeliveryService | undefined,
  shopAppSync: ShopAppSyncService | undefined,
): Route | null {
  if (method === "GET" && shopAppSync && path === "/v1/admin/shop-app/intake")
    return { route: "shopIntake", service: shopAppSync };
  if (method === "POST" && shopAppSync) {
    if (path === "/v1/admin/shop-app/sync") return { route: "shopAppSync", service: shopAppSync };
    if (path === "/v1/admin/shop-app/ingest")
      return { route: "shopAppIngest", service: shopAppSync };
  }
  if (!delivery) return null;
  switch (path) {
    case "/v1/admin/syndication/targets":
      return method === "GET" || method === "PUT" ? { route: "targets", service: delivery } : null;
    case "/v1/admin/syndication/deliveries":
      return method === "GET" || method === "POST"
        ? { route: "deliveries", service: delivery }
        : null;
    case "/v1/admin/syndication/deliveries/dispatch":
      return method === "POST" ? { route: "dispatch", service: delivery } : null;
    case "/v1/admin/syndication/gsr-eligibility":
      return method === "GET" ? { route: "gsr", service: delivery } : null;
    case "/v1/admin/syndication/analytics":
      return method === "GET" ? { route: "analytics", service: delivery } : null;
  }
  const match = /^\/v1\/admin\/syndication\/targets\/([^/]+)\/disable$/.exec(path);
  const targetId = match ? decodePathSegment(match[1] ?? "") : null;
  return method === "POST" && targetId ? { route: "disable", targetId, service: delivery } : null;
}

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

function errorResponse(error: unknown): Response {
  if (error instanceof HostAdapterError) {
    return jsonResponse(502, { error: "host_request_failed", code: error.code });
  }
  return reviewErrorResponse(error);
}

/**
 * Person-only admin routes for Wave 9b retail syndication and Shop App sync:
 * - GET  /v1/admin/syndication/targets
 * - PUT  /v1/admin/syndication/targets                       (credential never returned; `createOnly` refuses an existing partner)
 * - POST /v1/admin/syndication/targets/:targetId/disable    ({ expectedUpdatedAt })
 * - GET  /v1/admin/syndication/deliveries?targetId=&status=&limit=
 * - POST /v1/admin/syndication/deliveries                    (201 new, 200 duplicate batchKey)
 * - POST /v1/admin/syndication/deliveries/dispatch           ({ limit? })
 * - GET  /v1/admin/syndication/gsr-eligibility
 * - GET  /v1/admin/syndication/analytics?days=               (1..365, default 30)
 * - GET  /v1/admin/shop-app/intake                            (latest local batches, leads only)
 * - POST /v1/admin/shop-app/sync                              ({ productId })
 * - POST /v1/admin/shop-app/ingest                            ({ reviews })
 * A route whose service is not configured answers 404.
 */
export function createRetailSyndicationHandler(deps: RetailSyndicationHandlerDeps) {
  const { retailSyndicationDelivery: delivery, shopAppSync } = deps;

  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const matched = route(request.method, trimTrailingSlashes(url.pathname), delivery, shopAppSync);
    if (!matched) {
      return jsonResponse(404, { error: "not_found" });
    }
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
            return jsonResponse(200, { targets: await matched.service.listTargets(tenantId) });
          }
          requireLead(actor);
          if (typeof body.channel === "string" && isSyndicationChannel(body.channel)) {
            requireSyndicationChannel(await deps.getEntitlements?.(tenantId), body.channel);
          }
          if (body.createOnly !== undefined && typeof body.createOnly !== "boolean") {
            throw new ReviewError("invalid_command");
          }
          return jsonResponse(200, {
            target: await matched.service.upsertTarget(tenantId, body, {
              createOnly: body.createOnly === true,
            }),
          });
        case "disable": {
          requireLead(actor);
          if (!isUuid(matched.targetId)) throw new ReviewError("not_found");
          if (typeof body.expectedUpdatedAt !== "string") {
            throw new ReviewError("invalid_command", { field: "expectedUpdatedAt" });
          }
          const expectedUpdatedAt = parseStrictIsoTimestamp(body.expectedUpdatedAt);
          if (expectedUpdatedAt === null) {
            throw new ReviewError("invalid_command", { field: "expectedUpdatedAt" });
          }
          return jsonResponse(200, {
            target: await matched.service.disableTarget(tenantId, matched.targetId, {
              expectedUpdatedAt,
            }),
          });
        }
        case "deliveries": {
          if (request.method === "GET") {
            const targetId = url.searchParams.get("targetId");
            const status = url.searchParams.get("status");
            const limit = intParam(url.searchParams.get("limit"));
            if (status !== null && !isDeliveryStatus(status))
              throw new ReviewError("invalid_command");
            return jsonResponse(200, {
              deliveries: await matched.service.listDeliveries(tenantId, {
                ...(targetId !== null ? { targetId } : {}),
                ...(status !== null ? { status } : {}),
                ...(limit !== undefined ? { limit } : {}),
              }),
            });
          }
          if (typeof body.targetId !== "string" || typeof body.batchKey !== "string") {
            throw new ReviewError("invalid_command");
          }
          const targetId = canonicalUuid(body.targetId);
          const target = (await matched.service.listTargets(tenantId)).find(
            (t) => t.id === targetId,
          );
          if (target) {
            requireSyndicationChannel(await deps.getEntitlements?.(tenantId), target.channel);
          }
          const queued = await matched.service.enqueueDelivery(tenantId, body.targetId, {
            batchKey: body.batchKey,
          });
          return jsonResponse(queued.duplicate ? 200 : 201, queued);
        }
        case "dispatch": {
          if (body.limit !== undefined && typeof body.limit !== "number") {
            throw new ReviewError("invalid_command");
          }
          return jsonResponse(
            200,
            await matched.service.dispatchDueDeliveries(tenantId, body.limit),
          );
        }
        case "gsr":
          return jsonResponse(200, await matched.service.evaluateGoogleSellerRatings(tenantId));
        case "analytics": {
          const days = intParam(url.searchParams.get("days"));
          return jsonResponse(
            200,
            await matched.service.syndicationAnalytics(
              tenantId,
              days !== undefined ? { days } : {},
            ),
          );
        }
        case "shopIntake":
          requireLead(actor);
          if (url.search) throw new ReviewError("invalid_command");
          return jsonResponse(200, await matched.service.shopIntake(tenantId));
        case "shopAppSync":
          if (typeof body.productId !== "string") throw new ReviewError("invalid_command");
          return jsonResponse(
            200,
            await matched.service.syncProductReviewsToShopApp(tenantId, body.productId, {
              manual: true,
            }),
          );
        case "shopAppIngest":
          requireLead(actor);
          return jsonResponse(
            200,
            await matched.service.ingestShopAppReviews(tenantId, body.reviews),
          );
      }
    } catch (error) {
      return errorResponse(error);
    }
  };
}
