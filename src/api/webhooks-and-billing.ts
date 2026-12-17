import { ReviewError } from "../domain/errors.ts";
import { isUuid } from "../domain/uuid.ts";
import type { BillingService, OutboundWebhookService } from "../service/webhooks-and-billing.ts";
import {
  decodePathSegment,
  jsonResponse,
  readJsonBody,
  reviewErrorResponse,
} from "./admin-moderation.ts";
import type { AdminAuthContext } from "./admin-profile.ts";

export interface AdminWebhooksAndBillingHandlerDeps {
  readonly outboundWebhooks: OutboundWebhookService;
  readonly billing: BillingService;
  /** Host-supplied auth seam. Tenant and actor never come from the request body. */
  readonly authenticate: (request: Request) => Promise<AdminAuthContext | null>;
}

const notFound = () => jsonResponse(404, { error: "not_found" });

function intParam(value: string | null): number | undefined {
  if (value === null) return undefined;
  if (!/^\d{1,6}$/.test(value)) throw new ReviewError("invalid_command");
  return Number(value);
}

type Route = "endpoints" | "deliveries" | "endpoint" | "subscription" | "subscribe";
function route(method: string, pathname: string): { route: Route; id?: string } | null {
  if (pathname === "/v1/admin/outbound-webhooks") {
    return method === "GET" || method === "POST" ? { route: "endpoints" } : null;
  }
  if (pathname === "/v1/admin/outbound-webhooks/deliveries") {
    return method === "GET" ? { route: "deliveries" } : null;
  }
  const match = /^\/v1\/admin\/outbound-webhooks\/([^/]+)$/.exec(pathname);
  if (match) {
    const id = decodePathSegment(match[1] ?? "");
    return method === "DELETE" && id && isUuid(id) ? { route: "endpoint", id } : null;
  }
  if (pathname === "/v1/admin/billing/subscription") {
    return method === "GET" ? { route: "subscription" } : null;
  }
  if (pathname === "/v1/admin/billing/subscribe") {
    return method === "POST" ? { route: "subscribe" } : null;
  }
  return null;
}

/**
 * Admin routes:
 * - GET    /v1/admin/outbound-webhooks
 * - POST   /v1/admin/outbound-webhooks                      (201, secret shown once)
 * - DELETE /v1/admin/outbound-webhooks/:endpointId
 * - GET    /v1/admin/outbound-webhooks/deliveries?endpointId=&limit=
 * - GET    /v1/admin/billing/subscription
 * - POST   /v1/admin/billing/subscribe                       (201)
 */
export function createAdminWebhooksAndBillingHandler(deps: AdminWebhooksAndBillingHandlerDeps) {
  const { outboundWebhooks, billing } = deps;

  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const matched = route(request.method, url.pathname.replace(/\/+$/, ""));
    if (!matched) return notFound();
    try {
      const auth = await deps.authenticate(request);
      if (!auth) return jsonResponse(401, { error: "unauthorized" });
      const { tenantId, actor } = auth;
      if (actor.kind !== "person") throw new ReviewError("actor_not_allowed");

      switch (matched.route) {
        case "endpoints": {
          if (request.method === "GET") {
            return jsonResponse(200, {
              endpoints: await outboundWebhooks.listEndpoints(tenantId, actor),
            });
          }
          const body = await readJsonBody(request);
          if (!body) throw new ReviewError("invalid_command");
          return jsonResponse(201, await outboundWebhooks.createEndpoint(tenantId, body, actor));
        }
        case "endpoint":
          return jsonResponse(
            200,
            await outboundWebhooks.deleteEndpoint(tenantId, matched.id!, actor),
          );
        case "deliveries": {
          const endpointId = url.searchParams.get("endpointId");
          const limit = intParam(url.searchParams.get("limit"));
          return jsonResponse(200, {
            deliveries: await outboundWebhooks.listDeliveries(
              tenantId,
              {
                ...(endpointId !== null ? { endpointId } : {}),
                ...(limit !== undefined ? { limit } : {}),
              },
              actor,
            ),
          });
        }
        case "subscription":
          return jsonResponse(200, await billing.getSubscription(tenantId));
        case "subscribe": {
          const body = await readJsonBody(request);
          if (!body) throw new ReviewError("invalid_command");
          return jsonResponse(
            201,
            await billing.createSubscriptionCheckout(
              tenantId,
              {
                planTier: body.planTier,
                billingInterval: body.billingInterval,
                returnUrl: body.returnUrl,
                test: body.test,
                trialDays: body.trialDays,
              },
              actor,
            ),
          );
        }
      }
    } catch (error) {
      return reviewErrorResponse(error);
    }
  };
}
