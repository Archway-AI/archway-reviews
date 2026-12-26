import { randomSecret } from "@archwayai/host-kit/testing";
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { ArchwayCanonicalEvent } from "../../src/domain/attribution.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import type { PinnedHttpsRequest } from "../../src/service/pinned-https.ts";
import { createPixelForwarder } from "../../src/service/pixel-forwarder.ts";

const INGEST_URL = "https://pixel.example.com/v1/ingest";
const PUBLIC_IP = "93.184.216.34";
const TENANT = "0f8fad5b-d9cb-469f-a165-70867728950e";

function event(n: number): ArchwayCanonicalEvent {
  return {
    protocol_version: "archway.event.v1",
    event_id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    tenant_id: TENANT,
    type: "track",
    event_name: "review_widget_viewed",
    occurred_at: "2026-12-01T00:00:00.000Z",
    source: "server",
    identity: { instance_id: null, session_id: "a".repeat(64), user_id: null },
    properties: { product_id: "1" },
  };
}

function recordingTransport(status = 202) {
  const requests: PinnedHttpsRequest[] = [];
  return {
    requests,
    transport: async (request: PinnedHttpsRequest) => {
      requests.push(request);
      return { status };
    },
  };
}

describe("pixel forwarder", () => {
  it("posts queued events to the pinned public address, off the caller's path", async () => {
    const { requests, transport } = recordingTransport();
    const forwarder = createPixelForwarder({
      url: INGEST_URL,
      shadowMode: false,
      transport,
      resolveHostIps: async () => [PUBLIC_IP],
    });
    forwarder.forward(event(1));
    forwarder.forward(event(2));
    expect(requests).toHaveLength(0);
    await forwarder.drain();
    expect(requests).toHaveLength(1);
    const [request] = requests;
    expect(request?.url.href).toBe(INGEST_URL);
    expect(request?.pinnedIp).toBe(PUBLIC_IP);
    expect(request?.headers["content-type"]).toBe("application/json");
    expect(JSON.parse(request?.body ?? "")).toEqual({ events: [event(1), event(2)] });
    expect(forwarder.stats()).toEqual({ sent: 2, dropped: 0, failed: 0 });
  });

  it("sends nothing in shadow mode and logs no identifiers", async () => {
    const { requests, transport } = recordingTransport();
    const lines: string[] = [];
    const forwarder = createPixelForwarder({
      url: INGEST_URL,
      shadowMode: true,
      transport,
      resolveHostIps: async () => [PUBLIC_IP],
      log: (line) => lines.push(line),
    });
    forwarder.forward(event(1));
    await forwarder.drain();
    expect(requests).toEqual([]);
    expect(forwarder.stats()).toEqual({ sent: 0, dropped: 1, failed: 0 });
    expect(lines).toHaveLength(1);
    expect(lines.join("\n")).not.toContain(TENANT);
    expect(lines.join("\n")).not.toContain("a".repeat(64));
  });

  it("logs shadow drops once, then once per 1000, with the count", async () => {
    const { requests, transport } = recordingTransport();
    const lines: string[] = [];
    const forwarder = createPixelForwarder({
      url: INGEST_URL,
      shadowMode: true,
      transport,
      resolveHostIps: async () => [PUBLIC_IP],
      log: (line) => lines.push(line),
    });
    for (let n = 0; n < 2500; n++) forwarder.forward(event(n));
    await forwarder.drain();
    expect(requests).toEqual([]);
    expect(forwarder.stats()).toEqual({ sent: 0, dropped: 2500, failed: 0 });
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain(" 1 events");
    expect(lines[1]).toContain(" 1001 events");
    expect(lines[2]).toContain(" 2001 events");
    expect(lines.join("\n")).not.toContain(TENANT);
  });

  it("refuses an ingest host that resolves to a private or loopback address", async () => {
    for (const ips of [["10.0.0.5"], ["127.0.0.1"], [PUBLIC_IP, "192.168.1.1"], []]) {
      const { requests, transport } = recordingTransport();
      const forwarder = createPixelForwarder({
        url: INGEST_URL,
        shadowMode: false,
        transport,
        resolveHostIps: async () => ips,
      });
      forwarder.forward(event(1));
      await forwarder.drain();
      expect(requests).toEqual([]);
      expect(forwarder.stats()).toEqual({ sent: 0, dropped: 0, failed: 1 });
    }
  });

  it("drops events past the queue bound while requests are in flight", async () => {
    const releases: (() => void)[] = [];
    const forwarder = createPixelForwarder({
      url: INGEST_URL,
      shadowMode: false,
      maxQueue: 3,
      concurrency: 1,
      resolveHostIps: async () => [PUBLIC_IP],
      transport: () =>
        new Promise((resolve) => {
          releases.push(() => resolve({ status: 200 }));
        }),
    });
    for (let n = 0; n < 10; n++) forwarder.forward(event(n));
    expect(forwarder.stats()).toEqual({ sent: 0, dropped: 7, failed: 0 });
    while (releases.length === 0) await new Promise((resolve) => setImmediate(resolve));
    for (const release of releases.splice(0)) release();
    await forwarder.drain();
    expect(forwarder.stats()).toEqual({ sent: 3, dropped: 7, failed: 0 });
  });

  it("never throws, and counts DNS errors, transport errors and non-2xx answers as failed", async () => {
    const failures = [
      { resolveHostIps: () => Promise.reject(new Error("ENOTFOUND")) },
      {
        transport: () => {
          throw new Error("socket");
        },
      },
      { transport: () => Promise.reject(new Error("timeout")) },
      { transport: async () => ({ status: 500 }) },
    ];
    for (const failure of failures) {
      const forwarder = createPixelForwarder({
        url: INGEST_URL,
        shadowMode: false,
        resolveHostIps: async () => [PUBLIC_IP],
        transport: async () => ({ status: 200 }),
        ...failure,
      });
      expect(() => forwarder.forward(event(1))).not.toThrow();
      await forwarder.drain();
      expect(forwarder.stats()).toEqual({ sent: 0, dropped: 0, failed: 1 });
    }
    const shadow = createPixelForwarder({ url: INGEST_URL, shadowMode: true });
    expect(() => shadow.forward(null as never)).not.toThrow();
  });

  it("refuses an ingest URL that is not HTTPS", () => {
    expect(() =>
      createPixelForwarder({ url: "http://pixel.example.com/v1/ingest", shadowMode: false }),
    ).toThrow();
  });
});

describe("ARCHWAY_PIXEL_INGEST_URL", () => {
  const env = {
    DATABASE_URL: "postgresql://localhost/reviews",
    APP_BASE_URL: "https://reviews.example.org",
    KEYRING_JSON: JSON.stringify({ primary: randomBytes(32).toString("base64") }),
    KEYRING_PRIMARY_KEY_ID: "primary",
    CHECKOUT_SIGNING_SECRET: randomSecret(),
    SENDER_HMAC_SECRET: randomSecret(),
  };

  it("is absent when unset and keeps its path when set", () => {
    expect(parseRuntimeConfig(env)).not.toHaveProperty("pixelIngestUrl");
    expect(
      parseRuntimeConfig({ ...env, ARCHWAY_PIXEL_INGEST_URL: INGEST_URL }).pixelIngestUrl,
    ).toBe(INGEST_URL);
  });

  it("refuses plain HTTP and a query string", () => {
    for (const value of [
      "http://pixel.example.com/v1/ingest",
      `${INGEST_URL}?token=x`,
      "not a url",
    ]) {
      expect(() => parseRuntimeConfig({ ...env, ARCHWAY_PIXEL_INGEST_URL: value })).toThrow(
        /ARCHWAY_PIXEL_INGEST_URL/,
      );
    }
  });
});
