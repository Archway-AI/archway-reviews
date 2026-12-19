import type pg from "pg";
import type { Clock } from "../domain/deadline.ts";
import { withTenantTransaction, type Db } from "../store/db.ts";
import {
  anyOutboxJobOpen,
  DEFAULT_OUTBOX_LIST_LIMIT,
  maxOpenOutboxId,
  type OutboxJob,
} from "../store/outbox.ts";
import { productSummary } from "../store/public.ts";
import {
  lockTenantStateWithGeneration,
  readTenantStateWithGeneration,
  type TenantStateWithGeneration,
} from "../store/tenants.ts";
import { createProductQueue } from "./product-queue.ts";
import type { ReviewCore } from "./review-core.ts";

export const REVALIDATE_TAG_CHUNK_SIZE = 20;
const MAX_DRAIN_PAGES = 5;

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
  readonly writeHostMetafields?: (payload: HostMetafieldWritePayload) => Promise<void>;
  readonly writeWidgetMetafield?: (input: {
    readonly tenantId: string;
    readonly productId: string;
  }) => Promise<void>;
  readonly purgeCdn?: ((surrogateKeys: readonly string[]) => Promise<void>) & {
    readonly maxTagsPerRequest?: number;
  };
  readonly revalidateStorefront?: (tags: readonly string[]) => Promise<void>;
  /**
   * Rewrites host copies of a product's review content after an erasure or a change to a
   * published review. Runs with the product's `rewrite_widget_metafield` jobs, which stay open
   * until it resolves.
   */
  readonly onProductSynced?: (tenantId: string, productId: string) => Promise<void>;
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
   * response cannot write rows back after redaction. The host write holds no tenant row lock.
   */
  syncProductRating(tenantId: string, productId: string): Promise<HostMetafieldWritePayload>;
  /**
   * Attempts open jobs oldest first through the newest job open at drain start; marks only
   * succeeded groups done and rethrows the first failure so retries resume cleanly.
   */
  drainOutbox(
    tenantId: string,
    options?: { readonly skipHostMetafields?: boolean },
  ): Promise<number>;
  revalidateTagsInChunks(tags: readonly string[]): Promise<number>;
}

function shopifyRatingJson(average: number | null): string | null {
  if (average === null) return null;
  return JSON.stringify({ value: average.toFixed(1), scale_min: "1.0", scale_max: "5.0" });
}

function stringArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const out = value.filter((v): v is string => typeof v === "string" && v.length > 0);
  return out.length > 0 ? out : null;
}

function purgeKeysFor(job: OutboxJob): string[] {
  return (
    stringArray(job.payload.surrogateKeys) ?? [
      `review:${job.reviewId}`,
      job.productId === null ? "store" : `product:${job.productId}`,
    ]
  );
}

function revalidateTagsFor(job: OutboxJob): string[] {
  return [`review:${job.reviewId}`, job.productId === null ? "store" : `product:${job.productId}`];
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

export function createRatingSyncService(deps: RatingSyncServiceDeps): RatingSyncService {
  const { pool, clock, core } = deps;
  const serialized = createProductQueue();
  const pendingDrains = new Map<string, { afterId: string; throughId: string }>();

  /**
   * `openJobIds` are the outbox jobs this sync runs for. A redaction closes them, so with none
   * of them still open the sync is no longer wanted and the host is not written.
   */
  async function syncProductRating(
    tenantId: string,
    productId: string,
    openJobIds?: readonly string[],
  ): Promise<HostMetafieldWritePayload> {
    const expected = await readTenantStateWithGeneration(pool, tenantId);
    return serialized(tenantId, productId, () =>
      withTenantTransaction(pool, tenantId, async (db) => {
        await db.query(
          `select pg_advisory_xact_lock(hashtextextended($1::text || ':rating_sync:' || $2, 0))`,
          [tenantId, productId],
        );
        const now = clock.now();
        const summary = await productSummary(db, tenantId, productId);
        const payload: HostMetafieldWritePayload = {
          tenantId,
          productId,
          ratingJson: shopifyRatingJson(summary.average),
          ratingCount: summary.count,
        };
        const { writeHostMetafields } = deps;
        if (!writeHostMetafields) return payload;

        if (!sameInstallation(expected, await readTenantStateWithGeneration(db, tenantId))) {
          return payload;
        }
        if (openJobIds && !(await anyOutboxJobOpen(db, tenantId, openJobIds))) return payload;

        await writeHostMetafields(payload);
        if (sameInstallation(expected, await lockTenantStateWithGeneration(db, tenantId))) {
          await recordSyncReceipt(db, payload, now);
        }
        return payload;
      }),
    );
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

      async function drainPage(jobs: readonly OutboxJob[]): Promise<number> {
        const doneIds: string[] = [];

        async function runGroup(group: readonly OutboxJob[], fn: () => Promise<unknown>) {
          if (group.length === 0) return;
          try {
            await fn();
            for (const job of group) doneIds.push(job.id);
          } catch (error) {
            failures.push(error);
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
          if (productScoped && (job.productId === null || options?.skipHostMetafields)) {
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
        if (!options?.skipHostMetafields && writeHostMetafields) {
          for (const [productId, group] of byProduct("sync_rating")) {
            await runGroup(group, () =>
              syncProductRating(
                tenantId,
                productId,
                group.map((job) => job.id),
              ),
            );
          }
        }
        if (!options?.skipHostMetafields && (writeWidgetMetafield || onProductSynced)) {
          for (const [productId, all] of byProduct("rewrite_widget_metafield")) {
            const changed = all.filter(
              (job) => job.cause === "erase" || job.cause === "publish_revision",
            );
            const synced = changed.length > 0 ? onProductSynced : undefined;
            await runGroup(writeWidgetMetafield ? all : changed, async () => {
              await writeWidgetMetafield?.({ tenantId, productId });
              await synced?.(tenantId, productId);
            });
          }
        }
        if (purgeCdn) {
          await runTagBatches(
            ofKind("purge_cdn"),
            purgeKeysFor,
            purgeCdn,
            purgeCdn.maxTagsPerRequest ?? Infinity,
          );
        }
        if (revalidateStorefront) {
          await runTagBatches(
            ofKind("revalidate_storefront"),
            revalidateTagsFor,
            revalidateStorefront,
            REVALIDATE_TAG_CHUNK_SIZE,
          );
        }

        if (doneIds.length > 0) await core.markOutboxDone(tenantId, doneIds);
        return doneIds.length;
      }

      const pending = pendingDrains.get(tenantId);
      const throughId =
        pending?.throughId ??
        (await withTenantTransaction(pool, tenantId, (db) => maxOpenOutboxId(db, tenantId)));
      let done = 0;
      let afterId = pending?.afterId;
      for (let page = 0; page < MAX_DRAIN_PAGES; page++) {
        const jobs = await core.outbox(tenantId, {
          open: true,
          throughId,
          ...(afterId === undefined ? {} : { afterId }),
        });
        if (jobs.length > 0) done += await drainPage(jobs);
        afterId = jobs.at(-1)?.id;
        if (!afterId || afterId === throughId || jobs.length < DEFAULT_OUTBOX_LIST_LIMIT) {
          pendingDrains.delete(tenantId);
          break;
        }
        pendingDrains.set(tenantId, { afterId, throughId });
      }
      if (failures.length > 0) throw failures[0];
      return done;
    },
  };
}
