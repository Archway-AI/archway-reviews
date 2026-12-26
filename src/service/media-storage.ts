import type pg from "pg";
import type { Clock } from "../domain/deadline.ts";
import type { AllowedMediaMime } from "../domain/media-upload.ts";
import {
  signS3DeleteRequest,
  signS3GetRequest,
  signS3PutRequest,
  type S3StorageConfig,
} from "../domain/s3-sigv4.ts";
import { withTenantTransaction, type Db } from "../store/db.ts";
import { lockTenantState } from "../store/tenants.ts";

export interface MediaStoragePutInput {
  readonly tenantId: string;
  readonly storageKey: string;
  readonly mimeType: AllowedMediaMime;
  readonly bytes: Uint8Array;
}
type PutMediaBlob = (input: MediaStoragePutInput) => Promise<void>;
export type GetMediaBlob = (
  storageKey: string,
) => Promise<{ readonly mimeType: string; readonly bytes: Uint8Array } | null>;
export type GetMediaBlobStream = (storageKey: string) => Promise<{
  readonly mimeType: string;
  readonly stream: ReadableStream<Uint8Array>;
  readonly contentLength?: number;
} | null>;
export type DeleteMediaBlob = (storageKey: string) => Promise<void>;

export const MEDIA_UPLOAD_INTENT_LEASE_MS = 5 * 60 * 1000;

/**
 * Records a tenant-scoped upload intent BEFORE bytes are written to object storage. Returns
 * `null` when the tenant is missing, uninstalled, redacting, or redacted so the caller refuses
 * before calling `putMediaBlob`.
 */
export async function reserveMediaUploadIntent(
  deps: { readonly pool: pg.Pool; readonly clock: Clock },
  tenantId: string,
  storageKey: string,
  leaseMs = MEDIA_UPLOAD_INTENT_LEASE_MS,
): Promise<{ readonly lifecycleGeneration: string } | null> {
  const now = deps.clock.now();
  const expiresAt = new Date(now.getTime() + leaseMs);
  return withTenantTransaction(deps.pool, tenantId, async (db) => {
    const { rows } = await db.query<{ active: boolean; generation: string }>(
      `select
         (uninstalled_at is null and redact_requested_at is null and redacted_at is null) as active,
         lifecycle_generation::text as generation
       from tenant where id = $1 for share`,
      [tenantId],
    );
    const tenant = rows[0];
    if (!tenant?.active) return null;
    await db.query(
      `insert into media_upload_intent
         (tenant_id, storage_key, lifecycle_generation, created_at, expires_at)
       values ($1, $2, $3::bigint, $4, $5)
       on conflict (tenant_id, storage_key) do update set
         lifecycle_generation = excluded.lifecycle_generation,
         expires_at = excluded.expires_at`,
      [tenantId, storageKey, tenant.generation, now, expiresAt],
    );
    return { lifecycleGeneration: tenant.generation };
  });
}

/**
 * Clears an upload intent inside the transaction that commits its `review_media` row (or during
 * blob discard). Returns `true` iff a matching intent row was actually deleted.
 *
 * When `now` is provided (attachment path), only an unexpired intent (`expires_at > now`) can be
 * claimed: returning `false` means the intent expired or was already reconciled into
 * `media_deletion_outbox`, so the caller must NOT attach a `review_media` row to that storage key.
 */
export async function clearMediaUploadIntentInTx(
  db: Pick<Db, "query">,
  tenantId: string,
  storageKey: string,
  now?: Date,
): Promise<boolean> {
  const { rowCount } = now
    ? await db.query(
        `delete from media_upload_intent
         where tenant_id = $1 and storage_key = $2 and expires_at > $3`,
        [tenantId, storageKey, now],
      )
    : await db.query(`delete from media_upload_intent where tenant_id = $1 and storage_key = $2`, [
        tenantId,
        storageKey,
      ]);
  return (rowCount ?? 0) > 0;
}

/**
 * Moves expired upload intents without a committed `review_media` row into
 * `media_deletion_outbox`, so crashed or late uploads are always reconciled and deleted.
 * Unexpired intents remain live even if `tenant.lifecycle_generation` changed so `shop/redact`
 * cannot prematurely drain a deletion before a slow in-flight `putMediaBlob` finishes writing.
 */
export async function reconcileExpiredMediaUploadIntentsInTx(
  db: Pick<Db, "query">,
  tenantId: string,
  now: Date,
): Promise<number> {
  const { rowCount } = await db.query(
    `with expired as (
       delete from media_upload_intent i
       where i.tenant_id = $1
         and i.expires_at <= $2
       returning i.storage_key
     )
     insert into media_deletion_outbox (tenant_id, storage_key, created_at, next_attempt_at)
     select $1, e.storage_key, $2, $2
     from expired e
     where not exists (
       select 1 from review_media m
       where m.tenant_id = $1 and m.storage_key = e.storage_key
     )
       and not exists (
         select 1 from media_deletion_outbox o
         where o.tenant_id = $1 and o.storage_key = e.storage_key and o.done_at is null
       )`,
    [tenantId, now],
  );
  return rowCount ?? 0;
}

/**
 * Removes a stored blob whose row never came to be, now or through the durable deletion outbox.
 * Works even if `tenant.redacted_at` was set concurrently (`worker-runner` drains open
 * `media_deletion_outbox` rows via `hasPendingCleanup` even after `redacted_at`), so a late
 * object upload can never be orphaned when immediate deletion fails.
 */
export async function discardMediaBlob(
  deps: {
    readonly pool: pg.Pool;
    readonly clock: Clock;
    readonly deleteMediaBlob?: DeleteMediaBlob | undefined;
  },
  tenantId: string,
  storageKey: string,
): Promise<void> {
  if (!deps.deleteMediaBlob) {
    await withTenantTransaction(deps.pool, tenantId, async (db) => {
      await lockTenantState(db, tenantId);
      await clearMediaUploadIntentInTx(db, tenantId, storageKey);
    }).catch(() => {});
    return;
  }
  try {
    await deps.deleteMediaBlob(storageKey);
    await withTenantTransaction(deps.pool, tenantId, async (db) => {
      await lockTenantState(db, tenantId);
      await clearMediaUploadIntentInTx(db, tenantId, storageKey);
    }).catch(() => {});
  } catch {
    await withTenantTransaction(deps.pool, tenantId, async (db) => {
      await lockTenantState(db, tenantId);
      await db.query(
        `insert into media_deletion_outbox (tenant_id, storage_key, created_at, next_attempt_at)
         select t.id, $2, $3, $3
         from tenant t
         where t.id = $1
           and not exists (
             select 1 from media_deletion_outbox o
             where o.tenant_id = $1 and o.storage_key = $2 and o.done_at is null
           )`,
        [tenantId, storageKey, deps.clock.now()],
      );
      await clearMediaUploadIntentInTx(db, tenantId, storageKey);
    }).catch(() => {
      // The pre-upload `media_upload_intent` row stays durable and will reconcile on expiry.
      console.error("Failed to record media deletion outbox fallback");
    });
  }
}

const DEFAULT_IN_MEMORY_MAX_BYTES = 100 * 1024 * 1024;

export function createInMemoryMediaStorage(options?: { readonly maxBytes?: number }) {
  const maxBytes = options?.maxBytes ?? DEFAULT_IN_MEMORY_MAX_BYTES;
  const blobs = new Map<string, MediaStoragePutInput>();
  let totalBytes = 0;

  const putMediaBlob: PutMediaBlob = async (input) => {
    const copy = structuredClone(input);
    const existing = blobs.get(input.storageKey);
    if (existing) {
      totalBytes -= existing.bytes.byteLength;
      blobs.delete(input.storageKey);
    }
    const incomingSize = copy.bytes.byteLength;
    while (totalBytes + incomingSize > maxBytes && blobs.size > 0) {
      const oldestKey = blobs.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = blobs.get(oldestKey);
      if (oldest) totalBytes -= oldest.bytes.byteLength;
      blobs.delete(oldestKey);
    }
    blobs.set(input.storageKey, copy);
    totalBytes += incomingSize;
  };
  const getMediaBlob: GetMediaBlob = async (storageKey) => {
    const found = blobs.get(storageKey);
    if (!found) return null;
    return { mimeType: found.mimeType, bytes: new Uint8Array(found.bytes) };
  };
  const deleteMediaBlob: DeleteMediaBlob = async (storageKey) => {
    const existing = blobs.get(storageKey);
    if (existing) {
      totalBytes -= existing.bytes.byteLength;
      blobs.delete(storageKey);
    }
  };
  return {
    putMediaBlob,
    getMediaBlob,
    deleteMediaBlob,
    get: (storageKey: string) => structuredClone(blobs.get(storageKey)),
    listKeys: () => [...blobs.keys()],
  };
}

interface S3MediaStorageDeps extends S3StorageConfig {
  readonly clock: Clock;
  readonly fetchImpl?: typeof fetch;
}

export function createS3MediaStorage({ clock, fetchImpl = fetch, ...config }: S3MediaStorageDeps) {
  const putMediaBlob: PutMediaBlob = async ({ storageKey, mimeType, bytes }) => {
    const body = new Uint8Array(bytes);
    const { url, headers } = signS3PutRequest({
      ...config,
      key: storageKey,
      contentType: mimeType,
      body,
      now: clock.now(),
    });
    const response = await fetchImpl(url, {
      method: "PUT",
      headers,
      body,
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
    await response.body?.cancel();
    if (!response.ok) throw new Error(`S3 upload failed (HTTP ${response.status})`);
  };
  const getMediaBlob: GetMediaBlob = async (storageKey) => {
    const { url, headers } = signS3GetRequest({
      ...config,
      key: storageKey,
      now: clock.now(),
    });
    const response = await fetchImpl(url, {
      method: "GET",
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
    if (response.status === 404) {
      await response.body?.cancel();
      return null;
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`S3 download failed (HTTP ${response.status})`);
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    const mimeType =
      response.headers.get("content-type")?.split(";")[0]?.trim() || "application/octet-stream";
    return { mimeType, bytes };
  };
  const getMediaBlobStream: GetMediaBlobStream = async (storageKey) => {
    const { url, headers } = signS3GetRequest({
      ...config,
      key: storageKey,
      now: clock.now(),
    });
    const response = await fetchImpl(url, {
      method: "GET",
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
    if (response.status === 404) {
      await response.body?.cancel();
      return null;
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new Error(`S3 download failed (HTTP ${response.status})`);
    }
    const mimeType =
      response.headers.get("content-type")?.split(";")[0]?.trim() || "application/octet-stream";
    const rawLen = response.headers.get("content-length");
    const parsedLen = rawLen && /^\d+$/.test(rawLen) ? Number(rawLen) : undefined;
    return {
      mimeType,
      stream: response.body,
      ...(parsedLen !== undefined ? { contentLength: parsedLen } : {}),
    };
  };
  const deleteMediaBlob: DeleteMediaBlob = async (storageKey) => {
    const { url, headers } = signS3DeleteRequest({
      ...config,
      key: storageKey,
      now: clock.now(),
    });
    const response = await fetchImpl(url, {
      method: "DELETE",
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
    await response.body?.cancel();
    if (response.status !== 200 && response.status !== 204 && response.status !== 404) {
      throw new Error(`S3 delete failed (HTTP ${response.status})`);
    }
  };
  return { putMediaBlob, getMediaBlob, getMediaBlobStream, deleteMediaBlob };
}
