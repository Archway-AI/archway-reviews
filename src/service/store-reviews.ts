import type pg from "pg";
import { withTenantTransaction } from "../store/db.ts";
import { publishedStoreReviews, storeSummary, type StoreRatingSummary } from "../store/public.ts";
import {
  DEFAULT_PAGE,
  MAX_PAGE,
  decodeCursor,
  encodeCursor,
  formatRow,
  translatePublicReviews,
  type PublicReadLanguageOptions,
  type PublicReview,
} from "./public-reads.ts";
import type { ReviewCore } from "./review-core.ts";
import { createTranslationService, type TranslationService } from "./translation.ts";

export interface StoreReviewsPage {
  readonly reviews: readonly PublicReview[];
  readonly summary: StoreRatingSummary;
  readonly nextCursor: string | null;
  /** Set when some reviews on this page are being translated in the background. */
  readonly translationPending?: true;
}

export interface StoreReviewSubmission {
  readonly rating: number;
  readonly body: string;
  readonly title?: string | null;
  readonly authorDisplayName?: string;
  readonly email?: string;
  /** BCP-47 tag the client sent, already normalized; absent lets the core detect it. */
  readonly language?: string;
}

export interface StoreReviewsService {
  page(
    tenantId: string,
    options: {
      limit?: number;
      cursor?: string;
      mediaUrlFor?: (mediaId: string) => string;
    } & PublicReadLanguageOptions,
  ): Promise<StoreReviewsPage>;
  submit(tenantId: string, input: StoreReviewSubmission): Promise<{ readonly reviewId: string }>;
}

export function createStoreReviews(
  pool: pg.Pool,
  core: Pick<ReviewCore, "submitReview">,
  config: {
    readonly videoProcessorConfigured?: boolean;
    readonly translations?: Pick<TranslationService, "cached" | "schedule">;
    /** The tenant's `widgets.autoTranslate`. Absent means off: only cached translations show. */
    readonly autoTranslate?: (tenantId: string) => Promise<boolean>;
  } = {},
): StoreReviewsService {
  const videoProcessorConfigured = config.videoProcessorConfigured ?? false;
  const translations = config.translations ?? createTranslationService({ pool });
  return {
    async page(tenantId, options) {
      const limit = Math.min(Math.max(options.limit ?? DEFAULT_PAGE, 1), MAX_PAGE);
      const after = options.cursor === undefined ? undefined : decodeCursor(options.cursor);
      const { rows, summary } = await withTenantTransaction(pool, tenantId, async (db) => ({
        rows: await publishedStoreReviews(db, tenantId, {
          limit: limit + 1,
          after,
          language: options.language,
        }),
        summary: await storeSummary(db, tenantId),
      }));
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      const formatted = page.map((row) =>
        formatRow(row, options.mediaUrlFor, videoProcessorConfigured),
      );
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
            (await config.autoTranslate?.(tenantId)) === true,
          )
        : { reviews: formatted, pending: 0 };
      return {
        reviews: translated.reviews,
        summary,
        nextCursor: rows.length > limit && last ? encodeCursor(last) : null,
        ...(translated.pending > 0 ? { translationPending: true as const } : {}),
      };
    },

    submit(tenantId, input) {
      return core.submitReview(tenantId, {
        subject: { kind: "store" },
        content: {
          ...(input.title !== undefined ? { title: input.title } : {}),
          body: input.body,
          rating: input.rating,
        },
        author: {
          ...(input.authorDisplayName ? { displayName: input.authorDisplayName } : {}),
          ...(input.email ? { email: input.email } : {}),
        },
        ...(input.language !== undefined ? { language: input.language } : {}),
        source: "onsite",
        collectionMethod: "unsolicited",
        verification: { status: "unverified", method: "none" },
      });
    },
  };
}
