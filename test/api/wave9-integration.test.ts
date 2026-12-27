import { randomSecret } from "@archwayai/host-kit/testing";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi, type MockInstance } from "vitest";
import { createReviewsAppHandler } from "../../src/api/app.ts";
import {
  normalizeJudgemeRecord,
  normalizePowerReviewsRecord,
  parseJudgemeCsv,
  parsePowerReviewsCsv,
} from "../../src/domain/import-key.ts";
import { signAdminS2SRequest } from "../../src/domain/s2s-auth.ts";
import { streamCsvRecords } from "../../src/domain/streaming-import.ts";
import {
  signCloudflareStreamWebhook,
  signMuxWebhook,
  type VideoProvider,
} from "../../src/domain/video-processing.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp } from "../../src/runtime/server.ts";
import type { CsvImportFormat } from "../../src/service/importers.ts";
import type { SyndicationHttpRequest } from "../../src/service/retail-syndication-delivery.ts";
import { SHOP_APP_SYNC_KEY } from "../../src/service/shop-app-sync.ts";
import type { VideoProcessorAdapter } from "../../src/service/video-processing.ts";
import { createReviewsWorkerRunner } from "../../src/service/worker-runner.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { createWorld, installTestShop, lead, reviewInput, type World } from "../support/world.ts";

const APP = "https://reviews.example.org";
const adminSecret = randomSecret();
const videoSecret = "synthetic-video-webhook-fixture";
const PARTNER_SECRET = "partner-secret-DO-NOT-LEAK-123";
const PUBLIC_IP = "93.184.216.34";
const env = {
  DATABASE_URL: "postgresql://localhost/reviews",
  APP_BASE_URL: APP,
  KEYRING_JSON: JSON.stringify({ primary: randomBytes(32).toString("base64") }),
  KEYRING_PRIMARY_KEY_ID: "primary",
  CHECKOUT_SIGNING_SECRET: randomSecret(),
  SENDER_HMAC_SECRET: randomSecret(),
  ADMIN_HMAC_SECRET: adminSecret,
};
const config = parseRuntimeConfig(env);
const videoBytes = Buffer.from("000000106674797069736f6d00000000", "hex");

const JUDGEME_CSV = [
  "id,product_id,product_handle,rating,title,body,reviewer_name,review_date,status",
  'jm-1,101,mug,5,"Great, really","Keeps tea warm — all day",Ana,2026-11-01T10:00:00Z,published',
  "jm-2,101,mug,1,Broken,Arrived cracked,Ben,2026-11-02T10:00:00Z,published",
  'jm-3,102,pot,3,Okay,"Fine pot,\nsecond line",Cy,2026-11-03T10:00:00Z,hidden',
  "jm-4,,,4,Store,Fast shipping,Di,2026-11-04T10:00:00Z,published",
  "jm-5,101,mug,0,No rating,Dropped row,Ed,2026-11-05T10:00:00Z,published",
  "jm-6,102,pot,2,Meh,Lid wobbles,Fi,2026-11-06T10:00:00Z,pending",
].join("\r\n");
const POWERREVIEWS_CSV = [
  "review_id,page_id,sku,rating,headline,comments,nickname,created_date,status",
  'pr-1,PAGE-9,SKU-9,1,"Broke, sadly",Handle snapped on day one,Dana,2026-11-30T10:00:00Z,approved',
  "pr-2,,,5,Great shop,Fast shipping,Lee,2026-11-29T10:00:00Z,rejected",
  "pr-3,PAGE-9,,4,Solid,Does the job,Kim,2026-11-28T10:00:00Z,approved",
].join("\n");

function byteChunks(text: string, size: number): Uint8Array[] {
  const bytes = new TextEncoder().encode(text);
  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < bytes.length; offset += size) {
    chunks.push(bytes.subarray(offset, offset + size));
  }
  return chunks;
}

async function resolveShopSession() {
  return {
    graphqlEndpoint: "https://w9-shop.myshopify.com/admin/api/{version}/graphql.json",
    accessToken: "shpat_w9_fixture",
  };
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

describe("Wave 9c streaming CSV normalizers", () => {
  it.each([
    ["Judge.me", JUDGEME_CSV, normalizeJudgemeRecord, parseJudgemeCsv],
    ["PowerReviews", POWERREVIEWS_CSV, normalizePowerReviewsRecord, parsePowerReviewsCsv],
  ] as const)("%s streamed in 7-byte chunks matches the whole-file parser", async (...args) => {
    const [, csv, normalize, parse] = args;
    const streamed = [];
    for await (const { record } of streamCsvRecords(byteChunks(csv, 7))) {
      const row = normalize(record);
      if (row) streamed.push(row);
    }
    expect(streamed).toEqual(parse(csv));
    expect(streamed.length).toBeGreaterThan(1);
  });
});

describe("Wave 9 wiring over PostgreSQL", () => {
  let w: World;
  let deps: ReturnType<typeof composeReviewsApp>;
  let app: (request: Request) => Promise<Response>;
  let fetchSpy: MockInstance<typeof fetch>;
  const metafieldCalls: { variables: Record<string, unknown> }[] = [];
  const partnerRequests: SyndicationHttpRequest[] = [];
  const assetIds: string[] = [];
  const submitUpload = vi.fn<VideoProcessorAdapter["submitUpload"]>(async () => {
    const externalAssetId = randomUUID();
    assetIds.push(externalAssetId);
    return { externalAssetId };
  });
  const deleteAsset = vi.fn<VideoProcessorAdapter["deleteAsset"]>(async () => {});

  beforeAll(async () => {
    w = await createWorld();
    fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        query?: string;
        variables?: Record<string, unknown>;
      };
      if (body.query?.includes("metafieldsSet")) {
        metafieldCalls.push({ variables: body.variables ?? {} });
        return Response.json({ data: { metafieldsSet: { metafields: [], userErrors: [] } } });
      }
      return Response.json({ data: {} });
    });
    deps = composeReviewsApp(w.pool, config, w.clock, {
      resolveShopSession,
      retailSyndicationResolveHostIps: async () => [PUBLIC_IP],
      retailSyndicationTransport: async (request) => {
        partnerRequests.push(request);
        return { status: 200 };
      },
      videoAdapter: { provider: "cloudflare_stream", submitUpload, deleteAsset },
      videoWebhookSecrets: { cloudflare_stream: videoSecret },
    });
    app = createReviewsAppHandler(deps);
  });

  afterAll(async () => {
    fetchSpy?.mockRestore();
    await w?.close();
  });

  function admin(
    method: string,
    path: string,
    tenantId: string,
    body = "",
    role: "lead" | "moderator" | "agent" = "lead",
  ): Request {
    const timestamp = Math.floor(w.clock.now().getTime() / 1000);
    const actor =
      role === "agent"
        ? ({ actorKind: "agent", role } as const)
        : ({ actorKind: "person", role } as const);
    const signature = signAdminS2SRequest({
      secret: adminSecret,
      timestamp,
      method,
      pathnameAndQuery: path,
      rawBody: body,
      tenantId,
      actorId: lead.id,
      ...actor,
    });
    return new Request(APP + path, {
      method,
      headers: {
        "content-type": "application/json",
        "x-archway-timestamp": String(timestamp),
        "x-archway-tenant": tenantId,
        "x-archway-actor": lead.id,
        "x-archway-actor-kind": actor.actorKind,
        "x-archway-role": role,
        "x-archway-admin-signature": signature,
      },
      ...(body ? { body } : {}),
    });
  }

  async function publishedReview(tenantId: string, productId: string, tag: string) {
    const { reviewId } = await deps.core.submitReview(
      tenantId,
      reviewInput({
        subject: { kind: "product", productId },
        content: { title: `Title ${tag}`, body: `Review body ${tag}.`, rating: 4 },
        author: { customerId: `cust-${tag}`, displayName: `Buyer ${tag}`, email: `${tag}@ex.com` },
        order: { orderId: `order-${tag}`, lineItemId: `li-${tag}` },
      }),
    );
    await deps.core.decide(
      tenantId,
      reviewId,
      { action: "publish", revision: 1 },
      lead,
      `pub-${tag}`,
    );
    return reviewId;
  }

  async function publishedVideo(tenantId: string, reviewId: string) {
    const mediaId = randomUUID();
    await withTenantTransaction(w.pool, tenantId, (db) =>
      db.query(
        `insert into review_media (id, tenant_id, review_id, kind, storage_key, status)
         values ($1, $2, $3, 'video', $4, 'published')`,
        [mediaId, tenantId, reviewId, `media/${tenantId}/${mediaId}.mp4`],
      ),
    );
    await deps.videoProcessing!.submitMediaForProcessing(tenantId, {
      reviewId,
      mediaId,
      bytes: videoBytes,
      mimeType: "video/mp4",
    });
    return { mediaId, externalAssetId: assetIds.at(-1)! };
  }

  function videoWebhook(provider: VideoProvider, payload: unknown, signed = true): Request {
    const body = JSON.stringify(payload);
    const timestamp = Math.floor(w.clock.now().getTime() / 1000);
    const headers: Record<string, string> = {};
    if (signed && provider === "cloudflare_stream") {
      headers["webhook-signature"] = signCloudflareStreamWebhook(body, videoSecret, timestamp);
    } else if (signed) {
      headers["mux-signature"] = signMuxWebhook(body, videoSecret, timestamp);
    }
    return new Request(`${APP}/v1/webhooks/video/${provider}`, { method: "POST", headers, body });
  }

  async function publicMedia(publicKey: string, reviewId: string) {
    const res = await app(new Request(`${APP}/v1/${publicKey}/reviews/${reviewId}`));
    if (res.status !== 200) return { status: res.status, media: [] };
    const body = (await res.json()) as { review: { media: Record<string, unknown>[] } };
    return { status: res.status, media: body.review.media };
  }

  async function tenantCount(table: string, tenantId: string): Promise<number> {
    const { rows } = await w.pool.query<{ n: number }>(
      `select count(*)::int as n from ${table} where tenant_id = $1`,
      [tenantId],
    );
    return rows[0]!.n;
  }

  it("serves person-only /v1/admin/syndication/* with a redacted credential, enqueue, dispatch and GSR", async () => {
    const tenant = await deps.core.createTenant({
      host: "shopify",
      shopKey: "w9-synd.myshopify.com",
    });
    await deps.billing.recordSubscriptionUpdate(tenant.id, { planTier: "scale", status: "active" });
    await publishedReview(tenant.id, "prod-synd", "synd-1");
    const targetsPath = "/v1/admin/syndication/targets";

    expect((await app(new Request(APP + targetsPath))).status).toBe(401);
    expect((await app(admin("GET", targetsPath, tenant.id, "", "agent"))).status).toBe(403);

    const targetBody = JSON.stringify({
      partner: "walmart",
      channel: "retail_syndication",
      transport: "https_push",
      endpointUrl: "https://walmart.example.com/reviews?sig=presigned-secret",
      partnerAccountId: "seller-1",
      credential: PARTNER_SECRET,
    });
    const put = await app(admin("PUT", targetsPath, tenant.id, targetBody));
    expect(put.status).toBe(200);
    const putText = await put.text();
    expect(putText).not.toContain(PARTNER_SECRET);
    expect(putText).not.toContain("presigned-secret");
    const { target } = JSON.parse(putText) as {
      target: { id: string; hasCredential: boolean; updatedAt: string };
    };
    expect(target).toMatchObject({ hasCredential: true, enabled: true });

    const listed = await app(admin("GET", targetsPath, tenant.id));
    expect(((await listed.json()) as { targets: unknown[] }).targets).toHaveLength(1);

    const deliveriesPath = "/v1/admin/syndication/deliveries";
    const enqueueBody = JSON.stringify({ targetId: target.id, batchKey: "2026-12-01" });
    const created = await app(admin("POST", deliveriesPath, tenant.id, enqueueBody));
    expect(created.status).toBe(201);
    const duplicate = await app(admin("POST", deliveriesPath, tenant.id, enqueueBody));
    expect(duplicate.status).toBe(200);
    expect(await duplicate.json()).toMatchObject({ duplicate: true });

    const dispatched = await app(
      admin("POST", `${deliveriesPath}/dispatch`, tenant.id, JSON.stringify({ limit: 5 })),
    );
    expect(dispatched.status).toBe(200);
    expect(await dispatched.json()).toMatchObject({ claimed: 1, delivered: 1 });
    expect(partnerRequests.map((r) => [r.url.hostname, r.pinnedIp])).toEqual([
      ["walmart.example.com", PUBLIC_IP],
    ]);

    const delivered = await app(
      admin("GET", `${deliveriesPath}?status=delivered&limit=10`, tenant.id),
    );
    expect(((await delivered.json()) as { deliveries: unknown[] }).deliveries).toHaveLength(1);
    expect((await app(admin("GET", `${deliveriesPath}?limit=abc`, tenant.id))).status).toBe(400);

    const disabled = await app(
      admin(
        "POST",
        `${targetsPath}/${target.id}/disable`,
        tenant.id,
        JSON.stringify({ expectedUpdatedAt: target.updatedAt }),
      ),
    );
    expect(disabled.status).toBe(200);
    expect(await disabled.json()).toMatchObject({ target: { id: target.id, enabled: false } });

    const gsr = await app(admin("GET", "/v1/admin/syndication/gsr-eligibility", tenant.id));
    expect(gsr.status).toBe(200);
    expect(await gsr.json()).toMatchObject({ eligible: false, reviewCount12m: 0 });

    expect((await app(admin("PUT", targetsPath, tenant.id, "[1,2]"))).status).toBe(400);
    const oversized = JSON.stringify({ partner: "walmart", pad: "x".repeat(1024 * 1024) });
    expect((await app(admin("PUT", targetsPath, tenant.id, oversized))).status).toBe(413);
  });

  it("serves person-only /v1/admin/shop-app/sync and /ingest with an idempotent pending import", async () => {
    const tenant = await deps.core.createTenant({
      host: "shopify",
      shopKey: "w9-shopapp.myshopify.com",
    });
    const priorCalls = metafieldCalls.length;
    const syncBody = JSON.stringify({ productId: "gid://shopify/Product/123456" });
    const manualSync = () => app(admin("POST", "/v1/admin/shop-app/sync", tenant.id, syncBody));
    expect((await manualSync()).status).toBe(404);
    await installTestShop(w, tenant.id);
    await w.pool.query(
      "update host_install set shop_domain='different.myshopify.com' where tenant_id=$1",
      [tenant.id],
    );
    expect((await manualSync()).status).toBe(404);
    expect(metafieldCalls).toHaveLength(priorCalls);
    await w.pool.query(
      "update host_install set shop_domain='w9-shopapp.myshopify.com' where tenant_id=$1",
      [tenant.id],
    );
    await publishedReview(tenant.id, "123456", "sa-a");
    await publishedReview(tenant.id, "123456", "sa-b");

    expect(
      (await app(new Request(`${APP}/v1/admin/shop-app/sync`, { method: "POST", body: syncBody })))
        .status,
    ).toBe(401);
    expect(
      (await app(admin("POST", "/v1/admin/shop-app/sync", tenant.id, syncBody, "agent"))).status,
    ).toBe(403);

    const synced = await manualSync();
    expect(synced.status).toBe(200);
    expect(await synced.json()).toEqual({ productId: "123456", reviewCount: 2 });
    const metafield = (
      metafieldCalls.at(-1)!.variables.metafields as {
        ownerId: string;
        key: string;
        value: string;
      }[]
    )[0]!;
    expect(metafield).toMatchObject({
      ownerId: "gid://shopify/Product/123456",
      key: SHOP_APP_SYNC_KEY,
    });
    expect((JSON.parse(metafield.value) as { reviews: unknown[] }).reviews).toHaveLength(2);

    const ingestBody = JSON.stringify({
      reviews: [
        {
          id: "sa-review-1",
          productId: "gid://shopify/Product/123456",
          rating: 2,
          body: "Arrived broken, sadly.",
          createdAt: "2026-11-20T10:00:00.000Z",
          verifiedPurchase: false,
        },
        { id: "bad" },
      ],
    });
    const ingested = await app(admin("POST", "/v1/admin/shop-app/ingest", tenant.id, ingestBody));
    expect(ingested.status).toBe(200);
    expect(await ingested.json()).toEqual({
      imported: 1,
      skippedTombstoned: 0,
      skippedDuplicate: 0,
      invalid: 1,
    });
    const { rows } = await w.pool.query<{ source: string; state: string }>(
      `select r.source::text as source, r.state::text as state
       from review r join review_external_ref x on x.review_id = r.id
       where r.tenant_id = $1 and x.source_id = 'sa-review-1'`,
      [tenant.id],
    );
    expect(rows).toEqual([{ source: "shop_app", state: "pending" }]);

    w.clock.advance(1000);
    const replay = await app(admin("POST", "/v1/admin/shop-app/ingest", tenant.id, ingestBody));
    expect(await replay.json()).toMatchObject({ imported: 0, skippedDuplicate: 1 });
    expect(
      (await app(admin("POST", "/v1/admin/shop-app/ingest", tenant.id, '{"reviews":{}}'))).status,
    ).toBe(400);
  });

  it("limits Shop intake to a lead reading their own active Shopify store without parameters", async () => {
    const path = "/v1/admin/shop-app/intake";
    const { id } = await w.tenant();
    const commerce = await w.core.createTenant({ host: "commerce", shopKey: "intake.example.com" });
    expect((await app(new Request(APP + path))).status).toBe(401);
    for (const role of ["moderator", "agent"] as const) {
      expect((await app(admin("GET", path, id, "", role))).status).toBe(403);
    }
    for (const query of ["?limit=1", "?source=", `?tenantId=${commerce.id}`]) {
      expect((await app(admin("GET", path + query, id))).status).toBe(400);
    }
    expect((await app(admin("POST", path, id))).status).toBe(404);
    expect((await app(admin("GET", path, id))).status).toBe(404);
    await installTestShop(w, id);
    expect((await app(admin("GET", path, id))).status).toBe(200);
    await w.pool.query("update tenant set redact_requested_at = $2 where id = $1", [
      id,
      w.clock.now(),
    ]);
    for (const tenant of [commerce.id, id]) {
      const response = await app(admin("GET", path, tenant));
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({ error: "not_found" });
    }
  });

  it("shows recorded Shop batches after filtering and replay, without issuing a new sync", async () => {
    const { id } = await w.tenant();
    await installTestShop(w, id);
    const calls = fetchSpy.mock.calls.length;
    const ingest = async (reviews: unknown[]) => {
      const response = await app(
        admin("POST", "/v1/admin/shop-app/ingest", id, JSON.stringify({ reviews })),
      );
      expect(response.status).toBe(200);
      return response.json();
    };
    const intake = async () => {
      const response = await app(admin("GET", "/v1/admin/shop-app/intake", id));
      expect(response.status).toBe(200);
      return response.json();
    };
    await ingest([]);
    await ingest([{ id: "invalid" }]);
    expect(await intake()).toEqual({ batches: [] });
    const first = w.clock.now().toISOString();
    const review = {
      id: "private-shop-id",
      productId: "777",
      authorName: "Private author",
      body: "This must stay out of the batch report.",
      rating: 1,
      verifiedPurchase: false,
      createdAt: first,
    };
    expect(await ingest([review, review, {}])).toMatchObject({
      imported: 1,
      skippedDuplicate: 1,
      invalid: 1,
    });
    w.clock.advance(1000);
    const second = w.clock.now().toISOString();
    expect(await ingest([review])).toMatchObject({ imported: 0, skippedDuplicate: 1 });
    const skipped = { tombstoneSkipped: 0, unmapped: 0, conflicts: 0 };
    const expected = {
      batches: [
        {
          startedAt: second,
          finishedAt: second,
          status: "completed",
          counts: { created: 0, queuedForModeration: 0, merged: 1, ...skipped },
        },
        {
          startedAt: first,
          finishedAt: first,
          status: "completed",
          counts: { created: 1, queuedForModeration: 1, merged: 0, ...skipped },
        },
      ],
    };
    expect(await intake()).toEqual(expected);
    expect(await intake()).toEqual(expected);
    expect(await tenantCount("import_batch", id)).toBe(2);
    expect(await tenantCount("review", id)).toBe(1);
    expect(await tenantCount("shop_app_sync_lease", id)).toBe(0);
    expect(fetchSpy).toHaveBeenCalledTimes(calls);
  });

  it("applies signed Cloudflare Stream and Mux webhooks and exposes only ready playback", async () => {
    const tenant = await deps.core.createTenant({
      host: "shopify",
      shopKey: "w9-video.myshopify.com",
    });
    const reviewId = await publishedReview(tenant.id, "prod-video", "vid-1");
    const ready = await publishedVideo(tenant.id, reviewId);
    const pending = await publishedVideo(tenant.id, reviewId);

    const readyPayload = {
      uid: ready.externalAssetId,
      readyToStream: true,
      status: { state: "ready" },
      playback: { hls: "https://video.example.com/manifest.m3u8" },
      thumbnail: "https://video.example.com/poster.jpg",
      duration: 1.25,
    };
    expect((await app(videoWebhook("cloudflare_stream", readyPayload, false))).status).toBe(401);
    expect((await publicMedia(tenant.publicKey, reviewId)).media).toEqual([]);

    expect((await app(videoWebhook("cloudflare_stream", readyPayload))).status).toBe(200);
    const failed = {
      uid: pending.externalAssetId,
      status: { state: "error", errorReasonCode: "x" },
    };
    expect((await app(videoWebhook("cloudflare_stream", failed))).status).toBe(200);

    const { media } = await publicMedia(tenant.publicKey, reviewId);
    expect(media).toEqual([
      {
        id: ready.mediaId,
        kind: "video",
        width: null,
        height: null,
        url: "https://video.example.com/manifest.m3u8",
        playbackUrl: "https://video.example.com/manifest.m3u8",
        posterUrl: "https://video.example.com/poster.jpg",
        durationMs: 1250,
      },
    ]);

    await deps.core.eraseReview(tenant.id, reviewId);
    expect((await publicMedia(tenant.publicKey, reviewId)).status).toBe(404);
    await deps.core.markOutboxDone(
      tenant.id,
      (await deps.core.outbox(tenant.id)).map((job) => job.id),
    );
    await deps.core.finalizeErasure(tenant.id, reviewId);
    const { rows } = await w.pool.query<{ due: Date }>(
      `select max(next_attempt_at) as due from review_media_video_cleanup
       where tenant_id = $1 and completed_at is null`,
      [tenant.id],
    );
    w.clock.set(new Date(rows[0]!.due.getTime() + 1000).toISOString());
    deleteAsset.mockClear();
    const worker = createReviewsWorkerRunner({
      pool: w.pool,
      clock: w.clock,
      core: deps.core,
      cro: deps.cro,
      requests: null,
      videoProcessing: deps.videoProcessing!,
    });
    const summary = await worker.runTick();
    expect(summary.videoCleanupsProcessed).toBe(2);
    expect(deleteAsset.mock.calls.map(([id]) => id).toSorted()).toEqual(
      [ready.externalAssetId, pending.externalAssetId].toSorted(),
    );
    expect(await tenantCount("review_media_video_asset", tenant.id)).toBe(0);

    const muxDelete = vi.fn<VideoProcessorAdapter["deleteAsset"]>(async () => {});
    const muxAssetId = randomUUID();
    const muxDeps = composeReviewsApp(w.pool, config, w.clock, {
      videoAdapter: {
        provider: "mux",
        submitUpload: async () => ({ externalAssetId: muxAssetId }),
        deleteAsset: muxDelete,
      },
      videoWebhookSecrets: { mux: videoSecret },
    });
    const muxApp = createReviewsAppHandler(muxDeps);
    const muxTenant = await deps.core.createTenant({
      host: "shopify",
      shopKey: "w9-mux.myshopify.com",
    });
    const muxReviewId = await publishedReview(muxTenant.id, "prod-mux", "mux-1");
    const muxMediaId = randomUUID();
    await withTenantTransaction(w.pool, muxTenant.id, (db) =>
      db.query(
        `insert into review_media (id, tenant_id, review_id, kind, storage_key, status)
         values ($1, $2, $3, 'video', $4, 'published')`,
        [muxMediaId, muxTenant.id, muxReviewId, `media/${muxTenant.id}/${muxMediaId}.mp4`],
      ),
    );
    await muxDeps.videoProcessing!.submitMediaForProcessing(muxTenant.id, {
      reviewId: muxReviewId,
      mediaId: muxMediaId,
      bytes: videoBytes,
      mimeType: "video/mp4",
    });
    const muxReady = {
      type: "video.asset.ready",
      data: {
        id: muxAssetId,
        playback_ids: [{ id: "public-playback", policy: "public" }],
        duration: 2,
      },
    };
    expect((await muxApp(videoWebhook("mux", muxReady, false))).status).toBe(401);
    expect((await muxApp(videoWebhook("mux", muxReady))).status).toBe(200);
    const muxRead = await muxApp(
      new Request(`${APP}/v1/${muxTenant.publicKey}/reviews/${muxReviewId}`),
    );
    const muxMedia = ((await muxRead.json()) as { review: { media: Record<string, unknown>[] } })
      .review.media[0]!;
    expect(muxMedia).toMatchObject({ id: muxMediaId, durationMs: 2000 });
    expect(muxMedia.playbackUrl).toMatch(/^https:\/\//);
    expect(muxMedia.posterUrl).toMatch(/^https:\/\//);
  });

  it("blocks shop/redact completion until the worker deletes every provider video", async () => {
    const tenant = await deps.core.createTenant({
      host: "shopify",
      shopKey: "w9-gdpr.myshopify.com",
    });
    await deps.billing.recordSubscriptionUpdate(tenant.id, { planTier: "scale", status: "active" });
    const reviewId = await publishedReview(tenant.id, "prod-gdpr", "gdpr-1");
    const { externalAssetId } = await publishedVideo(tenant.id, reviewId);
    const target = await deps.retailSyndicationDelivery.upsertTarget(tenant.id, {
      partner: "target",
      channel: "retail_syndication",
      transport: "https_push",
      endpointUrl: "https://target.example.com/in",
    });
    await deps.retailSyndicationDelivery.enqueueDelivery(tenant.id, target.id, {
      batchKey: "gdpr-batch",
    });
    expect(await tenantCount("retail_syndication_delivery", tenant.id)).toBe(1);

    await w.pool.query("update tenant set uninstalled_at = $2 where id = $1", [
      tenant.id,
      w.clock.now(),
    ]);
    expect(await deps.core.requestTenantRedaction(tenant.id)).toBe(true);

    const worker = createReviewsWorkerRunner({
      pool: w.pool,
      clock: w.clock,
      core: deps.core,
      cro: deps.cro,
      requests: null,
      retailSyndicationDelivery: deps.retailSyndicationDelivery,
      videoProcessing: deps.videoProcessing!,
      ratingSync: {
        async drainOutbox(tenantId) {
          const jobs = await deps.core.outbox(tenantId, { open: true });
          await deps.core.markOutboxDone(
            tenantId,
            jobs.map((job) => job.id),
          );
          return jobs.length;
        },
      },
    });
    const redactedAt = async () =>
      (
        await w.pool.query<{ redactedAt: Date | null }>(
          `select redacted_at as "redactedAt" from tenant where id = $1`,
          [tenant.id],
        )
      ).rows[0]!.redactedAt;

    deleteAsset.mockReset();
    deleteAsset.mockRejectedValue(new Error("provider unavailable"));
    await worker.runTick();
    expect(deleteAsset).toHaveBeenCalledWith(externalAssetId);
    expect(await tenantCount("retail_syndication_delivery", tenant.id)).toBe(0);
    expect(await tenantCount("retail_syndication_target", tenant.id)).toBe(0);
    expect(await redactedAt()).toBeNull();
    const pending = await w.pool.query<{ due: Date }>(
      `select next_attempt_at as due from review_media_video_cleanup
       where tenant_id = $1 and completed_at is null`,
      [tenant.id],
    );
    expect(pending.rows).toHaveLength(1);
    const blocked = await deps.core.processTenantRedaction(tenant.id);
    expect(blocked).toMatchObject({ completed: false, remainingVideoCleanups: 1 });

    deleteAsset.mockReset();
    deleteAsset.mockResolvedValue(undefined);
    w.clock.set(new Date(pending.rows[0]!.due.getTime() + 60_000).toISOString());
    await worker.runTick();
    expect(deleteAsset).toHaveBeenCalledWith(externalAssetId);
    expect(await redactedAt()).not.toBeNull();
    expect(await deps.core.processTenantRedaction(tenant.id)).toMatchObject({
      completed: true,
      remainingVideoCleanups: 0,
    });
  });

  it("streams multi-batch Judge.me and PowerReviews CSV chunks through importCsvStream idempotently", async () => {
    const streamed = await deps.core.createTenant({
      host: "shopify",
      shopKey: "w9-csv.myshopify.com",
    });
    const whole = await deps.core.createTenant({
      host: "shopify",
      shopKey: "w9-csv2.myshopify.com",
    });

    let pulled = 0;
    async function* chunks(text: string) {
      for (const chunk of byteChunks(text, 11)) {
        pulled += 1;
        yield chunk;
      }
    }
    const fileHash = sha256(JUDGEME_CSV);
    const report = await deps.importer.importCsvStream(streamed.id, {
      source: "judgeme_csv",
      chunks: chunks(JUDGEME_CSV),
      fileHash,
      batchSize: 2,
    });
    expect(pulled).toBe(byteChunks(JUDGEME_CSV, 11).length);
    const baseline = await deps.importer.importJudgemeCsv(whole.id, JUDGEME_CSV);
    expect(report.source).toBe("import_judgeme");
    expect(report.counts).toEqual(baseline.counts);
    expect(report.counts.created).toBe(5);

    await expect(
      deps.importer.importCsvStream(streamed.id, {
        source: "judgeme_csv",
        chunks: [JUDGEME_CSV],
        fileHash,
      }),
    ).rejects.toMatchObject({ code: "command_conflict" });
    const rerunText = `${JUDGEME_CSV}\n`;
    const rerun = await deps.importer.importCsvStream(streamed.id, {
      source: "judgeme_csv",
      chunks: [rerunText],
      fileHash: sha256(rerunText),
    });
    expect(rerun.counts).toMatchObject({ created: 0, merged: 5 });

    const pr = await deps.importer.importCsvStream(streamed.id, {
      source: "powerreviews_csv",
      chunks: byteChunks(POWERREVIEWS_CSV, 5),
      fileHash: sha256(POWERREVIEWS_CSV),
      batchSize: 1,
    });
    expect(pr.source).toBe("import_powerreviews");
    expect(pr.counts.created).toBe(3);

    for (const input of [
      { source: "judgeme_csv", fileHash: "not-a-hash" },
      { source: "judgeme_csv", fileHash: sha256("x"), batchSize: 0 },
      { source: "judgeme_csv", fileHash: sha256("x"), batchSize: 501 },
      { source: "toString" as CsvImportFormat, fileHash: sha256("x") },
    ] as const) {
      await expect(
        deps.importer.importCsvStream(streamed.id, { ...input, chunks: [JUDGEME_CSV] }),
      ).rejects.toMatchObject({ code: "invalid_command" });
    }
  });

  it("rejects ambiguous translated columns before creating a batch", async () => {
    const tenant = await deps.core.createTenant({
      host: "commerce",
      shopKey: "translated-import.example.com",
    });
    const send = (column: string) =>
      app(
        admin(
          "POST",
          "/v1/admin/imports",
          tenant.id,
          JSON.stringify({
            format: "yotpo",
            payload: `Review ID,Review Score,Review Content,Estado de la reseña,${column}\na,5,Hola,oculta,true`,
          }),
        ),
      );
    for (const [column, reason] of [
      ["Review Status", "csv_duplicate_columns"],
      ["Estado", "csv_unsupported_column"],
    ] as const) {
      const response = await send(column);
      expect(response.status).toBe(422);
      expect(await response.json()).toEqual({ error: "invalid_content", detail: { reason } });
    }
    expect(await deps.importer.listImports(tenant.id)).toEqual([]);
    const response = await send("Published");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ counts: { created: 1, publishedOnImport: 0 } });
  });

  it("routes POST /v1/admin/imports CSV through importCsvStream and refuses a file already imported whole", async () => {
    const viaRoute = await deps.core.createTenant({
      host: "shopify",
      shopKey: "pr26-import-route.myshopify.com",
    });
    const whole = await deps.core.createTenant({
      host: "shopify",
      shopKey: "pr26-import-whole.myshopify.com",
    });
    const stream = vi.spyOn(deps.importer, "importCsvStream");
    const body = JSON.stringify({ format: "judgeme", payload: JUDGEME_CSV });
    try {
      const baseline = await deps.importer.importJudgemeCsv(whole.id, JUDGEME_CSV);
      expect(stream).not.toHaveBeenCalled();

      const response = await app(admin("POST", "/v1/admin/imports", viaRoute.id, body));
      expect(response.status).toBe(200);
      expect(stream).toHaveBeenCalledTimes(1);
      const report = (await response.json()) as typeof baseline;
      expect({ ...report, batchId: baseline.batchId }).toEqual(baseline);
      expect(report.counts.created).toBe(5);

      for (const tenant of [viaRoute, whole]) {
        const again = await app(admin("POST", "/v1/admin/imports", tenant.id, body));
        expect(again.status).toBe(409);
        expect(await again.json()).toEqual({
          error: "command_conflict",
          detail: { reason: "import_batch_already_completed" },
        });
      }
      await expect(deps.importer.importJudgemeCsv(viaRoute.id, JUDGEME_CSV)).rejects.toMatchObject({
        code: "command_conflict",
      });

      for (const part of [
        null,
        "1",
        { offset: 0, rows: 0, of: 5 },
        { offset: 4, rows: 2, of: 5 },
      ]) {
        const wrong = JSON.stringify({ format: "judgeme", payload: JUDGEME_CSV, part });
        expect((await app(admin("POST", "/v1/admin/imports", viaRoute.id, wrong))).status).toBe(
          400,
        );
      }
      expect(stream).toHaveBeenCalledTimes(3);

      const malformed = JSON.stringify({ format: "judgeme", payload: 'id,body\n1,"open' });
      const refused = await app(admin("POST", "/v1/admin/imports", viaRoute.id, malformed));
      expect(refused.status).toBe(422);
      expect(await refused.json()).toEqual({
        error: "invalid_content",
        detail: { reason: "csv_invalid_quotes" },
      });
    } finally {
      stream.mockRestore();
    }
  });

  it("refuses one CSV file a second time whether it went in whole or as a stream, in both orders", async () => {
    const tenant = await deps.core.createTenant({
      host: "shopify",
      shopKey: "pr27-import-hash.myshopify.com",
    });
    const streamedFirst = JUDGEME_CSV;
    const wholeFirst = `${JUDGEME_CSV}\r\n`;
    const legacy = `${JUDGEME_CSV}\r\n\r\n`;
    const stream = (text: string) =>
      deps.importer.importCsvStream(tenant.id, {
        source: "judgeme_csv",
        chunks: byteChunks(text, 64),
        fileHash: sha256(text),
      });
    const conflict = { code: "command_conflict" };

    expect((await stream(streamedFirst)).counts.created).toBe(5);
    await expect(deps.importer.importJudgemeCsv(tenant.id, streamedFirst)).rejects.toMatchObject(
      conflict,
    );

    expect((await deps.importer.importJudgemeCsv(tenant.id, wholeFirst)).counts.merged).toBe(5);
    await expect(stream(wholeFirst)).rejects.toMatchObject(conflict);

    await withTenantTransaction(w.pool, tenant.id, (db) =>
      db.query(
        `insert into import_batch (tenant_id, source, file_hash, status, created_at)
         values ($1, 'import_judgeme', $2, 'completed', $3)`,
        [tenant.id, sha256(`judgeme:${legacy}`), w.clock.now()],
      ),
    );
    await expect(deps.importer.importJudgemeCsv(tenant.id, legacy)).rejects.toMatchObject(conflict);
    const viaRoute = await app(
      admin(
        "POST",
        "/v1/admin/imports",
        tenant.id,
        JSON.stringify({ format: "judgeme", payload: legacy }),
      ),
    );
    expect(viaRoute.status).toBe(409);

    const completed = await w.pool.query<{ n: number }>(
      "select count(*)::int as n from import_batch where tenant_id = $1 and status = 'completed'",
      [tenant.id],
    );
    expect(completed.rows[0]!.n).toBe(3);
  });

  it("imports nothing from POST /v1/admin/imports when row 501 of a CSV is oversized", async () => {
    const tenant = await deps.core.createTenant({
      host: "shopify",
      shopKey: "pr27-import-atomic.myshopify.com",
    });
    const header =
      "id,product_id,product_handle,rating,title,body,reviewer_name,review_date,status";
    const valid = Array.from(
      { length: 500 },
      (_, i) => `at-${i},101,mug,5,Fine,Review number ${i},Ana,2026-11-01T10:00:00Z,published`,
    );
    const oversized = `at-500,101,mug,5,Fine,${"x".repeat(128 * 1024 + 1)},Ana,2026-11-01T10:00:00Z,published`;
    const refused = await app(
      admin(
        "POST",
        "/v1/admin/imports",
        tenant.id,
        JSON.stringify({ format: "judgeme", payload: [header, ...valid, oversized].join("\n") }),
      ),
    );
    expect(refused.status).toBe(422);
    expect(await refused.json()).toMatchObject({ error: "invalid_content" });
    expect(await tenantCount("review", tenant.id)).toBe(0);
    expect(await tenantCount("import_batch", tenant.id)).toBe(0);

    const accepted = await app(
      admin(
        "POST",
        "/v1/admin/imports",
        tenant.id,
        JSON.stringify({ format: "judgeme", payload: [header, ...valid].join("\n") }),
      ),
    );
    expect(accepted.status).toBe(200);
    expect(await tenantCount("review", tenant.id)).toBe(500);
  });

  it("still refuses an erased import after KEYRING_PRIMARY_KEY_ID moves to a new key", async () => {
    const tenant = await deps.core.createTenant({
      host: "shopify",
      shopKey: "pr26-rotation.myshopify.com",
    });
    const csv = [
      "id,product_id,product_handle,rating,title,body,reviewer_name,review_date,status",
      ",101,mug,5,Erase me,Please forget this review,Rae,2026-11-01T10:00:00Z,published",
    ].join("\n");
    expect((await deps.importer.importJudgemeCsv(tenant.id, csv)).counts.created).toBe(1);
    const { rows } = await w.pool.query<{ id: string }>(
      "select id from review where tenant_id = $1",
      [tenant.id],
    );
    const reviewId = rows[0]!.id;
    await deps.core.eraseReview(tenant.id, reviewId);
    await deps.core.markOutboxDone(
      tenant.id,
      (await deps.core.outbox(tenant.id)).map((job) => job.id),
    );
    await deps.core.finalizeErasure(tenant.id, reviewId);

    const masters = JSON.parse(env.KEYRING_JSON) as Record<string, string>;
    const rotated = composeReviewsApp(
      w.pool,
      parseRuntimeConfig({
        ...env,
        KEYRING_JSON: JSON.stringify({ ...masters, next: randomBytes(32).toString("base64") }),
        KEYRING_PRIMARY_KEY_ID: "next",
      }),
      w.clock,
    );
    const report = await rotated.importer.importJudgemeCsv(tenant.id, `${csv}\n`);
    expect(report.counts).toMatchObject({ total: 1, created: 0, tombstoneSkipped: 1 });
    expect(
      (
        await w.pool.query("select 1 from review where tenant_id = $1 and state <> 'erased'", [
          tenant.id,
        ])
      ).rowCount,
    ).toBe(0);
  });

  it("keeps the order id of an ingested Shop App review, so an order redaction erases it", async () => {
    const tenant = await deps.core.createTenant({
      host: "shopify",
      shopKey: "pr26-shopapp-order.myshopify.com",
    });
    const ingested = await app(
      admin(
        "POST",
        "/v1/admin/shop-app/ingest",
        tenant.id,
        JSON.stringify({
          reviews: [
            {
              id: "sa-order-1",
              productId: "gid://shopify/Product/987001",
              rating: 4,
              body: "Bought it in the Shop app.",
              authorName: "Noor",
              createdAt: "2026-11-21T10:00:00.000Z",
              verifiedPurchase: true,
              orderId: "gid://shopify/Order/555001",
            },
          ],
        }),
      ),
    );
    expect(await ingested.json()).toMatchObject({ imported: 1, invalid: 0 });
    const stored = await w.pool.query<{ id: string; order_id: string | null }>(
      "select id, order_id from review where tenant_id = $1",
      [tenant.id],
    );
    expect(stored.rows).toEqual([{ id: expect.any(String), order_id: "555001" }]);

    expect(await deps.core.eraseReviewsForOrders(tenant.id, ["555001"])).toEqual([
      stored.rows[0]!.id,
    ]);
    await deps.core.finalizePendingErasures(tenant.id);
    const erased = await w.pool.query<{
      state: string;
      order_id: string | null;
      body: string | null;
    }>(
      `select r.state::text as state, r.order_id, v.body
       from review r join review_revision v on v.review_id = r.id where r.tenant_id = $1`,
      [tenant.id],
    );
    expect(erased.rows).toEqual([{ state: "erased", order_id: null, body: null }]);
  });

  it.each([
    ["uninstalled", "uninstalled_at = $2"],
    ["redacted", "redact_requested_at = $2, redacted_at = $2"],
  ])(
    "refuses syndication and Shop App writes for a %s tenant and sends nothing",
    async (label, set) => {
      const tenant = await deps.core.createTenant({
        host: "shopify",
        shopKey: `w9-inactive-${label}.myshopify.com`,
      });
      await deps.billing.recordSubscriptionUpdate(tenant.id, {
        planTier: "scale",
        status: "active",
      });
      await publishedReview(tenant.id, "prod-inactive", `inactive-${label}`);
      const targetInput = {
        partner: "walmart",
        channel: "retail_syndication",
        transport: "https_push",
        endpointUrl: "https://walmart.example.com/reviews",
      };
      const target = await deps.retailSyndicationDelivery.upsertTarget(tenant.id, targetInput);
      await deps.retailSyndicationDelivery.enqueueDelivery(tenant.id, target.id, {
        batchKey: "before-inactive",
      });
      await w.pool.query(`update tenant set ${set} where id = $1`, [tenant.id, w.clock.now()]);
      const sent = partnerRequests.length;

      const targetsPath = "/v1/admin/syndication/targets";
      const put = await app(admin("PUT", targetsPath, tenant.id, JSON.stringify(targetInput)));
      expect(put.status).toBe(409);
      const enqueue = await app(
        admin(
          "POST",
          "/v1/admin/syndication/deliveries",
          tenant.id,
          JSON.stringify({ targetId: target.id, batchKey: "after-inactive" }),
        ),
      );
      expect(enqueue.status).toBe(409);
      const ingest = await app(
        admin(
          "POST",
          "/v1/admin/shop-app/ingest",
          tenant.id,
          JSON.stringify({
            reviews: [
              {
                id: `sa-inactive-${label}`,
                productId: "gid://shopify/Product/424242",
                rating: 5,
                body: "Lovely.",
                createdAt: "2026-11-20T10:00:00.000Z",
                verifiedPurchase: false,
              },
            ],
          }),
        ),
      );
      expect(ingest.status).toBe(409);
      await expect(
        deps.shopAppSync!.syncProductReviewsToShopApp(tenant.id, "424242"),
      ).rejects.toMatchObject({ code: "illegal_transition" });

      const dispatched = await app(
        admin("POST", "/v1/admin/syndication/deliveries/dispatch", tenant.id, "{}"),
      );
      expect(dispatched.status).toBe(200);
      expect(await dispatched.json()).toMatchObject({ claimed: 0, delivered: 0 });
      expect(partnerRequests).toHaveLength(sent);
      expect(await tenantCount("retail_syndication_delivery", tenant.id)).toBe(1);
    },
  );

  it("rewrites the Shop App metafield without an erased review, retrying a failed write", async () => {
    const eraseDeps = composeReviewsApp(
      w.pool,
      parseRuntimeConfig({
        ...env,
        CDN_PURGE_PROVIDER: "fastly",
        CDN_FASTLY_SERVICE_ID: "w9-fastly-service",
        CDN_FASTLY_API_KEY: "w9-fastly-key-fixture",
      }),
      w.clock,
      { resolveShopSession },
    );
    const tenant = await deps.core.createTenant({
      host: "shopify",
      shopKey: "w9-shopapp-erase.myshopify.com",
    });
    const erasedId = await publishedReview(tenant.id, "777001", "sa-erase-a");
    await publishedReview(tenant.id, "777001", "sa-erase-b");
    await eraseDeps.ratingSync!.drainOutbox(tenant.id);
    await deps.core.eraseReview(tenant.id, erasedId);

    const openEraseJobs = async () =>
      (await deps.core.outbox(tenant.id, { open: true })).filter(
        (job) => job.cause === "erase" && job.kind === "rewrite_widget_metafield",
      );
    expect(await openEraseJobs()).toHaveLength(1);

    const writes = metafieldCalls.length;
    fetchSpy.mockImplementationOnce(async () => new Response(null, { status: 503 }));
    await expect(eraseDeps.ratingSync!.drainOutbox(tenant.id)).rejects.toThrow();
    expect(metafieldCalls).toHaveLength(writes);
    expect(await openEraseJobs()).toHaveLength(1);

    await eraseDeps.ratingSync!.drainOutbox(tenant.id);
    expect(await openEraseJobs()).toHaveLength(0);
    const metafield = (
      metafieldCalls.at(-1)!.variables.metafields as {
        ownerId: string;
        key: string;
        value: string;
      }[]
    )[0]!;
    expect(metafield).toMatchObject({
      ownerId: "gid://shopify/Product/777001",
      key: SHOP_APP_SYNC_KEY,
    });
    expect(metafield.value).not.toContain("sa-erase-a");
    expect(JSON.parse(metafield.value)).toMatchObject({
      summary: { reviewCount: 1 },
      reviews: [{ body: "Review body sa-erase-b." }],
    });
  });
});
