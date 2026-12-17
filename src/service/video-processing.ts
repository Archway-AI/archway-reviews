import { setTimeout as delay } from "node:timers/promises";
import type pg from "pg";
import type { Clock } from "../domain/deadline.ts";
import { ReviewError } from "../domain/errors.ts";
import { MAX_VIDEO_BYTES } from "../domain/media-upload.ts";
import { isRecord } from "../domain/policy.ts";
import { isUuid } from "../domain/uuid.ts";
import {
  isVideoAssetId,
  parseCloudflareStreamWebhook,
  parseMuxWebhook,
  parseVideoHttpsUrl,
  validateCloudflareStreamConfig,
  validateMuxConfig,
  verifyCloudflareStreamWebhookSignature,
  verifyMuxWebhookSignature,
  type VideoAssetStatus,
  type VideoProvider,
} from "../domain/video-processing.ts";
import { withTenantTransaction, type Db } from "../store/db.ts";
import { enqueue } from "../store/outbox.ts";

interface VideoUpload {
  readonly reviewId: string;
  readonly mediaId: string;
  readonly bytes: Uint8Array;
  readonly mimeType: string;
}

export interface VideoProcessorAdapter {
  readonly provider: VideoProvider;
  submitUpload(input: VideoUpload & { readonly tenantId: string }): Promise<{
    readonly externalAssetId: string;
  }>;
  /** A provider's HTTP 404 counts as success. */
  deleteAsset(externalAssetId: string): Promise<void>;
}

const PROVIDER_TIMEOUT_MS = 15_000;

class VideoProviderError extends Error {
  readonly status: number | undefined;

  constructor(status?: number) {
    super(status === undefined ? "video_provider_request_failed" : `video_provider_http_${status}`);
    this.status = status;
  }
}

function object(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

async function providerRequest(
  fetchImpl: typeof fetch,
  url: string | URL,
  init: RequestInit,
): Promise<Response> {
  try {
    return await fetchImpl(url, {
      signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
      ...init,
      redirect: "error",
    });
  } catch {
    throw new VideoProviderError();
  }
}

async function providerJson(response: Response): Promise<Record<string, unknown>> {
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new VideoProviderError(response.status);
  }
  const body = object(await response.json().catch(() => null));
  if (!body) throw new VideoProviderError();
  return body;
}

async function discardResponse(response: Response, allowMissing = false): Promise<void> {
  await response.body?.cancel().catch(() => {});
  if (!response.ok && !(allowMissing && response.status === 404)) {
    throw new VideoProviderError(response.status);
  }
}

function assetId(value: unknown): string {
  if (!isVideoAssetId(value)) throw new VideoProviderError();
  return value;
}

function uploadFile({ bytes, mimeType }: VideoUpload): Blob {
  return new Blob([new Uint8Array(bytes)], { type: mimeType });
}

export function createCloudflareStreamAdapter(
  options: unknown,
  fetchImpl: typeof fetch = fetch,
): VideoProcessorAdapter {
  const config = validateCloudflareStreamConfig(options);
  const api = (config.endpoint ?? "https://api.cloudflare.com/client/v4").replace(/\/+$/, "");
  const assets = `${api}/accounts/${config.accountId}/stream`;
  const headers = { authorization: `Bearer ${config.apiToken}` };
  return {
    provider: "cloudflare_stream",
    async submitUpload(input) {
      const form = new FormData();
      form.set("file", uploadFile(input), "review-video");
      const payload = await providerJson(
        await providerRequest(fetchImpl, assets, { method: "POST", headers, body: form }),
      );
      if (payload.success !== true) throw new VideoProviderError();
      return { externalAssetId: assetId(object(payload.result)?.uid) };
    },
    async deleteAsset(externalAssetId) {
      await discardResponse(
        await providerRequest(fetchImpl, `${assets}/${assetId(externalAssetId)}`, {
          method: "DELETE",
          headers,
        }),
        true,
      );
    },
  };
}

function muxUploadUrl(value: unknown, api: string): URL {
  const https = parseVideoHttpsUrl(value);
  if (https) return https;
  // The only HTTP upload destination allowed is the configured loopback API origin.
  if (typeof value === "string" && /^http:\/\//i.test(value) && !/[\s\\\p{Cc}]/u.test(value)) {
    const url = URL.parse(value);
    if (url && url.origin === new URL(api).origin && !url.username && !url.password) return url;
  }
  throw new VideoProviderError();
}

export function createMuxAdapter(
  options: unknown,
  fetchImpl: typeof fetch = fetch,
): VideoProcessorAdapter {
  const config = validateMuxConfig(options);
  const api = (config.endpoint ?? "https://api.mux.com/video/v1").replace(/\/+$/, "");
  const authorization = `Basic ${Buffer.from(`${config.tokenId}:${config.tokenSecret}`).toString("base64")}`;

  const adapter: VideoProcessorAdapter = {
    provider: "mux",
    async submitUpload(input) {
      const signal = AbortSignal.timeout(PROVIDER_TIMEOUT_MS);
      const payload = await providerJson(
        await providerRequest(fetchImpl, `${api}/uploads`, {
          method: "POST",
          headers: { authorization, "content-type": "application/json" },
          body: JSON.stringify({
            new_asset_settings: { playback_policies: ["public"], video_quality: "basic" },
          }),
          signal,
        }),
      );
      const data = object(payload.data);
      const upload = `${api}/uploads/${assetId(data?.id)}`;
      try {
        await discardResponse(
          await providerRequest(fetchImpl, muxUploadUrl(data?.url, api), {
            method: "PUT",
            body: uploadFile(input),
            signal,
          }),
        );
        // Direct uploads first have an upload ID. Asset webhooks and DELETE use the asset ID.
        while (!signal.aborted) {
          const result = await providerJson(
            await providerRequest(fetchImpl, upload, { headers: { authorization }, signal }),
          );
          const state = object(result.data);
          if (state?.status === "asset_created") {
            return { externalAssetId: assetId(state.asset_id) };
          }
          if (state?.status !== "waiting") break;
          await delay(250, undefined, { signal });
        }
        throw new VideoProviderError();
      } catch (error) {
        // A failed upload can still have created an asset if its response was lost.
        await discardResponse(
          await providerRequest(fetchImpl, `${upload}/cancel`, {
            method: "PUT",
            headers: { authorization },
          }),
        )
          .catch(async () => {
            const state = await providerJson(
              await providerRequest(fetchImpl, upload, { headers: { authorization } }),
            );
            const id = object(state.data)?.asset_id;
            if (isVideoAssetId(id)) await adapter.deleteAsset(id);
          })
          .catch(() => {});
        throw error instanceof VideoProviderError ? error : new VideoProviderError();
      }
    },
    async deleteAsset(externalAssetId) {
      await discardResponse(
        await providerRequest(fetchImpl, `${api}/assets/${assetId(externalAssetId)}`, {
          method: "DELETE",
          headers: { authorization },
        }),
        true,
      );
    },
  };
  return adapter;
}

interface VideoProcessingDeps {
  readonly pool: pg.Pool;
  readonly clock: Clock;
  readonly adapter: VideoProcessorAdapter;
  readonly webhookSecrets?: Partial<Record<VideoProvider, string>>;
}

export interface ReadyVideoAsset {
  readonly playbackUrl: string;
  readonly posterUrl: string;
  readonly durationMs: number | null;
}

interface AssetOwner {
  readonly tenantId: string;
  readonly mediaId: string;
  readonly reviewId: string;
}

async function resolveAssetOwner(
  pool: pg.Pool,
  provider: VideoProvider,
  externalAssetId: string,
): Promise<AssetOwner | undefined> {
  const { rows } = await pool.query<AssetOwner>(
    `select tenant_id as "tenantId", media_id as "mediaId", review_id as "reviewId"
     from public.resolve_video_asset_tenant($1, $2)`,
    [provider, externalAssetId],
  );
  return rows[0];
}

async function lockParentReview(
  db: Db,
  tenantId: string,
  reviewId: string,
): Promise<{ state: string; productId: string | null } | undefined> {
  const { rows } = await db.query<{ state: string; productId: string | null }>(
    `select state, product_id as "productId" from review
     where tenant_id = $1 and id = $2 for update`,
    [tenantId, reviewId],
  );
  return rows[0];
}

const WEBHOOKS = {
  cloudflare_stream: {
    signature: "webhook-signature",
    verify: verifyCloudflareStreamWebhookSignature,
    parse: parseCloudflareStreamWebhook,
  },
  mux: {
    signature: "mux-signature",
    verify: verifyMuxWebhookSignature,
    parse: parseMuxWebhook,
  },
} as const;

const MAX_WEBHOOK_BYTES = 1024 * 1024;
const DELETE_ERROR = "provider-delete: failed";

async function readWebhookBody(request: Request): Promise<Uint8Array | null> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (request.body) {
    for await (const chunk of request.body) {
      size += chunk.byteLength;
      if (size > MAX_WEBHOOK_BYTES) return null;
      chunks.push(chunk);
    }
  }
  return Buffer.concat(chunks, size);
}

export function createVideoProcessingService({
  pool,
  clock,
  adapter,
  webhookSecrets,
}: VideoProcessingDeps) {
  return {
    async submitMediaForProcessing(tenantId: string, input: VideoUpload) {
      if (![tenantId, input.reviewId, input.mediaId].every(isUuid)) {
        throw new ReviewError("not_found");
      }
      if (
        !["video/mp4", "video/webm", "video/quicktime"].includes(input.mimeType) ||
        input.bytes.byteLength === 0 ||
        input.bytes.byteLength > MAX_VIDEO_BYTES
      ) {
        throw new ReviewError("invalid_content", { reason: "invalid_video_upload" });
      }

      const submission: { externalAssetId?: string } = {};
      try {
        return await withTenantTransaction(pool, tenantId, async (db) => {
          const review = await lockParentReview(db, tenantId, input.reviewId);
          if (!review || review.state === "erased") throw new ReviewError("not_found");
          const { rowCount } = await db.query(
            `select id from review_media
             where tenant_id = $1 and review_id = $2 and id = $3 and kind = 'video'
             for update`,
            [tenantId, input.reviewId, input.mediaId],
          );
          if (!rowCount) throw new ReviewError("not_found");

          const {
            rows: [existing],
          } = await db.query<{
            provider: VideoProvider;
            externalAssetId: string;
            status: VideoAssetStatus;
            lastError: string | null;
          }>(
            `select provider, external_asset_id as "externalAssetId", status, last_error as "lastError"
             from public.review_media_video_asset where tenant_id = $1 and media_id = $2`,
            [tenantId, input.mediaId],
          );
          if (existing) {
            if (existing.status === "deleted" || existing.lastError === DELETE_ERROR) {
              throw new ReviewError("illegal_transition");
            }
            return { provider: existing.provider, externalAssetId: existing.externalAssetId };
          }

          const upload = await adapter
            .submitUpload({ ...input, tenantId })
            .catch((error: unknown) => {
              throw error instanceof VideoProviderError ? error : new VideoProviderError();
            });
          const externalAssetId = assetId(upload.externalAssetId);
          submission.externalAssetId = externalAssetId;
          await db.query(
            `insert into public.review_media_video_asset
               (tenant_id, review_id, media_id, provider, external_asset_id, status, created_at, updated_at)
             values ($1, $2, $3, $4, $5, 'processing', $6, $6)`,
            [
              tenantId,
              input.reviewId,
              input.mediaId,
              adapter.provider,
              externalAssetId,
              clock.now(),
            ],
          );
          return { provider: adapter.provider, externalAssetId };
        });
      } catch (error) {
        const { externalAssetId } = submission;
        if (externalAssetId) {
          // A failed commit can still have persisted the row. Only clean up an unclaimed asset.
          await resolveAssetOwner(pool, adapter.provider, externalAssetId)
            .then((owner) => (owner ? undefined : adapter.deleteAsset(externalAssetId)))
            .catch(() => {});
        }
        throw error;
      }
    },

    async handleProviderWebhook(provider: VideoProvider, request: Request): Promise<Response> {
      const webhook = WEBHOOKS[provider];
      const secret = webhookSecrets?.[provider];
      const signature = request.headers.get(webhook.signature);
      if (!secret || !signature)
        return Response.json({ error: "invalid_signature" }, { status: 401 });

      let rawBody: Uint8Array | null;
      try {
        rawBody = await readWebhookBody(request);
      } catch {
        return Response.json({ error: "invalid_body" }, { status: 400 });
      }
      if (!rawBody) return Response.json({ error: "body_too_large" }, { status: 413 });
      const now = clock.now();
      if (!webhook.verify(rawBody, signature, secret, Math.floor(now.getTime() / 1000))) {
        return Response.json({ error: "invalid_signature" }, { status: 401 });
      }

      let body: unknown;
      try {
        body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(rawBody));
      } catch {
        return Response.json({ error: "invalid_json" }, { status: 400 });
      }
      const event = webhook.parse(body);
      if (!event) return Response.json({ outcome: "ignored" });

      const owner = await resolveAssetOwner(pool, provider, event.externalAssetId);
      if (!owner) {
        // A provider can deliver a ready event before the upload transaction commits.
        return Response.json({ error: "asset_not_resolved" }, { status: 503 });
      }

      await withTenantTransaction(pool, owner.tenantId, async (db) => {
        const review = await lockParentReview(db, owner.tenantId, owner.reviewId);
        if (!review || review.state === "erased") return;
        const {
          rows: [updated],
        } = await db.query<{ mediaStatus: string }>(
          `update public.review_media_video_asset a
           set status = $6, playback_url = $7, poster_url = $8, duration_ms = $9,
               last_error = $10, updated_at = $11
           from review_media m
           where a.tenant_id = $1 and a.review_id = $2 and a.media_id = $3
             and a.provider = $4 and a.external_asset_id = $5
             and m.tenant_id = a.tenant_id and m.review_id = a.review_id and m.id = a.media_id
             and a.status <> 'deleted' and a.last_error is distinct from $12
             and (a.status <> 'ready' or $6 = 'ready')
             and (a.status <> 'failed' or $6 <> 'processing')
             and (a.status, a.playback_url, a.poster_url, a.duration_ms, a.last_error)
               is distinct from ($6, $7, $8, $9, $10)
           returning m.status as "mediaStatus"`,
          [
            owner.tenantId,
            owner.reviewId,
            owner.mediaId,
            provider,
            event.externalAssetId,
            event.status,
            event.playbackUrl,
            event.posterUrl,
            event.durationMs,
            event.errorCode,
            now,
            DELETE_ERROR,
          ],
        );

        if (
          event.status === "ready" &&
          review.state === "published" &&
          updated?.mediaStatus === "published"
        ) {
          await enqueue(db, {
            ...owner,
            productId: review.productId,
            cause: "publish",
            decisionId: null,
            now,
          });
        }
      });
      return Response.json({ outcome: "accepted" });
    },

    async eraseVideoAssetsForReview(tenantId: string, reviewId: string) {
      if (![tenantId, reviewId].every(isUuid)) throw new ReviewError("not_found");
      return withTenantTransaction(pool, tenantId, async (db) => {
        let deleted = 0;
        let pending = 0;
        if (!(await lockParentReview(db, tenantId, reviewId))) return { deleted, pending };
        const { rows } = await db.query<{
          mediaId: string;
          provider: VideoProvider;
          externalAssetId: string;
        }>(
          `select media_id as "mediaId", provider, external_asset_id as "externalAssetId"
           from public.review_media_video_asset
           where tenant_id = $1 and review_id = $2 and status <> 'deleted'
           order by media_id`,
          [tenantId, reviewId],
        );
        for (const row of rows) {
          let remoteDeleted = false;
          if (row.provider === adapter.provider) {
            try {
              await adapter.deleteAsset(row.externalAssetId);
              remoteDeleted = true;
            } catch (error) {
              remoteDeleted = object(error)?.status === 404;
            }
          }
          const now = clock.now();
          await db.query(
            `update public.review_media_video_asset
             set status = $3, deleted_at = $4, updated_at = $5,
                 playback_url = null, poster_url = null, last_error = $6
             where tenant_id = $1 and media_id = $2`,
            [
              tenantId,
              row.mediaId,
              remoteDeleted ? "deleted" : "failed",
              remoteDeleted ? now : null,
              now,
              remoteDeleted ? null : DELETE_ERROR,
            ],
          );
          if (remoteDeleted) deleted++;
          else pending++;
        }
        return { deleted, pending };
      });
    },

    async getReadyVideoAssets(tenantId: string, mediaIds: readonly string[]) {
      if (!isUuid(tenantId)) throw new ReviewError("not_found");
      if (mediaIds.length === 0) return new Map<string, ReadyVideoAsset>();
      return withTenantTransaction(pool, tenantId, async (db) => {
        const { rows } = await db.query<ReadyVideoAsset & { mediaId: string }>(
          `select a.media_id as "mediaId", a.playback_url as "playbackUrl",
                  a.poster_url as "posterUrl", a.duration_ms as "durationMs"
           from public.review_media_video_asset a
           join public.review r on r.tenant_id = a.tenant_id and r.id = a.review_id
           where a.tenant_id = $1 and a.media_id = any($2::uuid[])
             and a.status = 'ready' and r.state <> 'erased'`,
          [tenantId, mediaIds],
        );
        return new Map(rows.map(({ mediaId, ...asset }) => [mediaId, asset]));
      });
    },
  };
}
