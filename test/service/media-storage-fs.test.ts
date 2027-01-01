// MEDIA_STORAGE_DIR: local disk media for self-hosting.
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFileSystemMediaStorage } from "../../src/service/media-storage.ts";

const tenantId = "00000000-0000-4000-8000-000000000001";
const key = `media/${tenantId}/00000000-0000-4000-8000-0000000000aa.mp4`;

async function readAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name);
}

describe("file system media storage", () => {
  let base: string;
  let root: string;
  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), "reviews-fs-media-"));
    root = join(base, "media-root");
  });
  afterEach(() => rmSync(base, { recursive: true, force: true }));

  it("stores, reads, streams, overwrites and deletes a blob", async () => {
    const storage = createFileSystemMediaStorage(root);
    const bytes = new Uint8Array(200_000).map((_, i) => i % 251);
    await storage.putMediaBlob({ tenantId, storageKey: key, mimeType: "video/mp4", bytes });

    expect(await storage.getMediaBlob(key)).toEqual({ mimeType: "video/mp4", bytes });
    const streamed = await storage.getMediaBlobStream(key);
    expect(streamed?.mimeType).toBe("video/mp4");
    expect(streamed?.contentLength).toBe(bytes.byteLength);
    expect(await readAll(streamed!.stream)).toEqual(bytes);

    await storage.putMediaBlob({
      tenantId,
      storageKey: key,
      mimeType: "image/png",
      bytes: new Uint8Array([9]),
    });
    expect(await storage.getMediaBlob(key)).toEqual({
      mimeType: "image/png",
      bytes: new Uint8Array([9]),
    });
    // The rename leaves exactly one file and no temp file behind.
    expect(filesUnder(root)).toEqual(["00000000-0000-4000-8000-0000000000aa.mp4"]);

    await storage.deleteMediaBlob(key);
    expect(await storage.getMediaBlob(key)).toBeNull();
    expect(await storage.getMediaBlobStream(key)).toBeNull();
    await expect(storage.deleteMediaBlob(key)).resolves.toBeUndefined();
  });

  it("works once the disk recovers, without a restart", async () => {
    const storage = createFileSystemMediaStorage(root);
    const bytes = new Uint8Array([1, 2, 3]);
    chmodSync(base, 0o500);
    try {
      await expect(
        storage.putMediaBlob({ tenantId, storageKey: key, mimeType: "video/mp4", bytes }),
      ).rejects.toMatchObject({ code: "EACCES" });
    } finally {
      chmodSync(base, 0o700);
    }
    await storage.putMediaBlob({ tenantId, storageKey: key, mimeType: "video/mp4", bytes });
    expect(await storage.getMediaBlob(key)).toEqual({ mimeType: "video/mp4", bytes });
  });

  it("returns null for a key that was never stored", async () => {
    const storage = createFileSystemMediaStorage(root);
    expect(await storage.getMediaBlob("media/none/missing.png")).toBeNull();
    expect(await storage.getMediaBlobStream("media/none/missing.png")).toBeNull();
  });

  it.each([
    "../escape.png",
    "media/../../escape.png",
    "media/./x.png",
    "/etc/passwd",
    "media//x.png",
    "media/.hidden",
    "media\\..\\x.png",
    "media/x.png/",
    "",
  ])("refuses key %j on every operation", async (storageKey) => {
    const storage = createFileSystemMediaStorage(root);
    const put = { tenantId, storageKey, mimeType: "image/png" as const, bytes: new Uint8Array(1) };
    await expect(storage.putMediaBlob(put)).rejects.toThrow("Invalid media key");
    await expect(storage.getMediaBlob(storageKey)).rejects.toThrow("Invalid media key");
    await expect(storage.getMediaBlobStream(storageKey)).rejects.toThrow("Invalid media key");
    await expect(storage.deleteMediaBlob(storageKey)).rejects.toThrow("Invalid media key");
    expect(readdirSync(base).filter((name) => name !== "media-root")).toEqual([]);
  });

  it("refuses a key whose directory is a symlink out of the root", async () => {
    const outside = join(base, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "secret.png"), "image/png\nsecret");
    mkdirSync(root);
    symlinkSync(outside, join(root, "media"));
    const storage = createFileSystemMediaStorage(root);
    await expect(storage.getMediaBlob("media/secret.png")).rejects.toThrow("Invalid media key");
    await expect(
      storage.putMediaBlob({
        tenantId,
        storageKey: "media/new.png",
        mimeType: "image/png",
        bytes: new Uint8Array(1),
      }),
    ).rejects.toThrow("Invalid media key");
    expect(readdirSync(outside)).toEqual(["secret.png"]);
  });
});
