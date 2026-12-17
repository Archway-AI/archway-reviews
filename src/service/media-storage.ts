import type { Clock } from "../domain/deadline.ts";
import { signS3GetRequest, signS3PutRequest, type S3StorageConfig } from "../domain/s3-sigv4.ts";
import type { CollectionServiceDeps } from "./collection.ts";

type PutMediaBlob = NonNullable<CollectionServiceDeps["putMediaBlob"]>;
export type MediaStoragePutInput = Parameters<PutMediaBlob>[0];
export type GetMediaBlob = (
  storageKey: string,
) => Promise<{ readonly mimeType: string; readonly bytes: Uint8Array } | null>;

export function createInMemoryMediaStorage() {
  const blobs = new Map<string, MediaStoragePutInput>();
  const putMediaBlob: PutMediaBlob = async (input) => {
    blobs.set(input.storageKey, structuredClone(input));
  };
  const getMediaBlob: GetMediaBlob = async (storageKey) => {
    const found = blobs.get(storageKey);
    if (!found) return null;
    return { mimeType: found.mimeType, bytes: new Uint8Array(found.bytes) };
  };
  return {
    putMediaBlob,
    getMediaBlob,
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
  return { putMediaBlob, getMediaBlob };
}
