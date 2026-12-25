import { trimTrailingSlashes } from "../domain/base-url.ts";
import { hasNul } from "../domain/content.ts";
import type { Clock } from "../domain/deadline.ts";
import { ReviewError } from "../domain/errors.ts";
import { isRecord } from "../domain/policy.ts";
import { BadReviewQuery } from "../domain/review-query.ts";
import type { PublicReads } from "../service/public-reads.ts";
import type { StoreReviewsService } from "../service/store-reviews.ts";
import { storeCacheTag } from "../store/outbox.ts";
import { normalizeLanguageTag } from "../domain/locales.ts";
import { isPublicKeySyntax } from "./path.ts";
import { PENDING_TRANSLATION_CACHE_CONTROL, parseLanguageQuery } from "./public-read.ts";
import {
  clientIpFromRequest,
  publicWriteIpLimiter,
  rateLimiterFor,
  type RateLimiter,
  type RequestRateGate,
  type SharedRateLimit,
} from "./rate-limit.ts";

export interface StoreReviewsHandlerDeps {
  readonly reads: Pick<PublicReads, "tenantForKey">;
  readonly storeReviews: StoreReviewsService;
  /** Refuses a client IP over the shared public read limit, before any database read. */
  readonly limitPublicRead?: RequestRateGate;
  /** Max on-site review posts per IP+shop per 60s window. Default 10. */
  readonly publicRateLimitPerMinute?: number;
  /** Max on-site review posts per IP per 60s window, counted first. Default 30. 0 disables. */
  readonly publicIpRateLimitPerMinute?: number;
  readonly sharedRateLimit?: SharedRateLimit;
  readonly publicBaseUrl?: string;
  readonly onHoneypotHit?: (meta: { readonly publicKey: string; readonly ip: string }) => void;
  /** The in-process limiters' clock. Default the system clock. */
  readonly clock?: Clock;
}

const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "x-content-type-options": "nosniff",
} as const;

function respond(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...JSON_HEADERS,
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      ...headers,
    },
  });
}

/** Null when `key` may go on, else the 429, or a 503 when the limit store is down. */
async function refusal(allow: RateLimiter | undefined, key: string): Promise<Response | null> {
  if (!allow) return null;
  try {
    return (await allow(key)) ? null : respond(429, { error: "rate_limited" });
  } catch {
    return respond(503, { error: "service_unavailable" }, { "retry-after": "1" });
  }
}

function decode(part: string | undefined): string | undefined {
  try {
    const decoded = decodeURIComponent(part ?? "");
    return hasNul(decoded) ? undefined : decoded;
  } catch {
    return undefined;
  }
}

function isTenantInactive(error: ReviewError): boolean {
  return (
    error.code === "illegal_transition" &&
    isRecord(error.detail) &&
    error.detail.reason === "tenant_inactive"
  );
}

function cacheable(body: unknown, surrogateKeys: string[], cacheControl?: string): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: {
      ...JSON_HEADERS,
      "cache-control": cacheControl ?? "public, max-age=60, s-maxage=300",
      "surrogate-key": surrogateKeys.join(" "),
      "cache-tag": surrogateKeys.join(","),
    },
  });
}

async function readJson(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = await request.json();
    return isRecord(parsed) ? parsed : null;
  } catch (error) {
    // The Node server answers this with 413; a 400 would hide an oversized body as a bad one.
    if (error instanceof Error && error.name === "PayloadTooLargeError") throw error;
    return null;
  }
}

/**
 * Web-standard HTTP handler for the shop's own reviews (`subject_kind = 'store'`):
 *   GET  /v1/:publicKey/store-reviews   (published page, summary and cursor; CDN-cacheable)
 *   POST /v1/:publicKey/store-reviews   (on-site form with IP and IP+shop limits and a honeypot)
 * The purge key `store:<tenantId>` (`storeCacheTag`) is the one the rating-sync outbox emits when
 * a store review changes.
 */
export function createStoreReviewsHandler(
  deps: StoreReviewsHandlerDeps,
): (request: Request) => Promise<Response> {
  const { clock } = deps;
  const now = clock ? () => clock.now().getTime() : undefined;
  const allowRate = rateLimiterFor(
    "public-reviews",
    deps.publicRateLimitPerMinute ?? 10,
    deps.sharedRateLimit,
    now,
  );
  const allowIp = publicWriteIpLimiter(
    "public-reviews-ip",
    deps.publicIpRateLimitPerMinute ?? 30,
    deps.sharedRateLimit,
    now,
  );
  const basePrefix = deps.publicBaseUrl ? trimTrailingSlashes(deps.publicBaseUrl) : "";

  async function get(request: Request, url: URL, publicKey: string): Promise<Response> {
    const limited = await deps.limitPublicRead?.(request);
    if (limited) return limited;
    const tenantId = await deps.reads.tenantForKey(publicKey);
    if (!tenantId) return respond(404, { error: "not_found" });
    const originPrefix = basePrefix || url.origin;
    const limit = url.searchParams.get("limit");
    const cursor = url.searchParams.get("cursor");
    const languageQuery = parseLanguageQuery(url.searchParams);
    if (languageQuery === "bad_request") return respond(400, { error: "bad_request" });
    try {
      const page = await deps.storeReviews.page(tenantId, {
        ...languageQuery,
        ...(limit === null ? {} : { limit: Number.parseInt(limit, 10) || 10 }),
        ...(cursor === null ? {} : { cursor }),
        mediaUrlFor: (mediaId) =>
          `${originPrefix}/v1/${encodeURIComponent(publicKey)}/media/${encodeURIComponent(mediaId)}`,
      });
      return cacheable(
        page,
        [storeCacheTag(tenantId), ...page.reviews.map((r) => `review:${r.id}`)],
        page.translationPending ? PENDING_TRANSLATION_CACHE_CONTROL : undefined,
      );
    } catch (error) {
      if (error instanceof BadReviewQuery) return respond(400, { error: "bad_request" });
      throw error;
    }
  }

  async function post(request: Request, publicKey: string): Promise<Response> {
    const ip = clientIpFromRequest(request);
    const ipRefused = await refusal(allowIp, ip);
    if (ipRefused) return ipRefused;
    const tenantId = await deps.reads.tenantForKey(publicKey);
    if (!tenantId) return respond(404, { error: "not_found" });
    const shopRefused = await refusal(allowRate, `${tenantId}:${ip}`);
    if (shopRefused) return shopRefused;

    const body = await readJson(request);
    if (!body) return respond(400, { error: "invalid_content" });
    if (typeof body.website === "string" && body.website.trim().length > 0) {
      deps.onHoneypotHit?.({ publicKey, ip });
      return respond(202, { accepted: true });
    }
    if (typeof body.rating !== "number" || typeof body.body !== "string") {
      return respond(400, { error: "invalid_content" });
    }
    // A malformed language is ignored, as before languages were captured; the text decides then.
    const language = normalizeLanguageTag(body.language) ?? undefined;
    try {
      const created = await deps.storeReviews.submit(tenantId, {
        rating: body.rating,
        body: body.body,
        ...(typeof body.title === "string" || body.title === null ? { title: body.title } : {}),
        ...(typeof body.authorDisplayName === "string"
          ? { authorDisplayName: body.authorDisplayName }
          : {}),
        ...(typeof body.email === "string" ? { email: body.email } : {}),
        ...(language !== undefined ? { language } : {}),
      });
      return respond(201, created);
    } catch (error) {
      if (error instanceof ReviewError) {
        // The cached key outlives an uninstall by up to a minute: answer as for a key never active.
        return error.code === "not_found" || isTenantInactive(error)
          ? respond(404, { error: "not_found" })
          : respond(400, { error: error.code, detail: error.detail });
      }
      throw error;
    }
  }

  return async (request) => {
    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter((part) => part !== "");
    if (parts.length !== 3 || parts[0] !== "v1" || parts[2] !== "store-reviews") {
      return respond(404, { error: "not_found" });
    }
    if (request.method !== "GET" && request.method !== "POST") {
      return respond(404, { error: "not_found" });
    }
    const publicKey = decode(parts[1]);
    if (publicKey === undefined || !isPublicKeySyntax(publicKey)) {
      return respond(404, { error: "not_found" });
    }
    return request.method === "GET" ? get(request, url, publicKey) : post(request, publicKey);
  };
}
