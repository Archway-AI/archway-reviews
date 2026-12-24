import type pg from "pg";
import { withTenantTransaction } from "../store/db.ts";
import { publishedStoreReviews, storeSummary, type StoreRatingSummary } from "../store/public.ts";
import {
  DEFAULT_PAGE,
  MAX_PAGE,
  decodeCursor,
  encodeCursor,
  formatRow,
  type PublicReview,
} from "./public-reads.ts";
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
      const limit = Math.min(Math.max(options.limit ?? DEFAULT_PAGE, 1), MAX_PAGE);
      const after = options.cursor === undefined ? undefined : decodeCursor(options.cursor);
      const { rows, summary } = await withTenantTransaction(pool, tenantId, async (db) => ({
        rows: await publishedStoreReviews(db, tenantId, { limit: limit + 1, after }),
        summary: await storeSummary(db, tenantId),
      }));
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      return {
        reviews: page.map((row) => formatRow(row, options.mediaUrlFor, videoProcessorConfigured)),
        summary,
        nextCursor: rows.length > limit && last ? encodeCursor(last) : null,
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
