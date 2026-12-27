import { createHash, randomUUID } from "node:crypto";
import type pg from "pg";
import { MAX_BODY_CHARS, MAX_TITLE_CHARS } from "../domain/content.ts";
import type { Clock } from "../domain/deadline.ts";
import { ReviewError } from "../domain/errors.ts";
import type { ImportSource, NormalizedImportRow } from "../domain/import-key.ts";
import {
  incentiveDisclosureLabel,
  isIncentivizedReview,
  specificIncentiveDisclosure,
} from "../domain/incentive-disclosure.ts";
import { isRecord } from "../domain/policy.ts";
import { insiderLabel } from "../domain/syndication-feed.ts";
import { SHOP_APP_INGEST_MAX_REVIEWS, type ShopIntake } from "../domain/shop-intake.ts";
import {
  requiredRow,
  withRepeatableReadTenantTransaction,
  withTenantTransaction,
  type Db,
} from "../store/db.ts";
import { tenantInstall } from "../store/setup-status.ts";
import { readShopIntake } from "../store/shop-intake.ts";
import { assertTenantActive, lockActiveTenantGeneration } from "../store/tenants.ts";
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
import { recordShadowAction } from "./shadow-fence.ts";

export const SHOP_APP_SYNC_NAMESPACE = WIDGET_NAMESPACE;
export const SHOP_APP_SYNC_KEY = "shop_app_sync";
/** Newest reviews written to the metafield; the summary always counts every review. */
export const SHOP_APP_SYNC_MAX_REVIEWS = 100;
export { SHOP_APP_INGEST_MAX_REVIEWS };
export const SHOP_APP_SYNC_MAX_PAYLOAD_BYTES = 1_500_000;

export const SHOP_APP_SOURCE: ImportSource = "shop_app";

const SHOP_APP_REVIEW_ID = /^[A-Za-z0-9_:./-]{1,128}$/;
const SHOPIFY_PRODUCT_ID = /^(?:gid:\/\/shopify\/Product\/)?([0-9]{1,20})$/;
const ORDER_ID = /^(?:gid:\/\/shopify\/Order\/)?([0-9]{1,20})$/;
const MAX_AUTHOR_CHARS = 100;

/** How long a worker owns a product's sync once it claims the lease. */
export const SHOP_APP_SYNC_LEASE_MS = 30_000;
/** The longest the host write may take. */
export const SHOP_APP_SYNC_HOST_DEADLINE_MS = 20_000;
/** The host write must end at least this long before the lease does. */
const LEASE_SAFETY_MARGIN_MS = 1_000;
const LEASE_POLL_MS = 15;

const leaseWaiters = new Map<string, Set<() => void>>();

function waitForLease(key: string, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const waiters = leaseWaiters.get(key) ?? new Set<() => void>();
    leaseWaiters.set(key, waiters);
    const wake = () => {
      clearTimeout(timer);
      waiters.delete(wake);
      if (waiters.size === 0 && leaseWaiters.get(key) === waiters) leaseWaiters.delete(key);
      resolve();
    };
    const timer = setTimeout(wake, ms);
    waiters.add(wake);
  });
}

function wakeLeaseWaiters(key: string): void {
  for (const wake of leaseWaiters.get(key) ?? []) wake();
}

export interface ShopAppSyncServiceDeps {
  readonly pool: pg.Pool;
  readonly clock: Clock;
  readonly resolveShopSession: ResolveShopSession;
  readonly importer: Pick<ImportService, "importNormalizedRows">;
  readonly apiVersion?: string;
  readonly fetchImpl?: typeof fetch;
  readonly maxPayloadBytes?: number;
  /** How long a sync waits for another worker's lease on the product before it gives up. */
  readonly leaseWaitMs?: number;
  readonly leaseMs?: number;
  readonly hostDeadlineMs?: number;
  /** Records each sync and never resolves a shop session or calls Shopify. */
  readonly shadowMode?: boolean;
  readonly shadowSinkUrl?: string;
  readonly shadowFetch?: typeof fetch;
  readonly shadowLog?: (line: string) => void;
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
  incentive: { kind?: string; disclosed?: boolean } | null;
  affiliation: "none" | "employee" | "affiliated";
  submittedAt: Date;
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
        out += value.slice(i, i + 2);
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

function shopifyProductId(value: unknown): string | undefined {
  return typeof value === "string" ? SHOPIFY_PRODUCT_ID.exec(value)?.[1] : undefined;
}

/** One Shop App review as Shop sends it, parsed into an importer row, or `null` if invalid. */
export function normalizeShopAppReview(
  raw: unknown,
  now: Date,
): (NormalizedImportRow & { readonly sourceId: string }) | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.id !== "string" || !SHOP_APP_REVIEW_ID.test(raw.id)) return null;
  const productId = shopifyProductId(raw.productId);
  if (!productId) return null;
  if (typeof raw.rating !== "number" || !Number.isInteger(raw.rating)) return null;
  if (raw.rating < 1 || raw.rating > 5) return null;
  if (typeof raw.body !== "string") return null;
  const body = stripUnsafeControlChars(raw.body).trim();
  if (body === "" || body.length > MAX_BODY_CHARS) return null;
  const title = optionalText(raw.title, MAX_TITLE_CHARS);
  if (title === false) return null;
  const authorName = optionalText(raw.authorName, MAX_AUTHOR_CHARS);
  if (authorName === false) return null;
  if (typeof raw.createdAt !== "string") return null;
  const submittedMs = Date.parse(raw.createdAt);
  if (!Number.isFinite(submittedMs) || submittedMs > now.getTime()) return null;
  if (typeof raw.verifiedPurchase !== "boolean") return null;
  let orderId: string | null = null;
  if (raw.verifiedPurchase || (raw.orderId !== undefined && raw.orderId !== null)) {
    const id = typeof raw.orderId === "string" ? ORDER_ID.exec(raw.orderId)?.[1] : undefined;
    if (!id) return null;
    orderId = id;
  }
  return {
    source: SHOP_APP_SOURCE,
    sourceId: raw.id,
    subjectKind: "product",
    productId,
    productHandle: null,
    sku: null,
    title,
    body,
    rating: raw.rating,
    submittedAt: new Date(submittedMs),
    authorName,
    authorEmail: null,
    sourceStatus: "pending",
    replyBody: null,
    replyDate: null,
    replyIsPublic: false,
    imageUrls: [],
    vendorVerifiedClaim: raw.verifiedPurchase,
    orderId,
  };
}

export type ShopAppSyncService = ReturnType<typeof createShopAppSyncService>;

async function assertShopInstalled(db: Db, tenantId: string) {
  const installation = await tenantInstall(db, tenantId);
  if (!installation?.connected || installation.host !== "shopify")
    throw new ReviewError("not_found");
}

export function createShopAppSyncService(deps: ShopAppSyncServiceDeps) {
  const { pool, clock, importer } = deps;
  const apiVersion = deps.apiVersion ?? DEFAULT_ADMIN_API_VERSION;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const maxPayloadBytes = deps.maxPayloadBytes ?? SHOP_APP_SYNC_MAX_PAYLOAD_BYTES;
  const leaseMs = deps.leaseMs ?? SHOP_APP_SYNC_LEASE_MS;
  const hostDeadlineMs = deps.hostDeadlineMs ?? SHOP_APP_SYNC_HOST_DEADLINE_MS;
  const leaseWaitMs = deps.leaseWaitMs ?? leaseMs;
  const shadow = deps.shadowMode
    ? {
        ...(deps.shadowSinkUrl ? { sinkUrl: deps.shadowSinkUrl } : {}),
        ...(deps.shadowFetch ? { fetchImpl: deps.shadowFetch } : {}),
        ...(deps.shadowLog ? { log: deps.shadowLog } : {}),
      }
    : null;

  async function claimLease(
    tenantId: string,
    productId: string,
    key: string,
    manual: boolean,
  ): Promise<{ token: string; generation: string }> {
    const token = randomUUID();
    let initialGeneration: string | undefined;
    const giveUpAt = performance.now() + leaseWaitMs;
    for (;;) {
      const claimed = await withTenantTransaction(pool, tenantId, async (db) => {
        const generation = await lockActiveTenantGeneration(db, tenantId);
        initialGeneration ??= generation;
        if (generation !== initialGeneration) throw new ReviewError("not_found");
        if (manual) await assertShopInstalled(db, tenantId);
        const params = [tenantId, productId, token, leaseMs / 1000];
        const won = await db.query(
          `insert into shop_app_sync_lease (tenant_id, product_id, lease_token, leased_until, updated_at)
           values ($1, $2, $3, clock_timestamp() + make_interval(secs => $4), clock_timestamp())
           on conflict (tenant_id, product_id) do update
             set lease_token = excluded.lease_token
             where shop_app_sync_lease.leased_until is null
               or shop_app_sync_lease.leased_until <= clock_timestamp()
           returning lease_token`,
          params,
        );
        if (won.rowCount !== 1) return null;
        await db.query(
          `update shop_app_sync_lease
           set leased_until = clock_timestamp() + make_interval(secs => $4),
             updated_at = clock_timestamp()
           where tenant_id = $1 and product_id = $2 and lease_token = $3`,
          params,
        );
        return { token, generation };
      });
      if (claimed) return claimed;
      const left = giveUpAt - performance.now();
      if (left <= 0) {
        throw new HostAdapterError("lease_busy", "Another worker is syncing this product");
      }
      await waitForLease(key, Math.min(LEASE_POLL_MS, left));
    }
  }

  async function releaseLease(tenantId: string, productId: string, token: string): Promise<void> {
    await withTenantTransaction(pool, tenantId, (db) =>
      db.query(
        `delete from shop_app_sync_lease
         where tenant_id = $1 and product_id = $2 and lease_token = $3`,
        [tenantId, productId, token],
      ),
    );
  }

  return {
    async shopIntake(tenantId: string): Promise<ShopIntake> {
      const result = await withRepeatableReadTenantTransaction(pool, tenantId, (db) =>
        readShopIntake(db, tenantId),
      );
      if (!result) throw new ReviewError("not_found");
      return result;
    },

    /**
     * Writes the product's Shop App sync metafield. Rejects rather than report a false write.
     * Holds the product's lease across workers from the snapshot read to the host write, and no
     * database connection while it waits or writes. `confirmSend` is asked right before the host
     * is written, with the client of the open transaction. When it resolves to `false` nothing
     * is sent and the result has `skipped`.
     */
    async syncProductReviewsToShopApp(
      tenantId: string,
      productId: string,
      options: {
        readonly manual?: true;
        readonly confirmSend?: (db?: Db) => Promise<boolean>;
      } = {},
    ): Promise<{
      readonly productId: string;
      readonly reviewCount: number;
      readonly skipped?: true;
    }> {
      const canonicalId = shopifyProductId(productId);
      if (!canonicalId) {
        throw new ReviewError("invalid_command", { reason: "invalid_product_id" });
      }
      const key = `${tenantId}\0${canonicalId}`;
      const { token, generation } = await claimLease(
        tenantId,
        canonicalId,
        key,
        options.manual === true,
      );
      try {
        const session = shadow ? null : await deps.resolveShopSession(tenantId);
        if (!shadow && !session) {
          throw new HostAdapterError("no_session", "No host session for tenant");
        }
        const prepared = await withTenantTransaction(pool, tenantId, async (db) => {
          if ((await lockActiveTenantGeneration(db, tenantId)) !== generation)
            throw new ReviewError("not_found");
          if (options.manual) await assertShopInstalled(db, tenantId);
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
          const { reviewCount, ratingSum, r1, r2, r3, r4, r5 } = requiredRow(summary.rows);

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
            reviews: newest.rows.map((r) => {
              // Only a specific text (free product) is added, so a coupon review is unchanged.
              const disclosureText = specificIncentiveDisclosure(
                incentiveDisclosureLabel(r.incentive),
              );
              return {
                id: r.reviewId,
                rating: r.rating,
                title: r.title,
                body: r.body,
                author: r.authorName?.trim() || "Anonymous",
                verifiedPurchase: r.verified,
                submittedAt: r.submittedAt.toISOString(),
                disclosures: {
                  incentivized: isIncentivizedReview(r.incentive),
                  incentiveDisclosed: isIncentivizedReview(r.incentive),
                  ...(disclosureText ? { disclosureText } : {}),
                  insiderLabel: insiderLabel(r.affiliation),
                },
              };
            }),
          });

          if (options.confirmSend && !(await options.confirmSend(db))) {
            return { reviewCount, value: null };
          }
          const renewedAt = performance.now();
          const renewed = await db.query<{ remainingMs: number }>(
            `update shop_app_sync_lease
             set leased_until = clock_timestamp() + make_interval(secs => $4),
               updated_at = clock_timestamp()
             where tenant_id = $1 and product_id = $2 and lease_token = $3
             returning (extract(epoch from (leased_until - clock_timestamp())) * 1000)::float8
               as "remainingMs"`,
            [tenantId, canonicalId, token, leaseMs / 1000],
          );
          const lease = renewed.rows[0];
          if (!lease) throw new HostAdapterError("lease_lost", "The product lease was lost");
          return { reviewCount, value, remainingMs: lease.remainingMs, renewedAt };
        });
        if (prepared.value === null) {
          return { productId: canonicalId, reviewCount: prepared.reviewCount, skipped: true };
        }
        if (Buffer.byteLength(prepared.value, "utf8") > maxPayloadBytes) {
          throw new HostAdapterError(
            "payload_too_large",
            `Shop App sync payload exceeds ${maxPayloadBytes} bytes`,
          );
        }
        // Only shadow mode gets here without a session: record the write instead of making it.
        if (!session) {
          await recordShadowAction({
            ...shadow,
            action: "shop_app_sync",
            payload: {
              tenantId,
              productId: canonicalId,
              reviewCount: prepared.reviewCount,
              payloadBytes: Buffer.byteLength(prepared.value, "utf8"),
            },
          });
          return { productId: canonicalId, reviewCount: prepared.reviewCount };
        }
        const hostTimeoutMs = Math.min(
          hostDeadlineMs,
          Math.floor(
            prepared.remainingMs -
              (performance.now() - prepared.renewedAt) -
              LEASE_SAFETY_MARGIN_MS,
          ),
        );
        if (hostTimeoutMs <= 0) {
          throw new HostAdapterError("timeout", "Shop App sync lease cannot cover the host write");
        }
        const data = await postAdminGraphql<{
          readonly metafieldsSet?: {
            readonly userErrors?: readonly { readonly message: string }[];
          } | null;
        }>(
          fetchImpl,
          session,
          apiVersion,
          METAFIELDS_SET_MUTATION,
          {
            metafields: [
              {
                ownerId: toProductGid(canonicalId, session.productGidPrefix),
                namespace: SHOP_APP_SYNC_NAMESPACE,
                key: SHOP_APP_SYNC_KEY,
                type: "json",
                value: prepared.value,
              },
            ],
          },
          hostTimeoutMs,
        );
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
        return { productId: canonicalId, reviewCount: prepared.reviewCount };
      } finally {
        await releaseLease(tenantId, canonicalId, token).catch(() => {});
        wakeLeaseWaiters(key);
      }
    },

    /** Imports Shop App buyer reviews. Re-sending a review is a duplicate, never a second row. */
    async ingestShopAppReviews(
      tenantId: string,
      rawReviews: unknown,
    ): Promise<ShopAppIngestSummary> {
      if (!Array.isArray(rawReviews) || rawReviews.length > SHOP_APP_INGEST_MAX_REVIEWS) {
        throw new ReviewError("invalid_command", { reason: "invalid_shop_app_reviews" });
      }
      await withTenantTransaction(pool, tenantId, (db) => assertTenantActive(db, tenantId));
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
        if (seen.has(row.sourceId)) {
          skippedDuplicate += 1;
          continue;
        }
        seen.add(row.sourceId);
        rows.push(row);
      }
      if (rows.length === 0) {
        return { imported: 0, skippedTombstoned: 0, skippedDuplicate, invalid };
      }
      const fileHash = createHash("sha256")
        .update(`shop_app:${now.toISOString()}:${randomUUID()}:${JSON.stringify(rows)}`, "utf8")
        .digest("hex");
      const report = await importer.importNormalizedRows(tenantId, {
        source: SHOP_APP_SOURCE,
        fileHash,
        rows,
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
