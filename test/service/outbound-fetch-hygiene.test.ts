import { randomUUID } from "node:crypto";
import type { ClientRequest, IncomingMessage } from "node:http";
import type { RequestOptions, request as nodeHttpsRequest } from "node:https";
import { Readable, Writable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { readBoundedJson } from "../../src/service/bounded-response.ts";
import { createCdnPurgeAdapter } from "../../src/service/cdn-purge.ts";
import {
  createStorefrontRevalidationAdapter,
  postAdminGraphql,
} from "../../src/service/host-rating-adapters.ts";
import { createMuxAdapter, createPinnedUploadFetch } from "../../src/service/video-processing.ts";

function trackedBody(chunks: readonly Uint8Array[], headers: Record<string, string> = {}) {
  const state = { cancelled: false, pulled: 0 };
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks[state.pulled++];
      if (chunk) controller.enqueue(chunk);
      else return new Promise<void>(() => {});
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return { state, response: new Response(body, { status: 200, headers }) };
}

const MIB = 1024 * 1024;

describe("readBoundedJson", () => {
  it("parses JSON within the cap", async () => {
    expect(await readBoundedJson(Response.json({ ok: true }), 64)).toEqual({ ok: true });
  });

  it("stops reading and cancels a stream that passes the cap", async () => {
    const chunk = new Uint8Array(1024).fill(0x20);
    const { state, response } = trackedBody(Array.from({ length: 1000 }, () => chunk));
    expect(await readBoundedJson(response, 4096)).toBeUndefined();
    expect(state.cancelled).toBe(true);
    expect(state.pulled).toBeLessThan(20);
  });

  it("refuses an oversize declared length without reading", async () => {
    const { state, response } = trackedBody([new Uint8Array(8)], {
      "content-length": String(10 * MIB),
    });
    expect(await readBoundedJson(response, MIB)).toBeUndefined();
    expect(state.cancelled).toBe(true);
    expect(state.pulled).toBe(0);
  });

  it("returns undefined for invalid JSON", async () => {
    expect(await readBoundedJson(new Response("{nope"), 64)).toBeUndefined();
  });
});

describe("Cloudflare and Fastly purge responses", () => {
  const cloudflare = { provider: "cloudflare", zoneId: "zone_1", apiToken: "tok" } as const;
  const fastly = { provider: "fastly", serviceId: "svc-1", apiKey: "key" } as const;

  it("treats an oversize Cloudflare confirmation as unconfirmed", async () => {
    const big = new Uint8Array(2 * MIB).fill(0x20);
    const { state, response } = trackedBody([big]);
    const adapter = createCdnPurgeAdapter({ ...cloudflare, fetchImpl: async () => response });
    await expect(adapter.purge(["a"])).rejects.toThrow("Cloudflare purge was not confirmed");
    expect(state.cancelled).toBe(true);
  });

  it("cancels the body of Fastly success and error responses and of Cloudflare errors", async () => {
    for (const [config, status] of [
      [fastly, 200],
      [fastly, 500],
      [cloudflare, 500],
    ] as const) {
      const { state, response } = trackedBody([new Uint8Array(8)]);
      const adapter = createCdnPurgeAdapter({
        ...config,
        fetchImpl: async () => new Response(response.body, { status }),
      });
      const result = adapter.purge(["a"]);
      if (status === 200) await expect(result).resolves.toBe(1);
      else await expect(result).rejects.toThrow(`HTTP ${status}`);
      expect(state.cancelled).toBe(true);
    }
  });
});

describe("host rating adapters", () => {
  const session = {
    graphqlEndpoint: "https://shop.example.com/admin/{version}/graphql.json",
    accessToken: "t",
  };

  it("rejects an oversize Admin GraphQL body and cancels error bodies", async () => {
    const big = trackedBody([new Uint8Array(2 * MIB).fill(0x20)]);
    await expect(
      postAdminGraphql(async () => big.response, session, "2026-10", "query", {}),
    ).rejects.toMatchObject({ code: "invalid_response" });
    expect(big.state.cancelled).toBe(true);

    const failing = trackedBody([new Uint8Array(8)]);
    await expect(
      postAdminGraphql(
        async () => new Response(failing.response.body, { status: 502 }),
        session,
        "2026-10",
        "query",
        {},
      ),
    ).rejects.toMatchObject({ code: "http_error" });
    expect(failing.state.cancelled).toBe(true);
  });

  it("cancels the response body of the private-endpoint revalidation branch", async () => {
    const { state, response } = trackedBody([new Uint8Array(8)]);
    const adapter = createStorefrontRevalidationAdapter({
      allowPrivateEndpoint: true,
      resolveTarget: async () => ({ revalidateUrl: "http://localhost:3030/r", secret: "s" }),
      fetchImpl: async () => new Response(response.body, { status: 200 }),
    });
    expect(await adapter.revalidate(randomUUID(), ["a"])).toBe(1);
    expect(state.cancelled).toBe(true);
  });
});

function recordingHttps(statusCode: number) {
  const requests: {
    hostname?: string | null | undefined;
    pinned?: unknown;
    method?: string | undefined;
  }[] = [];
  // Like a real ClientRequest, a writable stream: the request completes once its body ends.
  const impl = ((opts: RequestOptions, onResponse: (res: IncomingMessage) => void) =>
    new Writable({
      write: (_chunk, _encoding, done) => done(),
      final: (done) => {
        opts.lookup?.(opts.hostname ?? "", { all: true }, (_err, pinned) => {
          requests.push({ hostname: opts.hostname, pinned, method: opts.method });
        });
        const res = Readable.from([]) as unknown as IncomingMessage;
        res.statusCode = statusCode;
        queueMicrotask(() => onResponse(res));
        done();
      },
    }) as unknown as ClientRequest) as typeof nodeHttpsRequest;
  return { requests, impl };
}

describe("Mux direct upload", () => {
  const upload = {
    tenantId: randomUUID(),
    reviewId: randomUUID(),
    mediaId: randomUUID(),
    bytes: new Uint8Array([1, 2, 3]),
    mimeType: "video/mp4",
  };
  const config = { tokenId: randomUUID(), tokenSecret: "fake-mux-token" };

  it.each(["10.0.0.5", "169.254.169.254", "127.0.0.1", "192.168.1.9"])(
    "refuses a signed upload URL that resolves to %s",
    async (ip) => {
      const { requests, impl } = recordingHttps(200);
      const fetchImpl = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          Response.json({ data: { id: "mux-upload", url: "https://uploads.example.com/v?s=1" } }),
        );
      const adapter = createMuxAdapter(
        config,
        fetchImpl,
        createPinnedUploadFetch(async () => [ip], impl),
      );
      await expect(adapter.submitUpload(upload)).rejects.toThrow("video_provider_request_failed");
      expect(requests).toEqual([]);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    },
  );

  it("refuses a mixed public and private DNS answer", async () => {
    const { requests, impl } = recordingHttps(200);
    const put = createPinnedUploadFetch(async () => ["93.184.216.34", "10.0.0.1"], impl);
    await expect(put("https://uploads.example.com/v", { method: "PUT" })).rejects.toThrow();
    expect(requests).toEqual([]);
  });

  it("connects the PUT to the pinned public address", async () => {
    const { requests, impl } = recordingHttps(201);
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({ data: { id: "mux-upload", url: "https://uploads.example.com/v?s=1" } }),
      )
      .mockResolvedValueOnce(
        Response.json({ data: { status: "asset_created", asset_id: "mux-asset" } }),
      );
    const adapter = createMuxAdapter(
      config,
      fetchImpl,
      createPinnedUploadFetch(async () => ["93.184.216.34"], impl),
    );
    expect(await adapter.submitUpload(upload)).toEqual({ externalAssetId: "mux-asset" });
    expect(requests).toEqual([
      {
        hostname: "uploads.example.com",
        pinned: [{ address: "93.184.216.34", family: 4 }],
        method: "PUT",
      },
    ]);
    expect(fetchImpl.mock.calls.map(([url]) => String(url))).not.toContain(
      "https://uploads.example.com/v?s=1",
    );
  });

  it("rejects a provider JSON body over 256 KiB and cancels it", async () => {
    const { state, response } = trackedBody([new Uint8Array(300 * 1024).fill(0x20)]);
    const adapter = createMuxAdapter(config, async () => response);
    await expect(adapter.submitUpload(upload)).rejects.toThrow("video_provider_request_failed");
    expect(state.cancelled).toBe(true);
  });
});
