import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createPublicReadHandler } from "../../src/api/public-read.ts";
import {
  signCloudflareStreamWebhook,
  signMuxWebhook,
  type Mp4RenditionState,
  type VideoProvider,
} from "../../src/domain/video-processing.ts";
import { createPublicReads } from "../../src/service/public-reads.ts";
import {
  createVideoProcessingService,
  type VideoProcessorAdapter,
} from "../../src/service/video-processing.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createQueryCounter } from "../support/query-counter.ts";
import { createWorld, type World } from "../support/world.ts";

const productId = "mp4-product";
const secret = "synthetic-mp4-webhook-fixture";
const cfMp4 = (uid: string) =>
  `https://customer-abc123.cloudflarestream.com/${uid}/downloads/default.mp4`;

function signed(provider: VideoProvider, payload: unknown, now: Date): Request {
  const body = JSON.stringify(payload);
  const timestamp = Math.floor(now.getTime() / 1000);
  const headers =
    provider === "cloudflare_stream"
      ? { "webhook-signature": signCloudflareStreamWebhook(body, secret, timestamp) }
      : { "mux-signature": signMuxWebhook(body, secret, timestamp) };
  return new Request("https://reviews.example.com/webhook", { method: "POST", headers, body });
}

const cloudflareReady = (uid: string) => ({
  uid,
  readyToStream: true,
  status: { state: "ready" },
  playback: { hls: `https://customer-abc123.cloudflarestream.com/${uid}/manifest/video.m3u8` },
  thumbnail: `https://customer-abc123.cloudflarestream.com/${uid}/thumbnails/thumbnail.jpg`,
  duration: 2,
});

const muxReady = (id: string) => ({
  type: "video.asset.ready",
  data: { id, status: "ready", duration: 2, playback_ids: [{ id: "pb_e2e", policy: "public" }] },
});

const rendition = (assetId: string) => ({
  type: "video.asset.static_rendition.ready",
  data: { asset_id: assetId, name: "highest.mp4", ext: "mp4", status: "ready" },
});

type PublicMedia = {
  id: string;
  kind: string;
  url?: string;
  playbackUrl?: string;
  mp4Url?: string;
};
type PublicItem = {
  id: string;
  productTitle: string | null;
  productUrl: string | null;
  media: PublicMedia[];
};

describe("W2-C progressive MP4 renditions end to end", () => {
  let w: World;
  let app: pg.Pool;

  beforeAll(async () => {
    w = await createWorld();
    app = await reviewsAppPool(w.pool, 4);
  });

  afterAll(async () => {
    await app?.end();
    await w?.close();
  });

  async function publishedVideo(existing?: Awaited<ReturnType<World["tenant"]>>) {
    const tenant = existing ?? (await w.tenant());
    const reviewId = randomUUID();
    const mediaId = randomUUID();
    const now = w.clock.now();
    await withTenantTransaction(w.pool, tenant.id, async (db) => {
      await db.query(
        `insert into public.review
           (id, tenant_id, subject_kind, product_id, source, collection_method,
            app_verification_status, verification_method, state, current_revision,
            published_revision, published_rating, published_at, submitted_at, created_at, updated_at)
         values ($1, $2, 'product', $3, 'onsite', 'unsolicited', 'unverified', 'none',
                 'published', 1, 1, 4, $4, $4, $4, $4)`,
        [reviewId, tenant.id, productId, now],
      );
      await db.query(
        `insert into public.review_revision
           (review_id, tenant_id, n, rating, title, body, body_hash, submitted_at)
         values ($1, $2, 1, 4, 'Clip', 'Plays everywhere now.', 'hash', $3)`,
        [reviewId, tenant.id, now],
      );
      await db.query(
        `insert into public.review_media (id, tenant_id, review_id, kind, storage_key, status)
         values ($1, $2, $3, 'video', $4, 'published')`,
        [mediaId, tenant.id, reviewId, `mp4-test/${mediaId}`],
      );
    });
    return { tenant, reviewId, mediaId };
  }

  function service(provider: VideoProvider, mp4Rendition: VideoProcessorAdapter["mp4Rendition"]) {
    const externalAssetId = `asset_${randomUUID().replaceAll("-", "")}`;
    const adapter: VideoProcessorAdapter = {
      provider,
      submitUpload: async () => ({ externalAssetId }),
      deleteAsset: async () => {},
      ...(mp4Rendition ? { mp4Rendition } : {}),
    };
    const video = createVideoProcessingService({
      pool: app,
      clock: w.clock,
      adapter,
      webhookSecrets: { [provider]: secret },
    });
    return { externalAssetId, video };
  }

  async function submit(
    video: ReturnType<typeof service>["video"],
    v: Awaited<ReturnType<typeof publishedVideo>>,
  ) {
    await video.submitMediaForProcessing(v.tenant.id, {
      reviewId: v.reviewId,
      mediaId: v.mediaId,
      bytes: new Uint8Array([0, 0, 0, 16]),
      mimeType: "video/mp4",
    });
  }

  async function storedMp4(tenantId: string, mediaId: string): Promise<string | null> {
    return withTenantTransaction(app, tenantId, async (db) => {
      const { rows } = await db.query<{ mp4Url: string | null }>(
        `select mp4_url as "mp4Url" from public.review_media where id = $1`,
        [mediaId],
      );
      return rows[0]?.mp4Url ?? null;
    });
  }

  async function publicReads(publicKey: string, reviewId: string) {
    const handle = createPublicReadHandler({ pool: app, videoProcessorConfigured: true });
    const get = async (path: string) => {
      const response = await handle(new Request(`https://reviews.example/v1/${publicKey}${path}`));
      expect(response.status, path).toBe(200);
      return response.json() as Promise<Record<string, unknown>>;
    };
    const single = (await get(`/reviews/${reviewId}`)).review as PublicItem;
    const feed = ((await get("/reviews")).reviews as PublicItem[])[0];
    const page = ((await get(`/products/${productId}/reviews`)).reviews as PublicItem[])[0];
    const sorted = (
      (await get(`/products/${productId}/reviews?sort=highest_rating`)).reviews as PublicItem[]
    )[0];
    return { single, feed, page, sorted };
  }

  it("requests the Cloudflare download on ready and serves it as the playable URL on every read", async () => {
    const v = await publishedVideo();
    const mp4Rendition = vi.fn<(id: string) => Promise<Mp4RenditionState>>();
    const { externalAssetId, video } = service("cloudflare_stream", mp4Rendition);
    mp4Rendition.mockResolvedValue({ status: "ready", url: cfMp4(externalAssetId) });
    await submit(video, v);

    const response = await video.handleProviderWebhook(
      "cloudflare_stream",
      signed("cloudflare_stream", cloudflareReady(externalAssetId), w.clock.now()),
    );
    expect(response.status).toBe(200);
    expect(mp4Rendition).toHaveBeenCalledExactlyOnceWith(externalAssetId);
    expect(await storedMp4(v.tenant.id, v.mediaId)).toBe(cfMp4(externalAssetId));

    const reads = await publicReads(v.tenant.publicKey, v.reviewId);
    for (const [name, item] of Object.entries(reads)) {
      expect(item?.media, name).toEqual([
        expect.objectContaining({
          id: v.mediaId,
          kind: "video",
          url: cfMp4(externalAssetId),
          mp4Url: cfMp4(externalAssetId),
          playbackUrl: `https://customer-abc123.cloudflarestream.com/${externalAssetId}/manifest/video.m3u8`,
        }),
      ]);
    }

    expect(await video.eraseVideoAssetsForReview(v.tenant.id, v.reviewId)).toEqual({
      deleted: 1,
      pending: 0,
    });
    expect(await storedMp4(v.tenant.id, v.mediaId)).toBeNull();
  });

  it("reads a product page that shows a processed video in one statement", async () => {
    const v = await publishedVideo();
    const { externalAssetId, video } = service("cloudflare_stream", async (id) => ({
      status: "ready",
      url: cfMp4(id),
    }));
    await submit(video, v);
    await video.handleProviderWebhook(
      "cloudflare_stream",
      signed("cloudflare_stream", cloudflareReady(externalAssetId), w.clock.now()),
    );
    const counter = createQueryCounter(app);
    const reads = createPublicReads(counter.pool, { videoProcessorConfigured: true });
    // The first read loads the shop's widget settings, which stay cached.
    await reads.productPage(v.tenant.id, productId, {});
    counter.reset();

    const page = await reads.productPage(v.tenant.id, productId, {});

    expect(page.reviews[0]?.media).toEqual([
      expect.objectContaining({ id: v.mediaId, url: cfMp4(externalAssetId) }),
    ]);
    expect(counter.statements).toEqual([expect.stringContaining("fetch_product_page_bundle")]);
  });

  it("stores a Cloudflare download the webhook already reports ready without asking again", async () => {
    const v = await publishedVideo();
    const mp4Rendition = vi.fn<(id: string) => Promise<Mp4RenditionState>>();
    const { externalAssetId, video } = service("cloudflare_stream", mp4Rendition);
    await submit(video, v);
    const payload = {
      ...cloudflareReady(externalAssetId),
      downloads: { default: { status: "ready", url: cfMp4(externalAssetId) } },
    };
    await video.handleProviderWebhook(
      "cloudflare_stream",
      signed("cloudflare_stream", payload, w.clock.now()),
    );
    expect(mp4Rendition).not.toHaveBeenCalled();
    expect(await storedMp4(v.tenant.id, v.mediaId)).toBe(cfMp4(externalAssetId));
  });

  it("keeps HLS as the URL while the MP4 is preparing and picks it up on the periodic reconcile", async () => {
    const v = await publishedVideo();
    const mp4Rendition = vi.fn<(id: string) => Promise<Mp4RenditionState>>();
    const { externalAssetId, video } = service("cloudflare_stream", mp4Rendition);
    mp4Rendition.mockResolvedValueOnce({ status: "preparing" });
    await submit(video, v);
    await video.handleProviderWebhook(
      "cloudflare_stream",
      signed("cloudflare_stream", cloudflareReady(externalAssetId), w.clock.now()),
    );
    expect(await storedMp4(v.tenant.id, v.mediaId)).toBeNull();
    const before = await publicReads(v.tenant.publicKey, v.reviewId);
    expect(before.single.media[0]).not.toHaveProperty("mp4Url");
    expect(before.single.media[0]?.url).toMatch(/\.m3u8$/);

    mp4Rendition.mockResolvedValueOnce({ status: "ready", url: cfMp4(externalAssetId) });
    expect(await video.reconcileQueuedUploads(v.tenant.id)).toBe(1);
    expect(await storedMp4(v.tenant.id, v.mediaId)).toBe(cfMp4(externalAssetId));
    // Nothing left to look up.
    expect(await video.reconcileQueuedUploads(v.tenant.id)).toBe(0);
    expect(mp4Rendition).toHaveBeenCalledTimes(2);
  });

  it("polls due renditions oldest first and backs off, so the 11th video is never starved", async () => {
    const mp4Rendition = vi.fn<(id: string) => Promise<Mp4RenditionState>>();
    const { video } = service("cloudflare_stream", mp4Rendition);
    const first = await publishedVideo();
    const tenant = first.tenant;
    const videos = [first];
    for (let i = 1; i < 11; i++) videos.push(await publishedVideo(tenant));
    const assets = new Map<string, string>();
    mp4Rendition.mockResolvedValue({ status: "preparing" });
    for (const [i, v] of videos.entries()) {
      const externalAssetId = `stuck_${i}_${randomUUID().replaceAll("-", "")}`;
      await w.pool.query(
        `insert into public.review_media_video_asset
           (tenant_id, media_id, review_id, provider, external_asset_id, status, playback_url, poster_url, created_at, updated_at)
         values ($1, $2, $3, 'cloudflare_stream', $4, 'ready', $5, $5, $6, $6)`,
        [
          tenant.id,
          v.mediaId,
          v.reviewId,
          externalAssetId,
          `https://customer-abc123.cloudflarestream.com/${externalAssetId}/manifest/video.m3u8`,
          new Date(w.clock.now().getTime() - (11 - i) * 60_000),
        ],
      );
      assets.set(externalAssetId, v.mediaId);
    }
    const lastId = [...assets.keys()].at(-1)!;
    mp4Rendition.mockImplementation(async (id) =>
      id === lastId ? { status: "ready", url: cfMp4(id) } : { status: "preparing" },
    );

    expect(await video.reconcileQueuedUploads(tenant.id, 10)).toBe(0);
    expect(mp4Rendition).toHaveBeenCalledTimes(10);
    expect(mp4Rendition).not.toHaveBeenCalledWith(lastId);

    expect(await video.reconcileQueuedUploads(tenant.id, 10)).toBe(1);
    expect(mp4Rendition).toHaveBeenLastCalledWith(lastId);
    expect(await storedMp4(tenant.id, videos[10]!.mediaId)).toBe(cfMp4(lastId));
    expect(mp4Rendition).toHaveBeenCalledTimes(11);
  });

  it("builds the Mux MP4 from the playback ID when the static rendition webhook arrives", async () => {
    const v = await publishedVideo();
    const { externalAssetId, video } = service("mux", async () => ({ status: "preparing" }));
    await submit(video, v);
    await video.handleProviderWebhook(
      "mux",
      signed("mux", muxReady(externalAssetId), w.clock.now()),
    );
    expect(await storedMp4(v.tenant.id, v.mediaId)).toBeNull();

    const renditionReady = {
      type: "video.asset.static_rendition.ready",
      data: {
        id: "rendition_1",
        asset_id: externalAssetId,
        name: "highest.mp4",
        ext: "mp4",
        status: "ready",
        resolution: "highest",
      },
    };
    const response = await video.handleProviderWebhook(
      "mux",
      signed("mux", renditionReady, w.clock.now()),
    );
    expect(response.status).toBe(200);
    expect(await storedMp4(v.tenant.id, v.mediaId)).toBe(
      "https://stream.mux.com/pb_e2e/highest.mp4",
    );

    const reads = await publicReads(v.tenant.publicKey, v.reviewId);
    for (const [name, item] of Object.entries(reads)) {
      expect(item?.media[0], name).toMatchObject({
        url: "https://stream.mux.com/pb_e2e/highest.mp4",
        mp4Url: "https://stream.mux.com/pb_e2e/highest.mp4",
        playbackUrl: "https://stream.mux.com/pb_e2e.m3u8",
      });
    }
  });

  it("ignores an MP4 for an asset that is not ready or belongs to no stored media", async () => {
    const v = await publishedVideo();
    const { externalAssetId, video } = service("mux", undefined);
    await submit(video, v);
    // Still processing: nothing to build the URL from yet.
    expect(
      (
        await video.handleProviderWebhook(
          "mux",
          signed("mux", rendition(externalAssetId), w.clock.now()),
        )
      ).status,
    ).toBe(200);
    expect(await storedMp4(v.tenant.id, v.mediaId)).toBeNull();
    expect(
      (
        await video.handleProviderWebhook(
          "mux",
          signed("mux", rendition("asset_unknown"), w.clock.now()),
        )
      ).status,
    ).toBe(503);
  });

  it("names each feed review's product, and leaves product reads as one product's page", async () => {
    const v = await publishedVideo();
    await withTenantTransaction(w.pool, v.tenant.id, (db) =>
      db.query(
        `insert into public.product_name (tenant_id, product_id, name, named_at, product_url)
         values ($1, $2, 'Trail Runner', $3, 'https://shop.example/products/trail-runner')`,
        [v.tenant.id, productId, w.clock.now()],
      ),
    );
    const reads = await publicReads(v.tenant.publicKey, v.reviewId);
    expect(reads.feed).toMatchObject({
      productTitle: "Trail Runner",
      productUrl: "https://shop.example/products/trail-runner",
    });
    for (const name of ["single", "page", "sorted"] as const) {
      expect(reads[name], name).not.toHaveProperty("productTitle");
      expect(reads[name], name).not.toHaveProperty("productUrl");
    }
    // The single review and the product page still read the same.
    expect(reads.single).toEqual(reads.page);
  });

  it("never serves a stored product URL that is not http(s)", async () => {
    const v = await publishedVideo();
    await withTenantTransaction(w.pool, v.tenant.id, (db) =>
      db.query(
        `insert into public.product_name (tenant_id, product_id, name, named_at, product_url)
         values ($1, $2, 'Odd', $3, 'javascript:alert(1)')`,
        [v.tenant.id, productId, w.clock.now()],
      ),
    );
    const { feed } = await publicReads(v.tenant.publicKey, v.reviewId);
    expect(feed).toMatchObject({ productTitle: "Odd", productUrl: null });
  });
});
