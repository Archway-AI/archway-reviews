import { createHash, randomBytes } from "node:crypto";
import type pg from "pg";
import { allowsSyndicationChannel, type GetEntitlements } from "../domain/billing.ts";
import type { Clock } from "../domain/deadline.ts";
import { ReviewError } from "../domain/errors.ts";
import { feedTransition } from "../domain/feed.ts";
import { incentiveDisclosureLabel, isIncentivizedReview } from "../domain/incentive-disclosure.ts";
import {
  DEFAULT_SYNDICATION_EXPORTERS,
  insiderLabel,
  SYNDICATION_CHANNELS,
  isSyndicationChannel,
  type SyndicationChannel,
  type SyndicationFeedExporter,
  type SyndicationReviewRecord,
} from "../domain/syndication-feed.ts";
import { withTenantTransaction, type Db } from "../store/db.ts";
import { activeProfileRevision } from "../store/profiles.ts";
import { markFeedEntriesSent } from "../store/reviews.ts";
import { assertTenantActive, lockTenantLifecycle } from "../store/tenants.ts";
import { trimTrailingSlashes } from "../domain/base-url.ts";
import {
  catalogFeedFields,
  resolveCatalogOrEmpty,
  type CatalogProductMeta,
  type CatalogResolver,
} from "./catalog-and-media-import.ts";

const OLD_TOKEN_GRACE_MS = 7 * 86_400_000;
const DEFAULT_PAGE_SIZE = 500;

export interface SyndicationFeedServiceDeps {
  readonly pool: pg.Pool;
  readonly clock: Clock;
  /** Replaces the built-in exporters; one exporter per channel. */
  readonly exporters?: readonly SyndicationFeedExporter[];
  readonly getEntitlements?: GetEntitlements;
  /** Real product title, handle URL, SKU, GTIN, MPN and brand. Without it feeds use the product ID. */
  readonly catalog?: Pick<CatalogResolver, "resolveProducts">;
  /** How long a feed or page waits for the catalog. Default 5 s. */
  readonly catalogTimeoutMs?: number;
  /** Told when a catalog lookup fails; the feed still renders with product IDs. */
  readonly onCatalogError?: (error: unknown) => void;
}

export interface SyndicationFeedService {
  rotateChannelToken(
    tenantId: string,
    channel: SyndicationChannel,
  ): Promise<{ readonly token: string }>;
  generateFeedForToken(
    token: string,
    expectedChannel?: SyndicationChannel,
  ): Promise<{
    readonly channel: SyndicationChannel;
    readonly contentType: string;
    readonly body: string;
  } | null>;
  /** Per-channel token presence and reach. Never returns a token or a token hash. */
  listChannelStatus(
    tenantId: string,
  ): Promise<Record<SyndicationChannel, SyndicationChannelStatus>>;
  /** Keyset-paged cursor over the channel's reviews, one short transaction per page. */
  streamPublishedReviews(
    tenantId: string,
    channel: SyndicationChannel,
    pageSize?: number,
  ): AsyncIterable<SyndicationReviewRecord>;
}

export interface SyndicationChannelStatus {
  readonly configured: boolean;
  readonly lastRotatedAt: Date | null;
  readonly publishedReviewCount: number;
}

interface ReviewRow {
  reviewId: string;
  productId: string;
  rating: number;
  title: string | null;
  body: string;
  authorName: string | null;
  verified: boolean;
  collectionMethod: "post_fulfillment" | "unsolicited";
  orderId: string | null;
  incentive: { kind?: string; disclosed?: boolean } | null;
  affiliation: "none" | "employee" | "affiliated";
  submittedAt: Date;
  feedState: "not_sent" | "sent" | "sent_as_spam" | "withdrawn" | null;
  replyBody: string | null;
  replyAt: Date | null;
}

interface FeedContext {
  readonly storefrontBase: string;
  readonly publisherName: string;
}

function hashFeedToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function requireChannel(channel: string): SyndicationChannel {
  if (!isSyndicationChannel(channel)) {
    throw new ReviewError("invalid_command", { reason: "unknown_syndication_channel", channel });
  }
  return channel;
}

async function feedContext(db: Db, tenantId: string): Promise<FeedContext> {
  const prof = await activeProfileRevision(db, tenantId);
  const storefrontBase =
    trimTrailingSlashes(prof?.profile.host.storefrontBaseUrl) ||
    (prof?.profile.host.shopDomain
      ? `https://${prof.profile.host.shopDomain}`
      : "https://store.example.com");
  const publisherName =
    prof?.profile.requestPolicy.senderName ?? prof?.profile.host.shopDomain ?? "Merchant";
  return { storefrontBase, publisherName };
}

/**
 * Published product reviews in (submitted_at, id) order. Google v2.4 also carries Machine 3
 * `sent_as_spam` entries so Google learns of the removal. No rating filter, ever.
 */
async function loadReviewRows(
  db: Db,
  tenantId: string,
  channel: SyndicationChannel,
  page?: { readonly afterReviewId: string | null; readonly limit: number },
): Promise<ReviewRow[]> {
  const params: unknown[] = [tenantId, channel === "google_v2_4"];
  let cursorSql = "";
  if (page?.afterReviewId) {
    // Cursor by review id: the database compares its own microsecond timestamp, not a JS Date.
    params.push(page.afterReviewId);
    cursorSql = `and (r.submitted_at, r.id) >
      (select c.submitted_at, c.id from review c where c.tenant_id = $1 and c.id = $${params.length}::uuid)`;
  }
  let limitSql = "";
  if (page) {
    params.push(page.limit);
    limitSql = `limit $${params.length}`;
  }
  const { rows } = await db.query<ReviewRow>(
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
       f.state::text as "feedState",
       rp.body as "replyBody",
       rp.posted_at as "replyAt"
     from review r
     left join feed_entry f on f.review_id = r.id and f.tenant_id = r.tenant_id
     join review_revision v
       on v.review_id = r.id and v.n = coalesce(r.published_revision, r.current_revision)
     left join lateral (
       select body, posted_at from reply
       where reply.tenant_id = r.tenant_id and reply.review_id = r.id and reply.shown_on_site
       order by posted_at desc limit 1
     ) rp on true
     where r.tenant_id = $1
       and r.subject_kind = 'product'
       and r.product_id is not null
       and (
         (r.state = 'published' and v.body <> '' and (f.state in ('not_sent', 'sent') or (not $2 and f.state is null)))
         or ($2 and f.state = 'sent_as_spam')
       )
       ${cursorSql}
     order by r.submitted_at asc, r.id asc
     ${limitSql}`,
    params,
  );
  return rows;
}

function toRecord(
  r: ReviewRow,
  ctx: FeedContext,
  meta: CatalogProductMeta | undefined,
): SyndicationReviewRecord {
  return {
    reviewId: r.reviewId,
    reviewerName: r.authorName,
    timestampIso: r.submittedAt.toISOString(),
    title: r.title,
    content: r.body,
    ...catalogFeedFields(r.productId, meta, ctx),
    rating: r.rating,
    upc: null,
    isVerifiedPurchase: r.verified,
    collectionMethod: r.collectionMethod,
    transactionId: r.orderId,
    isIncentivized: isIncentivizedReview(r.incentive),
    incentiveDisclosure: incentiveDisclosureLabel(r.incentive),
    isSpam: r.feedState === "sent_as_spam",
    insiderLabel: insiderLabel(r.affiliation),
    merchantReply:
      r.replyBody && r.replyAt ? { body: r.replyBody, atIso: r.replyAt.toISOString() } : null,
  };
}

export function createSyndicationFeedService(
  deps: SyndicationFeedServiceDeps,
): SyndicationFeedService {
  const { pool, clock } = deps;
  const exporters = new Map<SyndicationChannel, SyndicationFeedExporter>();
  for (const exporter of deps.exporters ?? DEFAULT_SYNDICATION_EXPORTERS) {
    exporters.set(exporter.channel, exporter);
  }

  function lookupCatalog(
    tenantId: string,
    rows: readonly ReviewRow[],
  ): Promise<ReadonlyMap<string, CatalogProductMeta>> {
    return resolveCatalogOrEmpty(
      deps.catalog,
      tenantId,
      rows.map((r) => r.productId),
      {
        ...(deps.catalogTimeoutMs === undefined ? {} : { timeoutMs: deps.catalogTimeoutMs }),
        ...(deps.onCatalogError ? { onError: deps.onCatalogError } : {}),
      },
    );
  }

  return {
    async rotateChannelToken(tenantId, channel) {
      requireChannel(channel);
      const now = clock.now();
      const token = `sfeed_${randomBytes(24).toString("base64url")}`;
      const graceExpiry = new Date(now.getTime() + OLD_TOKEN_GRACE_MS);

      await withTenantTransaction(pool, tenantId, async (db) => {
        await assertTenantActive(db, tenantId);
        // Serialize rotations per (tenant, channel); GoogleFeedService uses the same key.
        await db.query(
          `select pg_advisory_xact_lock(hashtextextended($1::text || ':feed_token:' || $2, 0))`,
          [tenantId, channel],
        );
        // Prior tokens of this channel only get the 7-day grace (§5.6); other channels keep theirs.
        await db.query(
          `update feed_token set expires_at = $3
           where tenant_id = $1 and channel = $2 and expires_at is null`,
          [tenantId, channel, graceExpiry],
        );
        await db.query(
          `insert into feed_token (tenant_id, token_hash, channel, created_at, expires_at)
           values ($1, $2, $3, $4, null)`,
          [tenantId, hashFeedToken(token), channel, now],
        );
      });
      return { token };
    },

    async generateFeedForToken(token, expectedChannel) {
      if (expectedChannel !== undefined && !isSyndicationChannel(expectedChannel)) return null;
      const now = clock.now();
      // `feed_token` is under FORCE RLS and no tenant is known yet, so resolve through the narrow
      // SECURITY DEFINER lookup (migration 0009) that NOBYPASSRLS application roles may call.
      const tokenRow = await pool.query<{ tenant_id: string; channel: string }>(
        "select tenant_id, channel from resolve_feed_token($1, $2, $3)",
        [hashFeedToken(token), expectedChannel ?? null, now],
      );
      const found = tokenRow.rows[0];
      if (!found || !isSyndicationChannel(found.channel)) return null;
      const { tenant_id: tenantId, channel } = found;
      const exporter = exporters.get(channel);
      if (!exporter) return null;
      const entitlements = await deps.getEntitlements?.(tenantId);
      if (entitlements && !allowsSyndicationChannel(entitlements, channel)) return null;

      const loaded = await withTenantTransaction(pool, tenantId, async (db) => {
        // The token lookup ran before this transaction: the shop may have ended since.
        if ((await lockTenantLifecycle(db, tenantId)) !== "active") return null;
        const ctx = await feedContext(db, tenantId);
        const rows = await loadReviewRows(db, tenantId, channel);
        if (channel === "google_v2_4") {
          // Machine 3 tracks what Google has received, so only the Google channel moves it.
          const notSentIds = rows.filter((r) => r.feedState === "not_sent").map((r) => r.reviewId);
          if (notSentIds.length > 0) {
            const next = feedTransition("not_sent", "enter_feed");
            if (next.ok && next.to === "sent") {
              await markFeedEntriesSent(db, { tenantId, reviewIds: notSentIds, now });
            }
          }
        }
        await db.query(
          `insert into syndication_export_log (tenant_id, channel, review_count, exported_at)
           values ($1, $2, $3, $4)`,
          [tenantId, channel, rows.length, now],
        );
        return { ctx, rows };
      });

      if (!loaded) return null;
      // Shopify I/O runs after the transaction commits, so no pooled connection waits on it.
      const catalog = await lookupCatalog(tenantId, loaded.rows);
      const reviews = loaded.rows.map((r) => toRecord(r, loaded.ctx, catalog.get(r.productId)));
      const body = exporter.render({ publisherName: loaded.ctx.publisherName, reviews });
      return { channel, contentType: exporter.contentType, body };
    },

    async listChannelStatus(tenantId) {
      const now = clock.now();
      return withTenantTransaction(pool, tenantId, async (db) => {
        const { rows: tokens } = await db.query<{
          channel: string;
          configured: boolean;
          lastRotatedAt: Date | null;
        }>(
          `select channel, bool_or(expires_at is null or expires_at > $2) as configured,
             max(created_at) as "lastRotatedAt"
           from feed_token where tenant_id = $1 group by channel`,
          [tenantId, now],
        );
        // The same eligibility as loadReviewRows, without Google's sent_as_spam removals.
        const {
          rows: [counts],
        } = await db.query<{ google: number; other: number }>(
          `select count(*) filter (where f.state in ('not_sent', 'sent'))::int as google,
             count(*) filter (where f.state is null or f.state in ('not_sent', 'sent'))::int as other
           from review r
           left join feed_entry f on f.review_id = r.id and f.tenant_id = r.tenant_id
           where r.tenant_id = $1 and r.subject_kind = 'product' and r.product_id is not null
             and r.state = 'published'`,
          [tenantId],
        );
        const byChannel = new Map(tokens.map((row) => [row.channel, row]));
        return Object.fromEntries(
          SYNDICATION_CHANNELS.map((channel) => {
            const token = byChannel.get(channel);
            const status: SyndicationChannelStatus = {
              configured: token?.configured ?? false,
              lastRotatedAt: token?.lastRotatedAt ?? null,
              publishedReviewCount:
                (channel === "google_v2_4" ? counts?.google : counts?.other) ?? 0,
            };
            return [channel, status];
          }),
        ) as Record<SyndicationChannel, SyndicationChannelStatus>;
      });
    },

    async *streamPublishedReviews(tenantId, channel, pageSize = DEFAULT_PAGE_SIZE) {
      requireChannel(channel);
      const limit = Math.max(1, Math.floor(pageSize));
      let afterReviewId: string | null = null;
      let ctx: FeedContext | null = null;
      while (true) {
        const page: { ctx: FeedContext; rows: ReviewRow[] } = await withTenantTransaction(
          pool,
          tenantId,
          async (db) => ({
            ctx: ctx ?? (await feedContext(db, tenantId)),
            rows: await loadReviewRows(db, tenantId, channel, { afterReviewId, limit }),
          }),
        );
        ctx = page.ctx;
        // Resolved after the page's transaction and before yielding; the resolver cache dedupes
        // products that repeat across pages.
        const catalog = await lookupCatalog(tenantId, page.rows);
        for (const r of page.rows) yield toRecord(r, ctx, catalog.get(r.productId));
        const last = page.rows.at(-1);
        if (!last || page.rows.length < limit) return;
        afterReviewId = last.reviewId;
      }
    },
  };
}
