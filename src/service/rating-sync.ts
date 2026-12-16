import type pg from "pg";
import type { Clock } from "../domain/deadline.ts";
import { withTenantTransaction } from "../store/db.ts";
import { productSummary } from "../store/public.ts";
import type { ReviewCore } from "./review-core.ts";

export const REVALIDATE_TAG_CHUNK_SIZE = 20;

export interface HostMetafieldWritePayload {
  readonly tenantId: string;
  readonly productId: string;
  /** Shopify standard `rating` JSON shape with string values (DESIGN-reviews.md §2.4). */
  readonly ratingJson: string;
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
  readonly purgeCdn?: (surrogateKeys: readonly string[]) => Promise<void>;
  readonly revalidateStorefront?: (tags: readonly string[]) => Promise<void>;
}

export interface RatingSyncService {
  syncProductRating(tenantId: string, productId: string): Promise<HostMetafieldWritePayload>;
  drainOutbox(tenantId: string): Promise<number>;
  revalidateTagsInChunks(tags: readonly string[]): Promise<number>;
}

export function createRatingSyncService(deps: RatingSyncServiceDeps): RatingSyncService {
  const { pool, clock, core } = deps;

  async function syncProductRating(
    tenantId: string,
    productId: string,
  ): Promise<HostMetafieldWritePayload> {
    const now = clock.now();
    const payload = await withTenantTransaction(pool, tenantId, async (db) => {
      const summary = await productSummary(db, tenantId, productId);
      const avg = summary.average ?? 0;
      const ratingJson = JSON.stringify({
        value: avg.toFixed(1),
        scale_min: "1.0",
        scale_max: "5.0",
      });
      const histogram = [
        summary.histogram["1"],
        summary.histogram["2"],
        summary.histogram["3"],
        summary.histogram["4"],
        summary.histogram["5"],
      ];
      await db.query(
        `insert into product_rating_summary
           (tenant_id, product_id, variant_id, average, count, histogram, computed_at, synced_value, synced_at)
         values ($1, $2, null, $3, $4, $5, $6, $7, $6)
         on conflict (tenant_id, product_id) where variant_id is null do update set
           average = excluded.average,
           count = excluded.count,
           histogram = excluded.histogram,
           computed_at = excluded.computed_at,
           synced_value = excluded.synced_value,
           synced_at = excluded.synced_at`,
        [tenantId, productId, avg, summary.count, histogram, now, ratingJson],
      );
      const hostRow = await db.query<{ host: "shopify" | "commerce" }>(
        "select host from tenant where id = $1",
        [tenantId],
      );
      await db.query(
        `insert into rating_sync_log (tenant_id, product_id, host, rating_json, rating_count, synced_at)
         values ($1, $2, $3, $4, $5, $6)`,
        [tenantId, productId, hostRow.rows[0]?.host ?? "shopify", ratingJson, summary.count, now],
      );
      return {
        tenantId,
        productId,
        ratingJson,
        ratingCount: summary.count,
      };
    });

    await deps.writeHostMetafields?.(payload);
    return payload;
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

    async drainOutbox(tenantId) {
      const jobs = await core.outbox(tenantId, { open: true });
      if (jobs.length === 0) return 0;

      const syncedProducts = new Set<string>();
      const widgetProducts = new Set<string>();
      const cdnKeys: string[] = [];
      const revalidateTags: string[] = [];
      const doneIds: string[] = [];

      for (const job of jobs) {
        if (job.kind === "sync_rating" && job.productId) {
          if (!syncedProducts.has(job.productId)) {
            await syncProductRating(tenantId, job.productId);
            syncedProducts.add(job.productId);
          }
        } else if (job.kind === "rewrite_widget_metafield" && job.productId) {
          if (!widgetProducts.has(job.productId)) {
            await deps.writeWidgetMetafield?.({ tenantId, productId: job.productId });
            widgetProducts.add(job.productId);
          }
        } else if (job.kind === "purge_cdn") {
          cdnKeys.push(`review:${job.reviewId}`);
          if (job.productId) cdnKeys.push(`product:${job.productId}`);
        } else if (job.kind === "revalidate_storefront") {
          revalidateTags.push(`review:${job.reviewId}`);
          if (job.productId) revalidateTags.push(`product:${job.productId}`);
        }
        doneIds.push(job.id);
      }

      if (cdnKeys.length > 0) {
        await deps.purgeCdn?.([...new Set(cdnKeys)]);
      }
      if (revalidateTags.length > 0) {
        await revalidateTagsInChunks(revalidateTags);
      }
      await core.markOutboxDone(tenantId, doneIds);
      return doneIds.length;
    },
  };
}
