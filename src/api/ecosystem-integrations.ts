import { requireLead } from "../domain/actor.ts";
import { trimTrailingSlashes } from "../domain/base-url.ts";
import { isIntegrationKind, type IntegrationKind } from "../domain/ecosystem-integrations.ts";
import { ReviewError } from "../domain/errors.ts";
import { isUuid } from "../domain/uuid.ts";
import type { IntegrationDeliveryService } from "../service/integration-delivery.ts";
import type { ShopifyFlowDispatcher } from "../service/shopify-flow.ts";
import { isFlowDeliveryStatus } from "../store/shopify-flow-deliveries.ts";
import {
  decodePathSegment,
  intParam,
  jsonResponse,
  readJsonBody,
  reviewErrorResponse,
} from "./admin-moderation.ts";
import type { AdminAuthContext } from "./admin-profile.ts";

/** The Shopify Flow delivery outbox. Without it the `flow-deliveries` routes answer 404. */
export interface FlowDeliveryAdmin {
  readonly listFlowDeliveries: ShopifyFlowDispatcher["listDeliveries"];
  readonly replayFlowDelivery: ShopifyFlowDispatcher["replay"];
}

export interface AdminIntegrationsHandlerDeps {
  readonly integrations: Pick<
    IntegrationDeliveryService,
    | "listConnectors"
    | "saveConnector"
    | "deleteConnector"
    | "testConnection"
    | "listDeliveries"
    | "listFlowActionRuns"
  > &
    Partial<FlowDeliveryAdmin>;
  /** Host-supplied auth seam. Tenant and actor never come from the request body. */
  readonly authenticate: (request: Request) => Promise<AdminAuthContext | null>;
}

const PREFIX = "/v1/admin/integrations";

type Matched =
  | { readonly route: "list" | "deliveries" | "flowActionRuns" | "flowDeliveries" }
  | { readonly route: "replayFlowDelivery"; readonly id: string | null }
  | { readonly route: "save" | "delete" | "test"; readonly kind: IntegrationKind };

function route(method: string, pathname: string): Matched | null {
  if (pathname === PREFIX) return method === "GET" ? { route: "list" } : null;
  if (pathname === `${PREFIX}/deliveries`) return method === "GET" ? { route: "deliveries" } : null;
  if (pathname === `${PREFIX}/flow-action-runs`) {
    return method === "GET" ? { route: "flowActionRuns" } : null;
  }
  if (pathname === `${PREFIX}/flow-deliveries`) {
    return method === "GET" ? { route: "flowDeliveries" } : null;
  }
  const replay = /^\/v1\/admin\/integrations\/flow-deliveries\/([^/]+)\/replay$/.exec(pathname);
  if (replay) {
    return method === "POST"
      ? { route: "replayFlowDelivery", id: decodePathSegment(replay[1] ?? "") }
      : null;
  }
  const match = /^\/v1\/admin\/integrations\/([^/]+)(\/test)?$/.exec(pathname);
  if (!match) return null;
  const kind = decodePathSegment(match[1] ?? "");
  if (!isIntegrationKind(kind)) return null;
  if (match[2]) return method === "POST" ? { route: "test", kind } : null;
  if (method === "PUT") return { route: "save", kind };
  if (method === "DELETE") return { route: "delete", kind };
  return null;
}

/**
 * Admin routes (writes and the connection test are lead only):
 * - GET    /v1/admin/integrations
 * - PUT    /v1/admin/integrations/:kind              { enabled, settings, credential? }
 * - DELETE /v1/admin/integrations/:kind
 * - POST   /v1/admin/integrations/:kind/test
 * - GET    /v1/admin/integrations/deliveries?kind=&limit=
 * - GET    /v1/admin/integrations/flow-action-runs?limit=
 * - GET    /v1/admin/integrations/flow-deliveries?limit=&status=
 * - POST   /v1/admin/integrations/flow-deliveries/:id/replay   (404 unless failed or dead letter,
 *                                                               409 while a sender holds it)
 */
export function createAdminIntegrationsHandler(deps: AdminIntegrationsHandlerDeps) {
  const { integrations } = deps;

  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const matched = route(request.method, trimTrailingSlashes(url.pathname));
    if (!matched) return jsonResponse(404, { error: "not_found" });
    const { listFlowDeliveries, replayFlowDelivery } = integrations;
    try {
      const auth = await deps.authenticate(request);
      if (!auth) return jsonResponse(401, { error: "unauthorized" });
      const { tenantId, actor } = auth;
      if (actor.kind !== "person") throw new ReviewError("actor_not_allowed");
      const limit = intParam(url.searchParams.get("limit"));
      const limitOption = limit !== undefined ? { limit } : {};

      switch (matched.route) {
        case "list":
          return jsonResponse(200, {
            connectors: await integrations.listConnectors(tenantId, actor),
          });
        case "save": {
          const body = await readJsonBody(request);
          if (!body) throw new ReviewError("invalid_command", { field: "body" });
          return jsonResponse(200, {
            connector: await integrations.saveConnector(tenantId, matched.kind, body, actor),
          });
        }
        case "delete":
          return jsonResponse(
            200,
            await integrations.deleteConnector(tenantId, matched.kind, actor),
          );
        case "test":
          return jsonResponse(
            200,
            await integrations.testConnection(tenantId, matched.kind, actor),
          );
        case "deliveries": {
          const kind = url.searchParams.get("kind");
          return jsonResponse(200, {
            deliveries: await integrations.listDeliveries(
              tenantId,
              { ...(kind !== null && kind !== "" ? { kind } : {}), ...limitOption },
              actor,
            ),
          });
        }
        case "flowActionRuns":
          return jsonResponse(200, {
            runs: await integrations.listFlowActionRuns(tenantId, limitOption, actor),
          });
        case "flowDeliveries": {
          if (!listFlowDeliveries) throw new ReviewError("not_found");
          const status = url.searchParams.get("status");
          if (status !== null && !isFlowDeliveryStatus(status)) {
            throw new ReviewError("invalid_command", { field: "status" });
          }
          const deliveries = await listFlowDeliveries(tenantId, {
            ...limitOption,
            ...(status !== null ? { status } : {}),
          });
          return jsonResponse(200, {
            deliveries: deliveries.map((delivery) => {
              const rawReviewId = delivery.payload?.["Review ID"] ?? delivery.payload?.reviewId;
              return {
                ...delivery,
                trigger: delivery.handle,
                reviewId:
                  delivery.reviewId ??
                  (typeof rawReviewId === "string" && rawReviewId.length > 0 ? rawReviewId : null),
              };
            }),
          });
        }
        case "replayFlowDelivery": {
          if (!replayFlowDelivery) throw new ReviewError("not_found");
          requireLead(actor);
          if (matched.id === null || !isUuid(matched.id)) {
            throw new ReviewError("invalid_command", { field: "id" });
          }
          const replayed = await replayFlowDelivery(tenantId, matched.id);
          if (replayed === "not_found") throw new ReviewError("not_found");
          // A sender holds it now; resetting it would let a second sender send it again.
          if (replayed === "actively_leased") {
            return jsonResponse(409, { error: "delivery_in_flight" });
          }
          return jsonResponse(200, {
            ok: true,
            replayed: true,
            id: matched.id,
            status: "pending",
          });
        }
      }
    } catch (error) {
      return reviewErrorResponse(error);
    }
  };
}
