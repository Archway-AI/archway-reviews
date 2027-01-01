// Public media answers single byte ranges so a browser <video> can seek; the admin preview streams.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAdminModerationHandler } from "../../src/api/admin-moderation.ts";
import { createPublicReadHandler } from "../../src/api/public-read.ts";
import {
  createFileSystemMediaStorage,
  createInMemoryMediaStorage,
} from "../../src/service/media-storage.ts";
import type { PublicReads } from "../../src/service/public-reads.ts";
import { lead } from "../support/world.ts";

const tenantId = "00000000-0000-4000-8000-000000000001";
const reviewId = "00000000-0000-4000-8000-0000000000bb";
const mediaId = "00000000-0000-4000-8000-0000000000aa";
const storageKey = `media/${tenantId}/${mediaId}.mp4`;
const video = new Uint8Array(1000).map((_, i) => i % 251);
const ref = { id: mediaId, reviewId, kind: "video" as const, storageKey, mimeType: "video/mp4" };
const reads = {
  tenantForKey: async (key: string) => (key === "pk_test" ? tenantId : null),
  publishedMediaBlobRef: async (_tenant: string, id: string) => (id === mediaId ? ref : null),
} as unknown as PublicReads;

const dir = mkdtempSync(join(tmpdir(), "reviews-range-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const disk = createFileSystemMediaStorage(dir);
const memory = createInMemoryMediaStorage();
beforeAll(async () => {
  for (const storage of [disk, memory])
    await storage.putMediaBlob({ tenantId, storageKey, mimeType: "video/mp4", bytes: video });
});

const handlers = {
  "a streaming store": createPublicReadHandler({
    pool: {} as pg.Pool,
    reads,
    getMediaBlobStream: disk.getMediaBlobStream,
  }),
  "a buffered store": createPublicReadHandler({
    pool: {} as pg.Pool,
    reads,
    getMediaBlob: memory.getMediaBlob,
  }),
};

const get = (handler: (request: Request) => Promise<Response>, range?: string) =>
  handler(
    new Request(`https://reviews.example.org/v1/pk_test/media/${mediaId}`, {
      headers: range === undefined ? {} : { range },
    }),
  );
const bytesOf = async (response: Response) => new Uint8Array(await response.arrayBuffer());

describe.each(Object.entries(handlers))("public video over %s", (_name, handler) => {
  it("serves the whole video with Accept-Ranges when no range is asked", async () => {
    const response = await get(handler);
    expect(response.status).toBe(200);
    expect(response.headers.get("accept-ranges")).toBe("bytes");
    expect(await bytesOf(response)).toEqual(video);
  });

  it.each([
    { range: "bytes=100-199", start: 100, end: 199 },
    { range: "bytes=990-5000", start: 990, end: 999 },
    { range: "bytes=900-", start: 900, end: 999 },
    { range: "bytes=-50", start: 950, end: 999 },
    { range: "bytes=-5000", start: 0, end: 999 },
  ])("answers $range with 206 and those bytes", async ({ range, start, end }) => {
    const response = await get(handler, range);
    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe(`bytes ${start}-${end}/1000`);
    expect(response.headers.get("content-length")).toBe(String(end - start + 1));
    expect(response.headers.get("accept-ranges")).toBe("bytes");
    expect(response.headers.get("content-type")).toBe("video/mp4");
    expect(await bytesOf(response)).toEqual(video.subarray(start, end + 1));
  });

  it.each(["bytes=1000-", "bytes=5000-6000", "bytes=-0"])(
    "answers the unsatisfiable %s with 416",
    async (range) => {
      const response = await get(handler, range);
      expect(response.status).toBe(416);
      expect(response.headers.get("content-range")).toBe("bytes */1000");
      expect(await bytesOf(response)).toEqual(new Uint8Array());
    },
  );

  it.each(["bytes=0-10,20-30", "bytes=200-100", "items=0-10", "bytes=abc", "bytes=-"])(
    "ignores the range %s and serves the whole video",
    async (range) => {
      const response = await get(handler, range);
      expect(response.status).toBe(200);
      expect(response.headers.get("accept-ranges")).toBe("bytes");
      expect(await bytesOf(response)).toEqual(video);
    },
  );
});

describe("admin media preview", () => {
  it("streams from a store that only offers a stream", async () => {
    const handler = createAdminModerationHandler({
      core: {
        moderationMediaBlobRef: async () => ({ ...ref, status: "pending", awaitingDecision: true }),
      },
      getMediaBlobStream: disk.getMediaBlobStream,
      authenticate: async () => ({ tenantId, actor: lead }),
    } as unknown as Parameters<typeof createAdminModerationHandler>[0]);
    const response = await handler(
      new Request(
        `https://reviews.example.org/v1/admin/moderation/items/${reviewId}/media/${mediaId}`,
      ),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("video/mp4");
    expect(response.headers.get("content-length")).toBe("1000");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await bytesOf(response)).toEqual(video);
  });
});
