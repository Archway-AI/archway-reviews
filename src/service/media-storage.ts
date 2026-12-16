import type { Clock } from "../domain/deadline.ts";
import { signS3PutRequest, type S3StorageConfig } from "../domain/s3-sigv4.ts";
import type { CollectionServiceDeps } from "./collection.ts";

type PutMediaBlob = NonNullable<CollectionServiceDeps["putMediaBlob"]>;
export type MediaStoragePutInput = Parameters<PutMediaBlob>[0];

export function createInMemoryMediaStorage() {
  const blobs = new Map<string, MediaStoragePutInput>();
  const putMediaBlob: PutMediaBlob = async (input) => {
    blobs.set(input.storageKey, structuredClone(input));
  };
  return {
    putMediaBlob,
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
  return { putMediaBlob };
}
