import type pg from "pg";
import type { Clock } from "../domain/deadline.ts";
import { withTenantTransaction, type Db } from "../store/db.ts";
import {
  DEFAULT_OUTBOX_LIST_LIMIT,
  isInstallationOutboxWorkWanted,
  maxOpenOutboxId,
  recordOutboxFailure,
  storeCacheTag,
  type OutboxCause,
  type OutboxJob,
  type OutboxKind,
} from "../store/outbox.ts";
import { activeProfileRevision } from "../store/profiles.ts";
import { queryProductGroupRollup } from "../store/product-groups.ts";
import { productSummary } from "../store/public.ts";
import {
  lockTenantLifecycle,
  lockTenantStateWithGeneration,
  readTenantStateWithGeneration,
  type TenantStateWithGeneration,
} from "../store/tenants.ts";
import { createProductQueue } from "./product-queue.ts";
import type { ReviewCore } from "./review-core.ts";
import { createShadowRatingSyncCallbacks } from "./shadow-fence.ts";

export const REVALIDATE_TAG_CHUNK_SIZE = 20;
const MAX_DRAIN_PAGES = 5;
const CACHE_INVALIDATION_KINDS: ReadonlySet<OutboxKind> = new Set([
  "purge_cdn",
  "revalidate_storefront",
]);

export interface HostMetafieldWritePayload {
  readonly tenantId: string;
  readonly productId: string;
  /**
   * Shopify standard `rating` JSON shape with string values (DESIGN-reviews.md §2.4), or `null`
   * when the product has no published reviews: the host must clear `reviews.rating`, because a
   * `"0.0"` value is outside the 1.0–5.0 scale and invalid.
   */
  readonly ratingJson: string | null;
  readonly ratingCount: number;
}

export interface RatingSyncServiceDeps {
  readonly pool: pg.Pool;
  readonly clock: Clock;
  readonly core: Pick<ReviewCore, "outbox" | "markOutboxDone">;
  /**
   * Writes the product's rating to the host. `confirmSend` resolves to whether the write is
   * still wanted. A writer that waits before it sends must ask right before each request, and
   * resolve to `false` without sending when the answer is no.
   */
  readonly writeHostMetafields?: (
    payload: HostMetafieldWritePayload,
    options?: { readonly confirmSend?: () => Promise<boolean> },
  ) => Promise<boolean | void>;
  /** Writes the product's widget data to the host. `confirmSend` is as for `writeHostMetafields`. */
  readonly writeWidgetMetafield?: (input: {
    readonly tenantId: string;
    readonly productId: string;
    readonly confirmSend?: () => Promise<boolean>;
  }) => Promise<boolean | void>;
  readonly purgeCdn?: ((surrogateKeys: readonly string[]) => Promise<void>) & {
    readonly maxTagsPerRequest?: number;
  };
  readonly revalidateStorefront?: (tags: readonly string[]) => Promise<void>;
  /**
   * Rewrites host copies of a product's review content after an erasure or a change to a
   * published review. Runs with the product's `rewrite_widget_metafield` jobs, which stay open
   * until it resolves, and when it resolves to `false`. `confirmSend` resolves to whether the
   * rewrite is still wanted, as for `writeWidgetMetafield`. A caller that holds a transaction of
   * this pool for the tenant passes its client, so the check takes no second connection.
   */
  readonly onProductSynced?: (
    tenantId: string,
    productId: string,
    confirmSend?: (db?: Db) => Promise<boolean>,
  ) => Promise<boolean | void>;
  /**
   * Which reviews the host rating counts. `product` (default) is the product's own published
   * reviews. `group_rollup` is the deduplicated rollup over the product's review groups, and a
   * synced product then queues a sync for each same-tenant sibling that shares a group. Every
   * 1 to 5 star review counts in both.
   */
  readonly ratingScope?: "product" | "group_rollup";
  /** When enabled, fences all host metafield, Shop App sync, CDN purge, and revalidation writes through the shadow sink. */
  readonly shadowMode?: boolean;
  readonly shadowSinkUrl?: string;
  readonly shadowFetch?: typeof fetch;
  readonly shadowLog?: (line: string) => void;
}

export interface RatingSyncService {
  /**
   * Reads the live published summary, writes it to the host, and only then records the receipt
   * (`product_rating_sync_state`, `rating_sync_log`). Serialized per (tenant, product) so a stale
   * summary can never overwrite a newer one at the host. Without `writeHostMetafields` nothing
   * is recorded as synced.
   *
   * The sync belongs to the installation that was active when it was called. If the tenant was
   * uninstalled, redacted or reinstalled while the sync waited its turn, the host is not written.
   * If that happened while the host write was in flight, no receipt is recorded, so a late host
   * response cannot write rows back after redaction, and a drain keeps the job open. The host
   * write holds no tenant row lock.
   */
  syncProductRating(tenantId: string, productId: string): Promise<HostMetafieldWritePayload>;
  /**
   * Attempts open jobs oldest first through the newest job open at drain start; marks only
   * succeeded groups done and rethrows the first failure so retries resume cleanly.
   *
   * A page of jobs belongs to the installation that was active before the page was read. If the
   * tenant was uninstalled, redacted or reinstalled since, the host is not written for the
   * page's rating and widget jobs and they stay open, unless a redaction closed them. The same
   * holds for a job whose host write was in flight when that happened. The next drain of an
   * active tenant attempts the open ones again.
   *
   * With `onlyCacheInvalidations`, only `purge_cdn` and `revalidate_storefront` jobs are drawn;
   * rating and widget jobs are neither attempted nor closed, so a redaction's cache drain cannot
   * close a reinstalled installation's host jobs. Cache-only drains keep their own resume
   * cursor, so they never move the cursor of a full drain.
   */
  drainOutbox(
    tenantId: string,
    options?: { readonly onlyCacheInvalidations?: boolean },
  ): Promise<number>;
  revalidateTagsInChunks(tags: readonly string[]): Promise<number>;
}

function shopifyRatingJson(average: number | null): string | null {
  if (average === null) return null;
  return JSON.stringify({ value: average.toFixed(1), scale_min: "1.0", scale_max: "5.0" });
}

/**
 * Queues a `rewrite_widget_metafield` job for each product that has a published review, so the
 * widget metafield is rewritten after a change that is not a review decision (Q&A, attributes, AI
 * summary, widget settings). One statement.
 *
 * The outbox row needs a review, so the job hangs on the product's most recently published one,
 * with cause `publish`: a drain then runs only `writeWidgetMetafield`, not the Shop App rewrite.
 * For named products the job may hang on an unpublished or erased review when none is published,
 * so erasing or hiding Q&A on such a product still scrubs the metafield. Like any other job, it
 * closes when the drain confirms the write, so it never holds back an erasure for good. A product
 * with no such review gets no job, and neither does one that already has an open
 * `rewrite_widget_metafield` job. Two concurrent calls can both pass that check; the drain handles
 * the pair as one group. Returns the number of jobs queued.
 *
 * With `allReviewedProducts`, the `limit` products with the most recent publication come first.
 */
export async function enqueueWidgetRefresh(
  db: Db,
  tenantId: string,
  target: readonly string[] | { readonly allReviewedProducts: true; readonly limit: number },
  now: Date,
  reason: string,
): Promise<number> {
  const productIds = Array.isArray(target) ? (target as readonly string[]) : null;
  const limit = productIds ? null : (target as { limit: number }).limit;
  if (productIds?.length === 0) return 0;
  // Tenant row first. An uninstalled, redacting or redacted shop gets no new job.
  if ((await lockTenantLifecycle(db, tenantId)) !== "active") return 0;
  const result = await db.query(
    `with latest as (
       select distinct on (r.product_id) r.product_id, r.id as review_id, r.published_at
       from review r
       where r.tenant_id = $1::uuid and r.subject_kind = 'product' and r.product_id is not null
         and (($2::text[] is null and r.state = 'published')
           or ($2::text[] is not null and r.product_id = any($2::text[])
             and r.state in ('published', 'unpublished', 'erased')))
       order by r.product_id, (r.state = 'published') desc, r.published_at desc nulls last,
         r.id desc
     ), chosen as (
       select l.product_id, l.review_id, l.published_at from latest l
       where not exists (
         select 1 from outbox o
         where o.tenant_id = $1::uuid and o.kind = 'rewrite_widget_metafield'
           and o.product_id = l.product_id and o.done_at is null
       )
       order by l.published_at desc nulls last, l.product_id
       limit $5::int
     )
     insert into outbox (tenant_id, review_id, kind, product_id, cause, payload, created_at)
     select $1::uuid, c.review_id, 'rewrite_widget_metafield', c.product_id, 'publish',
       jsonb_build_object('reviewId', c.review_id, 'productId', c.product_id, 'cause', 'publish',
         'decisionId', null, 'refresh', $3::text),
       $4::timestamptz
     from chosen c
     order by c.published_at desc nulls last, c.product_id`,
    [tenantId, productIds, reason, now, limit],
  );
  return result.rowCount ?? 0;
}

/**
 * Queues a `sync_rating` job for each same-tenant product that shares a review group with
 * `productId`, up to 100, except one that already has an open `sync_rating` job. The jobs hang on
 * the triggering job's review and carry `fanoutFrom`, which the drain never fans out again.
 * One statement. Returns the number queued.
 */
export async function enqueueSiblingRatingSync(
  db: Pick<Db, "query">,
  tenantId: string,
  productId: string,
  anchor: { readonly reviewId: string; readonly cause: OutboxCause },
  now: Date,
): Promise<number> {
  const result = await db.query(
    `insert into outbox (tenant_id, review_id, kind, product_id, cause, payload, created_at)
     select $1::uuid, $3::uuid, 'sync_rating', s.product_id, $4::text,
       jsonb_build_object('reviewId', $3::uuid, 'productId', s.product_id, 'cause', $4::text,
         'decisionId', null, 'fanoutFrom', $2::text),
       $5::timestamptz
     from (
       select distinct sib.product_id
       from product_review_group_member own
       join product_review_group_member sib
         on sib.tenant_id = own.tenant_id and sib.group_id = own.group_id
       where own.tenant_id = $1::uuid and own.product_id = $2::text and sib.product_id <> $2::text
       order by sib.product_id
       limit 100
     ) s
     where not exists (
       select 1 from outbox o
       where o.tenant_id = $1::uuid and o.kind = 'sync_rating'
         and o.product_id = s.product_id and o.done_at is null
     )
     order by s.product_id`,
    [tenantId, productId, anchor.reviewId, anchor.cause, now],
  );
  return result.rowCount ?? 0;
}

function stringArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const out = value.filter((v): v is string => typeof v === "string" && v.length > 0);
  return out.length > 0 ? out : null;
}

function subjectTag(tenantId: string, job: OutboxJob): string {
  return job.productId === null ? storeCacheTag(tenantId) : `product:${job.productId}`;
}

function purgeKeysFor(tenantId: string, job: OutboxJob): string[] {
  return (
    stringArray(job.payload.surrogateKeys) ?? [`review:${job.reviewId}`, subjectTag(tenantId, job)]
  );
}

function revalidateTagsFor(tenantId: string, job: OutboxJob): string[] {
  return [`review:${job.reviewId}`, subjectTag(tenantId, job)];
}

/** Whether the tenant was active at both reads, with no uninstall, redaction or reinstall between. */
function sameInstallation(
  before: TenantStateWithGeneration | undefined,
  after: TenantStateWithGeneration | undefined,
): boolean {
  return (
    before?.state === "active" &&
    after?.state === "active" &&
    after.lifecycleGeneration === before.lifecycleGeneration
  );
}

async function recordSyncReceipt(
  db: Db,
  payload: HostMetafieldWritePayload,
  now: Date,
): Promise<void> {
  await db.query(
    `insert into product_rating_sync_state (tenant_id, product_id, synced_value, synced_at)
     values ($1, $2, $3, $4)
     on conflict (tenant_id, product_id) do update set
       synced_value = excluded.synced_value,
       synced_at = excluded.synced_at`,
    [payload.tenantId, payload.productId, payload.ratingJson, now],
  );
  const hostRow = await db.query<{ host: "shopify" | "commerce" }>(
    "select host from tenant where id = $1",
    [payload.tenantId],
  );
  await db.query(
    `insert into rating_sync_log (tenant_id, product_id, host, rating_json, rating_count, synced_at)
     values ($1, $2, $3, $4, $5, $6)`,
    [
      payload.tenantId,
      payload.productId,
      hostRow.rows[0]?.host ?? "shopify",
      payload.ratingJson ?? "",
      payload.ratingCount,
      now,
    ],
  );
}

function throttleRetryMs(error: unknown): number | null {
  if (!error || typeof error !== "object") return null;
  const candidate = error as { throttled?: unknown; retryAfterMs?: unknown };
  if (candidate.throttled !== true && typeof candidate.retryAfterMs !== "number") return null;
  const ms =
    typeof candidate.retryAfterMs === "number" &&
    Number.isFinite(candidate.retryAfterMs) &&
    candidate.retryAfterMs > 0
      ? candidate.retryAfterMs
      : 5_000;
  return Math.min(300_000, Math.max(1_000, Math.ceil(ms)));
}

export function createRatingSyncService(rawDeps: RatingSyncServiceDeps): RatingSyncService {
  const deps: RatingSyncServiceDeps = rawDeps.shadowMode
    ? {
        ...rawDeps,
        ...createShadowRatingSyncCallbacks({
          ...(rawDeps.shadowSinkUrl ? { sinkUrl: rawDeps.shadowSinkUrl } : {}),
          ...(rawDeps.shadowFetch ? { fetchImpl: rawDeps.shadowFetch } : {}),
          ...(rawDeps.shadowLog ? { log: rawDeps.shadowLog } : {}),
        }),
      }
    : rawDeps;
  const { pool, clock, core } = deps;
  const serialized = createProductQueue();
  const pendingDrains = new Map<string, { afterId: string; throughId: string }>();
  const pendingCacheDrains = new Map<string, { afterId: string; throughId: string }>();
  const throttledUntil = new Map<string, number>();
  const groupRollup = deps.ratingScope === "group_rollup";

  /** The rating the host shows: the product's own, or the deduplicated group rollup. */
  async function ratingFor(
    db: Db,
    tenantId: string,
    productId: string,
  ): Promise<{ average: number | null; count: number }> {
    if (!groupRollup) return productSummary(db, tenantId, productId);
    const { rollup } = await queryProductGroupRollup(db, tenantId, productId);
    // Rounded to two places like `productSummary`, so a product in no group reads the same.
    return {
      average: rollup.averageRating === null ? null : Math.round(rollup.averageRating * 100) / 100,
      count: rollup.publishedCount,
    };
  }

  function isTenantThrottled(tenantId: string): boolean {
    const until = throttledUntil.get(tenantId);
    if (until === undefined) return false;
    if (clock.now().getTime() < until) return true;
    throttledUntil.delete(tenantId);
    return false;
  }

  /**
   * Whether a host write for the installation `expected` is still wanted: the tenant is still at
   * that installation and, with `jobIds`, one of those outbox jobs is still open.
   */
  function checkOutboxStillWanted(
    tenantId: string,
    expected: TenantStateWithGeneration | undefined,
    jobIds?: readonly string[],
    db?: Pick<Db, "query">,
  ): Promise<boolean> {
    if (expected?.state !== "active") return Promise.resolve(false);
    const { lifecycleGeneration } = expected;
    const ask = (client: Pick<Db, "query">) =>
      isInstallationOutboxWorkWanted(client, tenantId, lifecycleGeneration, jobIds ?? null);
    return db ? ask(db) : withTenantTransaction(pool, tenantId, ask);
  }

  /**
   * The sync for the installation `expected`, which the caller read before any wait. `synced`
   * is false when the host write was skipped because it is no longer wanted, or when the tenant
   * left that installation during the host write, or when the tenant's active profile turns
   * metafield sync off: then nothing is written or recorded and the job stays open, so turning
   * sync back on lets the next drain write every rating that changed meanwhile.
   */
  function syncForInstallation(
    tenantId: string,
    productId: string,
    expected: TenantStateWithGeneration | undefined,
    openJobIds?: readonly string[],
  ): Promise<{ readonly payload: HostMetafieldWritePayload; readonly synced: boolean }> {
    return serialized(tenantId, productId, async () => {
      const confirmSend = async (db?: Pick<Db, "query">) => {
        const ask = async (client: Pick<Db, "query">) =>
          (await checkOutboxStillWanted(tenantId, expected, openJobIds, client)) &&
          (await activeProfileRevision(client, tenantId))?.profile.widgets.metafieldSyncEnabled !==
            false;
        return db ? ask(db) : withTenantTransaction(pool, tenantId, ask);
      };

      // Tx 1: read current rating snapshot under advisory lock and release the DB connection
      // BEFORE executing the external Shopify/Commerce HTTP call.
      const prepared = await withTenantTransaction(pool, tenantId, async (db) => {
        await db.query(
          `select pg_advisory_xact_lock(hashtextextended($1::text || ':rating_sync:' || $2, 0))`,
          [tenantId, productId],
        );
        const { average, count } = await ratingFor(db, tenantId, productId);
        const payload: HostMetafieldWritePayload = {
          tenantId,
          productId,
          ratingJson: shopifyRatingJson(average),
          ratingCount: count,
        };
        if (!deps.writeHostMetafields) return { payload, shouldSend: false, noWriter: true };
        const wanted = await confirmSend(db);
        return { payload, shouldSend: wanted, noWriter: false };
      });
      if (prepared.noWriter) return { payload: prepared.payload, synced: true };
      if (!prepared.shouldSend) return { payload: prepared.payload, synced: false };

      if (
        (await deps.writeHostMetafields!(prepared.payload, {
          confirmSend: () => confirmSend(),
        })) === false
      ) {
        return { payload: prepared.payload, synced: false };
      }

      // Tx 2: verify installation generation has not changed during the HTTP call and record receipt.
      return withTenantTransaction(pool, tenantId, async (db) => {
        await db.query(
          `select pg_advisory_xact_lock(hashtextextended($1::text || ':rating_sync:' || $2, 0))`,
          [tenantId, productId],
        );
        if (!sameInstallation(expected, await lockTenantStateWithGeneration(db, tenantId))) {
          return { payload: prepared.payload, synced: false };
        }
        await recordSyncReceipt(db, prepared.payload, clock.now());
        return { payload: prepared.payload, synced: true };
      });
    });
  }

  async function syncProductRating(
    tenantId: string,
    productId: string,
  ): Promise<HostMetafieldWritePayload> {
    const expected = await readTenantStateWithGeneration(pool, tenantId);
    return (await syncForInstallation(tenantId, productId, expected)).payload;
  }

  async function revalidateTagsInChunks(tags: readonly string[]): Promise<number> {
    const unique = [...new Set(tags)];
    let batches = 0;
    for (let i = 0; i < unique.length; i += REVALIDATE_TAG_CHUNK_SIZE) {
      const chunk = unique.slice(i, i + REVALIDATE_TAG_CHUNK_SIZE);
      await deps.revalidateStorefront?.(chunk);
      batches++;
    }
    return batches;
  }

  return {
    syncProductRating,
    revalidateTagsInChunks,

    async drainOutbox(tenantId, options) {
      const failures: unknown[] = [];
      const onlyCacheInvalidations = options?.onlyCacheInvalidations === true;

      async function drainPage(
        page: readonly OutboxJob[],
        expected: TenantStateWithGeneration | undefined,
      ): Promise<number> {
        const jobs = onlyCacheInvalidations
          ? page.filter((job) => CACHE_INVALIDATION_KINDS.has(job.kind))
          : page;
        const doneIds: string[] = [];

        /** `fn` resolves to false when it skipped the group, whose jobs then stay open. Returns true if throttled. */
        async function runGroup(
          group: readonly OutboxJob[],
          fn: (ids: readonly string[]) => Promise<boolean>,
        ): Promise<boolean> {
          if (group.length === 0) return false;
          const ids = group.map((job) => job.id);
          try {
            if (await fn(ids)) doneIds.push(...ids);
            return false;
          } catch (error) {
            failures.push(error);
            await withTenantTransaction(pool, tenantId, (db) =>
              recordOutboxFailure(db, tenantId, ids),
            ).catch(() => undefined);
            const retryMs = throttleRetryMs(error);
            if (retryMs !== null) {
              throttledUntil.set(tenantId, clock.now().getTime() + retryMs);
              return true;
            }
            return false;
          }
        }
        async function runTagBatches(
          group: readonly OutboxJob[],
          tagsFor: (job: OutboxJob) => string[],
          send: (tags: readonly string[]) => Promise<void>,
          limit: number,
        ) {
          const confirmed = new Set<string>();
          const batch = new Set<string>();
          async function flush() {
            await send([...batch]);
            for (const tag of batch) confirmed.add(tag);
            batch.clear();
          }

          try {
            for (const job of group) {
              const tags = [...new Set(tagsFor(job))].filter(
                (tag) => !confirmed.has(tag) && !batch.has(tag),
              );
              if (batch.size && batch.size + tags.length > limit) await flush();
              for (const tag of tags) {
                batch.add(tag);
                if (batch.size === limit) await flush();
              }
            }
            if (batch.size) await flush();
          } catch (error) {
            failures.push(error);
          }

          for (const job of group) {
            if (tagsFor(job).every((tag) => confirmed.has(tag))) doneIds.push(job.id);
          }
        }

        function byProduct(kind: OutboxJob["kind"]): Map<string, OutboxJob[]> {
          const map = new Map<string, OutboxJob[]>();
          for (const job of jobs) {
            if (job.kind !== kind || job.productId === null) continue;
            const group = map.get(job.productId);
            if (group) group.push(job);
            else map.set(job.productId, [job]);
          }
          return map;
        }
        const ofKind = (kind: OutboxJob["kind"]) => jobs.filter((j) => j.kind === kind);

        for (const job of jobs) {
          const productScoped =
            job.kind === "sync_rating" || job.kind === "rewrite_widget_metafield";
          if (productScoped && job.productId === null) {
            doneIds.push(job.id);
          }
        }

        const {
          writeHostMetafields,
          writeWidgetMetafield,
          onProductSynced,
          purgeCdn,
          revalidateStorefront,
        } = deps;
        if (writeHostMetafields && !isTenantThrottled(tenantId)) {
          for (const [productId, group] of byProduct("sync_rating")) {
            const throttled = await runGroup(group, async (ids) => {
              const { synced } = await syncForInstallation(tenantId, productId, expected, ids);
              // A job that a fan-out queued never fans out again, so siblings cannot loop.
              const origin = group.find((job) => typeof job.payload.fanoutFrom !== "string");
              if (synced && groupRollup && origin) {
                // Inside the group, so a failed fan-out leaves the jobs open for the next drain.
                await withTenantTransaction(pool, tenantId, async (db) => {
                  // Tenant row first: an ended shop queues no sibling jobs.
                  if ((await lockTenantLifecycle(db, tenantId)) !== "active") return 0;
                  return enqueueSiblingRatingSync(
                    db,
                    tenantId,
                    productId,
                    { reviewId: origin.reviewId, cause: origin.cause },
                    clock.now(),
                  );
                });
              }
              return synced;
            });
            if (throttled) break;
          }
        }
        if ((writeWidgetMetafield || onProductSynced) && !isTenantThrottled(tenantId)) {
          for (const [productId, all] of byProduct("rewrite_widget_metafield")) {
            const changed = all.filter(
              (job) => job.cause === "erase" || job.cause === "publish_revision",
            );
            const synced = changed.length > 0 ? onProductSynced : undefined;
            const confirmOpen = (ids: readonly string[]) => (db?: Db) =>
              checkOutboxStillWanted(tenantId, expected, ids, db);
            const throttled = await runGroup(writeWidgetMetafield ? all : changed, async (ids) => {
              const confirmSend = confirmOpen(ids);
              if (!(await confirmSend())) return false;
              const written = await writeWidgetMetafield?.({ tenantId, productId, confirmSend });
              if (written === false) return false;
              if (!synced) return confirmSend();
              const confirmChanged = confirmOpen(changed.map((job) => job.id));
              if (!(await confirmChanged())) return false;
              if ((await synced(tenantId, productId, confirmChanged)) === false) return false;
              return confirmChanged();
            });
            if (throttled) break;
          }
        }
        if (purgeCdn) {
          await runTagBatches(
            ofKind("purge_cdn"),
            (job) => purgeKeysFor(tenantId, job),
            purgeCdn,
            purgeCdn.maxTagsPerRequest ?? Infinity,
          );
        }
        if (revalidateStorefront) {
          await runTagBatches(
            ofKind("revalidate_storefront"),
            (job) => revalidateTagsFor(tenantId, job),
            revalidateStorefront,
            REVALIDATE_TAG_CHUNK_SIZE,
          );
        }

        if (doneIds.length > 0) await core.markOutboxDone(tenantId, doneIds);
        return doneIds.length;
      }

      const resumeCursors = onlyCacheInvalidations ? pendingCacheDrains : pendingDrains;
      const pending = resumeCursors.get(tenantId);
      const throughId =
        pending?.throughId ??
        (await withTenantTransaction(pool, tenantId, (db) => maxOpenOutboxId(db, tenantId)));
      let done = 0;
      let afterId = pending?.afterId;
      for (let page = 0; page < MAX_DRAIN_PAGES; page++) {
        const expected = await readTenantStateWithGeneration(pool, tenantId);
        const jobs = await core.outbox(tenantId, {
          open: true,
          throughId,
          ...(afterId === undefined ? {} : { afterId }),
        });
        if (jobs.length > 0) done += await drainPage(jobs, expected);
        afterId = jobs.at(-1)?.id;
        if (!afterId || afterId === throughId || jobs.length < DEFAULT_OUTBOX_LIST_LIMIT) {
          resumeCursors.delete(tenantId);
          break;
        }
        resumeCursors.set(tenantId, { afterId, throughId });
      }
      if (failures.length > 0) throw failures[0];
      return done;
    },
  };
}
