import { requireLead } from "../domain/actor.ts";
import { trimTrailingSlashes } from "../domain/base-url.ts";
import { isIntegrationKind, type IntegrationKind } from "../domain/ecosystem-integrations.ts";
import { ReviewError } from "../domain/errors.ts";
import type { IntegrationDeliveryService } from "../service/integration-delivery.ts";
import {
  decodePathSegment,
  intParam,
  jsonResponse,
  readJsonBody,
  reviewErrorResponse,
} from "./admin-moderation.ts";
import type { AdminAuthContext } from "./admin-profile.ts";

export interface AdminIntegrationsHandlerDeps {
  readonly integrations: Pick<
    IntegrationDeliveryService,
    | "listConnectors"
    | "saveConnector"
    | "deleteConnector"
    | "testConnection"
    | "listDeliveries"
    | "exportDeliveries"
    | "listFlowActionRuns"
  >;
  /** Host-supplied auth seam. Tenant and actor never come from the request body. */
  readonly authenticate: (request: Request) => Promise<AdminAuthContext | null>;
}

const PREFIX = "/v1/admin/integrations";

type Matched =
  | { readonly route: "list" | "deliveries" | "exportDeliveries" | "flowActionRuns" }
  | { readonly route: "save" | "delete" | "test"; readonly kind: IntegrationKind };

function route(method: string, pathname: string): Matched | null {
  if (pathname === PREFIX) return method === "GET" ? { route: "list" } : null;
  if (pathname === `${PREFIX}/deliveries`) return method === "GET" ? { route: "deliveries" } : null;
  if (pathname === `${PREFIX}/deliveries/export`) {
    return method === "GET" ? { route: "exportDeliveries" } : null;
  }
  if (pathname === `${PREFIX}/flow-action-runs`) {
    return method === "GET" ? { route: "flowActionRuns" } : null;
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
 * Admin routes (writes, the connection test and delivery export are lead only):
 * - GET    /v1/admin/integrations
 * - PUT    /v1/admin/integrations/:kind              { enabled, settings, credential? }
 * - DELETE /v1/admin/integrations/:kind
 * - POST   /v1/admin/integrations/:kind/test
 * - GET    /v1/admin/integrations/deliveries?kind=&limit=
 * - GET    /v1/admin/integrations/deliveries/export?kind=
 * - GET    /v1/admin/integrations/flow-action-runs?limit=
 */
export function createAdminIntegrationsHandler(deps: AdminIntegrationsHandlerDeps) {
  const { integrations } = deps;

  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const matched = route(request.method, trimTrailingSlashes(url.pathname));
    if (!matched) return jsonResponse(404, { error: "not_found" });
    try {
      const auth = await deps.authenticate(request);
      if (!auth) return jsonResponse(401, { error: "unauthorized" });
      const { tenantId, actor } = auth;
      if (actor.kind !== "person") throw new ReviewError("actor_not_allowed");
      if (matched.route === "exportDeliveries") {
        requireLead(actor);
        const kind = url.searchParams.get("kind");
        if (url.search && (url.searchParams.size !== 1 || !isIntegrationKind(kind))) {
          throw new ReviewError("invalid_command", { field: "kind" });
        }
        return jsonResponse(200, await integrations.exportDeliveries(tenantId, kind, actor));
      }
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
      }
    } catch (error) {
      return reviewErrorResponse(error);
    }
  };
}
