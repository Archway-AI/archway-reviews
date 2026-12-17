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
  createCloudflareStreamAdapter,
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

describe("video provider adapters", () => {
  const upload = {
    tenantId: randomUUID(),
    reviewId: randomUUID(),
    mediaId: randomUUID(),
    bytes: videoBytes,
    mimeType: "video/mp4",
  };

  it("POSTs multipart video bytes to Cloudflare and accepts a 404 on delete", async () => {
    const accountId = "a".repeat(32);
    const apiToken = "fake-cloudflare-token";
    const endpoint = "http://127.0.0.1:9012/client/v4";
    const assetsUrl = `${endpoint}/accounts/${accountId}/stream`;
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ success: true, result: { uid: "stream-asset" } }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(Response.json({ message: apiToken }, { status: 503 }))
      .mockRejectedValueOnce(new Error(apiToken));
    const adapter = createCloudflareStreamAdapter({ accountId, apiToken, endpoint }, fetchImpl);
    const timeout = vi.spyOn(AbortSignal, "timeout");
    try {
      expect(await adapter.submitUpload(upload)).toEqual({ externalAssetId: "stream-asset" });
      await expect(adapter.deleteAsset("stream-asset")).resolves.toBeUndefined();
      await expect(adapter.deleteAsset("stream-asset")).rejects.toThrow(
        /^video_provider_http_503$/,
      );
      await expect(adapter.deleteAsset("stream-asset")).rejects.toThrow(
        /^video_provider_request_failed$/,
      );
      expect(timeout).toHaveBeenCalledWith(15_000);
    } finally {
      timeout.mockRestore();
    }

    const [post, deletion] = fetchImpl.mock.calls;
    expect(post?.[0]).toBe(assetsUrl);
    expect(post?.[1]).toMatchObject({
      method: "POST",
      redirect: "error",
      signal: expect.any(AbortSignal),
    });
    expect(new Headers(post?.[1]?.headers).get("authorization")).toBe(`Bearer ${apiToken}`);
    const form = post?.[1]?.body;
    expect(form).toBeInstanceOf(FormData);
    const file = form instanceof FormData ? form.get("file") : null;
    if (!(file instanceof Blob)) throw new Error("expected the uploaded file");
    expect(file.type).toBe(upload.mimeType);
    expect(Buffer.from(await file.arrayBuffer())).toEqual(videoBytes);
    expect(deletion?.[0]).toBe(`${assetsUrl}/stream-asset`);
    expect(deletion?.[1]).toMatchObject({
      method: "DELETE",
      redirect: "error",
      signal: expect.any(AbortSignal),
    });
  });

  it("uses Mux direct upload without exposing API authorization to the signed upload URL", async () => {
    const api = "https://api.mux.com/video/v1";
    const signedUpload = "https://uploads.example.com/video?signature=synthetic";
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ data: { id: "mux-upload", url: signedUpload } }))
      .mockResolvedValueOnce(new Response(null, { status: 201 }))
      .mockResolvedValueOnce(
        Response.json({ data: { status: "asset_created", asset_id: "mux-asset" } }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const adapter = createMuxAdapter(
      { tokenId: randomUUID(), tokenSecret: "fake-mux-token" },
      fetchImpl,
    );
    expect(await adapter.submitUpload(upload)).toEqual({ externalAssetId: "mux-asset" });
    await adapter.deleteAsset("mux-asset");

    expect(fetchImpl.mock.calls.map(([url, init]) => [String(url), init?.method ?? "GET"])).toEqual(
      [
        [`${api}/uploads`, "POST"],
        [signedUpload, "PUT"],
        [`${api}/uploads/mux-upload`, "GET"],
        [`${api}/assets/mux-asset`, "DELETE"],
      ],
    );
    for (const [url, init] of fetchImpl.mock.calls) {
      expect(init).toMatchObject({ redirect: "error", signal: expect.any(AbortSignal) });
      const authorization = new Headers(init?.headers).get("authorization");
      if (String(url) === signedUpload) {
        expect(authorization).toBeNull();
        const file = init?.body;
        if (!(file instanceof Blob)) throw new Error("expected the uploaded file");
        expect(Buffer.from(await file.arrayBuffer())).toEqual(videoBytes);
      } else {
        expect(authorization).toMatch(/^Basic /);
      }
    }
  });
});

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
        drop index public.review_media_video_asset_parent;
      `);
      // The template can be migrated before reviews_app exists. Replay 0019 in this test's
      // empty clone so the migration itself grants the new table and function privileges.
      await db.query(migration);
      await db.query(`
        grant usage on schema public to reviews_app;
        grant select, update on public.review, public.review_media to reviews_app;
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
        status: string;
        deletedAt: Date | null;
        playbackUrl: string | null;
        posterUrl: string | null;
        lastError: string | null;
      }>(
        `
        select status, deleted_at as "deletedAt", playback_url as "playbackUrl",
               poster_url as "posterUrl", last_error as "lastError"
        from public.review_media_video_asset where media_id = $1
      `,
        [mediaId],
      );
      return rows[0];
    });
  }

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
    expect(submitUpload).toHaveBeenCalledExactlyOnceWith(media);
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
});
