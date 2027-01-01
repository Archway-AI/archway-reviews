import type pg from "pg";
import {
  BadReviewQuery,
  decodeReviewCursor,
  encodeReviewCursor,
  isDefaultQuery,
  NO_FILTERS,
  pageLimit,
  type FeedScope,
  type ReviewCursor,
  type ReviewFilters,
  type ReviewSort,
} from "../domain/review-query.ts";
import { publicTopic, topicPattern } from "../domain/ai-topics.ts";
import type { AnswerAuthorKind } from "../domain/qa-and-ai.ts";
import { DEFAULT_WIDGETS_CONFIG, type WidgetsConfig } from "../domain/reviews-profile.ts";
import { withTenantTransaction, type Db } from "../store/db.ts";
import { activeProfileRevision } from "../store/profiles.ts";
import {
  attributeSummary,
  findSummary,
  findTopics,
  publishedQa,
  topicKeywords,
} from "../store/qa-and-ai.ts";
import { findActiveTenantByPublicKey } from "../store/tenants.ts";
import {
  countPublishedReviews,
  productPageBundle,
  productRatings,
  productSummary,
  publishedMediaItem,
  publishedReviewWithExtras,
  publishedSummary,
  queryPublishedReviews,
  type ProductRating,
  type PublicReviewAttribute,
  type PublishedMediaBlobRef,
  type PublicRow,
  type PublicRowWithExtras,
  type QueriedRow,
  type RatingSummary,
  type ReviewSubject,
} from "../store/public.ts";
import {
  publicWidgetTheme,
  resolveWidgetTheme,
  type PublicWidgetTheme,
} from "../domain/widget-theme.ts";
import { incentiveDisclosureLabel } from "../domain/incentive-disclosure.ts";
import { isUuid } from "./review-core.ts";
import type { Locale } from "../domain/locales.ts";
import type { TranslationRow } from "../store/translations.ts";
import { detectLanguage } from "../domain/locales.ts";
import { createTranslationService, type TranslationService } from "./translation.ts";
import { readInsightFreshness, type ServedTopic } from "./qa-and-ai.ts";

export interface PublicReview {
  readonly id: string;
  readonly subjectKind: "product" | "store";
  readonly productId: string | null;
  /**
   * On a feed review only: its product's title and storefront URL as the host last reported them,
   * null when unknown or a store review. A product page and a single review leave them out.
   */
  readonly productTitle?: string | null;
  readonly productUrl?: string | null;
  readonly rating: number;
  readonly title: string | null;
  readonly body: string;
  readonly authorName: string | null;
  readonly verifiedBuyer: boolean;
  /** A clear label next to an employee or affiliate (465.5). Such a review is not rejected for it. */
  readonly insiderLabel: string | null;
  readonly incentiveDisclosed: boolean;
  /** The visible disclosure for the incentive, for example the free-product text (16 CFR 465.5). */
  readonly incentiveDisclosure?: string;
  readonly language: string | null;
  readonly submittedAt: string;
  readonly replies: readonly { body: string; postedAt: string }[];
  readonly media: readonly {
    id: string;
    kind: string;
    width: number | null;
    height: number | null;
    /** A processed video's `mp4Url` when it has one, else its HLS `playbackUrl`. */
    url?: string;
    /** Only on a published video whose provider asset is ready. */
    playbackUrl?: string;
    posterUrl?: string;
    durationMs?: number;
    /** The progressive MP4 for browsers without native HLS (Chrome, Edge, Firefox). */
    mp4Url?: string;
  }[];
  readonly helpfulYesCount: number;
  readonly helpfulNoCount: number;
  readonly attributes: readonly PublicReviewAttribute[];
  /**
   * Present only when `title` and `body` are a machine translation. FTC 16 CFR 465: the page must
   * say so (`translatedFrom`) and offer the unaltered `originalTitle` and `originalBody`.
   */
  readonly isTranslated?: true;
  readonly translatedFrom?: string;
  readonly translatedTo?: Locale;
  readonly originalTitle?: string | null;
  readonly originalBody?: string;
}

/** The merchant's widget settings that a storefront renderer needs. */
export interface PublicPageConfig {
  readonly pageSize: number;
  readonly showVerifiedBadge: boolean;
  readonly showPhotos: boolean;
  readonly richSnippetsProductJsonLd: boolean;
  /** The storefront widget look (`widgets.theme`), defaults when the profile sets none. */
  readonly theme: PublicWidgetTheme;
  readonly autoTranslate?: boolean;
  readonly defaultLocale?: Locale;
}

export interface PublicPage {
  readonly reviews: readonly PublicReview[];
  /** The topic slug the page is filtered by. `summary` stays the whole product's. */
  readonly topic?: string;
  /** Every published review of the product. No filter, sort or search ever changes it. */
  readonly summary: RatingSummary;
  /** How many reviews the shopper's filters keep. Equals `summary.count` with no filter. */
  readonly filteredCount: number;
  readonly nextCursor: string | null;
  readonly config: PublicPageConfig;
  /** Set when some reviews on this page are being translated in the background. */
  readonly translationPending?: true;
}

/** What a public read asks for beyond paging. */
export interface PublicReadLanguageOptions {
  /** Only reviews written in this ISO 639-1 language. */
  readonly language?: string;
  /** Show cached translations into this locale; with `widgets.autoTranslate`, queue missing ones. */
  readonly translateTo?: Locale;
}

export interface WidgetAiSummary {
  readonly summaryText: string;
  readonly sourceReviewCount: number;
  readonly minRatingSeen: number;
  readonly maxRatingSeen: number;
  readonly positiveThemes: readonly string[];
  readonly criticalThemes: readonly string[];
  /** ISO 8601. */
  readonly generatedAt: string;
  /** Set while the refresh pass rebuilds a summary of older published reviews. */
  readonly stale?: true;
}

export interface WidgetAttribute {
  readonly attributeKey: string;
  readonly label: string;
  readonly totalResponses: number;
  readonly averageScale: number | null;
  readonly valueCounts: readonly { value: string; count: number }[];
}

export interface WidgetQuestion {
  readonly id: string;
  readonly state: string;
  readonly body: string;
  readonly authorDisplayName: string | null;
  readonly answers: readonly {
    authorKind: AnswerAuthorKind;
    authorDisplayName: string | null;
    body: string;
  }[];
}

/**
 * What `$app:archway_reviews.widget_data` carries: the first page of reviews with the summary,
 * the current AI summary, buyer attributes, published Q&A and the widget settings. `truncated`
 * is set when items were dropped to fit `MAX_WIDGET_PAYLOAD_BYTES`.
 */
export interface WidgetBundle {
  readonly reviews: readonly PublicReview[];
  readonly summary: RatingSummary;
  readonly nextCursor: string | null;
  readonly aiSummary: WidgetAiSummary | null;
  readonly attributes: readonly WidgetAttribute[];
  readonly qa: readonly WidgetQuestion[];
  /** Smart filter chips of the reviews now published, or `stale` while a recount is due. */
  readonly topics?: readonly ServedTopic[];
  readonly config: PublicPageConfig;
  readonly truncated?: true;
}

export const MAX_WIDGET_PAYLOAD_BYTES = 60 * 1024;
const MAX_WIDGET_REVIEWS = 25;
const MAX_WIDGET_ATTRIBUTES = 10;
const MAX_WIDGET_QUESTIONS = 10;
const MAX_WIDGET_ANSWERS = 3;

export interface FeedPage {
  readonly reviews: readonly PublicReview[];
  readonly nextCursor: string | null;
}

/** A page of the tenant's feed with what a storefront widget renders around it. */
export interface PublicFeed extends FeedPage {
  /** Every published review in the scope. No filter, sort or cursor ever changes it. */
  readonly summary: RatingSummary;
  readonly config: PublicPageConfig;
  /** Set when some reviews on this page are being translated in the background. */
  readonly translationPending?: true;
}

/** A shopper's page request. Absent parts are the defaults: `most_recent`, no filter, 10. */
export interface PageOptions extends PublicReadLanguageOptions {
  /** A topic slug: only reviews that mention that stored topic. Product pages only. */
  readonly topic?: string;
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

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

/**
 * Drops items until the JSON of `bundle` fits `maxBytes`, in a fixed order: Q&A questions from the
 * end, attributes from the end, the topics (all together, so no single topic is ever hidden),
 * the AI summary, then reviews from the end, always keeping the first review. `summary` and
 * `config` stay. When anything is dropped, `truncated` is set, and after dropped reviews
 * `nextCursor` points past the last kept review so paging continues.
 * A bundle that fits is returned as is. One review larger than the budget is still kept.
 */
export function fitWidgetBundleToBudget(
  bundle: WidgetBundle,
  maxBytes: number = MAX_WIDGET_PAYLOAD_BYTES,
): WidgetBundle {
  if (jsonBytes(bundle) <= maxBytes) return bundle;
  let { reviews, nextCursor, aiSummary, attributes, qa, topics } = bundle;
  const build = (): WidgetBundle => ({
    reviews,
    summary: bundle.summary,
    nextCursor,
    aiSummary,
    attributes,
    qa,
    ...(topics !== undefined ? { topics } : {}),
    config: bundle.config,
    truncated: true,
  });
  const fits = () => jsonBytes(build()) <= maxBytes;
  while (!fits() && qa.length > 0) qa = qa.slice(0, -1);
  while (!fits() && attributes.length > 0) attributes = attributes.slice(0, -1);
  if (!fits() && topics !== undefined) topics = [];
  if (!fits()) aiSummary = null;
  while (!fits() && reviews.length > 1) {
    reviews = reviews.slice(0, -1);
    const last = reviews[reviews.length - 1]!;
    nextCursor = encodeReviewCursor({
      sort: "most_recent",
      key: null,
      submittedAt: new Date(last.submittedAt),
      id: last.id,
    });
  }
  return build();
}

export interface PublicReads {
  /** Resolves the shop's public key. Null for any key that is not a shop's. */
  tenantForKey(publicKey: string): Promise<string | null>;
  /** The published review, or null for anything else: pending, rejected, unpublished, erased, missing, another tenant's. */
  review(
    tenantId: string,
    reviewId: string,
    mediaUrlFor?: (mediaId: string) => string,
    options?: Pick<PublicReadLanguageOptions, "translateTo"> & {
      /** Called when a translation of this review was queued; the response should cache briefly. */
      readonly onTranslationPending?: () => void;
    },
  ): Promise<PublicReview | null>;
  /**
   * Throws `BadReviewQuery` for a cursor that is not this sort's. With `topic`, only the reviews
   * whose text mentions that stored topic, matched by the same keywords that counted its mentions.
   * A topic the product does not have gives an empty page.
   */
  productPage(tenantId: string, productId: string, options: PageOptions): Promise<PublicPage>;
  /**
   * The tenant's published reviews across products and the store, or one of the two. A search
   * that runs past `FEED_SEARCH_TIMEOUT_MS` throws `BadReviewQuery("q")`.
   */
  feed(tenantId: string, scope: FeedScope, options: PageOptions): Promise<PublicFeed>;
  /** Each listed product's live rating. A product with no published review counts 0. */
  productRatings(
    tenantId: string,
    productIds: readonly string[],
  ): Promise<Record<string, ProductRating>>;
  /**
   * The Shopify widget metafield payload for one product, read in one tenant transaction and cut
   * to `MAX_WIDGET_PAYLOAD_BYTES`. The first page holds `min(widgets.pageSize, 25)` reviews.
   */
  productWidgetBundle(
    tenantId: string,
    productId: string,
    options: { mediaUrlFor?: (mediaId: string) => string },
  ): Promise<WidgetBundle>;
  publishedMediaBlobRef(tenantId: string, mediaId: string): Promise<PublishedMediaBlobRef | null>;
  /** The tenant's widget settings, from the same short-lived cache the page reads use. */
  widgets(tenantId: string): Promise<WidgetsConfig>;
}

const MAX_CACHED_PUBLIC_KEYS = 4096;

function formatMedia(
  media: PublicRowWithExtras["media"][number],
  mediaUrlFor: ((mediaId: string) => string) | undefined,
  videoProcessorConfigured: boolean,
): PublicReview["media"] {
  const privateVideo = videoProcessorConfigured && media.kind === "video";
  if (privateVideo && media.playbackUrl === undefined) return [];
  const url = privateVideo ? (media.mp4Url ?? media.playbackUrl) : mediaUrlFor?.(media.id);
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
            ...(media.mp4Url !== undefined ? { mp4Url: media.mp4Url } : {}),
          }
        : {}),
    },
  ];
}

/** An `http(s)` storefront URL, or null, so a stored value can never become a script link. */
function storefrontUrl(raw: string | null | undefined): string | null {
  const url = raw ? URL.parse(raw) : null;
  return url && (url.protocol === "https:" || url.protocol === "http:") ? url.href : null;
}

export function formatRow(
  row: PublicRowWithExtras,
  mediaUrlFor: ((mediaId: string) => string) | undefined,
  videoProcessorConfigured: boolean,
): PublicReview {
  const incentiveDisclosure = incentiveDisclosureLabel(row.incentive);
  return {
    id: row.id,
    subjectKind: row.subjectKind,
    productId: row.productId,
    ...(row.productTitle !== undefined
      ? { productTitle: row.productTitle, productUrl: storefrontUrl(row.productUrl) }
      : {}),
    rating: row.rating,
    title: row.title,
    body: row.body,
    authorName: row.authorName,
    verifiedBuyer: row.verified,
    insiderLabel: row.affiliation === "none" ? null : INSIDER_LABEL[row.affiliation],
    incentiveDisclosed: incentiveDisclosure !== null,
    // Absent when there is no incentive, so a review without one keeps the fields it always had.
    ...(incentiveDisclosure ? { incentiveDisclosure } : {}),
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

const pageConfig = (widgets: WidgetsConfig): PublicPageConfig => ({
  pageSize: widgets.pageSize,
  showVerifiedBadge: widgets.showVerifiedBadge,
  showPhotos: widgets.showPhotos,
  richSnippetsProductJsonLd: widgets.richSnippetsProductJsonLd,
  theme: publicWidgetTheme(resolveWidgetTheme(widgets.theme)),
  ...(widgets.autoTranslate !== undefined ? { autoTranslate: widgets.autoTranslate } : {}),
  ...(widgets.defaultLocale !== undefined ? { defaultLocale: widgets.defaultLocale } : {}),
});

/** Shows a cached translation in place of the original, with the disclosure and the original. */
export function applyTranslation(review: PublicReview, translation: TranslationRow): PublicReview {
  return {
    ...review,
    title: review.title === null ? null : translation.title,
    body: translation.body,
    isTranslated: true,
    translatedFrom: translation.sourceLang,
    translatedTo: translation.targetLang,
    originalTitle: review.title,
    originalBody: review.body,
  };
}

/**
 * Swaps in cached translations into `targetLang`. Reviews already in that language stay as they
 * are. With `autoTranslate`, missing translations are queued and `pending` counts them.
 */
export async function translatePublicReviews(
  translations: Pick<TranslationService, "cached" | "schedule">,
  tenantId: string,
  items: readonly {
    readonly review: PublicReview;
    readonly revision: number;
    readonly language: string | null;
  }[],
  targetLang: Locale,
  autoTranslate: boolean,
): Promise<{ readonly reviews: PublicReview[]; readonly pending: number }> {
  const candidates = items.filter((item) => item.language !== targetLang);
  const cached = await translations.cached(
    tenantId,
    targetLang,
    candidates.map((item) => ({ reviewId: item.review.id, revision: item.revision })),
  );
  const missing = autoTranslate
    ? candidates.filter(
        (item) =>
          !cached.has(item.review.id) &&
          (item.language ?? detectLanguage(`${item.review.title ?? ""}\n${item.review.body}`)) !==
            targetLang,
      )
    : [];
  const pending =
    missing.length === 0
      ? 0
      : translations.schedule(
          tenantId,
          targetLang,
          missing.map((item) => ({ reviewId: item.review.id, revision: item.revision })),
        );
  return {
    reviews: items.map((item) => {
      const translation = cached.get(item.review.id);
      return translation && translation.sourceLang !== targetLang
        ? applyTranslation(item.review, translation)
        : item.review;
    }),
    pending,
  };
}

export const PUBLIC_KEY_CACHE_TTL_MS = 60_000;
/**
 * A feed search walks the shop's feed newest first and tests each review: about 240 ms for a rare
 * word among 30,000 reviews. Past this budget the search is refused rather than left running.
 */
export const FEED_SEARCH_TIMEOUT_MS = 1_500;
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
    /** Cached lookups and background queueing. Defaults to a cache-only service (no provider). */
    readonly translations?: Pick<TranslationService, "cached" | "schedule">;
  } = {},
): PublicReads {
  const translations = config.translations ?? createTranslationService({ pool });
  const cacheTtlMs = config.cacheTtlMs ?? PUBLIC_KEY_CACHE_TTL_MS;
  const negativeCacheTtlMs = config.negativeCacheTtlMs ?? 0;
  const now = config.now ?? Date.now;
  const videoProcessorConfigured = config.videoProcessorConfigured ?? false;
  const keyToTenant = new Map<
    string,
    { readonly tenantId: string | null; readonly expiresAt: number }
  >();
  const inFlight = new Map<string, Promise<string | null>>();
  /** Per tenant, so the public read path stays one round trip when the settings are warm. */
  const tenantWidgets = new Map<
    string,
    { readonly widgets: WidgetsConfig; readonly expiresAt: number }
  >();
  const widgetsInFlight = new Map<string, Promise<WidgetsConfig>>();

  async function widgetsFor(tenantId: string): Promise<WidgetsConfig> {
    // Not a tenant id: the page read below refuses it as before. Nothing is cached for it.
    if (!isUuid(tenantId)) return DEFAULT_WIDGETS_CONFIG;
    if (cacheTtlMs > 0) {
      const cached = tenantWidgets.get(tenantId);
      if (cached !== undefined) {
        tenantWidgets.delete(tenantId);
        if (now() < cached.expiresAt) {
          tenantWidgets.set(tenantId, cached);
          return cached.widgets;
        }
      }
    }
    const existing = widgetsInFlight.get(tenantId);
    if (existing) return existing;
    const lookup = (async () => {
      const widgets =
        (await withTenantTransaction(pool, tenantId, (db) => activeProfileRevision(db, tenantId)))
          ?.profile.widgets ?? DEFAULT_WIDGETS_CONFIG;
      if (cacheTtlMs > 0) {
        if (tenantWidgets.size >= MAX_CACHED_PUBLIC_KEYS) {
          const oldest = tenantWidgets.keys().next().value;
          if (oldest !== undefined) tenantWidgets.delete(oldest);
        }
        tenantWidgets.set(tenantId, { widgets, expiresAt: now() + cacheTtlMs });
      }
      return widgets;
    })();
    widgetsInFlight.set(tenantId, lookup);
    try {
      return await lookup;
    } finally {
      if (widgetsInFlight.get(tenantId) === lookup) widgetsInFlight.delete(tenantId);
    }
  }

  /** Hides review media when the merchant turned photos off. */
  const shaped = (widgets: WidgetsConfig, page: FeedPage): FeedPage =>
    widgets.showPhotos
      ? page
      : { ...page, reviews: page.reviews.map((review) => ({ ...review, media: [] })) };

  /**
   * Swaps cached translations into `page`, whose reviews are the first rows of `rows` in order.
   * Without `translateTo` the page is returned as it is.
   */
  async function translatedPage(
    tenantId: string,
    widgets: WidgetsConfig,
    page: FeedPage,
    rows: readonly Pick<PublicRow, "revision" | "language">[],
    translateTo: Locale | undefined,
  ): Promise<FeedPage & { readonly translationPending?: true }> {
    if (!translateTo) return page;
    const { reviews, pending } = await translatePublicReviews(
      translations,
      tenantId,
      page.reviews.map((review, i) => ({
        review,
        revision: rows[i]!.revision,
        language: rows[i]!.language,
      })),
      translateTo,
      widgets.autoTranslate === true,
    );
    return { ...page, reviews, ...(pending > 0 ? { translationPending: true as const } : {}) };
  }

  /** The first page, or the page after `after`, of a product's newest reviews. One statement. */
  async function readPage(
    db: Pick<Db, "query">,
    tenantId: string,
    productId: string,
    widgets: WidgetsConfig,
    limit: number,
    after: ReviewCursor | undefined,
    mediaUrlFor: ((mediaId: string) => string) | undefined,
    options: PublicReadLanguageOptions = {},
  ): Promise<PublicPage> {
    const bundle = await productPageBundle(db, tenantId, productId, {
      limit: limit + 1,
      after,
      language: options.language,
    });
    const { summary } = bundle;
    const queried = bundle.rows.map((row) => ({ ...row, sortKey: null }));
    return {
      ...(await translatedPage(
        tenantId,
        widgets,
        shaped(
          widgets,
          formatPage(queried, limit, "most_recent", mediaUrlFor, videoProcessorConfigured),
        ),
        queried,
        options.translateTo,
      )),
      summary,
      filteredCount: summary.count,
      config: pageConfig(widgets),
    };
  }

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

    async review(tenantId, reviewId, mediaUrlFor, options = {}) {
      if (!isUuid(tenantId) || !isUuid(reviewId)) return null;
      const row = await withTenantTransaction(pool, tenantId, (db) =>
        publishedReviewWithExtras(db, tenantId, reviewId),
      );
      if (!row) return null;
      const review = formatRow(row, mediaUrlFor, videoProcessorConfigured);
      if (!options.translateTo) return review;
      const widgets = await widgetsFor(tenantId);
      const { reviews, pending } = await translatePublicReviews(
        translations,
        tenantId,
        [{ review, revision: row.revision, language: row.language }],
        options.translateTo,
        widgets.autoTranslate === true,
      );
      if (pending > 0) options.onTranslationPending?.();
      return reviews[0] ?? review;
    },

    async productPage(tenantId, productId, options) {
      const sort = options.sort ?? "most_recent";
      const filters = options.filters ?? NO_FILTERS;
      const after =
        options.cursor === undefined ? undefined : decodeReviewCursor(options.cursor, sort);
      const widgets = await widgetsFor(tenantId);
      const limit = pageLimit(options.limit ?? widgets.pageSize);
      const language = options.language;
      const slug = options.topic;
      if (slug === undefined && isDefaultQuery({ sort, filters })) {
        return readPage(pool, tenantId, productId, widgets, limit, after, options.mediaUrlFor, {
          ...(language !== undefined ? { language } : {}),
          ...(options.translateTo !== undefined ? { translateTo: options.translateTo } : {}),
        });
      }
      const subject: ReviewSubject = { kind: "product", productId };
      const { rows, summary, filteredCount } = await withTenantTransaction(
        pool,
        tenantId,
        async (db) => {
          const summary = await productSummary(db, tenantId, productId);
          const keywords =
            slug === undefined ? undefined : await topicKeywords(db, tenantId, productId, slug);
          if (keywords === null) return { rows: [], summary, filteredCount: 0 };
          const scope = {
            language,
            topicPattern: keywords === undefined ? undefined : topicPattern(keywords),
          };
          return {
            rows: await queryPublishedReviews(db, tenantId, subject, {
              sort,
              filters,
              limit: limit + 1,
              after,
              scope,
            }),
            summary,
            filteredCount: await countPublishedReviews(db, tenantId, subject, filters, scope),
          };
        },
      );
      return {
        ...(await translatedPage(
          tenantId,
          widgets,
          shaped(
            widgets,
            formatPage(rows, limit, sort, options.mediaUrlFor, videoProcessorConfigured),
          ),
          rows,
          options.translateTo,
        )),
        summary,
        filteredCount,
        config: pageConfig(widgets),
        ...(slug !== undefined ? { topic: slug } : {}),
      };
    },

    async productWidgetBundle(tenantId, productId, options) {
      const bundle = await withTenantTransaction(pool, tenantId, async (db) => {
        const widgets =
          (await activeProfileRevision(db, tenantId))?.profile.widgets ?? DEFAULT_WIDGETS_CONFIG;
        const limit = Math.min(Math.max(widgets.pageSize, 1), MAX_WIDGET_REVIEWS);
        const page = await readPage(
          db,
          tenantId,
          productId,
          widgets,
          limit,
          undefined,
          options.mediaUrlFor,
        );
        // The rule `getProductAiSummary` and `getProductTopics` serve by.
        const freshness = await readInsightFreshness(db, tenantId, productId, new Date(now()));
        const stored = await findSummary(db, tenantId, productId);
        const summaryShows = stored === undefined ? "hidden" : freshness([stored]);
        const storedTopics = await findTopics(db, tenantId, productId);
        const topicsShow = storedTopics.length === 0 ? "hidden" : freshness(storedTopics);
        const topics: ServedTopic[] =
          topicsShow === "hidden"
            ? []
            : storedTopics.map((t) =>
                topicsShow === "stale" ? { ...publicTopic(t), stale: true } : publicTopic(t),
              );
        const attributes = await attributeSummary(db, tenantId, productId);
        const questions = await publishedQa(db, tenantId, productId, MAX_WIDGET_QUESTIONS, 0);
        return {
          reviews: page.reviews,
          summary: page.summary,
          nextCursor: page.nextCursor,
          aiSummary:
            summaryShows !== "hidden" && stored !== undefined
              ? {
                  summaryText: stored.summaryText,
                  sourceReviewCount: stored.sourceReviewCount,
                  minRatingSeen: stored.minRatingSeen,
                  maxRatingSeen: stored.maxRatingSeen,
                  positiveThemes: stored.positiveThemes,
                  criticalThemes: stored.criticalThemes,
                  generatedAt: stored.generatedAt.toISOString(),
                  ...(summaryShows === "stale" ? { stale: true as const } : {}),
                }
              : null,
          attributes: attributes.slice(0, MAX_WIDGET_ATTRIBUTES),
          qa: questions.map((q) => ({
            id: q.id,
            state: q.state,
            body: q.body,
            authorDisplayName: q.authorDisplayName,
            answers: q.answers.slice(0, MAX_WIDGET_ANSWERS).map((a) => ({
              authorKind: a.authorKind,
              authorDisplayName: a.authorDisplayName,
              body: a.body,
            })),
          })),
          topics,
          config: page.config,
        } satisfies WidgetBundle;
      });
      return fitWidgetBundleToBudget(bundle);
    },

    async feed(tenantId, scope, options) {
      const limit = pageLimit(options.limit);
      const sort = options.sort ?? "most_recent";
      const after =
        options.cursor === undefined ? undefined : decodeReviewCursor(options.cursor, sort);
      const widgets = await widgetsFor(tenantId);
      const subject: ReviewSubject = { kind: "feed", scope };
      const filters = options.filters ?? NO_FILTERS;
      let read;
      try {
        read = await withTenantTransaction(pool, tenantId, async (db) => {
          const summary = await publishedSummary(db, tenantId, subject);
          if (filters.searchTerms) {
            await db.query(`set local statement_timeout = ${FEED_SEARCH_TIMEOUT_MS}`);
          }
          const rows = await queryPublishedReviews(db, tenantId, subject, {
            sort,
            filters,
            limit: limit + 1,
            after,
            scope: { language: options.language },
          });
          return { rows, summary };
        });
      } catch (error) {
        // 57014: query_canceled, here the search's statement timeout.
        if (filters.searchTerms && (error as { code?: unknown }).code === "57014") {
          throw new BadReviewQuery("q");
        }
        throw error;
      }
      const { rows, summary } = read;
      return {
        ...(await translatedPage(
          tenantId,
          widgets,
          shaped(
            widgets,
            formatPage(rows, limit, sort, options.mediaUrlFor, videoProcessorConfigured),
          ),
          rows,
          options.translateTo,
        )),
        summary,
        config: pageConfig(widgets),
      };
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

    widgets: widgetsFor,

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
