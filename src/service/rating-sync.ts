import type pg from "pg";
import type { Clock } from "../domain/deadline.ts";
import { withTenantTransaction, type Db } from "../store/db.ts";
import { DEFAULT_OUTBOX_LIST_LIMIT, maxOpenOutboxId, type OutboxJob } from "../store/outbox.ts";
import { productSummary } from "../store/public.ts";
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
   * Reads the published summary, writes it to the host, and only then records the receipt
   * (`synced_value`, `synced_at`, `rating_sync_log`). Serialized per (tenant, product) so a stale
   * summary can never overwrite a newer one at the host. Without `writeHostMetafields` nothing
   * is recorded as synced.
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

async function persistSummary(
  db: Db,
  input: {
    readonly tenantId: string;
    readonly productId: string;
    readonly average: number | null;
    readonly count: number;
    readonly histogram: readonly number[];
    readonly now: Date;
  },
): Promise<void> {
  await db.query(
    `insert into product_rating_summary
       (tenant_id, product_id, variant_id, average, count, histogram, computed_at)
     values ($1, $2, null, $3, $4, $5, $6)
     on conflict (tenant_id, product_id) where variant_id is null do update set
       average = excluded.average,
       count = excluded.count,
       histogram = excluded.histogram,
       computed_at = excluded.computed_at`,
    [input.tenantId, input.productId, input.average ?? 0, input.count, input.histogram, input.now],
  );
}

async function recordSyncReceipt(
  db: Db,
  payload: HostMetafieldWritePayload,
  now: Date,
): Promise<void> {
  await db.query(
    `update product_rating_summary set synced_value = $3, synced_at = $4
     where tenant_id = $1 and product_id = $2 and variant_id is null`,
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

  function syncProductRating(
    tenantId: string,
    productId: string,
  ): Promise<HostMetafieldWritePayload> {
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
        await persistSummary(db, {
          tenantId,
          productId,
          average: summary.average,
          count: summary.count,
          histogram: [
            summary.histogram["1"],
            summary.histogram["2"],
            summary.histogram["3"],
            summary.histogram["4"],
            summary.histogram["5"],
          ],
          now,
        });
        if (deps.writeHostMetafields) {
          await deps.writeHostMetafields(payload);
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
            await runGroup(group, () => syncProductRating(tenantId, productId));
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
