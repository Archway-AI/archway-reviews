import type pg from "pg";
import { isTopicSlug } from "../domain/ai-topics.ts";
import { hasNul, isSafeKey } from "../domain/content.ts";
import type { Clock } from "../domain/deadline.ts";
import { BadReviewQuery, parseFeedScope, parseReviewQuery } from "../domain/review-query.ts";
import type { GetMediaBlob, GetMediaBlobStream } from "../service/media-storage.ts";
import {
  createPublicReads,
  MAX_RATINGS_BATCH,
  type PublicReads,
  type PublicReview,
} from "../service/public-reads.ts";
import {
  clientIpFromRequest,
  createWindowLimiter,
  rateLimitedResponse,
  type DetailedRateLimiter,
  type RequestRateGate,
  type SharedRateLimit,
} from "./rate-limit.ts";
import { trimTrailingSlashes } from "../domain/base-url.ts";
import { storeCacheTag } from "../store/outbox.ts";
import { readJsonBody } from "./admin-moderation.ts";
import { localeFromTag, normalizeLanguageTag } from "../domain/locales.ts";
import type { PublicReadLanguageOptions } from "../service/public-reads.ts";

/**
 * `?language=` (a BCP-47 tag, filters to reviews written in it) and `?translateTo=` (a UI locale).
 * A malformed tag is a 400. A well-formed `translateTo` outside the 18 locales asks for nothing.
 */
export function parseLanguageQuery(
  params: URLSearchParams,
): PublicReadLanguageOptions | "bad_request" {
  const rawLanguage = params.get("language");
  const rawTarget = params.get("translateTo");
  const language = rawLanguage === null ? undefined : normalizeLanguageTag(rawLanguage);
  if (language === null) return "bad_request";
  if (rawTarget !== null && normalizeLanguageTag(rawTarget) === null) return "bad_request";
  const translateTo = rawTarget === null ? null : localeFromTag(rawTarget);
  return {
    ...(language !== undefined ? { language } : {}),
    ...(translateTo ? { translateTo } : {}),
  };
}

export function badRequest(): Response {
  return new Response(JSON.stringify({ error: "bad_request" }), {
    status: 400,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

/** A page with translations still being made is cached briefly, so they show up soon. */
export const PENDING_TRANSLATION_CACHE_CONTROL = "public, max-age=10, s-maxage=15";

/**
 * `/v1/public/:publicKey/...` is an alias of the canonical `/v1/:publicKey/...`. A public key never
 * reads `public`, so dropping that one segment is unambiguous.
 */
export function canonicalPublicPath(pathname: string): string {
  return pathname.startsWith("/v1/public/")
    ? `/v1${pathname.slice("/v1/public".length)}`
    : pathname;
}

function decode(part: string | undefined): string | undefined {
  try {
    const decoded = decodeURIComponent(part ?? "");
    return hasNul(decoded) ? undefined : decoded;
  } catch {
    return undefined;
  }
}

const NOT_FOUND = JSON.stringify({ error: "not_found" });

function notFound(): Response {
  return new Response(NOT_FOUND, {
    status: 404,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

function uncached(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...headers,
    },
  });
}

const BAD_REQUEST = { error: "bad_request" };
const PAGE_CACHE_CONTROL = "public, max-age=60, s-maxage=300";
/** A feed page is purged by no single key when a review elsewhere publishes, so it lives a minute. */
const FEED_CACHE_CONTROL = "public, max-age=60, s-maxage=60";

/**
 * A feed page is purged by the keys of the reviews, products and store it shows. A review newly
 * published elsewhere purges none of them, so the CDN keeps a feed page for a minute only.
 */
function feedSurrogateKeys(tenantId: string, reviews: readonly PublicReview[]): string[] {
  const keys = new Set(["reviews"]);
  for (const review of reviews) {
    keys.add(`review:${review.id}`);
    if (review.subjectKind === "store") keys.add(storeCacheTag(tenantId));
    else if (review.productId && isSafeKey(review.productId))
      keys.add(`product:${review.productId}`);
  }
  return [...keys];
}

function json(body: unknown, surrogateKeys: string[], cacheControl = PAGE_CACHE_CONTROL): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": cacheControl,
      "surrogate-key": surrogateKeys.join(" "),
      "cache-tag": surrogateKeys.join(","),
      "x-content-type-options": "nosniff",
    },
  });
}

const SAFE_PUBLIC_MEDIA_MIMES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "video/mp4",
  "video/webm",
  "video/quicktime",
]);

interface ByteRange {
  readonly start: number;
  readonly end: number;
}

/**
 * One `Range: bytes=` range over `size` bytes, as inclusive offsets. Undefined means serve the
 * whole body: no header, a malformed one, or several ranges (RFC 9110 lets a server ignore those).
 */
function byteRange(header: string | null, size: number): ByteRange | "unsatisfiable" | undefined {
  const match = header === null ? null : /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (match[1] === "" && match[2] === "")) return undefined;
  if (match[1] === "") {
    const suffix = Number(match[2]);
    if (suffix === 0 || size === 0) return "unsatisfiable";
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(match[1]);
  const end = match[2] === "" ? Infinity : Number(match[2]);
  if (end < start) return undefined;
  return start >= size ? "unsatisfiable" : { start, end: Math.min(end, size - 1) };
}

/** The bytes `start..end` of `stream`. The source is cancelled once `end` has passed. */
function sliceStream(
  stream: ReadableStream<Uint8Array>,
  { start, end }: ByteRange,
): ReadableStream<Uint8Array> {
  let offset = 0;
  return stream.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        const from = Math.max(start - offset, 0);
        const to = Math.min(end + 1 - offset, chunk.byteLength);
        offset += chunk.byteLength;
        if (from < to) controller.enqueue(chunk.subarray(from, to));
        if (offset > end) controller.terminate();
      },
    }),
  );
}

export function createPublicReadHandler(deps: {
  pool: pg.Pool;
  reads?: PublicReads;
  mediaCacheMaxAgeSec?: number;
  getMediaBlob?: GetMediaBlob;
  getMediaBlobStream?: GetMediaBlobStream;
  publicBaseUrl?: string;
  videoProcessorConfigured?: boolean;
  /** Refuses a client IP over the shared public read limit, before any database read. */
  limitPublicRead?: RequestRateGate;
  /** `POST .../products/ratings-batch` calls allowed per client IP per minute. Default 120. 0 disables. */
  ratingsBatchRateLimitPerMinute?: number;
  sharedRateLimit?: SharedRateLimit;
  /** The in-process limiter's clock. Default the system clock. */
  clock?: Clock;
}): (request: Request) => Promise<Response> {
  const rawMaxAge = deps.mediaCacheMaxAgeSec;
  const mediaCacheMaxAgeSec =
    rawMaxAge !== undefined && Number.isInteger(rawMaxAge) && rawMaxAge >= 0 && rawMaxAge <= 3600
      ? rawMaxAge
      : 300;
  const videoProcessorConfigured = deps.videoProcessorConfigured ?? false;
  const reads = deps.reads ?? createPublicReads(deps.pool, { videoProcessorConfigured });
  const basePrefix = deps.publicBaseUrl ? trimTrailingSlashes(deps.publicBaseUrl) : "";
  const { clock, sharedRateLimit } = deps;
  const ratingsBatchLimit = deps.ratingsBatchRateLimitPerMinute ?? 120;
  // An exact window per client IP, as before, now with the wait a refusal names.
  const limitRatingsBatch: DetailedRateLimiter | undefined =
    ratingsBatchLimit <= 0
      ? undefined
      : sharedRateLimit
        ? (ip) => sharedRateLimit("public-ratings-batch-ip", ip, ratingsBatchLimit, "exact")
        : createWindowLimiter(
            "exact",
            ratingsBatchLimit,
            clock ? () => clock.now().getTime() : undefined,
          );

  return async (request) => {
    const url = new URL(request.url);
    const parts = canonicalPublicPath(url.pathname)
      .split("/")
      .filter((part) => part !== "");
    if (parts[0] !== "v1") return notFound();
    const route = routeOf(request.method, parts);
    if (route === null) return notFound();
    const limited = await deps.limitPublicRead?.(request);
    if (limited) return limited;
    if (route === "ratings-batch" && limitRatingsBatch) {
      try {
        const result = await limitRatingsBatch(clientIpFromRequest(request));
        if (!result.allowed) return rateLimitedResponse(result.retryAfterSec);
      } catch {
        return uncached(503, { error: "service_unavailable" }, { "retry-after": "1" });
      }
    }
    const publicKey = decode(parts[1]);
    if (publicKey === undefined) return notFound();
    const tenantId = await reads.tenantForKey(publicKey);
    if (!tenantId) return notFound();

    const originPrefix = basePrefix || url.origin;
    const mediaUrlFor = (mediaId: string) =>
      `${originPrefix}/v1/${encodeURIComponent(publicKey)}/media/${encodeURIComponent(mediaId)}`;

    if (route === "media") {
      const mediaId = decode(parts[3]);
      if (mediaId === undefined || (!deps.getMediaBlob && !deps.getMediaBlobStream)) {
        return notFound();
      }
      const item = await reads.publishedMediaBlobRef(tenantId, mediaId);
      if (!item || (videoProcessorConfigured && item.kind === "video")) return notFound();
      const stored = deps.getMediaBlobStream
        ? await deps.getMediaBlobStream(item.storageKey)
        : await deps.getMediaBlob!(item.storageKey);
      if (!stored) return notFound();
      const mimeType =
        (item.mimeType && SAFE_PUBLIC_MEDIA_MIMES.has(item.mimeType) ? item.mimeType : null) ??
        (SAFE_PUBLIC_MEDIA_MIMES.has(stored.mimeType) ? stored.mimeType : null) ??
        (item.kind === "video" ? "video/mp4" : "image/jpeg");
      const size = "bytes" in stored ? stored.bytes.byteLength : stored.contentLength;
      const range = size === undefined ? undefined : byteRange(request.headers.get("range"), size);
      const rangeHeaders = size === undefined ? {} : { "accept-ranges": "bytes" };
      if (range === "unsatisfiable") {
        if ("stream" in stored) await stored.stream.cancel();
        return new Response(null, {
          status: 416,
          headers: { ...rangeHeaders, "content-range": `bytes */${size}` },
        });
      }
      const { start, end } = range ?? { start: 0, end: (size ?? 0) - 1 };
      return new Response(
        "bytes" in stored
          ? Buffer.from(stored.bytes.buffer, stored.bytes.byteOffset + start, end - start + 1)
          : range
            ? sliceStream(stored.stream, range)
            : stored.stream,
        {
          status: range ? 206 : 200,
          headers: {
            "content-type": mimeType,
            "content-disposition": "inline",
            "cache-control": `public, max-age=${mediaCacheMaxAgeSec}, s-maxage=3600`,
            "surrogate-key": `media:${item.id} review:${item.reviewId}`,
            "cache-tag": `media:${item.id},review:${item.reviewId}`,
            "content-security-policy": "default-src 'none'; sandbox",
            "cross-origin-resource-policy": "cross-origin",
            "x-content-type-options": "nosniff",
            ...rangeHeaders,
            ...(size !== undefined ? { "content-length": String(end - start + 1) } : {}),
            ...(range ? { "content-range": `bytes ${start}-${end}/${size}` } : {}),
          },
        },
      );
    }

    const languageQuery = parseLanguageQuery(url.searchParams);
    if (languageQuery === "bad_request") return badRequest();

    if (route === "reviews") {
      const reviewId = decode(parts[3]);
      let translationPending = false;
      const review =
        reviewId === undefined
          ? null
          : await reads.review(
              tenantId,
              reviewId,
              mediaUrlFor,
              languageQuery.translateTo
                ? {
                    translateTo: languageQuery.translateTo,
                    onTranslationPending: () => {
                      translationPending = true;
                    },
                  }
                : {},
            );
      if (!review) return notFound();
      return json(
        { review },
        [
          `review:${review.id}`,
          ...(review.productId && isSafeKey(review.productId)
            ? [`product:${review.productId}`]
            : []),
        ],
        translationPending ? PENDING_TRANSLATION_CACHE_CONTROL : undefined,
      );
    }

    try {
      if (route === "ratings-batch") {
        const productIds = await readProductIds(request);
        if (productIds === null) return uncached(400, BAD_REQUEST);
        return uncached(200, { ratings: await reads.productRatings(tenantId, productIds) });
      }
      const query = parseReviewQuery(url.searchParams);
      const options = {
        sort: query.sort,
        filters: query.filters,
        limit: query.limit,
        ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
        mediaUrlFor,
      };
      if (route === "feed") {
        const page = await reads.feed(tenantId, parseFeedScope(url.searchParams), {
          ...options,
          ...languageQuery,
        });
        return json(
          page,
          feedSurrogateKeys(tenantId, page.reviews),
          page.translationPending ? PENDING_TRANSLATION_CACHE_CONTROL : FEED_CACHE_CONTROL,
        );
      }
      const productId = decode(parts[3]);
      if (productId === undefined || !isSafeKey(productId)) return notFound();
      const topic = url.searchParams.get("topic");
      if (topic !== null && !isTopicSlug(topic)) return uncached(400, BAD_REQUEST);
      const page = await reads.productPage(tenantId, productId, {
        ...options,
        ...languageQuery,
        ...(topic === null ? {} : { topic }),
      });
      return json(
        page,
        [`product:${productId}`, ...page.reviews.map((r) => `review:${r.id}`)],
        page.translationPending ? PENDING_TRANSLATION_CACHE_CONTROL : undefined,
      );
    } catch (error) {
      if (error instanceof BadReviewQuery) return uncached(400, BAD_REQUEST);
      throw error;
    }
  };
}

type PublicRoute = "media" | "reviews" | "products" | "feed" | "ratings-batch";

function routeOf(method: string, parts: readonly string[]): PublicRoute | null {
  if (method === "POST") {
    return parts.length === 4 && parts[2] === "products" && parts[3] === "ratings-batch"
      ? "ratings-batch"
      : null;
  }
  if (method !== "GET") return null;
  if (parts.length === 3 && parts[2] === "reviews") return "feed";
  if (parts.length === 4 && (parts[2] === "media" || parts[2] === "reviews")) return parts[2];
  if (parts.length === 5 && parts[2] === "products" && parts[4] === "reviews") return "products";
  return null;
}

/**
 * `{ productIds }`: 1 to 100 safe product ids, repeats dropped. The cap counts the raw list, so
 * repeats cannot smuggle a longer one past it. Null for anything else.
 */
async function readProductIds(request: Request): Promise<string[] | null> {
  const body = await readJsonBody(request);
  if (!body || !Array.isArray(body.productIds)) return null;
  const ids = body.productIds;
  if (ids.length === 0 || ids.length > MAX_RATINGS_BATCH) return null;
  if (!ids.every((id): id is string => typeof id === "string" && isSafeKey(id))) return null;
  return [...new Set(ids)];
}
