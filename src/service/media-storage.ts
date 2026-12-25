import type { Clock } from "../domain/deadline.ts";
import {
  signS3DeleteRequest,
  signS3GetRequest,
  signS3PutRequest,
  type S3StorageConfig,
} from "../domain/s3-sigv4.ts";
import { withTenantTransaction } from "../store/db.ts";
import { lockTenantState } from "../store/tenants.ts";
import type { CollectionServiceDeps } from "./collection.ts";

type PutMediaBlob = NonNullable<CollectionServiceDeps["putMediaBlob"]>;
export type MediaStoragePutInput = Parameters<PutMediaBlob>[0];
export type GetMediaBlob = (
  storageKey: string,
) => Promise<{ readonly mimeType: string; readonly bytes: Uint8Array } | null>;
export type GetMediaBlobStream = (storageKey: string) => Promise<{
  readonly mimeType: string;
  readonly stream: ReadableStream<Uint8Array>;
  readonly contentLength?: number;
} | null>;
export type DeleteMediaBlob = (storageKey: string) => Promise<void>;

/** Removes a stored blob whose row never came to be, now or through the deletion outbox. */
export async function discardMediaBlob(
  deps: Pick<CollectionServiceDeps, "pool" | "clock" | "deleteMediaBlob">,
  tenantId: string,
  storageKey: string,
): Promise<void> {
  if (!deps.deleteMediaBlob) return;
  try {
    await deps.deleteMediaBlob(storageKey);
  } catch {
    // Shop redaction drains this outbox before it sets `redacted_at`. A row written after that
    // would never drain, so a redacted shop gets none.
    await withTenantTransaction(deps.pool, tenantId, async (db) => {
      await lockTenantState(db, tenantId);
      await db.query(
        `insert into media_deletion_outbox (tenant_id, storage_key, created_at, next_attempt_at)
         select id, $2, $3, $3 from tenant where id = $1 and redacted_at is null`,
        [tenantId, storageKey, deps.clock.now()],
      );
    }).catch(() => {});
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
