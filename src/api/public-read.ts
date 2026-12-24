import type pg from "pg";
import { hasNul, isSafeKey } from "../domain/content.ts";
import type { GetMediaBlob, GetMediaBlobStream } from "../service/media-storage.ts";
import { BadCursor, createPublicReads, type PublicReads } from "../service/public-reads.ts";
import type { RequestRateGate } from "./rate-limit.ts";
import { trimTrailingSlashes } from "../domain/base-url.ts";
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

function json(body: unknown, surrogateKeys: string[], cacheControl?: string): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": cacheControl ?? "public, max-age=60, s-maxage=300",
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
}): (request: Request) => Promise<Response> {
  const rawMaxAge = deps.mediaCacheMaxAgeSec;
  const mediaCacheMaxAgeSec =
    rawMaxAge !== undefined && Number.isInteger(rawMaxAge) && rawMaxAge >= 0 && rawMaxAge <= 3600
      ? rawMaxAge
      : 300;
  const videoProcessorConfigured = deps.videoProcessorConfigured ?? false;
  const reads = deps.reads ?? createPublicReads(deps.pool, { videoProcessorConfigured });
  const basePrefix = deps.publicBaseUrl ? trimTrailingSlashes(deps.publicBaseUrl) : "";

  return async (request) => {
    if (request.method !== "GET") return notFound();
    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter((part) => part !== "");
    if (parts[0] !== "v1") return notFound();
    const route =
      parts.length === 4 && (parts[2] === "media" || parts[2] === "reviews")
        ? parts[2]
        : parts.length === 5 && parts[2] === "products" && parts[4] === "reviews"
          ? "products"
          : null;
    if (route === null) return notFound();
    const limited = await deps.limitPublicRead?.(request);
    if (limited) return limited;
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
      if (deps.getMediaBlobStream) {
        const streamed = await deps.getMediaBlobStream(item.storageKey);
        if (!streamed) return notFound();
        const mimeType =
          (item.mimeType && SAFE_PUBLIC_MEDIA_MIMES.has(item.mimeType) ? item.mimeType : null) ??
          (SAFE_PUBLIC_MEDIA_MIMES.has(streamed.mimeType) ? streamed.mimeType : null) ??
          (item.kind === "video" ? "video/mp4" : "image/jpeg");
        return new Response(streamed.stream, {
          status: 200,
          headers: {
            "content-type": mimeType,
            "content-disposition": "inline",
            "cache-control": `public, max-age=${mediaCacheMaxAgeSec}, s-maxage=3600`,
            "surrogate-key": `media:${item.id} review:${item.reviewId}`,
            "cache-tag": `media:${item.id},review:${item.reviewId}`,
            "content-security-policy": "default-src 'none'; sandbox",
            "cross-origin-resource-policy": "cross-origin",
            "x-content-type-options": "nosniff",
            ...(streamed.contentLength !== undefined
              ? { "content-length": String(streamed.contentLength) }
              : {}),
          },
        });
      }
      const blob = await deps.getMediaBlob!(item.storageKey);
      if (!blob) return notFound();
      const mimeType =
        (item.mimeType && SAFE_PUBLIC_MEDIA_MIMES.has(item.mimeType) ? item.mimeType : null) ??
        (SAFE_PUBLIC_MEDIA_MIMES.has(blob.mimeType) ? blob.mimeType : null) ??
        (item.kind === "video" ? "video/mp4" : "image/jpeg");
      return new Response(
        Buffer.from(blob.bytes.buffer, blob.bytes.byteOffset, blob.bytes.byteLength),
        {
          status: 200,
          headers: {
            "content-type": mimeType,
            "content-disposition": "inline",
            "cache-control": `public, max-age=${mediaCacheMaxAgeSec}, s-maxage=3600`,
            "surrogate-key": `media:${item.id} review:${item.reviewId}`,
            "cache-tag": `media:${item.id},review:${item.reviewId}`,
            "content-security-policy": "default-src 'none'; sandbox",
            "cross-origin-resource-policy": "cross-origin",
            "x-content-type-options": "nosniff",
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

    const productId = decode(parts[3]);
    if (productId === undefined || !isSafeKey(productId)) return notFound();
    const limit = url.searchParams.get("limit");
    const cursor = url.searchParams.get("cursor");
    try {
      const page = await reads.productPage(tenantId, productId, {
        ...(limit === null ? {} : { limit: Number.parseInt(limit, 10) || 10 }),
        ...(cursor === null ? {} : { cursor }),
        mediaUrlFor,
        ...languageQuery,
      });
      return json(
        page,
        [`product:${productId}`, ...page.reviews.map((r) => `review:${r.id}`)],
        page.translationPending ? PENDING_TRANSLATION_CACHE_CONTROL : undefined,
      );
    } catch (error) {
      if (error instanceof BadCursor) {
        return new Response(JSON.stringify({ error: "bad_request" }), {
          status: 400,
          headers: {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
          },
        });
      }
      throw error;
    }
  };
}
