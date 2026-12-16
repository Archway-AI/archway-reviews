import type pg from "pg";
import type { Clock } from "../domain/deadline.ts";
import type { CheckoutCroService } from "../service/checkout-cro.ts";
import type { CollectionService } from "../service/collection.ts";
import type { GoogleFeedService } from "../service/google-feed.ts";
import type { RequestService } from "../service/requests.ts";
import type { ReviewCore } from "../service/review-core.ts";
import { createAdminProfileHandler, type AdminAuthContext } from "./admin-profile.ts";
import {
  createAdminExperimentsHandler,
  createCheckoutBlocksHandler,
  type CheckoutBlockTenantBinding,
} from "./checkout-blocks.ts";
import { createCollectionHandler } from "./collection.ts";
import { createGoogleFeedHandler } from "./google-feed.ts";
import { createMcpHttpHandler, type ReviewsMcpServer } from "./mcp.ts";
import { createPublicReadHandler } from "./public-read.ts";
import { createWebhooksHandler, type WebhooksHandlerDeps } from "./webhooks.ts";

export interface ReviewsAppRouterDeps {
  readonly pool: pg.Pool;
  readonly clock: Clock;
  readonly core: ReviewCore;
  readonly cro: CheckoutCroService;
  readonly requests: RequestService;
  readonly collection: CollectionService;
  readonly feed: GoogleFeedService;
  readonly mcp: ReviewsMcpServer;
  readonly authenticateAdmin: (request: Request) => Promise<AdminAuthContext | null>;
  readonly resolveCheckoutTenant: (request: Request) => Promise<CheckoutBlockTenantBinding | null>;
  readonly webhooks?: Omit<WebhooksHandlerDeps, "requests" | "clock">;
}

/**
 * Unified web-standard HTTP entrypoint for `archway-reviews`.
 * Routes public reads, signed Checkout CRO blocks, 1-tap collection forms, dual-host webhooks,
 * rotating Google v2.4 XML feeds, Admin Config-as-Code / Experiments, and governed MCP calls.
 */
export function createReviewsAppHandler(
  deps: ReviewsAppRouterDeps,
): (request: Request) => Promise<Response> {
  const publicRead = createPublicReadHandler({ pool: deps.pool });
  const checkoutBlocks = createCheckoutBlocksHandler({
    cro: deps.cro,
    resolveTenant: deps.resolveCheckoutTenant,
    clock: deps.clock,
  });
  const adminProfile = createAdminProfileHandler({
    core: deps.core,
    authenticate: deps.authenticateAdmin,
  });
  const adminExperiments = createAdminExperimentsHandler({
    cro: deps.cro,
    authenticate: deps.authenticateAdmin,
  });
  const collection = createCollectionHandler({
    collection: deps.collection,
    requests: deps.requests,
  });
  const googleFeed = createGoogleFeedHandler({ feed: deps.feed });
  const mcp = createMcpHttpHandler({ mcp: deps.mcp, authenticate: deps.authenticateAdmin });
  const webhooks = createWebhooksHandler({
    ...deps.webhooks,
    requests: deps.requests,
    clock: deps.clock,
  });

  return async (request) => {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "");

    if (request.method === "GET" && (path === "/healthz" || path === "/api/health")) {
      return new Response(JSON.stringify({ ok: true, service: "archway-reviews" }), {
        status: 200,
        headers: { "content-type": "application/json; charset=utf-8" },
      });
    }
    if (path === "/v1/checkout-blocks/render") return checkoutBlocks(request);
    if (path.startsWith("/v1/admin/profile")) return adminProfile(request);
    if (path.startsWith("/v1/admin/experiments")) return adminExperiments(request);
    if (path === "/v1/mcp" || path === "/v1/mcp/tools") return mcp(request);
    if (path.startsWith("/v1/feeds/google/")) return googleFeed(request);
    if (path.startsWith("/v1/webhooks/")) return webhooks(request);
    if (
      path.startsWith("/v1/collect/") ||
      path.startsWith("/v1/unsubscribe/") ||
      (request.method === "POST" && /^\/v1\/[^/]+\/reviews$/.test(path))
    ) {
      return collection(request);
    }
    return publicRead(request);
  };
}
