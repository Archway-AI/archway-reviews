import { randomUUID } from "node:crypto";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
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
import { assertTenantActive, lockTenantState } from "../store/tenants.ts";
import { readBoundedJson } from "./bounded-response.ts";
import { defaultResolveHostIps, pinnedLookup, selectPinnedIp } from "./pinned-https.ts";
import { recordShadowAction, type ShadowSinkOptions } from "./shadow-fence.ts";
import { trimTrailingSlashes } from "../domain/base-url.ts";

interface VideoUpload {
  readonly reviewId: string;
  readonly mediaId: string;
  readonly bytes: Uint8Array;
  readonly mimeType: string;
}

type UploadReconciliation =
  | { readonly status: "waiting" | "cancelled" | "errored" }
  | { readonly status: "asset_created"; readonly externalAssetId: string };

export interface VideoProcessorAdapter {
  readonly provider: VideoProvider;
  submitUpload(
    input: VideoUpload & {
      readonly tenantId: string;
      readonly onUploadCreated?: (externalUploadId: string) => Promise<void>;
    },
  ): Promise<{
    readonly externalAssetId: string;
  }>;
  reconcileUpload?(externalUploadId: string): Promise<UploadReconciliation>;
  cancelOrDeleteUpload?(externalUploadId: string): Promise<void>;
  /** A provider's HTTP 404 counts as success. */
  deleteAsset(externalAssetId: string): Promise<void>;
}

/**
 * Shadow-fenced video adapter for the configured provider. Records sizes only, never the video
 * bytes, and returns a synthetic asset ID. No provider webhook follows, so it never turns ready.
 */
export function createShadowVideoAdapter(
  provider: VideoProvider,
  options: ShadowSinkOptions = {},
): VideoProcessorAdapter {
  return {
    provider,
    async submitUpload(input) {
      const externalAssetId = `shdw_video_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
      await recordShadowAction({
        ...options,
        action: "video_upload",
        payload: {
          tenantId: input.tenantId,
          reviewId: input.reviewId,
          mediaId: input.mediaId,
          provider,
          mimeType: input.mimeType,
          bytes: input.bytes.byteLength,
          externalAssetId,
        },
      });
      return { externalAssetId };
    },
    async cancelOrDeleteUpload(externalUploadId) {
      await recordShadowAction({
        ...options,
        action: "video_upload_cancel",
        payload: { provider, externalUploadId },
      });
    },
    async deleteAsset(externalAssetId) {
      await recordShadowAction({
        ...options,
        action: "video_asset_delete",
        payload: { provider, externalAssetId },
      });
    },
  };
}

const PROVIDER_TIMEOUT_MS = 15_000;
const MAX_PROVIDER_JSON_BYTES = 256 * 1024;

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
  const body = object(await readBoundedJson(response, MAX_PROVIDER_JSON_BYTES));
  if (!body) throw new VideoProviderError();
  return body;
}

async function discardResponse(response: Response, allowMissing = false): Promise<void> {
  await response.body?.cancel().catch(() => {});
  if (!response.ok && !(allowMissing && response.status === 404)) {
    throw new VideoProviderError(response.status);
  }
}

/** PUTs to the address checked at resolve time so DNS cannot later point the upload inward. */
export function createPinnedUploadFetch(
  resolveHostIps: typeof defaultResolveHostIps = defaultResolveHostIps,
  requestImpl: typeof httpsRequest = httpsRequest,
): typeof fetch {
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    const ips = await resolveHostIps(hostname).catch(() => []);
    const pinnedIp = selectPinnedIp(ips);
    if (url.protocol !== "https:" || !pinnedIp) throw new VideoProviderError();
    const body =
      init?.body instanceof Blob ? Buffer.from(await init.body.arrayBuffer()) : Buffer.alloc(0);
    const signal = init?.signal ?? undefined;
    const headers: Record<string, string> = {
      host: url.host,
      "content-length": String(body.byteLength),
    };
    const contentType = init?.body instanceof Blob ? init.body.type : "";
    if (contentType) headers["content-type"] = contentType;
    return new Promise<Response>((resolve, reject) => {
      const outgoing = requestImpl(
        {
          protocol: "https:",
          hostname,
          port: url.port ? Number(url.port) : 443,
          path: `${url.pathname}${url.search}`,
          method: "PUT",
          ...(isIP(hostname) === 0 ? { servername: hostname } : {}),
          headers,
          agent: false,
          lookup: pinnedLookup(pinnedIp),
          ...(signal ? { signal } : {}),
        },
        (response) => {
          const status = response.statusCode ?? 0;
          response.destroy();
          resolve(new Response(null, { status: status >= 200 && status <= 599 ? status : 502 }));
        },
      );
      outgoing.on("error", reject);
      outgoing.end(body);
    });
  };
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
  const api = trimTrailingSlashes(config.endpoint ?? "https://api.cloudflare.com/client/v4");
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
  if (typeof value === "string" && /^http:\/\//i.test(value) && !/[\s\\\p{Cc}]/u.test(value)) {
    const url = URL.parse(value);
    if (url && url.origin === new URL(api).origin && !url.username && !url.password) return url;
  }
  throw new VideoProviderError();
}

function parseMuxUploadState(payload: Record<string, unknown>): UploadReconciliation {
  const state = object(payload.data);
  const status = state?.status;
  if (status === "asset_created" || state?.asset_id != null) {
    return { status: "asset_created", externalAssetId: assetId(state?.asset_id) };
  }
  if (status === "waiting" || status === "cancelled" || status === "errored") return { status };
  if (status === "timed_out") return { status: "errored" };
  throw new VideoProviderError();
}

export function createMuxAdapter(
  options: unknown,
  fetchImpl: typeof fetch = fetch,
  uploadFetch: typeof fetch = createPinnedUploadFetch(),
): VideoProcessorAdapter {
  const config = validateMuxConfig(options);
  const api = trimTrailingSlashes(config.endpoint ?? "https://api.mux.com/video/v1");
  const authorization = `Basic ${Buffer.from(`${config.tokenId}:${config.tokenSecret}`).toString("base64")}`;
  const uploads = `${api}/uploads`;

  async function reconcileUpload(externalUploadId: string, signal?: AbortSignal) {
    const payload = await providerJson(
      await providerRequest(fetchImpl, `${uploads}/${assetId(externalUploadId)}`, {
        headers: { authorization },
        ...(signal && { signal }),
      }),
    );
    return parseMuxUploadState(payload);
  }

  const uploadPut = (url: URL, init: RequestInit) =>
    providerRequest(url.protocol === "https:" ? uploadFetch : fetchImpl, url, init);

  const adapter: VideoProcessorAdapter = {
    provider: "mux",
    async submitUpload(input) {
      const signal = AbortSignal.timeout(PROVIDER_TIMEOUT_MS);
      const payload = await providerJson(
        await providerRequest(fetchImpl, uploads, {
          method: "POST",
          headers: { authorization, "content-type": "application/json" },
          body: JSON.stringify({
            new_asset_settings: { playback_policies: ["public"], video_quality: "basic" },
          }),
          signal,
        }),
      );
      const data = object(payload.data);
      const externalUploadId = assetId(data?.id);
      await input.onUploadCreated?.(externalUploadId);
      await discardResponse(
        await uploadPut(muxUploadUrl(data?.url, api), {
          method: "PUT",
          body: uploadFile(input),
          signal,
        }),
      );
      while (!signal.aborted) {
        const state = await reconcileUpload(externalUploadId, signal);
        if (state.status === "asset_created") return { externalAssetId: state.externalAssetId };
        if (state.status !== "waiting") break;
        await delay(250);
      }
      throw new VideoProviderError();
    },
    reconcileUpload,
    async cancelOrDeleteUpload(externalUploadId) {
      const upload = `${uploads}/${assetId(externalUploadId)}`;
      try {
        const response = await providerRequest(fetchImpl, `${upload}/cancel`, {
          method: "PUT",
          headers: { authorization },
        });
        if (response.ok && response.body === null) return;
        if (parseMuxUploadState(await providerJson(response)).status === "cancelled") return;
      } catch (error) {
        if (!(error instanceof VideoProviderError)) throw error;
      }

      const state = await reconcileUpload(externalUploadId);
      if (state.status === "asset_created") return adapter.deleteAsset(state.externalAssetId);
      if (state.status !== "cancelled") throw new VideoProviderError();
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
  readonly live: boolean;
}

async function resolveAssetOwner(
  pool: pg.Pool,
  provider: VideoProvider,
  externalAssetId: string,
): Promise<AssetOwner | undefined> {
  const { rows } = await pool.query<AssetOwner>(
    `select tenant_id as "tenantId", media_id as "mediaId", review_id as "reviewId", live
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
const CLEANUP_LEASE_MS = 60_000;

interface ExistingVideoAsset {
  readonly provider: VideoProvider;
  readonly externalAssetId: string | null;
  readonly externalUploadId: string | null;
  readonly status: VideoAssetStatus;
  readonly lastError: string | null;
}

interface VideoReference {
  readonly provider: VideoProvider;
  readonly refKind: "asset" | "upload";
  readonly externalRefId: string;
}

interface VideoCleanup extends VideoReference {
  readonly id: string;
  readonly attempts: number;
}

interface ProcessingTarget {
  readonly tenantId: string;
  readonly reviewId: string;
  readonly mediaId: string;
}

async function lockSubmissionTarget(
  db: Db,
  { tenantId, reviewId, mediaId }: ProcessingTarget,
): Promise<ExistingVideoAsset | undefined> {
  await assertTenantActive(db, tenantId);
  const review = await lockParentReview(db, tenantId, reviewId);
  if (!review || review.state === "erased") throw new ReviewError("not_found");
  const { rowCount } = await db.query(
    `select id from review_media
     where tenant_id = $1 and review_id = $2 and id = $3 and kind = 'video'
     for update`,
    [tenantId, reviewId, mediaId],
  );
  if (!rowCount) throw new ReviewError("not_found");
  const { rows } = await db.query<ExistingVideoAsset>(
    `select provider, external_asset_id as "externalAssetId", external_upload_id as "externalUploadId",
            status, last_error as "lastError"
     from public.review_media_video_asset where tenant_id = $1 and media_id = $2`,
    [tenantId, mediaId],
  );
  const existing = rows[0];
  if (existing?.status === "deleted" || existing?.lastError === DELETE_ERROR) {
    throw new ReviewError("illegal_transition");
  }
  return existing;
}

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

export type VideoProcessingService = ReturnType<typeof createVideoProcessingService>;

export function createVideoProcessingService({
  pool,
  clock,
  adapter,
  webhookSecrets,
}: VideoProcessingDeps) {
  async function deleteRemoteReference(ref: VideoReference): Promise<void> {
    if (ref.provider !== adapter.provider) throw new VideoProviderError();
    if (ref.refKind === "upload") {
      if (!adapter.cancelOrDeleteUpload) throw new VideoProviderError();
      await adapter.cancelOrDeleteUpload(ref.externalRefId);
      return;
    }
    try {
      await adapter.deleteAsset(ref.externalRefId);
    } catch (error) {
      if (object(error)?.status !== 404) throw error;
    }
  }

  async function drainVideoCleanups(tenantId: string, limit: number, ref?: VideoReference) {
    if (!isUuid(tenantId)) throw new ReviewError("not_found");
    const now = clock.now();
    const leaseUntil = new Date(now.getTime() + CLEANUP_LEASE_MS);
    const { rows } = await withTenantTransaction(pool, tenantId, (db) =>
      db.query<VideoCleanup>(
        `with due as (
           select id from public.review_media_video_cleanup
           where tenant_id = $1 and provider = $2 and completed_at is null and next_attempt_at <= $3
             and ($6::text is null or (ref_kind = $6 and external_ref_id = $7))
           order by next_attempt_at, id limit $4 for update skip locked
         )
         update public.review_media_video_cleanup c set next_attempt_at = $5
         from due where c.id = due.id
         returning c.id, c.provider, c.ref_kind as "refKind",
                   c.external_ref_id as "externalRefId", c.attempts`,
        [tenantId, adapter.provider, now, limit, leaseUntil, ref?.refKind, ref?.externalRefId],
      ),
    );

    await Promise.all(
      rows.map(async (row) => {
        let lastError: string | null = null;
        try {
          const owner =
            row.refKind === "asset"
              ? await resolveAssetOwner(pool, row.provider, row.externalRefId)
              : undefined;
          if (!owner?.live) await deleteRemoteReference(row);
        } catch {
          lastError = DELETE_ERROR;
        }
        const finishedAt = clock.now();
        const backoffMs = Math.min(3_600_000, 1_000 * 2 ** Math.min(row.attempts, 12));
        await withTenantTransaction(pool, tenantId, (db) =>
          db.query(
            `update public.review_media_video_cleanup
             set completed_at = $4, last_error = $5, next_attempt_at = $6,
                 attempts = attempts + case when $4::timestamptz is null then 1 else 0 end
             where tenant_id = $1 and id = $2 and next_attempt_at = $3 and completed_at is null`,
            [
              tenantId,
              row.id,
              leaseUntil,
              lastError ? null : finishedAt,
              lastError,
              lastError ? new Date(finishedAt.getTime() + backoffMs) : finishedAt,
            ],
          ),
        );
      }),
    );
    return rows.length;
  }

  async function recordProcessingAsset(
    target: ProcessingTarget,
    externalAssetId: string,
    externalUploadId?: string,
  ) {
    const { tenantId, reviewId, mediaId } = target;
    const provider = adapter.provider;
    return withTenantTransaction(pool, tenantId, async (db) => {
      const existing = await lockSubmissionTarget(db, target);
      if (existing?.provider === provider && existing.externalAssetId === externalAssetId) {
        return { provider, externalAssetId };
      }
      const now = clock.now();
      if (externalUploadId !== undefined) {
        if (
          existing?.provider !== provider ||
          existing.externalUploadId !== externalUploadId ||
          existing.externalAssetId !== null
        ) {
          throw new ReviewError("command_conflict");
        }
        await db.query(
          `update public.review_media_video_asset
           set external_asset_id = $3, status = 'processing', last_error = null, updated_at = $4
           where tenant_id = $1 and media_id = $2`,
          [tenantId, mediaId, externalAssetId, now],
        );
      } else {
        if (existing) throw new ReviewError("command_conflict");
        await db.query(
          `insert into public.review_media_video_asset
             (tenant_id, review_id, media_id, provider, external_asset_id, status, created_at, updated_at)
           values ($1, $2, $3, $4, $5, 'processing', $6, $6)`,
          [tenantId, reviewId, mediaId, provider, externalAssetId, now],
        );
      }
      return { provider, externalAssetId };
    });
  }

  async function queueSubmissionCleanup(
    { tenantId, reviewId, mediaId }: ProcessingTarget,
    refKind: VideoReference["refKind"],
    externalRefId: string,
    externalUploadId: string | undefined,
  ): Promise<void> {
    const provider = adapter.provider;
    await withTenantTransaction(pool, tenantId, async (db) => {
      // Cleanup of a provider reference runs for a shop that ended too. The tenant row comes
      // first, like shop/redact, so this cannot deadlock against it.
      await lockTenantState(db, tenantId);
      await lockParentReview(db, tenantId, reviewId);
      const now = clock.now();
      if (refKind === "asset" && externalUploadId !== undefined) {
        await db.query(
          `update public.review_media_video_asset
           set status = 'failed', last_error = $5, updated_at = $6
           where tenant_id = $1 and media_id = $2 and provider = $3 and external_upload_id = $4
             and external_asset_id is null and status <> 'deleted'`,
          [tenantId, mediaId, provider, externalUploadId, DELETE_ERROR, now],
        );
      }
      await db.query(
        `insert into public.review_media_video_cleanup
           (id, tenant_id, provider, ref_kind, external_ref_id, next_attempt_at, created_at)
         values ($1, $2, $3, $4, $5, $6, $6)
         on conflict (tenant_id, provider, ref_kind, external_ref_id) do nothing`,
        [randomUUID(), tenantId, provider, refKind, externalRefId, now],
      );
    });
    try {
      await drainVideoCleanups(tenantId, 1, { provider, refKind, externalRefId });
    } catch {}
  }

  return {
    /** Returns how many due cleanups this call claimed, whether or not each one succeeded. */
    drainPendingVideoCleanups(tenantId: string, limit = 10): Promise<number> {
      return drainVideoCleanups(tenantId, limit);
    },

    /**
     * Settles queued uploads whose provider asset appeared after the submit request gave up.
     * Returns how many rows changed.
     */
    async reconcileQueuedUploads(tenantId: string, limit = 10): Promise<number> {
      if (!isUuid(tenantId)) throw new ReviewError("not_found");
      const { reconcileUpload } = adapter;
      if (!reconcileUpload) return 0;
      const provider = adapter.provider;
      const { rows } = await withTenantTransaction(pool, tenantId, (db) =>
        db.query<{ mediaId: string; reviewId: string; externalUploadId: string }>(
          `select media_id as "mediaId", review_id as "reviewId",
                  external_upload_id as "externalUploadId"
           from public.review_media_video_asset
           where tenant_id = $1 and provider = $2 and status = 'queued'
             and external_upload_id is not null and external_asset_id is null
           order by updated_at asc limit $3`,
          [tenantId, provider, limit],
        ),
      );
      let changed = 0;
      const failures: unknown[] = [];
      for (const row of rows) {
        let state: UploadReconciliation;
        try {
          state = await reconcileUpload(row.externalUploadId);
        } catch (error) {
          failures.push(error);
          continue;
        }
        if (state.status === "waiting") continue;
        const now = clock.now();
        const orphan = await withTenantTransaction(pool, tenantId, async (db) => {
          await lockTenantState(db, tenantId);
          const review = await lockParentReview(db, tenantId, row.reviewId);
          if (state.status !== "asset_created") {
            const { rowCount } = await db.query(
              `update public.review_media_video_asset
               set status = 'failed', last_error = $3, updated_at = $4
               where tenant_id = $1 and media_id = $2 and status = 'queued'
                 and external_asset_id is null`,
              [tenantId, row.mediaId, `upload_${state.status}`, now],
            );
            changed += rowCount ?? 0;
            return undefined;
          }
          const externalAssetId = assetId(state.externalAssetId);
          if (!review || review.state === "erased") return externalAssetId;
          const { rowCount } = await db.query(
            `update public.review_media_video_asset
             set external_asset_id = $3, status = 'processing', last_error = null, updated_at = $4
             where tenant_id = $1 and media_id = $2 and status = 'queued'
               and external_asset_id is null`,
            [tenantId, row.mediaId, externalAssetId, now],
          );
          changed += rowCount ?? 0;
          return undefined;
        });
        if (orphan !== undefined) {
          await queueSubmissionCleanup(
            { tenantId, reviewId: row.reviewId, mediaId: row.mediaId },
            "asset",
            orphan,
            row.externalUploadId,
          );
          changed++;
        }
      }
      if (failures.length > 0) throw failures[0];
      return changed;
    },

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

      const target = { tenantId, reviewId: input.reviewId, mediaId: input.mediaId };
      const existing = await withTenantTransaction(pool, tenantId, (db) =>
        lockSubmissionTarget(db, target),
      );
      if (existing?.externalAssetId) {
        return { provider: existing.provider, externalAssetId: existing.externalAssetId };
      }
      if (existing?.externalUploadId) {
        if (existing.provider !== adapter.provider || !adapter.reconcileUpload) {
          throw new ReviewError("command_conflict");
        }
        const state = await adapter.reconcileUpload(existing.externalUploadId);
        if (state.status === "asset_created") {
          return recordProcessingAsset(
            target,
            assetId(state.externalAssetId),
            existing.externalUploadId,
          );
        }
        throw new ReviewError(
          state.status === "waiting" ? "command_conflict" : "illegal_transition",
        );
      }

      let externalUploadId: string | undefined;
      let externalAssetId: string | undefined;
      let uploadRecorded = false;
      try {
        const upload = await adapter.submitUpload({
          ...input,
          tenantId,
          async onUploadCreated(id) {
            const uploadId = assetId(id);
            externalUploadId = uploadId;
            await withTenantTransaction(pool, tenantId, async (db) => {
              await lockSubmissionTarget(db, target);
              const { rowCount } = await db.query(
                `insert into public.review_media_video_asset
                   (tenant_id, review_id, media_id, provider, external_upload_id, status, created_at, updated_at)
                 values ($1, $2, $3, $4, $5, 'queued', $6, $6)
                 on conflict (media_id) do nothing returning media_id`,
                [tenantId, input.reviewId, input.mediaId, adapter.provider, uploadId, clock.now()],
              );
              if (!rowCount) throw new ReviewError("command_conflict");
            });
            uploadRecorded = true;
          },
        });
        externalAssetId = assetId(upload.externalAssetId);
        return await recordProcessingAsset(target, externalAssetId, externalUploadId);
      } catch (error) {
        if (externalAssetId !== undefined) {
          await queueSubmissionCleanup(target, "asset", externalAssetId, externalUploadId);
        } else if (externalUploadId !== undefined && !uploadRecorded) {
          await queueSubmissionCleanup(target, "upload", externalUploadId, undefined);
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
        // Cloudflare Stream and Mux can deliver a ready event before the upload transaction commits.
        return Response.json({ error: "asset_not_resolved" }, { status: 503 });
      }

      await withTenantTransaction(pool, owner.tenantId, async (db) => {
        // shop/redact deletes the assets: leave them alone. An uninstalled shop may reinstall, so
        // its asset still records the provider's status, but nothing is published for it.
        const state = await lockTenantState(db, owner.tenantId);
        if (!state || state === "redacting") return;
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
          state === "active" &&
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
      // Tx 1: read pending references and release the DB connection BEFORE external provider HTTP calls.
      const rows = await withTenantTransaction(pool, tenantId, async (db) => {
        const parent = await db.query(
          "select 1 from public.review where tenant_id = $1 and id = $2",
          [tenantId, reviewId],
        );
        if (parent.rowCount === 0) return [];
        const { rows: found } = await db.query<VideoReference & { mediaId: string }>(
          `select media_id as "mediaId", provider,
                  case when external_asset_id is not null then 'asset' else 'upload' end as "refKind",
                  coalesce(external_asset_id, external_upload_id) as "externalRefId"
           from public.review_media_video_asset
           where tenant_id = $1 and review_id = $2 and status <> 'deleted'
           order by media_id`,
          [tenantId, reviewId],
        );
        return found;
      });
      if (rows.length === 0) return { deleted: 0, pending: 0 };

      const outcomes: {
        readonly row: VideoReference & { mediaId: string };
        readonly remoteDeleted: boolean;
      }[] = [];
      for (const row of rows) {
        let remoteDeleted = true;
        try {
          await deleteRemoteReference(row);
        } catch {
          remoteDeleted = false;
        }
        outcomes.push({ row, remoteDeleted });
      }

      // Tx 2: persist deletion state and queue retries under the owning review lock.
      return withTenantTransaction(pool, tenantId, async (db) => {
        let deleted = 0;
        let pending = 0;
        await lockTenantState(db, tenantId);
        if (!(await lockParentReview(db, tenantId, reviewId))) return { deleted, pending };
        for (const { row, remoteDeleted } of outcomes) {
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
          if (remoteDeleted) {
            deleted++;
            continue;
          }
          await db.query(
            `insert into public.review_media_video_cleanup
               (id, tenant_id, provider, ref_kind, external_ref_id, next_attempt_at, created_at)
             values ($1, $2, $3, $4, $5, $6, $6)
             on conflict (tenant_id, provider, ref_kind, external_ref_id) do update
               set completed_at = null, attempts = 0, last_error = null,
                   next_attempt_at = excluded.next_attempt_at`,
            [randomUUID(), tenantId, row.provider, row.refKind, row.externalRefId, now],
          );
          pending++;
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
