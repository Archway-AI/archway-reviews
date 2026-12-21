import type { GoogleFeedService } from "../service/google-feed.ts";
import { isFeedTokenSyntax } from "./path.ts";

/**
 * Serves the Google Product Reviews XML v2.4 feed at a rotating unguessable path token:
 *   GET /v1/feeds/google/:token
 * Never uses query-string secrets so tokens stay out of standard access logs (§5.6).
 */
export function createGoogleFeedHandler(deps: {
  readonly feed: GoogleFeedService;
}): (request: Request) => Promise<Response> {
  return async (request) => {
    if (request.method !== "GET") {
      return new Response("Not Found", { status: 404 });
    }
    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts.length !== 4 || parts[0] !== "v1" || parts[1] !== "feeds" || parts[2] !== "google") {
      return new Response("Not Found", { status: 404 });
    }
    let token: string;
    try {
      token = decodeURIComponent(parts[3] ?? "");
    } catch (error) {
      // Malformed percent-encoding such as `/v1/feeds/google/%` is an unknown token, not a crash.
      if (error instanceof URIError) return new Response("Not Found", { status: 404 });
      throw error;
    }
    if (!isFeedTokenSyntax(token, "gfeed_", "sfeed_")) {
      return new Response("Not Found", { status: 404, headers: { "cache-control": "no-store" } });
    }

    const xml = await deps.feed.generateFeedForToken(token);
    if (xml === null) {
      return new Response("Not Found", {
        status: 404,
        headers: { "cache-control": "no-store" },
      });
    }
    return new Response(xml, {
      status: 200,
      headers: {
        "content-type": "application/xml; charset=utf-8",
        "cache-control": "private, max-age=300",
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
      },
    });
  };
}
