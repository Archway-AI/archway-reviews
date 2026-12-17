import type pg from "pg";
import { withTenantTransaction } from "../store/db.ts";
import { findTenantByPublicKey } from "../store/tenants.ts";
import {
  productSummary,
  publishedForProduct,
  publishedMedia,
  publishedMediaItem,
  publishedReview,
  shownReplies,
  type PublishedMediaBlobRef,
  type PublicRow,
  type RatingSummary,
} from "../store/public.ts";
import { isUuid } from "./review-core.ts";

/** What a shopper may see. Built field by field from an allowlist (§3.3, §5.5, §5.6). */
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
  }[];
}

export interface PublicPage {
  readonly reviews: readonly PublicReview[];
  readonly summary: RatingSummary;
  readonly nextCursor: string | null;
}

const INSIDER_LABEL = {
  employee: "Employee of this brand",
  affiliated: "Affiliated with this brand",
} as const;

export const MAX_PAGE = 50;
export const DEFAULT_PAGE = 10;

export class BadCursor extends Error {}

function encodeCursor(row: PublicRow): string {
  return Buffer.from(JSON.stringify({ t: row.submittedAt.toISOString(), id: row.id })).toString(
    "base64url",
  );
}

function decodeCursor(cursor: string): { submittedAt: Date; id: string } {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as {
      t?: unknown;
      id?: unknown;
    };
    if (typeof parsed.t === "string" && typeof parsed.id === "string" && isUuid(parsed.id)) {
      const submittedAt = new Date(parsed.t);
      if (!Number.isNaN(submittedAt.getTime())) return { submittedAt, id: parsed.id };
    }
  } catch {
    // fall through
  }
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
  ): Promise<PublicReview | null>;
  productPage(
    tenantId: string,
    productId: string,
    options: { limit?: number; cursor?: string; mediaUrlFor?: (mediaId: string) => string },
  ): Promise<PublicPage>;
  publishedMediaBlobRef(tenantId: string, mediaId: string): Promise<PublishedMediaBlobRef | null>;
}

export function createPublicReads(pool: pg.Pool): PublicReads {
  async function present(
    rows: readonly PublicRow[],
    mediaUrlFor?: (mediaId: string) => string,
  ): Promise<PublicReview[]> {
    const ids = rows.map((row) => row.id);
    const [replies, media] = await Promise.all([
      shownReplies(pool, ids),
      publishedMedia(pool, ids),
    ]);
    return rows.map((row) => ({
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
      replies: (replies.get(row.id) ?? []).map((r) => ({
        body: r.body,
        postedAt: r.postedAt.toISOString(),
      })),
      media: (media.get(row.id) ?? []).map((item) => ({
        ...item,
        ...(mediaUrlFor ? { url: mediaUrlFor(item.id) } : {}),
      })),
    }));
  }

  return {
    async tenantForKey(publicKey) {
      return (await findTenantByPublicKey(pool, publicKey))?.id ?? null;
    },

    async review(tenantId, reviewId, mediaUrlFor) {
      if (!isUuid(tenantId) || !isUuid(reviewId)) return null;
      const row = await publishedReview(pool, tenantId, reviewId);
      return row ? ((await present([row], mediaUrlFor))[0] ?? null) : null;
    },

    async productPage(tenantId, productId, options) {
      const limit = Math.min(Math.max(options.limit ?? DEFAULT_PAGE, 1), MAX_PAGE);
      const after = options.cursor === undefined ? undefined : decodeCursor(options.cursor);
      const rows = await publishedForProduct(pool, tenantId, productId, {
        limit: limit + 1,
        after,
      });
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      return {
        reviews: await present(page, options.mediaUrlFor),
        summary: await productSummary(pool, tenantId, productId),
        nextCursor: rows.length > limit && last ? encodeCursor(last) : null,
      };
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
