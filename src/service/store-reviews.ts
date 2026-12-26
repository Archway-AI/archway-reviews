import type pg from "pg";
import { decodeReviewCursor, NO_FILTERS, pageLimit } from "../domain/review-query.ts";
import { withTenantTransaction } from "../store/db.ts";
import { queryPublishedReviews, storeSummary, type StoreRatingSummary } from "../store/public.ts";
import {
  formatPage,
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
      const limit = pageLimit(options.limit);
      const after =
        options.cursor === undefined
          ? undefined
          : decodeReviewCursor(options.cursor, "most_recent");
      const { rows, summary } = await withTenantTransaction(pool, tenantId, async (db) => ({
        rows: await queryPublishedReviews(
          db,
          tenantId,
          { kind: "feed", scope: "store" },
          {
            sort: "most_recent",
            filters: NO_FILTERS,
            limit: limit + 1,
            after,
            scope: { language: options.language },
          },
        ),
        summary: await storeSummary(db, tenantId),
      }));
      const page = formatPage(
        rows,
        limit,
        "most_recent",
        options.mediaUrlFor,
        videoProcessorConfigured,
      );
      const translated = options.translateTo
        ? await translatePublicReviews(
            translations,
            tenantId,
            page.reviews.map((review, i) => ({
              review,
              revision: rows[i]!.revision,
              language: rows[i]!.language,
            })),
            options.translateTo,
            (await config.autoTranslate?.(tenantId)) === true,
          )
        : { reviews: page.reviews, pending: 0 };
      return {
        ...page,
        reviews: translated.reviews,
        summary,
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
