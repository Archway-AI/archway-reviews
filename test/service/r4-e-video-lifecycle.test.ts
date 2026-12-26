// Video processing and the shop lifecycle. Every writer that meets shop/redact locks the tenant row
// before the review row, or it deadlocks against a redaction that holds the tenant and then
// reaches the review. A provider webhook for a shop that ended queues no storefront job. Cleanup and erasure keep working for a shop that ended: they only lock.
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  signCloudflareStreamWebhook,
  type VideoProvider,
} from "../../src/domain/video-processing.ts";
import {
  createVideoProcessingService,
  type VideoProcessorAdapter,
} from "../../src/service/video-processing.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { listOutbox } from "../../src/store/outbox.ts";
import { createWorld, type World } from "../support/world.ts";

const webhookSecret = "r4-e-video-webhook-fixture";
const productId = "product-with-video";
const videoBytes = Buffer.from("000000106674797069736f6d00000000", "hex");

async function waitForLockWaiter(pool: pg.Pool): Promise<void> {
  for (let attempt = 0; attempt < 250; attempt++) {
    const { rows } = await pool.query<{ n: number }>(
      `select count(*)::int as n from pg_stat_activity
       where datname = current_database() and wait_event_type = 'Lock' and pid <> pg_backend_pid()`,
    );
    if (rows[0]!.n > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("no backend ever waited on a lock");
}

describe("video processing and the shop lifecycle", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  /** A published review with one published video and, optionally, its stored provider asset. */
  async function fixture(
    asset: "none" | "processing" | "queued_upload" = "none",
    provider: VideoProvider = "cloudflare_stream",
  ) {
    const tenantId = (await w.tenant()).id;
    const reviewId = randomUUID();
    const mediaId = randomUUID();
    const externalAssetId = randomUUID();
    const externalUploadId = `upload-${randomUUID()}`;
    const now = w.clock.now();
    await withTenantTransaction(w.pool, tenantId, async (db) => {
      await db.query(
        `insert into public.review
           (id, tenant_id, subject_kind, product_id, source, collection_method,
            app_verification_status, verification_method, state, current_revision,
            published_revision, published_rating, published_at, submitted_at, created_at,
            updated_at)
         values ($1, $2, 'product', $3, 'onsite', 'unsolicited',
                 'unverified', 'none', 'published', 1, 1, 5, $4, $4, $4, $4)`,
        [reviewId, tenantId, productId, now],
      );
      await db.query(
        `insert into public.review_media (id, tenant_id, review_id, kind, storage_key, status)
         values ($1, $2, $3, 'video', $4, 'published')`,
        [mediaId, tenantId, reviewId, `video-test/${mediaId}`],
      );
      if (asset === "processing") {
        await db.query(
          `insert into public.review_media_video_asset
             (tenant_id, review_id, media_id, provider, external_asset_id, status, created_at, updated_at)
           values ($1, $2, $3, $4, $5, 'processing', $6, $6)`,
          [tenantId, reviewId, mediaId, provider, externalAssetId, now],
        );
      }
      if (asset === "queued_upload") {
        await db.query(
          `insert into public.review_media_video_asset
             (tenant_id, review_id, media_id, provider, external_upload_id, status, created_at, updated_at)
           values ($1, $2, $3, $4, $5, 'queued', $6, $6)`,
          [tenantId, reviewId, mediaId, provider, externalUploadId, now],
        );
      }
    });
    return {
      tenantId,
      reviewId,
      mediaId,
      externalAssetId,
      externalUploadId,
      bytes: videoBytes,
      mimeType: "video/mp4",
    };
  }

  const storedAsset = async (mediaId: string) =>
    (
      await w.pool.query<{ status: string; externalAssetId: string | null }>(
        `select status, external_asset_id as "externalAssetId"
         from public.review_media_video_asset where media_id = $1`,
        [mediaId],
      )
    ).rows[0];

  const serviceOver = (
    pool: pg.Pool,
    adapter: Partial<VideoProcessorAdapter> = {},
    provider: VideoProvider = "cloudflare_stream",
  ) =>
    createVideoProcessingService({
      pool,
      clock: w.clock,
      adapter: {
        provider,
        submitUpload: vi.fn(),
        deleteAsset: vi.fn(async () => {}),
        ...adapter,
      },
      webhookSecrets: { [provider]: webhookSecret },
    });

  const uninstall = (tenantId: string) =>
    w.pool.query("update tenant set uninstalled_at = $2 where id = $1", [tenantId, w.clock.now()]);
  const requestRedaction = (tenantId: string) =>
    w.pool.query("update tenant set uninstalled_at = $2, redact_requested_at = $2 where id = $1", [
      tenantId,
      w.clock.now(),
    ]);

  /**
   * Holds the tenant row as shop/redact does the moment `hold` is called, and once the operation
   * waits on a lock, takes the review row without waiting. That only succeeds when the operation
   * is queued on the tenant row and has not locked the review first.
   */
  async function tenantBeforeReview(
    tenantId: string,
    reviewId: string,
    start: (hold: () => Promise<void>) => Promise<unknown>,
  ): Promise<unknown> {
    const holder = await w.pool.connect();
    let operation: Promise<unknown> | undefined;
    try {
      const hold = async () => {
        await holder.query("begin");
        await holder.query("select 1 from tenant where id = $1 for update", [tenantId]);
      };
      operation = start(hold);
      await waitForLockWaiter(w.pool);
      await holder.query(
        "select 1 from review where tenant_id = $1 and id = $2 for update nowait",
        [tenantId, reviewId],
      );
      await holder.query("commit");
    } finally {
      await holder.query("rollback").catch(() => {});
      holder.release();
      operation?.catch(() => {});
    }
    return operation;
  }

  function readyEvent(externalAssetId: string): Request {
    const body = JSON.stringify({
      uid: externalAssetId,
      readyToStream: true,
      status: { state: "ready" },
      playback: { hls: "https://video.example.com/manifest.m3u8" },
      thumbnail: "https://video.example.com/poster.jpg",
      duration: 1.25,
    });
    const timestamp = Math.floor(w.clock.now().getTime() / 1000);
    return new Request("https://reviews.example.com/webhook", {
      method: "POST",
      headers: { "Webhook-Signature": signCloudflareStreamWebhook(body, webhookSecret, timestamp) },
      body,
    });
  }

  const outboxJobs = (tenantId: string) =>
    withTenantTransaction(w.pool, tenantId, (db) => listOutbox(db, tenantId));

  describe("lock order: the tenant row before the review row", () => {
    it("a provider webhook waits on the tenant row", async () => {
      const media = await fixture("processing");
      const video = serviceOver(w.pool);
      const response = (await tenantBeforeReview(media.tenantId, media.reviewId, async (hold) => {
        await hold();
        return video.handleProviderWebhook("cloudflare_stream", readyEvent(media.externalAssetId));
      })) as Response;
      expect(response.status).toBe(200);
      expect(await storedAsset(media.mediaId)).toMatchObject({ status: "ready" });
    });

    it("a queued-upload reconciliation waits on the tenant row", async () => {
      const media = await fixture("queued_upload", "mux");
      let hold: (() => Promise<void>) | undefined;
      const video = serviceOver(
        w.pool,
        {
          // The provider call runs between the reconciliation's two transactions.
          reconcileUpload: async () => {
            await hold?.();
            return { status: "errored" };
          },
        },
        "mux",
      );
      const changed = await tenantBeforeReview(media.tenantId, media.reviewId, async (held) => {
        hold = held;
        return video.reconcileQueuedUploads(media.tenantId);
      });
      expect(changed).toBe(1);
      expect(await storedAsset(media.mediaId)).toMatchObject({ status: "failed" });
    });

    it("the erasure's second transaction waits on the tenant row", async () => {
      const media = await fixture("processing");
      let hold: (() => Promise<void>) | undefined;
      const video = serviceOver(w.pool, {
        // The provider call runs between the erasure's two transactions.
        deleteAsset: async () => {
          await hold?.();
        },
      });
      const erased = await tenantBeforeReview(media.tenantId, media.reviewId, async (held) => {
        hold = held;
        return video.eraseVideoAssetsForReview(media.tenantId, media.reviewId);
      });
      expect(erased).toEqual({ deleted: 1, pending: 0 });
      expect(await storedAsset(media.mediaId)).toMatchObject({ status: "deleted" });
    });

    it("a submission cleanup takes the tenant row before the review row", async () => {
      const media = await fixture();
      const transactions: string[][] = [];
      const recording = new Proxy(w.pool, {
        get(target, property) {
          if (property !== "connect") {
            const value = Reflect.get(target, property);
            return typeof value === "function" ? value.bind(target) : value;
          }
          return async () => {
            const client = await target.connect();
            const statements: string[] = [];
            transactions.push(statements);
            return new Proxy(client, {
              get(inner, innerProperty) {
                if (innerProperty === "query") {
                  return (...args: [string, ...unknown[]]) => {
                    statements.push(String(args[0]));
                    return (inner.query as (...a: unknown[]) => unknown)(...args);
                  };
                }
                const value = Reflect.get(inner, innerProperty);
                return typeof value === "function" ? value.bind(inner) : value;
              },
            });
          };
        },
      }) as unknown as pg.Pool;
      const deleteAsset = vi.fn(async () => {});
      const video = serviceOver(recording, {
        // The shop ends while the provider holds the upload, so recording the asset is refused.
        submitUpload: async () => {
          await uninstall(media.tenantId);
          return { externalAssetId: media.externalAssetId };
        },
        deleteAsset,
      });

      await expect(video.submitMediaForProcessing(media.tenantId, media)).rejects.toMatchObject({
        code: "illegal_transition",
      });

      // The cleanup still runs for a shop that ended: the provider asset is deleted.
      expect(deleteAsset).toHaveBeenCalledExactlyOnceWith(media.externalAssetId);
      const queued = transactions.find((statements) =>
        statements.some((sql) => sql.includes("insert into public.review_media_video_cleanup")),
      );
      expect(queued).toBeDefined();
      const tenantLock = queued!.findIndex((sql) =>
        /from tenant\s+where id = \$1\s+for share/.test(sql),
      );
      const reviewLock = queued!.findIndex((sql) =>
        /from review\s+where tenant_id = \$1 and id = \$2 for update/.test(sql),
      );
      expect(tenantLock).toBeGreaterThanOrEqual(0);
      expect(reviewLock).toBeGreaterThan(tenantLock);
    });
  });

  describe.each([
    // An uninstalled shop may reinstall, so its asset keeps the provider status. shop/redact
    // deletes the assets, so a redacting shop takes nothing.
    ["uninstalled", uninstall, "ready"],
    ["redacting", requestRedaction, "processing"],
  ])("a shop that is %s", (_, end, assetStatus) => {
    it("queues no storefront job for a provider webhook", async () => {
      const media = await fixture("processing");
      await end(media.tenantId);
      const video = serviceOver(w.pool);

      const response = await video.handleProviderWebhook(
        "cloudflare_stream",
        readyEvent(media.externalAssetId),
      );

      expect(response.status).toBe(200);
      expect(await storedAsset(media.mediaId)).toMatchObject({ status: assetStatus });
      expect(await outboxJobs(media.tenantId)).toEqual([]);
    });

    it("still erases its provider assets", async () => {
      const media = await fixture("processing");
      await end(media.tenantId);
      const deleteAsset = vi.fn(async () => {});
      const video = serviceOver(w.pool, { deleteAsset });

      expect(await video.eraseVideoAssetsForReview(media.tenantId, media.reviewId)).toEqual({
        deleted: 1,
        pending: 0,
      });
      expect(deleteAsset).toHaveBeenCalledExactlyOnceWith(media.externalAssetId);
      expect(await storedAsset(media.mediaId)).toMatchObject({ status: "deleted" });
    });

    it("still deletes the provider asset of an erased review that a reconciliation finds", async () => {
      const media = await fixture("queued_upload", "mux");
      await w.pool.query("update review set state = 'erased', erased_at = $2 where id = $1", [
        media.reviewId,
        w.clock.now(),
      ]);
      await end(media.tenantId);
      const deleteAsset = vi.fn(async () => {});
      const video = serviceOver(
        w.pool,
        {
          reconcileUpload: async () => ({
            status: "asset_created",
            externalAssetId: "orphaned-asset",
          }),
          deleteAsset,
        },
        "mux",
      );

      expect(await video.reconcileQueuedUploads(media.tenantId)).toBe(1);
      expect(deleteAsset).toHaveBeenCalledExactlyOnceWith("orphaned-asset");
    });
  });

  it("takes a provider webhook into the assets of an active shop and queues its storefront job", async () => {
    const media = await fixture("processing");
    const video = serviceOver(w.pool);

    const response = await video.handleProviderWebhook(
      "cloudflare_stream",
      readyEvent(media.externalAssetId),
    );

    expect(response.status).toBe(200);
    expect(await storedAsset(media.mediaId)).toMatchObject({ status: "ready" });
    expect((await outboxJobs(media.tenantId)).map((job) => job.kind)).toContain(
      "revalidate_storefront",
    );
  });
});
