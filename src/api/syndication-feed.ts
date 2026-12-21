import { requireLead } from "../domain/actor.ts";
import { requireSyndicationChannel, type GetEntitlements } from "../domain/billing.ts";
import { ReviewError } from "../domain/errors.ts";
import { isSyndicationChannel } from "../domain/syndication-feed.ts";
import type { SyndicationFeedService } from "../service/syndication-feed.ts";
import { decodePathSegment, jsonResponse, reviewErrorResponse } from "./admin-moderation.ts";
import type { AdminAuthContext } from "./admin-profile.ts";
import { isFeedTokenSyntax } from "./path.ts";

export interface SyndicationFeedHandlerDeps {
  readonly syndicationFeed: SyndicationFeedService;
  readonly authenticate: (request: Request) => Promise<AdminAuthContext | null>;
  readonly getEntitlements?: GetEntitlements;
}

function feedNotFound(): Response {
  return new Response("Not Found", { status: 404, headers: { "cache-control": "no-store" } });
}

/**
 * Multi-channel syndication feeds at rotating, unguessable path tokens (never query strings, so
 * tokens stay out of access logs):
 *   GET  /v1/admin/feeds                   per-channel status; no token or token hash
 *   POST /v1/admin/feeds/:channel/rotate   lead-only; returns the new token once
 *   GET  /v1/feeds/:channel/:token         the token must belong to `:channel`, else 404
 *
 * Channels: `google_v2_4`, `meta_commerce`, `tiktok_shop`, `retail_syndication`. The legacy
 * `/v1/feeds/google/:token` route is served by `google-feed.ts` and is unaffected.
 */
export function createSyndicationFeedHandler(
  deps: SyndicationFeedHandlerDeps,
): (request: Request) => Promise<Response> {
  return async (request) => {
    const parts = new URL(request.url).pathname.split("/").filter(Boolean);

    if (parts[1] === "admin") {
      const auth = await deps.authenticate(request);
      if (!auth) return jsonResponse(401, { error: "unauthorized" });
      if (request.method === "GET" && parts.length === 3 && parts[2] === "feeds") {
        try {
          if (auth.actor.kind !== "person") throw new ReviewError("actor_not_allowed");
          return jsonResponse(200, {
            channels: await deps.syndicationFeed.listChannelStatus(auth.tenantId),
          });
        } catch (error) {
          return reviewErrorResponse(error);
        }
      }
      const channel = decodePathSegment(parts[3] ?? "");
      if (
        request.method !== "POST" ||
        parts.length !== 5 ||
        parts[2] !== "feeds" ||
        parts[4] !== "rotate" ||
        channel === null
      ) {
        return jsonResponse(404, { error: "not_found" });
      }
      try {
        requireLead(auth.actor);
        if (!isSyndicationChannel(channel)) {
          throw new ReviewError("invalid_command", { field: "channel", problem: "unknown" });
        }
        requireSyndicationChannel(await deps.getEntitlements?.(auth.tenantId), channel);
        const { token } = await deps.syndicationFeed.rotateChannelToken(auth.tenantId, channel);
        return jsonResponse(200, { channel, token, path: `/v1/feeds/${channel}/${token}` });
      } catch (error) {
        return reviewErrorResponse(error);
      }
    }

    if (request.method !== "GET" || parts.length !== 4 || parts[1] !== "feeds") {
      return feedNotFound();
    }
    const channel = decodePathSegment(parts[2] ?? "");
    const token = decodePathSegment(parts[3] ?? "");
    if (!channel || !token || !isSyndicationChannel(channel)) return feedNotFound();
    if (!isFeedTokenSyntax(token, "sfeed_")) return feedNotFound();

    const feed = await deps.syndicationFeed.generateFeedForToken(token, channel);
    if (!feed) return feedNotFound();
    return new Response(feed.body, {
      status: 200,
      headers: {
        "content-type": feed.contentType,
        "cache-control": "private, max-age=300",
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
      },
    });
  };
}
