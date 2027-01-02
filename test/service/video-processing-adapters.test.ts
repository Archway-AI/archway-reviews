import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  createCloudflareStreamAdapter,
  createMuxAdapter,
} from "../../src/service/video-processing.ts";

const muxApi = "https://api.mux.com/video/v1";
const uploadId = "mux-upload";
const assetId = "mux-asset";
const uploadUrl = `${muxApi}/uploads/${uploadId}`;
const signedUploadUrl = "https://uploads.example.com/video?signature=synthetic";
const muxUpload = {
  tenantId: randomUUID(),
  reviewId: randomUUID(),
  mediaId: randomUUID(),
  bytes: new Uint8Array([1, 2, 3]),
  mimeType: "video/mp4",
};

function muxFixture() {
  const fetchImpl = vi.fn<typeof fetch>();
  const adapter = createMuxAdapter(
    { tokenId: randomUUID(), tokenSecret: "fake-mux-token" },
    fetchImpl,
    fetchImpl,
  );
  return { adapter, fetchImpl };
}

function uploadResponse(status: string, externalAssetId?: string) {
  return Response.json({ data: { status, asset_id: externalAssetId } });
}

describe("Mux upload recovery", () => {
  it("waits for upload ID persistence before sending bytes and surfaces polling failure", async () => {
    const { adapter, fetchImpl } = muxFixture();
    let persistedUploadId: string | undefined;
    const onUploadCreated = vi.fn(async (id: string) => {
      await Promise.resolve();
      persistedUploadId = id;
    });
    fetchImpl
      .mockResolvedValueOnce(Response.json({ data: { id: uploadId, url: signedUploadUrl } }))
      .mockImplementationOnce(async () => {
        expect(persistedUploadId).toBe(uploadId);
        return new Response(null, { status: 201 });
      })
      .mockResolvedValueOnce(new Response(null, { status: 503 }));

    await expect(adapter.submitUpload({ ...muxUpload, onUploadCreated })).rejects.toThrow(
      /^video_provider_http_503$/,
    );
    expect(onUploadCreated).toHaveBeenCalledExactlyOnceWith(uploadId);
    expect(fetchImpl.mock.calls.map(([url, init]) => [String(url), init?.method ?? "GET"])).toEqual(
      [
        [`${muxApi}/uploads`, "POST"],
        [signedUploadUrl, "PUT"],
        [uploadUrl, "GET"],
      ],
    );
  });

  it("does not send bytes when upload ID persistence fails", async () => {
    const { adapter, fetchImpl } = muxFixture();
    fetchImpl.mockResolvedValueOnce(
      Response.json({ data: { id: uploadId, url: signedUploadUrl } }),
    );
    const failure = new Error("persistence failed");
    const onUploadCreated = vi.fn().mockRejectedValue(failure);

    await expect(adapter.submitUpload({ ...muxUpload, onUploadCreated })).rejects.toBe(failure);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("reconciles an upload while waiting and after an asset is created", async () => {
    const { adapter, fetchImpl } = muxFixture();
    fetchImpl
      .mockResolvedValueOnce(uploadResponse("waiting"))
      .mockResolvedValueOnce(uploadResponse("asset_created", assetId));

    await expect(adapter.reconcileUpload?.(uploadId)).resolves.toEqual({ status: "waiting" });
    await expect(adapter.reconcileUpload?.(uploadId)).resolves.toEqual({
      status: "asset_created",
      externalAssetId: assetId,
    });
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([uploadUrl, uploadUrl]);
  });

  it.each([404, 503, 200])(
    "retries asset deletion after a cancel response with status %s",
    async (status) => {
      const { adapter, fetchImpl } = muxFixture();
      const cancelResponse = () =>
        status === 200 ? uploadResponse("asset_created", assetId) : new Response(null, { status });
      fetchImpl
        .mockResolvedValueOnce(cancelResponse())
        .mockResolvedValueOnce(uploadResponse("asset_created", assetId))
        .mockResolvedValueOnce(new Response(null, { status: 503 }))
        .mockResolvedValueOnce(cancelResponse())
        .mockResolvedValueOnce(uploadResponse("asset_created", assetId))
        .mockResolvedValueOnce(new Response(null, { status: 404 }));

      await expect(adapter.cancelOrDeleteUpload?.(uploadId)).rejects.toThrow(
        /^video_provider_http_503$/,
      );
      await expect(adapter.cancelOrDeleteUpload?.(uploadId)).resolves.toBeUndefined();
      const calls = [
        [`${uploadUrl}/cancel`, "PUT"],
        [uploadUrl, "GET"],
        [`${muxApi}/assets/${assetId}`, "DELETE"],
      ];
      expect(
        fetchImpl.mock.calls.map(([url, init]) => [String(url), init?.method ?? "GET"]),
      ).toEqual([...calls, ...calls]);
    },
  );

  it.each(["waiting", "errored", "timed_out"])(
    "rejects cleanup when a failed cancellation leaves the upload %s",
    async (status) => {
      const { adapter, fetchImpl } = muxFixture();
      fetchImpl
        .mockRejectedValueOnce(new Error("connection lost"))
        .mockResolvedValueOnce(uploadResponse(status));

      await expect(adapter.cancelOrDeleteUpload?.(uploadId)).rejects.toThrow(
        /^video_provider_request_failed$/,
      );
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    },
  );

  it("accepts a confirmed cancellation without looking up the upload again", async () => {
    const { adapter, fetchImpl } = muxFixture();
    fetchImpl.mockResolvedValueOnce(uploadResponse("cancelled"));

    await expect(adapter.cancelOrDeleteUpload?.(uploadId)).resolves.toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(
      `${uploadUrl}/cancel`,
      expect.objectContaining({ method: "PUT" }),
    );
  });
});

const videoBytes = Buffer.from("000000106674797069736f6d00000000", "hex");

describe("video provider adapters", () => {
  const upload = {
    tenantId: randomUUID(),
    reviewId: randomUUID(),
    mediaId: randomUUID(),
    bytes: videoBytes,
    mimeType: "video/mp4",
  };

  it("POSTs multipart video bytes to Cloudflare and accepts a 404 on delete", async () => {
    const accountId = "a".repeat(32);
    const apiToken = "fake-cloudflare-token";
    const endpoint = "http://127.0.0.1:9012/client/v4";
    const assetsUrl = `${endpoint}/accounts/${accountId}/stream`;
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ success: true, result: { uid: "stream-asset" } }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(Response.json({ message: apiToken }, { status: 503 }))
      .mockRejectedValueOnce(new Error(apiToken));
    const adapter = createCloudflareStreamAdapter({ accountId, apiToken, endpoint }, fetchImpl);
    const timeout = vi.spyOn(AbortSignal, "timeout");
    try {
      expect(await adapter.submitUpload(upload)).toEqual({ externalAssetId: "stream-asset" });
      await expect(adapter.deleteAsset("stream-asset")).resolves.toBeUndefined();
      await expect(adapter.deleteAsset("stream-asset")).rejects.toThrow(
        /^video_provider_http_503$/,
      );
      await expect(adapter.deleteAsset("stream-asset")).rejects.toThrow(
        /^video_provider_request_failed$/,
      );
      expect(timeout).toHaveBeenCalledWith(15_000);
    } finally {
      timeout.mockRestore();
    }

    const [post, deletion] = fetchImpl.mock.calls;
    expect(post?.[0]).toBe(assetsUrl);
    expect(post?.[1]).toMatchObject({
      method: "POST",
      redirect: "error",
      signal: expect.any(AbortSignal),
    });
    expect(new Headers(post?.[1]?.headers).get("authorization")).toBe(`Bearer ${apiToken}`);
    const form = post?.[1]?.body;
    expect(form).toBeInstanceOf(FormData);
    const file = form instanceof FormData ? form.get("file") : null;
    if (!(file instanceof Blob)) throw new Error("expected the uploaded file");
    expect(file.type).toBe(upload.mimeType);
    expect(Buffer.from(await file.arrayBuffer())).toEqual(videoBytes);
    expect(deletion?.[0]).toBe(`${assetsUrl}/stream-asset`);
    expect(deletion?.[1]).toMatchObject({
      method: "DELETE",
      redirect: "error",
      signal: expect.any(AbortSignal),
    });
  });

  it("uses Mux direct upload without exposing API authorization to the signed upload URL", async () => {
    const api = "https://api.mux.com/video/v1";
    const signedUpload = "https://uploads.example.com/video?signature=synthetic";
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ data: { id: "mux-upload", url: signedUpload } }))
      .mockResolvedValueOnce(new Response(null, { status: 201 }))
      .mockResolvedValueOnce(
        Response.json({ data: { status: "asset_created", asset_id: "mux-asset" } }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const adapter = createMuxAdapter(
      { tokenId: randomUUID(), tokenSecret: "fake-mux-token" },
      fetchImpl,
      fetchImpl,
    );
    expect(await adapter.submitUpload(upload)).toEqual({ externalAssetId: "mux-asset" });
    await adapter.deleteAsset("mux-asset");

    expect(fetchImpl.mock.calls.map(([url, init]) => [String(url), init?.method ?? "GET"])).toEqual(
      [
        [`${api}/uploads`, "POST"],
        [signedUpload, "PUT"],
        [`${api}/uploads/mux-upload`, "GET"],
        [`${api}/assets/mux-asset`, "DELETE"],
      ],
    );
    for (const [url, init] of fetchImpl.mock.calls) {
      expect(init).toMatchObject({ redirect: "error", signal: expect.any(AbortSignal) });
      const authorization = new Headers(init?.headers).get("authorization");
      if (String(url) === signedUpload) {
        expect(authorization).toBeNull();
        const file = init?.body;
        if (!(file instanceof Blob)) throw new Error("expected the uploaded file");
        expect(Buffer.from(await file.arrayBuffer())).toEqual(videoBytes);
      } else {
        expect(authorization).toMatch(/^Basic /);
      }
    }
  });
});

describe("provider timeouts and MP4 renditions", () => {
  const upload = {
    tenantId: randomUUID(),
    reviewId: randomUUID(),
    mediaId: randomUUID(),
    bytes: videoBytes,
    mimeType: "video/mp4",
  };
  const accountId = "b".repeat(32);
  const endpoint = "http://127.0.0.1:9013/client/v4";
  const downloads = `${endpoint}/accounts/${accountId}/stream/stream-asset/downloads`;
  const mp4 = "https://customer-abc.cloudflarestream.com/stream-asset/downloads/default.mp4";

  it("gives the media upload 180 seconds and every control call 15", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    try {
      const cloudflare = createCloudflareStreamAdapter(
        { accountId, apiToken: "fake-cloudflare-token", endpoint },
        vi
          .fn<typeof fetch>()
          .mockResolvedValueOnce(Response.json({ success: true, result: { uid: "stream-asset" } })),
      );
      await cloudflare.submitUpload(upload);
      expect(timeout.mock.calls).toEqual([[180_000]]);

      timeout.mockClear();
      const { adapter, fetchImpl } = muxFixture();
      fetchImpl
        .mockResolvedValueOnce(Response.json({ data: { id: uploadId, url: signedUploadUrl } }))
        .mockResolvedValueOnce(new Response(null, { status: 201 }))
        .mockResolvedValueOnce(uploadResponse("asset_created", assetId));
      await adapter.submitUpload(muxUpload);
      // Create the upload, send the bytes, then the 15 second polling budget around each poll.
      expect(timeout.mock.calls).toEqual([[15_000], [180_000], [15_000], [15_000]]);
      const created = JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body)) as {
        new_asset_settings: Record<string, unknown>;
      };
      expect(created.new_asset_settings).toMatchObject({
        playback_policies: ["public"],
        static_renditions: [{ resolution: "highest" }],
      });
    } finally {
      timeout.mockRestore();
    }
  });

  it("creates the Cloudflare default MP4 download when none exists and reports it once ready", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ success: true, result: {} }))
      .mockResolvedValueOnce(
        Response.json({ success: true, result: { default: { status: "inprogress" } } }),
      )
      .mockResolvedValueOnce(
        Response.json({ success: true, result: { default: { status: "ready", url: mp4 } } }),
      );
    const adapter = createCloudflareStreamAdapter(
      { accountId, apiToken: "fake-cloudflare-token", endpoint },
      fetchImpl,
    );
    await expect(adapter.mp4Rendition?.("stream-asset")).resolves.toEqual({ status: "preparing" });
    await expect(adapter.mp4Rendition?.("stream-asset")).resolves.toEqual({
      status: "ready",
      url: mp4,
    });
    expect(fetchImpl.mock.calls.map(([url, init]) => [String(url), init?.method ?? "GET"])).toEqual(
      [
        [downloads, "GET"],
        [downloads, "POST"],
        [downloads, "GET"],
      ],
    );
  });

  it("requests a Mux static rendition for an asset that has none and builds its URL once ready", async () => {
    const { adapter, fetchImpl } = muxFixture();
    const asset = (files: unknown[]) =>
      Response.json({
        data: {
          id: assetId,
          playback_ids: [{ id: "pb_1", policy: "public" }],
          static_renditions: { files },
        },
      });
    fetchImpl
      .mockResolvedValueOnce(asset([]))
      .mockResolvedValueOnce(Response.json({ data: { id: "rendition", status: "preparing" } }))
      .mockResolvedValueOnce(asset([{ name: "highest.mp4", ext: "mp4", status: "ready" }]));
    await expect(adapter.mp4Rendition?.(assetId)).resolves.toEqual({ status: "preparing" });
    await expect(adapter.mp4Rendition?.(assetId)).resolves.toEqual({
      status: "ready",
      url: "https://stream.mux.com/pb_1/highest.mp4",
    });
    expect(fetchImpl.mock.calls.map(([url, init]) => [String(url), init?.method ?? "GET"])).toEqual(
      [
        [`${muxApi}/assets/${assetId}`, "GET"],
        [`${muxApi}/assets/${assetId}/static-renditions`, "POST"],
        [`${muxApi}/assets/${assetId}`, "GET"],
      ],
    );
    expect(JSON.parse(String(fetchImpl.mock.calls[1]?.[1]?.body))).toEqual({
      resolution: "highest",
    });
  });
});
