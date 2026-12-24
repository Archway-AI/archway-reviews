import type pg from "pg";
import {
  BadReviewQuery,
  decodeReviewCursor,
  encodeReviewCursor,
  isDefaultQuery,
  NO_FILTERS,
  pageLimit,
  type FeedScope,
  type ReviewFilters,
  type ReviewSort,
} from "../domain/review-query.ts";
import { withTenantTransaction } from "../store/db.ts";
import { findActiveTenantByPublicKey } from "../store/tenants.ts";
import {
  countPublishedReviews,
  productPageBundle,
  productRatings,
  productSummary,
  publishedMediaItem,
  publishedReviewWithExtras,
  queryPublishedReviews,
  type ProductRating,
  type PublicReviewAttribute,
  type PublishedMediaBlobRef,
  type PublicRowWithExtras,
  type QueriedRow,
  type RatingSummary,
  type ReviewSubject,
} from "../store/public.ts";
import { isUuid } from "./review-core.ts";

export interface PublicReview {
  readonly id: string;
  readonly subjectKind: "product" | "store";
  readonly productId: string | null;
  readonly rating: number;
  readonly title: string | null;
  readonly body: string;
  readonly authorName: string | null;
  readonly verifiedBuyer: boolean;
  /** A clear label next to an employee or affiliate (465.5). Such a review is not rejected for it. */
  readonly insiderLabel: string | null;
  readonly incentiveDisclosed: boolean;
  readonly language: string | null;
  readonly submittedAt: string;
  readonly replies: readonly { body: string; postedAt: string }[];
  readonly media: readonly {
    id: string;
    kind: string;
    width: number | null;
    height: number | null;
    url?: string;
    /** Only on a published video whose provider asset is ready. */
    playbackUrl?: string;
    posterUrl?: string;
    durationMs?: number;
  }[];
  readonly helpfulYesCount: number;
  readonly helpfulNoCount: number;
  readonly attributes: readonly PublicReviewAttribute[];
}

export interface PublicPage {
  readonly reviews: readonly PublicReview[];
  /** Every published review of the product. No filter, sort or search ever changes it. */
  readonly summary: RatingSummary;
  /** How many reviews the shopper's filters keep. Equals `summary.count` with no filter. */
  readonly filteredCount: number;
  readonly nextCursor: string | null;
}

export interface FeedPage {
  readonly reviews: readonly PublicReview[];
  readonly nextCursor: string | null;
}

/** A shopper's page request. Absent parts are the defaults: `most_recent`, no filter, 10. */
export interface PageOptions {
  readonly limit?: number;
  readonly cursor?: string;
  readonly sort?: ReviewSort;
  readonly filters?: ReviewFilters;
  readonly mediaUrlFor?: (mediaId: string) => string;
}

const INSIDER_LABEL = {
  employee: "Employee of this brand",
  affiliated: "Affiliated with this brand",
} as const;

export const MAX_RATINGS_BATCH = 100;

export interface PublicReads {
  /** Resolves the shop's public key. Null for any key that is not a shop's. */
  tenantForKey(publicKey: string): Promise<string | null>;
  /** The published review, or null for anything else: pending, rejected, unpublished, erased, missing, another tenant's. */
  review(
    tenantId: string,
    reviewId: string,
    mediaUrlFor?: (mediaId: string) => string,
  ): Promise<PublicReview | null>;
  /** Throws `BadReviewQuery` for a cursor that is not this sort's. */
  productPage(tenantId: string, productId: string, options: PageOptions): Promise<PublicPage>;
  /** The tenant's published reviews across products and the store, or one of the two. No search. */
  feed(tenantId: string, scope: FeedScope, options: PageOptions): Promise<FeedPage>;
  /** Each listed product's live rating. A product with no published review counts 0. */
  productRatings(
    tenantId: string,
    productIds: readonly string[],
  ): Promise<Record<string, ProductRating>>;
  publishedMediaBlobRef(tenantId: string, mediaId: string): Promise<PublishedMediaBlobRef | null>;
}

const MAX_CACHED_PUBLIC_KEYS = 4096;

function formatMedia(
  media: PublicRowWithExtras["media"][number],
  mediaUrlFor: ((mediaId: string) => string) | undefined,
  videoProcessorConfigured: boolean,
): PublicReview["media"] {
  const privateVideo = videoProcessorConfigured && media.kind === "video";
  if (privateVideo && media.playbackUrl === undefined) return [];
  const url = privateVideo ? media.playbackUrl : mediaUrlFor?.(media.id);
  return [
    {
      id: media.id,
      kind: media.kind,
      width: media.width,
      height: media.height,
      ...(url !== undefined ? { url } : {}),
      ...(media.playbackUrl !== undefined && media.posterUrl !== undefined
        ? {
            playbackUrl: media.playbackUrl,
            posterUrl: media.posterUrl,
            ...(media.durationMs !== undefined ? { durationMs: media.durationMs } : {}),
          }
        : {}),
    },
  ];
}

export function formatRow(
  row: PublicRowWithExtras,
  mediaUrlFor: ((mediaId: string) => string) | undefined,
  videoProcessorConfigured: boolean,
): PublicReview {
  return {
    id: row.id,
    subjectKind: row.subjectKind,
    productId: row.productId,
    rating: row.rating,
    title: row.title,
    body: row.body,
    authorName: row.authorName,
    verifiedBuyer: row.verified,
    insiderLabel: row.affiliation === "none" ? null : INSIDER_LABEL[row.affiliation],
    incentiveDisclosed: row.incentive.disclosed === true,
    language: row.language,
    submittedAt: row.submittedAt.toISOString(),
    replies: row.replies.map((r) => ({ body: r.body, postedAt: r.postedAt })),
    media: row.media.flatMap((m) => formatMedia(m, mediaUrlFor, videoProcessorConfigured)),
    helpfulYesCount: row.helpfulYesCount,
    helpfulNoCount: row.helpfulNoCount,
    attributes: row.attributes,
  };
}

/** The cursor after `row`, the last row of a page in `sort`. */
function cursorAfter(row: QueriedRow, sort: ReviewSort): string {
  return encodeReviewCursor({ sort, key: row.sortKey, submittedAt: row.submittedAt, id: row.id });
}

/** A page of `limit` rows. `rows` holds one row more when there is a next page. */
export function formatPage(
  rows: readonly QueriedRow[],
  limit: number,
  sort: ReviewSort,
  mediaUrlFor: ((mediaId: string) => string) | undefined,
  videoProcessorConfigured: boolean,
): FeedPage {
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    reviews: page.map((row) => formatRow(row, mediaUrlFor, videoProcessorConfigured)),
    nextCursor: rows.length > limit && last ? cursorAfter(last, sort) : null,
  };
}

export const PUBLIC_KEY_CACHE_TTL_MS = 60_000;
const PUBLIC_KEY_PATTERN = /^pk_[A-Za-z0-9_-]{4,64}$/;

export function createPublicReads(
  pool: pg.Pool,
  config: {
    /** How long a resolved key is served from memory. `0` reads the tenant on every call. */
    readonly cacheTtlMs?: number;
    /** Optional short negative-cache TTL for unknown `pk_*` keys. Defaults to `0` (disabled). */
    readonly negativeCacheTtlMs?: number;
    readonly now?: () => number;
    readonly videoProcessorConfigured?: boolean;
  } = {},
): PublicReads {
  const cacheTtlMs = config.cacheTtlMs ?? PUBLIC_KEY_CACHE_TTL_MS;
  const negativeCacheTtlMs = config.negativeCacheTtlMs ?? 0;
  const now = config.now ?? Date.now;
  const videoProcessorConfigured = config.videoProcessorConfigured ?? false;
  const keyToTenant = new Map<
    string,
    { readonly tenantId: string | null; readonly expiresAt: number }
  >();
  const inFlight = new Map<string, Promise<string | null>>();

  return {
    async tenantForKey(publicKey) {
      if (!PUBLIC_KEY_PATTERN.test(publicKey)) return null;
      const current = now();
      if (cacheTtlMs > 0 || negativeCacheTtlMs > 0) {
        const cached = keyToTenant.get(publicKey);
        if (cached !== undefined) {
          keyToTenant.delete(publicKey);
          if (current < cached.expiresAt) {
            keyToTenant.set(publicKey, cached);
            return cached.tenantId;
          }
        }
      }
      const existing = inFlight.get(publicKey);
      if (existing) return existing;
      const lookup = (async () => {
        const found = (await findActiveTenantByPublicKey(pool, publicKey))?.id ?? null;
        const ttl = found !== null ? cacheTtlMs : negativeCacheTtlMs;
        if (ttl > 0) {
          if (keyToTenant.size >= MAX_CACHED_PUBLIC_KEYS) {
            const oldest = keyToTenant.keys().next().value;
            if (oldest !== undefined) keyToTenant.delete(oldest);
          }
          keyToTenant.set(publicKey, { tenantId: found, expiresAt: now() + ttl });
        }
        return found;
      })();
      inFlight.set(publicKey, lookup);
      try {
        return await lookup;
      } finally {
        if (inFlight.get(publicKey) === lookup) inFlight.delete(publicKey);
      }
    },

    async review(tenantId, reviewId, mediaUrlFor) {
      if (!isUuid(tenantId) || !isUuid(reviewId)) return null;
      const row = await withTenantTransaction(pool, tenantId, (db) =>
        publishedReviewWithExtras(db, tenantId, reviewId),
      );
      return row ? formatRow(row, mediaUrlFor, videoProcessorConfigured) : null;
    },

    async productPage(tenantId, productId, options) {
      const limit = pageLimit(options.limit);
      const sort = options.sort ?? "most_recent";
      const filters = options.filters ?? NO_FILTERS;
      const after =
        options.cursor === undefined ? undefined : decodeReviewCursor(options.cursor, sort);
      if (isDefaultQuery({ sort, filters })) {
        const { rows, summary } = await productPageBundle(pool, tenantId, productId, {
          limit: limit + 1,
          after,
        });
        const page = rows.slice(0, limit);
        const last = page.at(-1);
        return {
          reviews: page.map((row) => formatRow(row, options.mediaUrlFor, videoProcessorConfigured)),
          summary,
          filteredCount: summary.count,
          nextCursor:
            rows.length > limit && last ? cursorAfter({ ...last, sortKey: null }, sort) : null,
        };
      }
      const subject: ReviewSubject = { kind: "product", productId };
      const { rows, summary, filteredCount } = await withTenantTransaction(
        pool,
        tenantId,
        async (db) => ({
          rows: await queryPublishedReviews(db, tenantId, subject, {
            sort,
            filters,
            limit: limit + 1,
            after,
          }),
          summary: await productSummary(db, tenantId, productId),
          filteredCount: await countPublishedReviews(db, tenantId, subject, filters),
        }),
      );
      return {
        ...formatPage(rows, limit, sort, options.mediaUrlFor, videoProcessorConfigured),
        summary,
        filteredCount,
      };
    },

    async feed(tenantId, scope, options) {
      // Across a whole shop the planner walks the feed newest first and tests every review against
      // the search: 240 ms for a rare word among 30,000 reviews. A product page searches only
      // that product's reviews, in milliseconds.
      if (options.filters?.searchTerms) throw new BadReviewQuery("q");
      const limit = pageLimit(options.limit);
      const sort = options.sort ?? "most_recent";
      const after =
        options.cursor === undefined ? undefined : decodeReviewCursor(options.cursor, sort);
      const rows = await withTenantTransaction(pool, tenantId, (db) =>
        queryPublishedReviews(
          db,
          tenantId,
          { kind: "feed", scope },
          { sort, filters: options.filters ?? NO_FILTERS, limit: limit + 1, after },
        ),
      );
      return formatPage(rows, limit, sort, options.mediaUrlFor, videoProcessorConfigured);
    },

    async productRatings(tenantId, productIds) {
      const unique = [...new Set(productIds)];
      if (unique.length > MAX_RATINGS_BATCH) throw new BadReviewQuery("productIds");
      const found =
        unique.length === 0
          ? new Map<string, ProductRating>()
          : await withTenantTransaction(pool, tenantId, (db) =>
              productRatings(db, tenantId, unique),
            );
      return Object.fromEntries(
        unique.map((id) => [id, found.get(id) ?? { average: 0, count: 0, verifiedCount: 0 }]),
      );
    },

    async publishedMediaBlobRef(tenantId, mediaId) {
      if (!isUuid(tenantId) || !isUuid(mediaId)) return null;
      return withTenantTransaction(
        pool,
        tenantId,
        async (db) => (await publishedMediaItem(db, tenantId, mediaId)) ?? null,
      );
    },
  };
}
