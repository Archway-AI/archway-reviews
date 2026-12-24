import type pg from "pg";
import { decodeReviewCursor, NO_FILTERS, pageLimit } from "../domain/review-query.ts";
import { withTenantTransaction } from "../store/db.ts";
import { queryPublishedReviews, storeSummary, type StoreRatingSummary } from "../store/public.ts";
import { formatPage, type PublicReview } from "./public-reads.ts";
import type { ReviewCore } from "./review-core.ts";

export interface StoreReviewsPage {
  readonly reviews: readonly PublicReview[];
  readonly summary: StoreRatingSummary;
  readonly nextCursor: string | null;
}

export interface StoreReviewSubmission {
  readonly rating: number;
  readonly body: string;
  readonly title?: string | null;
  readonly authorDisplayName?: string;
  readonly email?: string;
}

export interface StoreReviewsService {
  page(
    tenantId: string,
    options: { limit?: number; cursor?: string; mediaUrlFor?: (mediaId: string) => string },
  ): Promise<StoreReviewsPage>;
  submit(tenantId: string, input: StoreReviewSubmission): Promise<{ readonly reviewId: string }>;
}

export function createStoreReviews(
  pool: pg.Pool,
  core: Pick<ReviewCore, "submitReview">,
  config: { readonly videoProcessorConfigured?: boolean } = {},
): StoreReviewsService {
  const videoProcessorConfigured = config.videoProcessorConfigured ?? false;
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
          { sort: "most_recent", filters: NO_FILTERS, limit: limit + 1, after },
        ),
        summary: await storeSummary(db, tenantId),
      }));
      return {
        ...formatPage(rows, limit, "most_recent", options.mediaUrlFor, videoProcessorConfigured),
        summary,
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
        source: "onsite",
        collectionMethod: "unsolicited",
        verification: { status: "unverified", method: "none" },
      });
    },
  };
}
