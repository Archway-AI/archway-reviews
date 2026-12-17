import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  signCloudflareStreamWebhook,
  signMuxWebhook,
  VIDEO_PROVIDERS,
  type VideoProvider,
} from "../../src/domain/video-processing.ts";
import {
  createMuxAdapter,
  createVideoProcessingService,
  type VideoProcessorAdapter,
} from "../../src/service/video-processing.ts";
import { withTenantTransaction, withTransaction } from "../../src/store/db.ts";
import { listOutbox } from "../../src/store/outbox.ts";
import { createWorld, type World } from "../support/world.ts";

const productId = "product-with-video";
const webhookSecret = "synthetic-video-webhook-fixture";
const videoBytes = Buffer.from("000000106674797069736f6d00000000", "hex");

function loseCommitResponse(db: pg.PoolClient): void {
  const query = db.query;
  const spy = vi.spyOn(db, "query").mockImplementation((...args: unknown[]) => {
    const result = Reflect.apply(query, db, args);
    if (args[0] !== "commit") return result;
    spy.mockRestore();
    return Promise.resolve(result).then(() => {
      throw new Error("synthetic lost commit response");
    });
  });
}

function readyEvent(provider: VideoProvider, externalAssetId: string, now: Date): Request {
  const body = JSON.stringify(
    provider === "cloudflare_stream"
      ? {
          uid: externalAssetId,
          readyToStream: true,
          status: { state: "ready" },
          playback: { hls: "https://video.example.com/manifest.m3u8" },
          thumbnail: "https://video.example.com/poster.jpg",
          duration: 1.25,
        }
      : {
          type: "video.asset.ready",
          data: {
            id: externalAssetId,
            playback_ids: [{ id: "public-playback", policy: "public" }],
            duration: 1.25,
          },
        },
  );
  const timestamp = Math.floor(now.getTime() / 1000);
  const headers = new Headers();
  if (provider === "cloudflare_stream") {
    headers.set("Webhook-Signature", signCloudflareStreamWebhook(body, webhookSecret, timestamp));
  } else {
    headers.set("Mux-Signature", signMuxWebhook(body, webhookSecret, timestamp));
  }
  return new Request("https://reviews.example.com/webhook", {
    method: "POST",
    headers,
    body,
  });
}

describe("Postgres video processing", () => {
  let w: World;
  let app: pg.Pool;

  beforeAll(async () => {
    w = await createWorld();
    const migration = await readFile(
      new URL("../../migrations/0019_video_processing.sql", import.meta.url),
      "utf8",
    );
    await withTransaction(w.pool, async (db) => {
      await db.query(`
        do $$
        begin
          if not exists (select 1 from pg_roles where rolname = 'reviews_app') then
            create role reviews_app nologin nosuperuser nocreatedb nocreaterole nobypassrls;
          end if;
        exception when duplicate_object or unique_violation then null;
        end $$;

        drop function public.resolve_video_asset_tenant(text, text);
        drop table public.review_media_video_asset;
        drop function public.queue_deleted_video_reference();
        drop table public.review_media_video_cleanup;
        drop index public.review_media_video_asset_parent;
      `);
      // The template can be migrated before reviews_app exists. Replay 0019 in this test's
      // empty clone so the migration itself grants the new table and function privileges.
      await db.query(migration);
      await db.query(`
        grant usage on schema public to reviews_app;
        grant select, update on public.review, public.review_media, public.tenant to reviews_app;
        grant select on public.product_review_group_member, public.product_review_group_share
          to reviews_app;
        grant select, insert on public.outbox to reviews_app;
        grant usage on sequence public.outbox_id_seq to reviews_app;
      `);
    });
    app = new pg.Pool({
      connectionString: w.pool.options.connectionString,
      options: "-c role=reviews_app",
      max: 2,
    });
  });

  afterAll(async () => {
    await app?.end();
    await w?.close();
  });

  async function mediaFixture(
    options: {
      tenantId?: string;
      reviewState?: "published" | "pending";
      mediaStatus?: "published" | "pending";
      kind?: "video" | "image";
    } = {},
  ) {
    const tenantId = options.tenantId ?? (await w.tenant()).id;
    const reviewId = randomUUID();
    const mediaId = randomUUID();
    const state = options.reviewState ?? "published";
    const now = w.clock.now();
    await withTenantTransaction(w.pool, tenantId, async (db) => {
      await db.query(
        `insert into public.review
           (id, tenant_id, subject_kind, product_id, source, collection_method,
            app_verification_status, verification_method, state, current_revision,
            published_revision, published_at, submitted_at, created_at, updated_at)
         values ($1, $2, 'product', $3, 'onsite', 'unsolicited',
                 'unverified', 'none', $4, 1, $5, $6, $7, $7, $7)`,
        [
          reviewId,
          tenantId,
          productId,
          state,
          state === "published" ? 1 : null,
          state === "published" ? now : null,
          now,
        ],
      );
      await db.query(
        `insert into public.review_media (id, tenant_id, review_id, kind, storage_key, status)
         values ($1, $2, $3, $4, $5, $6)`,
        [
          mediaId,
          tenantId,
          reviewId,
          options.kind ?? "video",
          `video-test/${mediaId}`,
          options.mediaStatus ?? "published",
        ],
      );
    });
    return { tenantId, reviewId, mediaId, bytes: videoBytes, mimeType: "video/mp4" };
  }

  function processingFixture(provider: VideoProvider) {
    const externalAssetId = randomUUID();
    const submitUpload = vi.fn<VideoProcessorAdapter["submitUpload"]>(async () => ({
      externalAssetId,
    }));
    const deleteAsset = vi.fn<VideoProcessorAdapter["deleteAsset"]>(async () => {});
    const video = createVideoProcessingService({
      pool: app,
      clock: w.clock,
      adapter: { provider, submitUpload, deleteAsset },
      webhookSecrets: { [provider]: webhookSecret },
    });
    return { externalAssetId, submitUpload, deleteAsset, video };
  }

  async function storedAsset(tenantId: string, mediaId: string) {
    return withTenantTransaction(app, tenantId, async (db) => {
      const { rows } = await db.query<{
        externalAssetId: string | null;
        externalUploadId: string | null;
        status: string;
        deletedAt: Date | null;
        playbackUrl: string | null;
        posterUrl: string | null;
        lastError: string | null;
      }>(
        `
        select external_asset_id as "externalAssetId", external_upload_id as "externalUploadId",
               status, deleted_at as "deletedAt", playback_url as "playbackUrl",
               poster_url as "posterUrl", last_error as "lastError"
        from public.review_media_video_asset where media_id = $1
      `,
        [mediaId],
      );
      return rows[0];
    });
  }

  async function setRedactionRequested(tenantId: string) {
    await w.pool.query("update tenant set redact_requested_at = $2 where id = $1", [
      tenantId,
      w.clock.now(),
    ]);
  }

  async function storedCleanup(tenantId: string, externalRefId: string) {
    return withTenantTransaction(app, tenantId, async (db) => {
      const { rows } = await db.query<{
        refKind: string;
        attempts: number;
        nextAttemptAt: Date;
        completedAt: Date | null;
      }>(
        `select ref_kind as "refKind", attempts, next_attempt_at as "nextAttemptAt",
                completed_at as "completedAt"
         from public.review_media_video_cleanup where external_ref_id = $1`,
        [externalRefId],
      );
      return rows[0];
    });
  }

  it.each(["resubmit", "erase"])(
    "recovers a Mux upload after polling fails (%s)",
    async (action) => {
      const media = await mediaFixture();
      const { tenantId, reviewId, mediaId } = media;
      const endpoint = "https://api.mux.com/video/v1";
      const signedUpload = "https://uploads.example.com/video";
      const uploadId = `durable-upload-${action}`;
      const assetId = `durable-mux-asset-${action}`;
      let pollState: "unavailable" | "waiting" | "asset_created" = "unavailable";
      let recoverDelete = false;
      const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
        switch (String(url)) {
          case `${endpoint}/uploads`:
            return Response.json({ data: { id: uploadId, url: signedUpload } });
          case signedUpload:
            expect(init?.method).toBe("PUT");
            expect(await storedAsset(tenantId, mediaId)).toMatchObject({
              status: "queued",
              externalUploadId: uploadId,
              externalAssetId: null,
            });
            return new Response(null, { status: 201 });
          case `${endpoint}/uploads/${uploadId}`:
            if (pollState === "unavailable") return new Response(null, { status: 503 });
            return Response.json({
              data: {
                status: pollState,
                ...(pollState === "asset_created" ? { asset_id: assetId } : {}),
              },
            });
          case `${endpoint}/uploads/${uploadId}/cancel`:
            return new Response(null, { status: 409 });
          case `${endpoint}/assets/${assetId}`:
            expect(init?.method).toBe("DELETE");
            return new Response(null, { status: recoverDelete ? 204 : 503 });
          default:
            throw new Error("unexpected provider request");
        }
      });
      const video = createVideoProcessingService({
        pool: app,
        clock: w.clock,
        adapter: createMuxAdapter({ tokenId: randomUUID(), tokenSecret: "test-token" }, fetchImpl),
      });
      await expect(video.submitMediaForProcessing(tenantId, media)).rejects.toThrow(
        "video_provider_http_503",
      );
      expect(await storedAsset(tenantId, mediaId)).toMatchObject({
        status: "queued",
        externalUploadId: uploadId,
        externalAssetId: null,
      });
      pollState = "waiting";
      await expect(video.submitMediaForProcessing(tenantId, media)).rejects.toMatchObject({
        code: "command_conflict",
      });
      expect(fetchImpl.mock.calls.filter(([url]) => url === `${endpoint}/uploads`)).toHaveLength(1);

      pollState = "asset_created";
      if (action === "resubmit") {
        await expect(video.submitMediaForProcessing(tenantId, media)).resolves.toEqual({
          provider: "mux",
          externalAssetId: assetId,
        });
        expect(await storedAsset(tenantId, mediaId)).toMatchObject({
          status: "processing",
          externalAssetId: assetId,
          externalUploadId: uploadId,
        });
      }
      await expect(video.eraseVideoAssetsForReview(tenantId, reviewId)).resolves.toEqual({
        deleted: 0,
        pending: 1,
      });
      expect(await storedAsset(tenantId, mediaId)).toMatchObject({
        status: "failed",
        deletedAt: null,
        externalUploadId: uploadId,
      });
      recoverDelete = true;
      await expect(video.eraseVideoAssetsForReview(tenantId, reviewId)).resolves.toEqual({
        deleted: 1,
        pending: 0,
      });
      expect(await storedAsset(tenantId, mediaId)).toMatchObject({
        status: "deleted",
        deletedAt: w.clock.now(),
        playbackUrl: null,
        posterUrl: null,
      });
      expect(
        fetchImpl.mock.calls.filter(([url]) => url === `${endpoint}/assets/${assetId}`),
      ).toHaveLength(2);
    },
  );

  it("queues a competing Mux upload instead of sending its bytes", async () => {
    const media = await mediaFixture();
    const { tenantId, mediaId } = media;
    const { externalAssetId, deleteAsset } = processingFixture("mux");
    const winnerId = randomUUID();
    const loserId = randomUUID();
    let startSecond!: () => void;
    const secondStarted = new Promise<void>((resolve) => {
      startSecond = resolve;
    });
    let recordFirst!: () => void;
    const firstRecorded = new Promise<void>((resolve) => {
      recordFirst = resolve;
    });
    const sendBytes = vi.fn();
    const cancelOrDeleteUpload = vi.fn<(id: string) => Promise<void>>();
    cancelOrDeleteUpload.mockRejectedValueOnce(new Error("synthetic cancel failure"));
    let uploads = 0;
    const submitUpload: VideoProcessorAdapter["submitUpload"] = async ({ onUploadCreated }) => {
      if (!onUploadCreated) throw new Error("expected an upload callback");
      if (++uploads === 1) {
        await secondStarted;
        await onUploadCreated(winnerId);
        recordFirst();
        sendBytes(winnerId);
      } else {
        startSecond();
        await firstRecorded;
        await onUploadCreated(loserId);
        sendBytes(loserId);
      }
      return { externalAssetId };
    };
    const video = createVideoProcessingService({
      pool: app,
      clock: w.clock,
      adapter: { provider: "mux", submitUpload, deleteAsset, cancelOrDeleteUpload },
    });
    const outcomes = await Promise.allSettled([
      video.submitMediaForProcessing(tenantId, media),
      video.submitMediaForProcessing(tenantId, media),
    ]);
    expect(outcomes).toEqual(
      expect.arrayContaining([
        { status: "fulfilled", value: { provider: "mux", externalAssetId } },
        { status: "rejected", reason: expect.objectContaining({ code: "command_conflict" }) },
      ]),
    );
    expect(sendBytes).toHaveBeenCalledExactlyOnceWith(winnerId);
    expect(cancelOrDeleteUpload).toHaveBeenCalledExactlyOnceWith(loserId);
    expect(await storedAsset(tenantId, mediaId)).toMatchObject({
      status: "processing",
      externalAssetId,
      externalUploadId: winnerId,
    });
    const pending = await storedCleanup(tenantId, loserId);
    expect(pending).toMatchObject({ refKind: "upload", attempts: 1, completedAt: null });
    if (!pending) throw new Error("expected a pending upload cleanup");
    w.clock.set(pending.nextAttemptAt.toISOString());
    await video.drainPendingVideoCleanups(tenantId);
    expect(await storedCleanup(tenantId, loserId)).toMatchObject({ completedAt: w.clock.now() });
    expect(cancelOrDeleteUpload.mock.calls).toEqual([[loserId], [loserId]]);
    expect(deleteAsset).not.toHaveBeenCalled();
  });

  it("keeps an upload-only reference when GDPR finalization removes the media", async () => {
    const media = await mediaFixture({ reviewState: "pending" });
    const { tenantId, reviewId, mediaId } = media;
    const uploadId = randomUUID();
    const cancelOrDeleteUpload = vi.fn<(id: string) => Promise<void>>();
    const video = createVideoProcessingService({
      pool: app,
      clock: { now: () => new Date() },
      adapter: {
        provider: "mux",
        async submitUpload({ onUploadCreated }) {
          await onUploadCreated?.(uploadId);
          throw new Error("synthetic poll failure");
        },
        cancelOrDeleteUpload,
        deleteAsset: vi.fn(),
      },
    });
    await expect(video.submitMediaForProcessing(tenantId, media)).rejects.toThrow(
      "synthetic poll failure",
    );
    await w.core.eraseReview(tenantId, reviewId);
    await w.core.finalizeErasure(tenantId, reviewId);
    expect(await storedAsset(tenantId, mediaId)).toBeUndefined();
    expect(await storedCleanup(tenantId, uploadId)).toMatchObject({
      refKind: "upload",
      completedAt: null,
    });
    await video.drainPendingVideoCleanups(tenantId);
    expect(cancelOrDeleteUpload).toHaveBeenCalledExactlyOnceWith(uploadId);
    expect(await storedCleanup(tenantId, uploadId)).toMatchObject({
      completedAt: expect.any(Date),
    });
  });

  it("retries a failed remote deletion after the asset transaction rolls back", async () => {
    const media = await mediaFixture();
    const otherTenant = await w.tenant();
    const { tenantId, mediaId } = media;
    const { externalAssetId, deleteAsset, video } = processingFixture("cloudflare_stream");
    await w.pool.query(`
      create function public.test_reject_video_asset() returns trigger language plpgsql as $$
      begin
        raise exception 'synthetic commit failure';
      end;
      $$;
      create constraint trigger test_reject_video_asset
        after insert on public.review_media_video_asset deferrable initially deferred
        for each row when (new.media_id = '${mediaId}'::uuid)
        execute function public.test_reject_video_asset();
    `);
    deleteAsset.mockRejectedValueOnce(new Error("synthetic provider failure"));
    await expect(video.submitMediaForProcessing(tenantId, media)).rejects.toThrow(
      "synthetic commit failure",
    );
    expect(await storedAsset(tenantId, mediaId)).toBeUndefined();
    expect(deleteAsset).toHaveBeenCalledExactlyOnceWith(externalAssetId);
    const pending = await storedCleanup(tenantId, externalAssetId);
    expect(pending).toMatchObject({ refKind: "asset", attempts: 1, completedAt: null });
    expect(pending?.nextAttemptAt.getTime()).toBeGreaterThan(w.clock.now().getTime());
    expect(await storedCleanup(otherTenant.id, externalAssetId)).toBeUndefined();
    await video.drainPendingVideoCleanups(tenantId);
    expect(deleteAsset).toHaveBeenCalledTimes(1);

    if (!pending) throw new Error("expected a pending cleanup");
    w.clock.set(pending.nextAttemptAt.toISOString());
    await video.drainPendingVideoCleanups(otherTenant.id);
    expect(deleteAsset).toHaveBeenCalledTimes(1);
    await Promise.all([
      video.drainPendingVideoCleanups(tenantId),
      video.drainPendingVideoCleanups(tenantId),
    ]);
    expect(deleteAsset.mock.calls).toEqual([[externalAssetId], [externalAssetId]]);
    expect(await storedCleanup(tenantId, externalAssetId)).toMatchObject({
      completedAt: w.clock.now(),
    });
  });

  it("retains a live asset if Postgres committed before the client reported failure", async () => {
    const media = await mediaFixture();
    const { tenantId, mediaId } = media;
    const { externalAssetId, submitUpload, deleteAsset, video } =
      processingFixture("cloudflare_stream");
    submitUpload.mockImplementationOnce(async () => {
      app.once("acquire", loseCommitResponse);
      return { externalAssetId };
    });
    try {
      await expect(video.submitMediaForProcessing(tenantId, media)).rejects.toThrow(
        "synthetic lost commit response",
      );
    } finally {
      app.off("acquire", loseCommitResponse);
    }
    expect(await storedAsset(tenantId, mediaId)).toMatchObject({
      externalAssetId,
      status: "processing",
    });
    expect(await storedCleanup(tenantId, externalAssetId)).toMatchObject({
      refKind: "asset",
      completedAt: w.clock.now(),
    });
    expect(deleteAsset).not.toHaveBeenCalled();
    await expect(video.submitMediaForProcessing(tenantId, media)).resolves.toEqual({
      provider: "cloudflare_stream",
      externalAssetId,
    });
    expect(submitUpload).toHaveBeenCalledTimes(1);
  });

  it("requeues a cleanup if GDPR finalization races a live owner lookup", async () => {
    const media = await mediaFixture({ reviewState: "pending" });
    const { tenantId, reviewId } = media;
    const { externalAssetId, deleteAsset, video } = processingFixture("cloudflare_stream");
    await video.submitMediaForProcessing(tenantId, media);
    await withTenantTransaction(app, tenantId, (db) =>
      db.query(
        `insert into public.review_media_video_cleanup
           (id, tenant_id, provider, ref_kind, external_ref_id, created_at, next_attempt_at)
         values ($1, $2, 'cloudflare_stream', 'asset', $3, $4, $4)`,
        [randomUUID(), tenantId, externalAssetId, w.clock.now()],
      ),
    );
    const query = app.query;
    const lookup = vi.spyOn(app, "query").mockImplementationOnce((...args: unknown[]) =>
      Promise.resolve(Reflect.apply(query, app, args)).then(async (owner) => {
        await w.core.eraseReview(tenantId, reviewId);
        await w.core.finalizeErasure(tenantId, reviewId);
        return owner;
      }),
    );
    try {
      await video.drainPendingVideoCleanups(tenantId);
    } finally {
      lookup.mockRestore();
    }
    expect(deleteAsset).not.toHaveBeenCalled();
    const requeued = await storedCleanup(tenantId, externalAssetId);
    expect(requeued).toMatchObject({ completedAt: null });
    if (!requeued) throw new Error("expected a requeued cleanup");
    w.clock.set(new Date(requeued.nextAttemptAt.getTime() + 1).toISOString());
    await video.drainPendingVideoCleanups(tenantId);
    expect(deleteAsset).toHaveBeenCalledExactlyOnceWith(externalAssetId);
    expect(await storedCleanup(tenantId, externalAssetId)).toMatchObject({
      completedAt: w.clock.now(),
    });
  });

  it("forces RLS for reviews_app and grants only the narrow cross-tenant resolver", async () => {
    const first = await mediaFixture();
    const second = await mediaFixture();
    const { externalAssetId, video } = processingFixture("cloudflare_stream");
    await video.submitMediaForProcessing(first.tenantId, first);

    const { rows: settings } = await app.query(`
      select r.rolsuper, r.rolbypassrls, c.relrowsecurity, c.relforcerowsecurity
      from pg_roles r, pg_class c
      where r.rolname = current_user and c.oid = 'public.review_media_video_asset'::regclass
    `);
    expect(settings).toEqual([
      {
        rolsuper: false,
        rolbypassrls: false,
        relrowsecurity: true,
        relforcerowsecurity: true,
      },
    ]);
    const { rows: privileges } = await app.query(`
      select has_function_privilege(current_user, p.oid, 'execute') as app_execute,
             exists (
               select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
               where a.grantee = 0 and a.privilege_type = 'EXECUTE'
             ) as public_execute,
             has_table_privilege(current_user, 'public.review_media_video_asset', 'delete')
               as app_delete
      from pg_proc p
      where p.oid = 'public.resolve_video_asset_tenant(text, text)'::regprocedure
    `);
    expect(privileges).toEqual([{ app_execute: true, public_execute: false, app_delete: true }]);

    expect(
      (
        await app.query(
          "select media_id from public.review_media_video_asset where media_id = $1",
          [first.mediaId],
        )
      ).rows,
    ).toEqual([]);
    expect(await storedAsset(second.tenantId, first.mediaId)).toBeUndefined();
    expect(await storedAsset(first.tenantId, first.mediaId)).toMatchObject({
      status: "processing",
    });

    const resolve = `select * from public.resolve_video_asset_tenant($1, $2)`;
    expect((await app.query(resolve, ["cloudflare_stream", externalAssetId])).rows).toEqual([
      {
        tenant_id: first.tenantId,
        media_id: first.mediaId,
        review_id: first.reviewId,
        live: true,
      },
    ]);
    expect((await app.query(resolve, ["mux", externalAssetId])).rows).toEqual([]);

    await expect(
      withTenantTransaction(app, first.tenantId, (db) =>
        db.query(
          `insert into public.review_media_video_asset
         (tenant_id, review_id, media_id, provider, external_asset_id, status, created_at, updated_at)
       values ($1, $2, $3, 'mux', $4, 'processing', $5, $5)`,
          [second.tenantId, second.reviewId, second.mediaId, randomUUID(), w.clock.now()],
        ),
      ),
    ).rejects.toMatchObject({ code: "42501" });
  });

  it.each(VIDEO_PROVIDERS)("processes, publishes and erases %s assets", async (provider) => {
    const media = await mediaFixture();
    const otherTenant = await w.tenant();
    const { externalAssetId, submitUpload, deleteAsset, video } = processingFixture(provider);
    const { tenantId, reviewId, mediaId } = media;

    await expect(video.submitMediaForProcessing(otherTenant.id, media)).rejects.toThrow();
    expect(submitUpload).not.toHaveBeenCalled();
    expect(await video.submitMediaForProcessing(tenantId, media)).toMatchObject({
      provider,
      externalAssetId,
    });
    expect(submitUpload).toHaveBeenCalledExactlyOnceWith({
      ...media,
      onUploadCreated: expect.any(Function),
    });
    expect(await video.getReadyVideoAssets(tenantId, [mediaId])).toEqual(new Map());

    const ready = () => readyEvent(provider, externalAssetId, w.clock.now());
    const unauthenticated = ready();
    unauthenticated.headers.delete(provider === "mux" ? "Mux-Signature" : "Webhook-Signature");
    expect((await video.handleProviderWebhook(provider, unauthenticated)).status).toBe(401);
    expect(await storedAsset(tenantId, mediaId)).toMatchObject({ status: "processing" });

    const accepted = await Promise.all([
      video.handleProviderWebhook(provider, ready()),
      video.handleProviderWebhook(provider, ready()),
    ]);
    expect(accepted.map(({ status }) => status)).toEqual([200, 200]);

    const jobs = (
      await withTenantTransaction(app, tenantId, (db) => listOutbox(db, tenantId))
    ).filter((job) => job.reviewId === reviewId);
    expect(jobs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "revalidate_storefront", productId, cause: "publish" }),
        expect.objectContaining({
          kind: "purge_cdn",
          productId,
          cause: "publish",
          payload: expect.objectContaining({
            decisionId: null,
            surrogateKeys: [`review:${reviewId}`, `product:${productId}`, `media:${mediaId}`],
          }),
        }),
      ]),
    );
    expect(jobs.filter((job) => job.kind === "purge_cdn")).toHaveLength(1);

    const assets = await video.getReadyVideoAssets(tenantId, [mediaId, randomUUID()]);
    expect(assets).toEqual(
      new Map([
        [
          mediaId,
          {
            durationMs: 1250,
            playbackUrl:
              provider === "mux"
                ? "https://stream.mux.com/public-playback.m3u8"
                : "https://video.example.com/manifest.m3u8",
            posterUrl:
              provider === "mux"
                ? "https://image.mux.com/public-playback/thumbnail.jpg"
                : "https://video.example.com/poster.jpg",
          },
        ],
      ]),
    );
    expect(await video.getReadyVideoAssets(otherTenant.id, [mediaId])).toEqual(new Map());

    expect(await video.eraseVideoAssetsForReview(tenantId, reviewId)).toEqual({
      deleted: 1,
      pending: 0,
    });
    expect(deleteAsset).toHaveBeenCalledExactlyOnceWith(externalAssetId);
    expect(await storedAsset(tenantId, mediaId)).toMatchObject({
      status: "deleted",
      deletedAt: w.clock.now(),
      playbackUrl: null,
      posterUrl: null,
    });
    expect((await video.handleProviderWebhook(provider, ready())).status).toBe(200);
    expect(await video.getReadyVideoAssets(tenantId, [mediaId])).toEqual(new Map());
  });

  it.each([
    { reviewState: "pending", mediaStatus: "published" },
    { reviewState: "published", mediaStatus: "pending" },
  ] as const)(
    "omits invalidation for $reviewState review and $mediaStatus media",
    async (state) => {
      const media = await mediaFixture(state);
      const { externalAssetId, video } = processingFixture("cloudflare_stream");
      await video.submitMediaForProcessing(media.tenantId, media);
      const response = await video.handleProviderWebhook(
        "cloudflare_stream",
        readyEvent("cloudflare_stream", externalAssetId, w.clock.now()),
      );
      expect(response.status).toBe(200);
      expect(await storedAsset(media.tenantId, media.mediaId)).toMatchObject({ status: "ready" });
      expect(
        await withTenantTransaction(app, media.tenantId, (db) => listOutbox(db, media.tenantId)),
      ).toEqual([]);
    },
  );

  it("matches the parent review and refuses image uploads before calling the provider", async () => {
    const image = await mediaFixture({ kind: "image" });
    const videoMedia = await mediaFixture({ tenantId: image.tenantId });
    const { submitUpload, video } = processingFixture("mux");
    await expect(video.submitMediaForProcessing(image.tenantId, image)).rejects.toThrow();
    await expect(
      video.submitMediaForProcessing(image.tenantId, {
        ...videoMedia,
        reviewId: image.reviewId,
      }),
    ).rejects.toThrow();
    expect(submitUpload).not.toHaveBeenCalled();
  });

  it("retries provider erasure after a transient failure and treats a 404 as success", async () => {
    const media = await mediaFixture();
    const { externalAssetId, deleteAsset, video } = processingFixture("mux");
    const { tenantId, reviewId, mediaId } = media;
    const ready = () => readyEvent("mux", externalAssetId, w.clock.now());
    await video.submitMediaForProcessing(tenantId, media);
    expect((await video.handleProviderWebhook("mux", ready())).status).toBe(200);

    const providerDetail = "private upstream error detail";
    deleteAsset.mockRejectedValueOnce(Object.assign(new Error(providerDetail), { status: 503 }));
    expect(await video.eraseVideoAssetsForReview(tenantId, reviewId)).toEqual({
      deleted: 0,
      pending: 1,
    });
    const pending = await storedAsset(tenantId, mediaId);
    expect(pending).toMatchObject({
      status: "failed",
      deletedAt: null,
      playbackUrl: null,
      posterUrl: null,
      lastError: expect.any(String),
    });
    expect(pending?.lastError).not.toContain(providerDetail);

    expect((await video.handleProviderWebhook("mux", ready())).status).toBe(200);
    expect(await video.getReadyVideoAssets(tenantId, [mediaId])).toEqual(new Map());

    w.clock.advance(1000);
    deleteAsset.mockRejectedValueOnce({ status: 404 });
    expect(await video.eraseVideoAssetsForReview(tenantId, reviewId)).toEqual({
      deleted: 1,
      pending: 0,
    });
    expect(await storedAsset(tenantId, mediaId)).toMatchObject({
      status: "deleted",
      deletedAt: w.clock.now(),
      playbackUrl: null,
      posterUrl: null,
      lastError: null,
    });
    expect(await video.eraseVideoAssetsForReview(tenantId, reviewId)).toEqual({
      deleted: 0,
      pending: 0,
    });
    expect(deleteAsset.mock.calls).toEqual([[externalAssetId], [externalAssetId]]);
  });

  it("queues a failed eager erase delete for the drain before finalization runs", async () => {
    const media = await mediaFixture();
    const { tenantId, reviewId } = media;
    const { externalAssetId, deleteAsset, video } = processingFixture("cloudflare_stream");
    await video.submitMediaForProcessing(tenantId, media);
    await w.core.eraseReview(tenantId, reviewId);

    deleteAsset.mockRejectedValueOnce(Object.assign(new Error("unavailable"), { status: 503 }));
    expect(await video.eraseVideoAssetsForReview(tenantId, reviewId)).toEqual({
      deleted: 0,
      pending: 1,
    });
    // The erasure's cache jobs are still open, so finalization (and its cascade) cannot run yet.
    const open = await withTenantTransaction(app, tenantId, (db) =>
      listOutbox(db, tenantId, { open: true }),
    );
    expect(open.length).toBeGreaterThan(0);
    expect(await storedCleanup(tenantId, externalAssetId)).toMatchObject({
      refKind: "asset",
      attempts: 0,
      completedAt: null,
    });

    expect(await video.drainPendingVideoCleanups(tenantId)).toBe(1);
    expect(deleteAsset.mock.calls).toEqual([[externalAssetId], [externalAssetId]]);
    expect(await storedCleanup(tenantId, externalAssetId)).toMatchObject({
      completedAt: w.clock.now(),
    });
  });

  it("refuses a video upload once tenant redaction is requested, even mid-upload", async () => {
    const before = await mediaFixture();
    const early = processingFixture("cloudflare_stream");
    await setRedactionRequested(before.tenantId);
    await expect(
      early.video.submitMediaForProcessing(before.tenantId, before),
    ).rejects.toMatchObject({ code: "illegal_transition" });
    expect(early.submitUpload).not.toHaveBeenCalled();

    const during = await mediaFixture();
    const late = processingFixture("cloudflare_stream");
    late.submitUpload.mockImplementationOnce(async () => {
      await setRedactionRequested(during.tenantId);
      return { externalAssetId: late.externalAssetId };
    });
    await expect(
      late.video.submitMediaForProcessing(during.tenantId, during),
    ).rejects.toMatchObject({ code: "illegal_transition" });
    expect(await storedAsset(during.tenantId, during.mediaId)).toBeUndefined();
    expect(late.deleteAsset).toHaveBeenCalledExactlyOnceWith(late.externalAssetId);
    expect(await storedCleanup(during.tenantId, late.externalAssetId)).toMatchObject({
      refKind: "asset",
      completedAt: expect.any(Date),
    });
  });

  it("reconciles slow queued Mux uploads and cleans up an asset whose review was erased", async () => {
    const created = await mediaFixture();
    const { tenantId } = created;
    const errored = await mediaFixture({ tenantId });
    const waiting = await mediaFixture({ tenantId });
    const erased = await mediaFixture({ tenantId });
    const states: Record<
      string,
      Awaited<ReturnType<NonNullable<VideoProcessorAdapter["reconcileUpload"]>>>
    > = {
      "upload-created": { status: "asset_created", externalAssetId: "asset-created" },
      "upload-errored": { status: "errored" },
      "upload-waiting": { status: "waiting" },
      "upload-erased": { status: "asset_created", externalAssetId: "asset-erased" },
    };
    const queued: [typeof created, string][] = [
      [created, "upload-created"],
      [errored, "upload-errored"],
      [waiting, "upload-waiting"],
      [erased, "upload-erased"],
    ];
    await withTenantTransaction(w.pool, tenantId, async (db) => {
      for (const [media, uploadId] of queued) {
        await db.query(
          `insert into public.review_media_video_asset
             (tenant_id, review_id, media_id, provider, external_upload_id, status,
              created_at, updated_at)
           values ($1, $2, $3, 'mux', $4, 'queued', $5, $5)`,
          [tenantId, media.reviewId, media.mediaId, uploadId, w.clock.now()],
        );
      }
    });
    await w.core.eraseReview(tenantId, erased.reviewId);

    const deleteAsset = vi.fn<VideoProcessorAdapter["deleteAsset"]>(async () => {});
    const video = createVideoProcessingService({
      pool: app,
      clock: w.clock,
      adapter: {
        provider: "mux",
        submitUpload: vi.fn(),
        deleteAsset,
        reconcileUpload: async (uploadId) => states[uploadId]!,
      },
    });
    expect(
      await processingFixture("cloudflare_stream").video.reconcileQueuedUploads(tenantId),
    ).toBe(0);

    expect(await video.reconcileQueuedUploads(tenantId)).toBe(3);
    expect(await storedAsset(tenantId, created.mediaId)).toMatchObject({
      status: "processing",
      externalAssetId: "asset-created",
      externalUploadId: "upload-created",
    });
    expect(await storedAsset(tenantId, errored.mediaId)).toMatchObject({
      status: "failed",
      externalAssetId: null,
      lastError: "upload_errored",
    });
    expect(await storedAsset(tenantId, waiting.mediaId)).toMatchObject({
      status: "queued",
      externalAssetId: null,
    });
    expect(await storedAsset(tenantId, erased.mediaId)).toMatchObject({
      status: "failed",
      externalAssetId: null,
    });
    expect(deleteAsset).toHaveBeenCalledExactlyOnceWith("asset-erased");
    expect(await storedCleanup(tenantId, "asset-erased")).toMatchObject({
      refKind: "asset",
      completedAt: expect.any(Date),
    });

    // Settled rows are not reconciled twice.
    expect(await video.reconcileQueuedUploads(tenantId)).toBe(0);
  });
});
