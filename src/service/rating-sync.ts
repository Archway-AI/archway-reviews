import type pg from "pg";
import type { Clock } from "../domain/deadline.ts";
import { withTenantTransaction, type Db } from "../store/db.ts";
import { DEFAULT_OUTBOX_LIST_LIMIT, maxOpenOutboxId, type OutboxJob } from "../store/outbox.ts";
import { productSummary } from "../store/public.ts";
import type { ReviewCore } from "./review-core.ts";

export const REVALIDATE_TAG_CHUNK_SIZE = 20;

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
   * Rewrites host copies of a product's review content after an erasure. Runs with the product's
   * `rewrite_widget_metafield` jobs, which stay open until it resolves.
   */
  readonly onProductErased?: (tenantId: string, productId: string) => Promise<void>;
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
   * Runs open outbox jobs and acknowledges only those whose external callback actually ran and
   * resolved. Jobs whose callback is not configured, or whose callback failed, stay pending.
   * Returns the number of jobs acknowledged; rethrows the first callback failure after acking the
   * jobs that did succeed.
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

/** Surrogate keys from the job (`store` for store reviews), falling back to derived keys. */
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
      // The log column is NOT NULL; an empty string records "metafield cleared".
      payload.ratingJson ?? "",
      payload.ratingCount,
      now,
    ],
  );
}

export function createRatingSyncService(deps: RatingSyncServiceDeps): RatingSyncService {
  const { pool, clock, core } = deps;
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

  function syncProductRating(
    tenantId: string,
    productId: string,
  ): Promise<HostMetafieldWritePayload> {
    return serialized(`${tenantId}\0${productId}`, () =>
      // The transaction (and its advisory lock) spans the summary read, the host write and the
      // receipt, so a concurrent sync of the same product cannot interleave. A rejected host
      // write rolls everything back: no receipt, no `synced_value`.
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

    /**
     * Reads the open jobs one bounded page at a time, oldest first, so a large backlog is never
     * held in memory at once. Every page is attempted on every drain, so a job that keeps failing
     * cannot hold back the jobs behind it. A drain stops at the newest job that was open when it
     * started, so a tenant whose jobs keep arriving cannot hold the shared worker.
     */
    async drainOutbox(tenantId, options) {
      const failures: unknown[] = [];

      async function drainPage(jobs: readonly OutboxJob[]): Promise<number> {
        const doneIds: string[] = [];

        /** Runs `fn` once for a group of jobs; acks the group only if it resolves. */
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
              // Keep each job in one request when it fits. Larger jobs must confirm every chunk.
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

        // Product-less rating/widget jobs have no external effect to wait for.
        // When a tenant is uninstalled (`skipHostMetafields`), host-side metafield writes can no
        // longer authenticate against the uninstalled store, so acknowledge ONLY those host-only
        // jobs while still executing & confirming CDN purges and storefront revalidation.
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
          onProductErased,
          purgeCdn,
          revalidateStorefront,
        } = deps;
        if (!options?.skipHostMetafields && writeHostMetafields) {
          for (const [productId, group] of byProduct("sync_rating")) {
            await runGroup(group, () => syncProductRating(tenantId, productId));
          }
        }
        if (!options?.skipHostMetafields && (writeWidgetMetafield || onProductErased)) {
          for (const [productId, all] of byProduct("rewrite_widget_metafield")) {
            const erase = all.some((job) => job.cause === "erase") ? onProductErased : undefined;
            // Without a widget writer, only the erase jobs have work to confirm.
            const group = writeWidgetMetafield ? all : all.filter((job) => job.cause === "erase");
            await runGroup(group, async () => {
              await writeWidgetMetafield?.({ tenantId, productId });
              await erase?.(tenantId, productId);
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

      const throughId = await withTenantTransaction(pool, tenantId, (db) =>
        maxOpenOutboxId(db, tenantId),
      );
      let done = 0;
      let afterId: string | undefined;
      for (;;) {
        const jobs = await core.outbox(tenantId, {
          open: true,
          throughId,
          ...(afterId === undefined ? {} : { afterId }),
        });
        if (jobs.length > 0) done += await drainPage(jobs);
        if (jobs.length < DEFAULT_OUTBOX_LIST_LIMIT) break;
        afterId = jobs.at(-1)!.id;
      }
      if (failures.length > 0) throw failures[0];
      return done;
    },
  };
}
