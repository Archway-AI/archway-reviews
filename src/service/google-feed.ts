import { createHash, randomBytes } from "node:crypto";
import type pg from "pg";
import { allowsSyndicationChannel, type GetEntitlements } from "../domain/billing.ts";
import type { Clock } from "../domain/deadline.ts";
import { feedTransition } from "../domain/feed.ts";
import {
  renderGoogleProductReviewsFeedV24,
  type GoogleFeedReviewItem,
} from "../domain/google-feed.ts";
import { incentiveDisclosureLabel, isIncentivizedReview } from "../domain/incentive-disclosure.ts";
import { insiderLabel } from "../domain/syndication-feed.ts";
import { withTenantTransaction } from "../store/db.ts";
import { activeProfileRevision } from "../store/profiles.ts";
import { markFeedEntriesSent } from "../store/reviews.ts";
import { assertTenantActive, lockTenantLifecycle } from "../store/tenants.ts";
import {
  catalogFeedFields,
  resolveCatalogOrEmpty,
  type CatalogProductMeta,
  type CatalogResolver,
} from "./catalog-and-media-import.ts";
import {
  DEFAULT_ADMIN_API_VERSION,
  postAdminGraphql,
  toProductGid,
  type ResolveShopSession,
} from "./host-rating-adapters.ts";
import type { ReviewCore } from "./review-core.ts";
import { trimTrailingSlashes } from "../domain/base-url.ts";

const OLD_TOKEN_GRACE_MS = 7 * 86_400_000;

/** Variants read per product. A product past this many variants is cut off, never failed. */
export const MAX_FEED_VARIANTS_PER_PRODUCT = 50;
/** Products per variant lookup, kept small so one query stays under Shopify's query cost limit. */
export const FEED_VARIANT_BATCH_SIZE = 10;
const VARIANT_CACHE_TTL_MS = 15 * 60 * 1000;
const MAX_VARIANT_CACHE_ENTRIES = 5_000;

export interface CatalogVariantIds {
  readonly sku: string | null;
  readonly gtin: string | null;
}

/** A catalog product that also lists every variant's SKU and barcode. */
export interface CatalogProductWithVariants extends CatalogProductMeta {
  readonly variants: readonly CatalogVariantIds[];
}

export const FEED_VARIANTS_QUERY = `query ReviewsFeedVariants($ids: [ID!]!) {
  nodes(ids: $ids) {
    ... on Product {
      id
      variants(first: ${MAX_FEED_VARIANTS_PER_PRODUCT}) { nodes { sku barcode } }
    }
  }
}`;

export interface FeedVariantCatalogDeps {
  /** The catalog that supplies title, URL, brand and MPN. Its products gain `variants`. */
  readonly base: Pick<CatalogResolver, "resolveProducts">;
  readonly resolveShopSession: ResolveShopSession;
  readonly fetchImpl?: typeof fetch;
  readonly apiVersion?: string;
  readonly now?: () => number;
  /** Told when the variant lookup fails; products then keep their first-variant SKU and GTIN. */
  readonly onError?: (error: unknown) => void;
}

function trimmedOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/**
 * Wraps a catalog resolver so each product it returns also lists all variants (SKU and barcode).
 * A failed variant lookup leaves the base products untouched.
 */
export function createFeedVariantCatalog(
  deps: FeedVariantCatalogDeps,
): Pick<CatalogResolver, "resolveProducts"> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const apiVersion = deps.apiVersion ?? DEFAULT_ADMIN_API_VERSION;
  const now = deps.now ?? Date.now;
  const cache = new Map<string, { variants: readonly CatalogVariantIds[]; expiresAt: number }>();

  return {
    async resolveProducts(tenantId, productIds, options = {}) {
      const base = await deps.base.resolveProducts(tenantId, productIds, options);
      const at = now();
      const variantsById = new Map<string, readonly CatalogVariantIds[]>();
      const missing: string[] = [];
      for (const id of base.keys()) {
        const hit = cache.get(`${tenantId}\0${id}`);
        if (hit && hit.expiresAt > at) variantsById.set(id, hit.variants);
        else missing.push(id);
      }

      if (missing.length > 0) {
        try {
          const session = await deps.resolveShopSession(tenantId);
          if (!session) throw new Error("No host session for tenant");
          for (let i = 0; i < missing.length; i += FEED_VARIANT_BATCH_SIZE) {
            options.signal?.throwIfAborted();
            const gidToIds = new Map<string, string[]>();
            for (const id of missing.slice(i, i + FEED_VARIANT_BATCH_SIZE)) {
              const gid = toProductGid(id, session.productGidPrefix);
              gidToIds.set(gid, [...(gidToIds.get(gid) ?? []), id]);
            }
            const data = await postAdminGraphql<{
              nodes?: readonly ({
                id?: string;
                variants?: { nodes?: readonly { sku?: unknown; barcode?: unknown }[] } | null;
              } | null)[];
            }>(
              fetchImpl,
              session,
              apiVersion,
              FEED_VARIANTS_QUERY,
              { ids: [...gidToIds.keys()] },
              undefined,
              options.signal,
            );
            for (const node of data.nodes ?? []) {
              const ids = node?.id ? gidToIds.get(node.id) : undefined;
              if (!ids) continue;
              const variants = (node?.variants?.nodes ?? []).map((v) => ({
                sku: trimmedOrNull(v.sku),
                gtin: trimmedOrNull(v.barcode),
              }));
              for (const id of ids) {
                variantsById.set(id, variants);
                const key = `${tenantId}\0${id}`;
                cache.delete(key);
                if (cache.size >= MAX_VARIANT_CACHE_ENTRIES) {
                  const oldest = cache.keys().next().value;
                  if (oldest !== undefined) cache.delete(oldest);
                }
                cache.set(key, { variants, expiresAt: at + VARIANT_CACHE_TTL_MS });
              }
            }
          }
        } catch (error) {
          if (options.signal?.aborted) throw error;
          try {
            deps.onError?.(error);
          } catch {
            // A failing logger must not break the feed.
          }
        }
      }

      const enriched = new Map<string, CatalogProductWithVariants>();
      for (const [id, meta] of base) {
        enriched.set(id, { ...meta, variants: variantsById.get(id) ?? [] });
      }
      return enriched;
    },
  };
}

function variantsOf(meta: CatalogProductMeta | undefined): readonly CatalogVariantIds[] {
  const variants = (meta as Partial<CatalogProductWithVariants> | undefined)?.variants;
  return Array.isArray(variants) ? variants : [];
}

export interface GoogleFeedServiceDeps {
  readonly pool: pg.Pool;
  readonly clock: Clock;
  readonly core: Pick<ReviewCore, "exportProfile">;
  readonly getEntitlements?: GetEntitlements;
  /** Real product title, handle URL, SKU, GTIN, MPN and brand. Without it feeds use the product ID. */
  readonly catalog?: Pick<CatalogResolver, "resolveProducts">;
  /** How long a feed waits for the catalog. Default 5 s. */
  readonly catalogTimeoutMs?: number;
  /** Told when a catalog lookup fails; the feed still renders with product IDs. */
  readonly onCatalogError?: (error: unknown) => void;
  /**
   * Public URL of one review photo. Without it the feed carries no `<reviewer_images>`. The
   * public key is the tenant's, as in the storefront media route.
   */
  readonly mediaUrlFor?: (input: {
    readonly publicKey: string;
    readonly mediaId: string;
  }) => string;
}

export interface GoogleFeedService {
  rotateToken(tenantId: string): Promise<{ readonly token: string }>;
  generateFeedForToken(token: string): Promise<string | null>;
}

function hashFeedToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function createGoogleFeedService(deps: GoogleFeedServiceDeps): GoogleFeedService {
  const { pool, clock } = deps;

  return {
    async rotateToken(tenantId) {
      const now = clock.now();
      const token = `gfeed_${randomBytes(24).toString("base64url")}`;
      const tokenHash = hashFeedToken(token);
      const graceExpiry = new Date(now.getTime() + OLD_TOKEN_GRACE_MS);

      await withTenantTransaction(pool, tenantId, async (db) => {
        await assertTenantActive(db, tenantId);
        // Serialize rotations per (tenant, channel) with the same key SyndicationFeedService uses,
        // so two concurrent rotations can never both leave a token active.
        await db.query(
          `select pg_advisory_xact_lock(hashtextextended($1::text || ':feed_token:' || $2, 0))`,
          [tenantId, "google_v2_4"],
        );
        // Expire previously active Google tokens in 7 days (DESIGN-reviews.md §5.6) without
        // disturbing other syndication channels (Meta, TikTok, retail syndication).
        await db.query(
          `update feed_token
           set expires_at = coalesce(expires_at, $2)
           where tenant_id = $1 and channel = 'google_v2_4' and expires_at is null`,
          [tenantId, graceExpiry],
        );
        await db.query(
          `insert into feed_token (tenant_id, channel, token_hash, created_at, expires_at)
           values ($1, 'google_v2_4', $2, $3, null)`,
          [tenantId, tokenHash, now],
        );
      });

      return { token };
    },

    async generateFeedForToken(token) {
      const now = clock.now();
      const tokenHash = hashFeedToken(token);
      // `feed_token` is under FORCE RLS and no tenant is known yet, so resolve through the narrow
      // SECURITY DEFINER lookup (migration 0009) that NOBYPASSRLS application roles may call.
      const tokenRow = await pool.query<{ tenant_id: string; channel: string }>(
        "select tenant_id, channel from resolve_feed_token($1, $2, $3)",
        [tokenHash, "google_v2_4", now],
      );
      const tenantId = tokenRow.rows[0]?.tenant_id;
      if (!tenantId) return null;
      const entitlements = await deps.getEntitlements?.(tenantId);
      if (entitlements && !allowsSyndicationChannel(entitlements, "google_v2_4")) return null;

      // The transaction loads rows and records the send. Shopify I/O happens after it commits, so
      // no pooled connection waits on the catalog.
      const loaded = await withTenantTransaction(pool, tenantId, async (db) => {
        // The token lookup ran before this transaction: the shop may have ended since.
        if ((await lockTenantLifecycle(db, tenantId)) !== "active") return null;
        const prof = await activeProfileRevision(db, tenantId);
        const storefrontBase =
          trimTrailingSlashes(prof?.profile.host.storefrontBaseUrl) ||
          (prof?.profile.host.shopDomain
            ? `https://${prof.profile.host.shopDomain}`
            : "https://store.example.com");
        const publisherName =
          prof?.profile.requestPolicy.senderName ?? prof?.profile.host.shopDomain ?? "Merchant";

        // Include every published product review AND every Machine 3 `sent_as_spam` review (§8).
        const { rows } = await db.query<{
          reviewId: string;
          productId: string;
          rating: number;
          title: string | null;
          body: string;
          authorName: string | null;
          verified: boolean;
          collectionMethod: "post_fulfillment" | "unsolicited";
          orderId: string | null;
          incentive: { kind?: string; disclosed?: boolean };
          affiliation: "none" | "employee" | "affiliated";
          submittedAt: Date;
          feedState: "not_sent" | "sent" | "sent_as_spam" | "withdrawn";
        }>(
          `select
             r.id as "reviewId",
             r.product_id as "productId",
             v.rating,
             v.title,
             v.body,
             r.author_display_name as "authorName",
             (r.app_verification_status = 'verified_buyer') as verified,
             r.collection_method as "collectionMethod",
             r.order_id as "orderId",
             r.incentive,
             r.affiliation::text as affiliation,
             r.submitted_at as "submittedAt",
             f.state as "feedState"
           from review r
           join feed_entry f on f.review_id = r.id and f.tenant_id = r.tenant_id
           join review_revision v
             on v.review_id = r.id and v.n = coalesce(r.published_revision, r.current_revision)
           where r.tenant_id = $1
             and r.subject_kind = 'product'
             and r.product_id is not null
             and (
               (r.state = 'published' and v.body <> '' and f.state in ('not_sent', 'sent'))
               or f.state = 'sent_as_spam'
             )
           order by r.submitted_at asc, r.id asc`,
          [tenantId],
        );

        const notSentIds = rows.filter((r) => r.feedState === "not_sent").map((r) => r.reviewId);
        if (notSentIds.length > 0) {
          const next = feedTransition("not_sent", "enter_feed");
          if (next.ok && next.to === "sent") {
            await markFeedEntriesSent(db, { tenantId, reviewIds: notSentIds, now });
          }
        }

        const imagesByReview = new Map<string, string[]>();
        if (deps.mediaUrlFor && rows.length > 0) {
          const { rows: keyRows } = await db.query<{ publicKey: string }>(
            `select public_key as "publicKey" from tenant where id = $1`,
            [tenantId],
          );
          const publicKey = keyRows[0]?.publicKey;
          if (publicKey) {
            // Same visibility rule as the storefront media route: a published image of a published review.
            const { rows: media } = await db.query<{ reviewId: string; mediaId: string }>(
              `select m.review_id as "reviewId", m.id as "mediaId"
               from review_media m
               join review r on r.tenant_id = m.tenant_id and r.id = m.review_id
               where m.tenant_id = $1
                 and m.review_id = any($2::uuid[])
                 and m.kind = 'image'
                 and m.status = 'published'
                 and r.state = 'published'
               order by m.review_id, m.id`,
              [tenantId, rows.map((r) => r.reviewId)],
            );
            for (const m of media) {
              const urls = imagesByReview.get(m.reviewId) ?? [];
              urls.push(deps.mediaUrlFor({ publicKey, mediaId: m.mediaId }));
              imagesByReview.set(m.reviewId, urls);
            }
          }
        }
        return { rows, storefrontBase, publisherName, imagesByReview };
      });

      if (!loaded) return null;
      const { rows, storefrontBase, publisherName, imagesByReview } = loaded;
      const catalog = await resolveCatalogOrEmpty(
        deps.catalog,
        tenantId,
        rows.map((r) => r.productId),
        {
          ...(deps.catalogTimeoutMs === undefined ? {} : { timeoutMs: deps.catalogTimeoutMs }),
          ...(deps.onCatalogError ? { onError: deps.onCatalogError } : {}),
        },
      );
      const items: GoogleFeedReviewItem[] = rows.map((r) => {
        const meta = catalog.get(r.productId);
        const { sku, gtin, ...fields } = catalogFeedFields(r.productId, meta, {
          storefrontBase,
          publisherName,
        });
        const variants = variantsOf(meta);
        const variantSkus = variants.flatMap((v) => (v.sku ? [v.sku] : []));
        return {
          reviewId: r.reviewId,
          reviewerName: r.authorName,
          timestampIso: r.submittedAt.toISOString(),
          title: r.title,
          content: r.body,
          ...fields,
          sku: variantSkus.length > 0 ? (meta?.sku ?? null) : sku,
          skus: variantSkus,
          ...(gtin ? { gtin } : {}),
          gtins: variants.map((v) => v.gtin),
          reviewerImageUrls: imagesByReview.get(r.reviewId) ?? [],
          rating: r.rating,
          isVerifiedPurchase: r.verified,
          collectionMethod: r.collectionMethod,
          transactionId: r.orderId,
          isIncentivized: isIncentivizedReview(r.incentive),
          incentiveDisclosure: incentiveDisclosureLabel(r.incentive),
          isSpam: r.feedState === "sent_as_spam",
          insiderLabel: insiderLabel(r.affiliation),
        };
      });
      return renderGoogleProductReviewsFeedV24({ publisherName, reviews: items });
    },
  };
}
