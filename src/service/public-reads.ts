import type pg from "pg";
import { DEFAULT_WIDGETS_CONFIG, type WidgetsConfig } from "../domain/reviews-profile.ts";
import { withTenantTransaction, type Db } from "../store/db.ts";
import { activeProfileRevision } from "../store/profiles.ts";
import {
  attributeSummary,
  findSummary,
  publishedInputHash,
  publishedQa,
} from "../store/qa-and-ai.ts";
import { findActiveTenantByPublicKey } from "../store/tenants.ts";
import {
  productPageBundle,
  publishedMediaItem,
  publishedReviewWithExtras,
  type PublishedMediaBlobRef,
  type PublicRow,
  type PublicRowWithExtras,
  type RatingSummary,
} from "../store/public.ts";
import { isUuid } from "./review-core.ts";
import type { Locale } from "../domain/locales.ts";
import type { TranslationRow } from "../store/translations.ts";
import { detectLanguage } from "../domain/locales.ts";
import { createTranslationService, type TranslationService } from "./translation.ts";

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
  readonly autoTranslate?: boolean;
  readonly defaultLocale?: Locale;
}

export interface PublicPage {
  readonly reviews: readonly PublicReview[];
  readonly summary: RatingSummary;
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
    authorKind: "merchant" | "verified_buyer";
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
  readonly config: PublicPageConfig;
  readonly truncated?: true;
}

export const MAX_WIDGET_PAYLOAD_BYTES = 60 * 1024;
const MAX_WIDGET_REVIEWS = 25;
const MAX_WIDGET_ATTRIBUTES = 10;
const MAX_WIDGET_QUESTIONS = 10;
const MAX_WIDGET_ANSWERS = 3;

const INSIDER_LABEL = {
  employee: "Employee of this brand",
  affiliated: "Affiliated with this brand",
} as const;

export const MAX_PAGE = 50;
export const DEFAULT_PAGE = 10;

export class BadCursor extends Error {}

function encodeCursorParts(submittedAtIso: string, id: string): string {
  return Buffer.from(JSON.stringify({ t: submittedAtIso, id })).toString("base64url");
}

export function encodeCursor(row: PublicRow): string {
  return encodeCursorParts(row.submittedAt.toISOString(), row.id);
}

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

/**
 * Drops items until the JSON of `bundle` fits `maxBytes`, in a fixed order: Q&A questions from the
 * end, attributes from the end, the AI summary, then reviews from the end, always keeping the
 * first review. `summary` and `config` stay. When anything is dropped, `truncated` is set, and
 * after dropped reviews `nextCursor` points past the last kept review so paging continues.
 * A bundle that fits is returned as is. One review larger than the budget is still kept.
 */
export function fitWidgetBundleToBudget(
  bundle: WidgetBundle,
  maxBytes: number = MAX_WIDGET_PAYLOAD_BYTES,
): WidgetBundle {
  if (jsonBytes(bundle) <= maxBytes) return bundle;
  let { reviews, nextCursor, aiSummary, attributes, qa } = bundle;
  const build = (): WidgetBundle => ({
    reviews,
    summary: bundle.summary,
    nextCursor,
    aiSummary,
    attributes,
    qa,
    config: bundle.config,
    truncated: true,
  });
  const fits = () => jsonBytes(build()) <= maxBytes;
  while (!fits() && qa.length > 0) qa = qa.slice(0, -1);
  while (!fits() && attributes.length > 0) attributes = attributes.slice(0, -1);
  if (!fits()) aiSummary = null;
  while (!fits() && reviews.length > 1) {
    reviews = reviews.slice(0, -1);
    const last = reviews[reviews.length - 1]!;
    nextCursor = encodeCursorParts(last.submittedAt, last.id);
  }
  return build();
}

export function decodeCursor(cursor: string): { submittedAt: Date; id: string } {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as {
      t?: unknown;
      id?: unknown;
    };
    if (typeof parsed.t === "string" && typeof parsed.id === "string" && isUuid(parsed.id)) {
      const submittedAt = new Date(parsed.t);
      if (!Number.isNaN(submittedAt.getTime())) return { submittedAt, id: parsed.id };
    }
  } catch {}
  throw new BadCursor();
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
  productPage(
    tenantId: string,
    productId: string,
    options: {
      limit?: number;
      cursor?: string;
      mediaUrlFor?: (mediaId: string) => string;
    } & PublicReadLanguageOptions,
  ): Promise<PublicPage>;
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
  };
}

const pageConfig = (widgets: WidgetsConfig): PublicPageConfig => ({
  pageSize: widgets.pageSize,
  showVerifiedBadge: widgets.showVerifiedBadge,
  showPhotos: widgets.showPhotos,
  richSnippetsProductJsonLd: widgets.richSnippetsProductJsonLd,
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

  /** One page of published reviews shaped by the merchant's widget settings. */
  async function readPage(
    db: Pick<Db, "query">,
    tenantId: string,
    productId: string,
    widgets: WidgetsConfig,
    limit: number,
    after: { submittedAt: Date; id: string } | undefined,
    mediaUrlFor: ((mediaId: string) => string) | undefined,
    options: PublicReadLanguageOptions = {},
  ): Promise<PublicPage> {
    const { rows, summary } = await productPageBundle(db, tenantId, productId, {
      limit: limit + 1,
      after,
      language: options.language,
    });
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    const formatted = page.map((row) => ({
      ...formatRow(row, mediaUrlFor, videoProcessorConfigured),
      ...(widgets.showPhotos ? {} : { media: [] }),
    }));
    const translated = options.translateTo
      ? await translatePublicReviews(
          translations,
          tenantId,
          page.map((row, i) => ({
            review: formatted[i] as PublicReview,
            revision: row.revision,
            language: row.language,
          })),
          options.translateTo,
          widgets.autoTranslate === true,
        )
      : { reviews: formatted, pending: 0 };
    return {
      reviews: translated.reviews,
      summary,
      nextCursor: rows.length > limit && last ? encodeCursor(last) : null,
      config: pageConfig(widgets),
      ...(translated.pending > 0 ? { translationPending: true as const } : {}),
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
      const after = options.cursor === undefined ? undefined : decodeCursor(options.cursor);
      const widgets = await widgetsFor(tenantId);
      const limit = Math.min(Math.max(options.limit ?? widgets.pageSize, 1), MAX_PAGE);
      return readPage(pool, tenantId, productId, widgets, limit, after, options.mediaUrlFor, {
        ...(options.language !== undefined ? { language: options.language } : {}),
        ...(options.translateTo !== undefined ? { translateTo: options.translateTo } : {}),
      });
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
        const stored = await findSummary(db, tenantId, productId);
        // Same freshness rule as `getProductAiSummary`: only a summary of the reviews now published.
        const fresh =
          stored !== undefined &&
          stored.inputHash === (await publishedInputHash(db, tenantId, productId));
        const attributes = await attributeSummary(db, tenantId, productId);
        const questions = await publishedQa(db, tenantId, productId, MAX_WIDGET_QUESTIONS, 0);
        return {
          reviews: page.reviews,
          summary: page.summary,
          nextCursor: page.nextCursor,
          aiSummary:
            fresh && stored !== undefined
              ? {
                  summaryText: stored.summaryText,
                  sourceReviewCount: stored.sourceReviewCount,
                  minRatingSeen: stored.minRatingSeen,
                  maxRatingSeen: stored.maxRatingSeen,
                  positiveThemes: stored.positiveThemes,
                  criticalThemes: stored.criticalThemes,
                  generatedAt: stored.generatedAt.toISOString(),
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
          config: page.config,
        } satisfies WidgetBundle;
      });
      return fitWidgetBundleToBudget(bundle);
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
