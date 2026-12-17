// Shop App two-way sync (Wave 9b).
//
// Outbound: a product's published reviews, every rating 1–5 and every FTC disclosure, written to
// the Shop Channel sync metafield (`$app:archway_reviews` / `shop_app_sync`). Fails closed on a
// missing session, GraphQL `errors` or `userErrors`, so a caller never records a false receipt.
//
// Inbound: Shop App buyer reviews are validated, cleaned of control characters and handed to the
// importer as `shop_app` rows, which brings its idempotency (by Shop App review id), its
// erasure-tombstone refusal, its moderation queue, and its rule that a vendor's "verified" flag
// is a claim only.
import { createHash, randomUUID } from "node:crypto";
import type pg from "pg";
import { MAX_BODY_CHARS, MAX_TITLE_CHARS } from "../domain/content.ts";
import type { Clock } from "../domain/deadline.ts";
import { ReviewError } from "../domain/errors.ts";
import type { ImportSource, NormalizedImportRow } from "../domain/import-key.ts";
import { withTenantTransaction } from "../store/db.ts";
import {
  DEFAULT_ADMIN_API_VERSION,
  HostAdapterError,
  METAFIELDS_SET_MUTATION,
  WIDGET_NAMESPACE,
  postAdminGraphql,
  toProductGid,
  type ResolveShopSession,
} from "./host-rating-adapters.ts";
import type { ImportService } from "./importers.ts";

export const SHOP_APP_SYNC_NAMESPACE = WIDGET_NAMESPACE;
export const SHOP_APP_SYNC_KEY = "shop_app_sync";
/** Newest reviews written to the metafield; the summary always counts every review. */
export const SHOP_APP_SYNC_MAX_REVIEWS = 100;
export const SHOP_APP_INGEST_MAX_REVIEWS = 1000;

/**
 * Migration 0018 adds `shop_app` to the `review_source` enum. `IMPORT_SOURCES` in
 * `domain/import-key.ts` does not list it yet (that file is outside this change), so the one
 * widening happens here, by name.
 */
export const SHOP_APP_SOURCE = "shop_app" as ImportSource;

const SHOP_APP_REVIEW_ID = /^[A-Za-z0-9_:./-]{1,128}$/;
const SHOPIFY_PRODUCT_ID = /^(?:gid:\/\/shopify\/Product\/)?([0-9]{1,20})$/;
const ORDER_ID = /^(?:gid:\/\/shopify\/Order\/)?([0-9]{1,20})$/;
const MAX_AUTHOR_CHARS = 100;

export interface ShopAppSyncServiceDeps {
  readonly pool: pg.Pool;
  readonly clock: Clock;
  readonly resolveShopSession: ResolveShopSession;
  readonly importer: Pick<ImportService, "importNormalizedRows">;
  readonly apiVersion?: string;
  readonly fetchImpl?: typeof fetch;
}

export interface ShopAppIngestSummary {
  readonly imported: number;
  readonly skippedTombstoned: number;
  readonly skippedDuplicate: number;
  readonly invalid: number;
}

interface PublishedReviewRow {
  reviewId: string;
  rating: number;
  title: string | null;
  body: string;
  authorName: string | null;
  verified: boolean;
  incentive: { disclosed?: boolean } | null;
  affiliation: "none" | "employee" | "affiliated";
  submittedAt: Date;
}

function insiderLabel(affiliation: PublishedReviewRow["affiliation"]): string | null {
  if (affiliation === "employee") return "Reviewer is an employee of the brand";
  if (affiliation === "affiliated") return "Reviewer has a material connection to the brand";
  return null;
}

/** Drops C0/C1 controls (keeping tab, newline, carriage return), DEL and lone surrogates. */
export function stripUnsafeControlChars(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c === 0x09 || c === 0x0a || c === 0x0d) {
      out += value[i];
      continue;
    }
    if (c < 0x20 || (c >= 0x7f && c <= 0x9f)) continue;
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += value[i]! + value[i + 1]!;
        i++;
      }
      continue;
    }
    if (c >= 0xdc00 && c <= 0xdfff) continue;
    if (c === 0x2028 || c === 0x2029 || c === 0xfeff) continue;
    out += value[i];
  }
  return out;
}

function optionalText(value: unknown, max: number): string | null | false {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") return false;
  const clean = stripUnsafeControlChars(value).trim();
  if (clean.length > max) return false;
  return clean === "" ? null : clean;
}

/** One Shop App review as Shop sends it, parsed into an importer row, or `null` if invalid. */
export function normalizeShopAppReview(raw: unknown, now: Date): NormalizedImportRow | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== "string" || !SHOP_APP_REVIEW_ID.test(r.id)) return null;
  if (typeof r.productId !== "string") return null;
  const product = SHOPIFY_PRODUCT_ID.exec(r.productId);
  if (!product) return null;
  if (typeof r.rating !== "number" || !Number.isInteger(r.rating)) return null;
  if (r.rating < 1 || r.rating > 5) return null;
  if (typeof r.body !== "string") return null;
  const body = stripUnsafeControlChars(r.body).trim();
  if (body === "" || body.length > MAX_BODY_CHARS) return null;
  const title = optionalText(r.title, MAX_TITLE_CHARS);
  if (title === false) return null;
  const authorName = optionalText(r.authorName, MAX_AUTHOR_CHARS);
  if (authorName === false) return null;
  if (typeof r.createdAt !== "string") return null;
  const submittedMs = Date.parse(r.createdAt);
  if (!Number.isFinite(submittedMs) || submittedMs > now.getTime()) return null;
  if (typeof r.verifiedPurchase !== "boolean") return null;
  // A verified purchase must name the order it maps to.
  if (r.verifiedPurchase) {
    if (typeof r.orderId !== "string" || !ORDER_ID.test(r.orderId)) return null;
  } else if (r.orderId !== undefined && r.orderId !== null) {
    if (typeof r.orderId !== "string" || !ORDER_ID.test(r.orderId)) return null;
  }
  return {
    source: SHOP_APP_SOURCE,
    sourceId: r.id,
    subjectKind: "product",
    productId: product[1]!,
    productHandle: null,
    sku: null,
    title,
    body,
    rating: r.rating,
    submittedAt: new Date(submittedMs),
    authorName,
    authorEmail: null,
    // Shop App reviews go through this tenant's own moderation before anything is published.
    sourceStatus: "pending",
    replyBody: null,
    replyDate: null,
    replyIsPublic: false,
    imageUrls: [],
    vendorVerifiedClaim: r.verifiedPurchase,
  };
}

export type ShopAppSyncService = ReturnType<typeof createShopAppSyncService>;

export function createShopAppSyncService(deps: ShopAppSyncServiceDeps) {
  const { pool, clock, importer } = deps;
  const apiVersion = deps.apiVersion ?? DEFAULT_ADMIN_API_VERSION;
  const fetchImpl = deps.fetchImpl ?? fetch;

  /** In-process tail per (tenant, product); the DB advisory lock covers other processes. */
  const productQueues = new Map<string, Promise<unknown>>();

  function serialized<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = productQueues.get(key) ?? Promise.resolve();
    const run = previous.then(fn, fn);
    const tail = run.catch(() => {});
    productQueues.set(key, tail);
    void tail.then(() => {
      if (productQueues.get(key) === tail) productQueues.delete(key);
    });
    return run;
  }

  return {
    /** Writes the product's Shop App sync metafield. Rejects rather than report a false write. */
    syncProductReviewsToShopApp(
      tenantId: string,
      productId: string,
    ): Promise<{ readonly productId: string; readonly reviewCount: number }> {
      if (typeof productId !== "string" || !SHOPIFY_PRODUCT_ID.test(productId)) {
        return Promise.reject(new ReviewError("invalid_command", { reason: "invalid_product_id" }));
      }
      const canonicalId = SHOPIFY_PRODUCT_ID.exec(productId)![1]!;
      return serialized(`${tenantId}\0${canonicalId}`, async () => {
        // Resolved before the transaction: the resolver takes its own pool connection, and
        // waiting for it while holding one can starve the pool.
        const session = await deps.resolveShopSession(tenantId);
        if (!session) throw new HostAdapterError("no_session", "No host session for tenant");
        // The transaction (and its advisory lock) spans the read and the host write, so a sync
        // that read before an erasure cannot land its stale snapshot after a newer sync's write.
        return withTenantTransaction(pool, tenantId, async (db) => {
          await db.query(
            `select pg_advisory_xact_lock(hashtextextended($1::text || ':shop_app_sync:' || $2, 0))`,
            [tenantId, canonicalId],
          );
          // The summary covers every published review; only the newest bodies are loaded.
          const summary = await db.query<{
            reviewCount: number;
            ratingSum: string | null;
            r1: number;
            r2: number;
            r3: number;
            r4: number;
            r5: number;
          }>(
            `select count(*)::int as "reviewCount", sum(v.rating)::bigint as "ratingSum",
               count(*) filter (where v.rating = 1)::int as r1,
               count(*) filter (where v.rating = 2)::int as r2,
               count(*) filter (where v.rating = 3)::int as r3,
               count(*) filter (where v.rating = 4)::int as r4,
               count(*) filter (where v.rating = 5)::int as r5
             from review r
             join review_revision v on v.review_id = r.id and v.n = r.published_revision
             where r.tenant_id = $1 and r.subject_kind = 'product' and r.product_id = $2
               and r.state = 'published'`,
            [tenantId, canonicalId],
          );
          const newest = await db.query<PublishedReviewRow>(
            `select r.id as "reviewId", v.rating, v.title, v.body,
               r.author_display_name as "authorName",
               (r.app_verification_status = 'verified_buyer') as verified,
               r.incentive, r.affiliation::text as affiliation, r.submitted_at as "submittedAt"
             from review r
             join review_revision v on v.review_id = r.id and v.n = r.published_revision
             where r.tenant_id = $1 and r.subject_kind = 'product' and r.product_id = $2
               and r.state = 'published'
             order by r.submitted_at desc, r.id desc
             limit $3`,
            [tenantId, canonicalId, SHOP_APP_SYNC_MAX_REVIEWS],
          );
          const { reviewCount, ratingSum, r1, r2, r3, r4, r5 } = summary.rows[0]!;

          // No rating filter: the histogram and the entries carry 1–3★ beside 4–5★.
          const value = JSON.stringify({
            version: 1,
            productId: canonicalId,
            generatedAt: clock.now().toISOString(),
            summary: {
              reviewCount,
              averageRating:
                reviewCount === 0
                  ? null
                  : Math.round((Number(ratingSum) / reviewCount) * 100) / 100,
              ratingHistogram: { "1": r1, "2": r2, "3": r3, "4": r4, "5": r5 },
            },
            reviews: newest.rows.map((r) => ({
              id: r.reviewId,
              rating: r.rating,
              title: r.title,
              body: r.body,
              author: r.authorName?.trim() || "Anonymous",
              verifiedPurchase: r.verified,
              submittedAt: r.submittedAt.toISOString(),
              disclosures: {
                incentivized: r.incentive?.disclosed === true,
                incentiveDisclosed: r.incentive?.disclosed === true,
                insiderLabel: insiderLabel(r.affiliation),
              },
            })),
          });

          const data = await postAdminGraphql<{
            readonly metafieldsSet?: {
              readonly userErrors?: readonly { readonly message: string }[];
            } | null;
          }>(fetchImpl, session, apiVersion, METAFIELDS_SET_MUTATION, {
            metafields: [
              {
                ownerId: toProductGid(canonicalId, session.productGidPrefix),
                namespace: SHOP_APP_SYNC_NAMESPACE,
                key: SHOP_APP_SYNC_KEY,
                type: "json",
                value,
              },
            ],
          });
          if (!data.metafieldsSet) {
            throw new HostAdapterError("invalid_response", "metafieldsSet returned no payload");
          }
          const userErrors = data.metafieldsSet.userErrors ?? [];
          if (userErrors.length > 0) {
            throw new HostAdapterError(
              "user_errors",
              "metafieldsSet returned userErrors",
              userErrors,
            );
          }
          return { productId: canonicalId, reviewCount };
        });
      });
    },

    /** Imports Shop App buyer reviews. Re-sending a review is a duplicate, never a second row. */
    async ingestShopAppReviews(
      tenantId: string,
      rawReviews: unknown,
    ): Promise<ShopAppIngestSummary> {
      if (!Array.isArray(rawReviews) || rawReviews.length > SHOP_APP_INGEST_MAX_REVIEWS) {
        throw new ReviewError("invalid_command", { reason: "invalid_shop_app_reviews" });
      }
      const now = clock.now();
      const rows: NormalizedImportRow[] = [];
      const seen = new Set<string>();
      let invalid = 0;
      let skippedDuplicate = 0;
      for (const raw of rawReviews) {
        const row = normalizeShopAppReview(raw, now);
        if (!row) {
          invalid += 1;
          continue;
        }
        if (seen.has(row.sourceId!)) {
          skippedDuplicate += 1;
          continue;
        }
        seen.add(row.sourceId!);
        rows.push(row);
      }
      if (rows.length === 0) {
        return { imported: 0, skippedTombstoned: 0, skippedDuplicate, invalid };
      }
      // Each delivery is its own batch, even two identical ones in the same millisecond; row-level
      // matching by Shop App id is what makes a replay idempotent.
      const fileHash = createHash("sha256")
        .update(`shop_app:${now.toISOString()}:${randomUUID()}:${JSON.stringify(rows)}`, "utf8")
        .digest("hex");
      const report = await importer.importNormalizedRows(tenantId, {
        source: SHOP_APP_SOURCE,
        fileHash,
        rows,
        // A replayed Shop App review carries no moderation decision, so it must not reopen one.
        existingRefMode: "noop",
      });
      return {
        imported: report.counts.created,
        skippedTombstoned: report.counts.tombstoneSkipped,
        skippedDuplicate: skippedDuplicate + report.counts.merged,
        invalid: invalid + report.counts.unmapped + report.counts.conflicts,
      };
    },
  };
}
