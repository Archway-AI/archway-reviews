import type pg from "pg";
import {
  allowsSyndicationChannel,
  type GetEntitlements,
  type TenantEntitlements,
} from "../domain/billing.ts";
import { trimTrailingSlashes } from "../domain/base-url.ts";
import type { Clock } from "../domain/deadline.ts";
import { feedTransition } from "../domain/feed.ts";
import { incentiveDisclosureLabel, isIncentivizedReview } from "../domain/incentive-disclosure.ts";
import {
  insiderLabel,
  type SyndicationChannel,
  type SyndicationReviewRecord,
} from "../domain/syndication-feed.ts";
import { withTenantTransaction, type Db } from "../store/db.ts";
import { activeProfileRevision } from "../store/profiles.ts";
import { markFeedEntriesSent } from "../store/reviews.ts";
import { lockTenantStateWithGeneration } from "../store/tenants.ts";
import {
  catalogFeedFields,
  resolveCatalogOrEmpty,
  type CatalogProductMeta,
  type CatalogResolver,
} from "./catalog-and-media-import.ts";

export interface FeedSnapshotDeps {
  readonly pool: pg.Pool;
  readonly clock: Clock;
  readonly getEntitlements?: GetEntitlements;
  /** When available, authorize on the transaction's own connection through commit. */
  readonly getEntitlementsInTx?: (db: Db, tenantId: string) => Promise<TenantEntitlements>;
  /** Real product title, handle URL, SKU, GTIN, MPN and brand. Without it feeds use the product ID. */
  readonly catalog?: Pick<CatalogResolver, "resolveProducts">;
  /** How long a feed or page waits for the catalog. Default 5 s. */
  readonly catalogTimeoutMs?: number;
  /** Told when a catalog lookup fails; the feed still renders with product IDs. */
  readonly onCatalogError?: (error: unknown) => void;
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
  readonly publisherName: string;
  readonly storefrontBase: string;
  readonly merchantDomain: string | null;
}

export async function feedContext(db: Db, tenantId: string): Promise<FeedContext> {
  const prof = await activeProfileRevision(db, tenantId);
  const host = prof?.profile.host;
  const storefrontBase =
    trimTrailingSlashes(host?.storefrontBaseUrl) ||
    (host?.shopDomain ? `https://${host.shopDomain}` : "https://store.example.com");
  const merchantDomain =
    host?.shopDomain ??
    (host?.storefrontBaseUrl ? (URL.parse(host.storefrontBaseUrl)?.hostname ?? null) : null);
  const publisherName = prof?.profile.requestPolicy.senderName ?? host?.shopDomain ?? "Merchant";
  return { publisherName, storefrontBase, merchantDomain };
}

export type DeliveryRead =
  | { kind: "snapshot"; generation: string }
  | { kind: "removal"; generation: string; enrich: boolean };

/** The dispatcher can defer this batch once the failing transaction has rolled back. */
export class FeedPlanUnavailable extends Error {
  constructor(cause: unknown) {
    super("Feed plan unavailable", { cause });
  }
}

export async function deliveryPlan(getPlan: () => Promise<TenantEntitlements>) {
  try {
    return await getPlan();
  } catch (error) {
    throw new FeedPlanUnavailable(error);
  }
}

type FeedRequest =
  | DeliveryRead
  | { kind: "pull"; tokenHash: string; recordExport: boolean }
  | { kind: "stream"; generation: string | undefined; afterReviewId: string | null; limit: number };

export const PRODUCT_REVIEW_SOURCE = `
  from review r
  left join feed_entry f on f.review_id = r.id and f.tenant_id = r.tenant_id
  join review_revision v
    on v.review_id = r.id and v.n = coalesce(r.published_revision, r.current_revision)`;

// Both passes use the same page and eligibility. Only Google carries Machine 3 spam removals.
function eligibleReviews(tenantId: string, channel: SyndicationChannel, request: FeedRequest) {
  const params: unknown[] = [tenantId, channel === "google_v2_4"];
  let cursor = "";
  let limit = "";
  if (request.kind === "stream") {
    if (request.afterReviewId) {
      // PostgreSQL retains the microseconds that a JS Date would discard.
      params.push(request.afterReviewId);
      cursor = `and (r.submitted_at, r.id) >
        (select c.submitted_at, c.id from review c where c.tenant_id = $1 and c.id = $${params.length}::uuid)`;
    }
    params.push(request.limit);
    limit = `limit $${params.length}`;
  }
  const where = `where r.tenant_id = $1
       and r.subject_kind = 'product'
       and r.product_id is not null
       and (
         (r.state = 'published' and v.body <> '' and (f.state in ('not_sent', 'sent') or (not $2 and f.state is null)))
         or ($2 and f.state = 'sent_as_spam')
       )
       ${cursor}`;
  return { params, where, order: `order by r.submitted_at asc, r.id asc ${limit}` };
}

type Selection = ReturnType<typeof eligibleReviews>;

async function productIds(db: Db, request: FeedRequest, selection: Selection) {
  const { params, where, order } = selection;
  // Avoid sending repeated product IDs over the wire on a full export. On a stream,
  // select the exact page first and let the resolver deduplicate its bounded rows.
  const group =
    request.kind !== "stream"
      ? "group by r.product_id order by min(r.submitted_at), r.product_id"
      : order;
  const { rows } = await db.query<{ productId: string }>(
    `select r.product_id as "productId" ${PRODUCT_REVIEW_SOURCE} ${where} ${group}`,
    params,
  );
  return rows.map((r) => r.productId);
}

async function loadReviewRows(
  db: Db,
  { params, where, order }: Selection,
  withReplies: boolean,
): Promise<ReviewRow[]> {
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
       ${withReplies ? 'rp.body as "replyBody", rp.posted_at as "replyAt"' : 'null as "replyBody", null as "replyAt"'}
     ${PRODUCT_REVIEW_SOURCE}
     ${
       withReplies
         ? `left join lateral (
       select body, posted_at from reply
       where reply.tenant_id = r.tenant_id and reply.review_id = r.id and reply.shown_on_site
       order by posted_at desc limit 1
     ) rp on true`
         : ""
     }
     ${where}
     ${order}`,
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

async function markGoogleRows(db: Db, tenantId: string, rows: ReviewRow[], now: Date) {
  const reviewIds = rows.filter((r) => r.feedState === "not_sent").map((r) => r.reviewId);
  if (reviewIds.length === 0) return;
  const next = feedTransition("not_sent", "enter_feed");
  if (next.ok && next.to === "sent") await markFeedEntriesSent(db, { tenantId, reviewIds, now });
}

export async function readFeedSnapshot(
  deps: FeedSnapshotDeps,
  tenantId: string,
  channel: SyndicationChannel,
  request: FeedRequest,
) {
  const read = await prepareFeedSnapshot(deps, tenantId, channel, request);
  if (!read) return null;
  const loaded = await withTenantTransaction(deps.pool, tenantId, read);
  if (!loaded) return null;
  return {
    generation: loaded.generation,
    publisherName: loaded.ctx.publisherName,
    reviews: loaded.reviews(),
  };
}

/** Resolve the catalog before borrowing the connection for the last eligibility and content read. */
export async function prepareFeedSnapshot(
  deps: FeedSnapshotDeps,
  tenantId: string,
  channel: SyndicationChannel,
  request: FeedRequest,
) {
  const { pool, clock } = deps;
  const selection = eligibleReviews(tenantId, channel, request);
  const removal = request.kind === "removal";
  const plan =
    request.kind === "snapshot" ? deliveryPlan : (get: () => Promise<TenantEntitlements>) => get();
  let generation = request.kind === "pull" ? undefined : request.generation;

  async function authorized(db: Db) {
    const tenant = await lockTenantStateWithGeneration(db, tenantId);
    if (!tenant || (!removal && tenant.state !== "active")) return false;
    generation ??= tenant.lifecycleGeneration;
    if (tenant.lifecycleGeneration !== generation) return false;
    if (removal) return true;
    const inTx = deps.getEntitlementsInTx;
    if (inTx && !allowsSyndicationChannel(await plan(() => inTx(db, tenantId)), channel))
      return false;
    if (request.kind !== "pull") return true;
    const token = await db.query(
      `select 1 from feed_token
       where tenant_id = $1 and channel = $2 and token_hash = $3
         and (expires_at is null or expires_at > $4) for share`,
      [tenantId, channel, request.tokenHash, clock.now()],
    );
    return token.rowCount === 1;
  }

  // Standalone adapters may use the pool themselves. Pin the installation before
  // calling them, and never run one while holding a connection. Runtime uses the
  // transactional plan check above. Privacy removals must survive a cancelled plan.
  const lookup = removal || deps.getEntitlementsInTx ? undefined : deps.getEntitlements;
  if (lookup) {
    if (generation === undefined && !(await withTenantTransaction(pool, tenantId, authorized)))
      return null;
    if (!allowsSyndicationChannel(await plan(() => lookup(tenantId)), channel)) return null;
  }
  let catalog: ReadonlyMap<string, CatalogProductMeta> = new Map();
  if (deps.catalog && (!removal || request.enrich)) {
    // Never hold a pooled connection or public content across the catalog wait.
    const ids = await withTenantTransaction(pool, tenantId, async (db) => {
      if (!(await authorized(db))) return null;
      return productIds(db, request, selection);
    });
    if (!ids) return null;
    if (ids.length) {
      catalog = await resolveCatalogOrEmpty(deps.catalog, tenantId, ids, {
        ...(deps.catalogTimeoutMs === undefined ? {} : { timeoutMs: deps.catalogTimeoutMs }),
        ...(deps.onCatalogError ? { onError: deps.onCatalogError } : {}),
      });
      if (lookup && !allowsSyndicationChannel(await plan(() => lookup(tenantId)), channel))
        return null;
    }
  }

  // New products discovered here use the existing product-ID fallback. Do not wait
  // for a second lookup after reading the approved text, replies and withdrawals.
  return async (db: Db) => {
    if (!(await authorized(db))) return null;
    const ctx = await feedContext(db, tenantId);
    const withReplies = request.kind !== "pull" || request.recordExport;
    const rows = await loadReviewRows(db, selection, withReplies);
    if (request.kind === "pull") {
      const now = clock.now();
      if (channel === "google_v2_4") await markGoogleRows(db, tenantId, rows, now);
      if (request.recordExport) {
        await db.query(
          `insert into syndication_export_log (tenant_id, channel, review_count, exported_at)
           values ($1, $2, $3, $4)`,
          [tenantId, channel, rows.length, now],
        );
      }
    }
    return {
      generation,
      ctx,
      // Build the export after commit, outside the pool and the tenant locks.
      reviews: () => rows.map((r) => toRecord(r, ctx, catalog.get(r.productId))),
    };
  };
}
