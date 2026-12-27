import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_CONFIG_RESPONSE_BYTES } from "../../../src/domain/json-structure.ts";
import { MAX_VIDEO_BYTES } from "../../../src/domain/media-upload.ts";
import { createKlaviyoEventMailProvider } from "../../../src/service/mail-providers.ts";
import {
  buildStudioSession,
  createReviewsStudioHandler,
  MAX_CONFIG_RESPONSE_BYTES as SERVER_CONFIG_RESPONSE_BYTES,
  MAX_MEDIA_PREVIEW_BYTES,
} from "../src/studio/server.ts";

const HOST = "YWRtaW4uc2hvcGlmeS5jb20vc3RvcmUvZmllbGR3b3Jr";
const MEDIA = "/api/v1/admin/moderation/items/r1/media/m1";
const liveEnv = { REVIEWS_API_URL: "https://api.example.test", REVIEWS_API_TOKEN: "srv-secret" };

function call(
  fetchImpl: typeof fetch,
  path: string,
  init: RequestInit = {},
  env: Record<string, string | undefined> = liveEnv,
) {
  const h = createReviewsStudioHandler({ env, fetchImpl, clientDir: "/nonexistent" });
  return h(new Request(`https://studio.example.test${path}`, init));
}

describe("BFF proxy credentials", () => {
  it("never injects REVIEWS_API_TOKEN when the caller sends no bearer", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ items: [] }));
    await call(fetchImpl, "/api/v1/admin/reviews");
    expect(new Headers(fetchImpl.mock.calls[0]?.[1]?.headers).get("authorization")).toBeNull();
    await call(fetchImpl, "/api/v1/admin/reviews", { headers: { authorization: "Bearer mine" } });
    expect(new Headers(fetchImpl.mock.calls[1]?.[1]?.headers).get("authorization")).toBe(
      "Bearer mine",
    );
  });
});

const png = (bytes: number) =>
  new Response(new Uint8Array(bytes), { headers: { "content-type": "image/png" } });

describe("moderation media preview", () => {
  it("mirrors the domain video limit", () => {
    expect(MAX_MEDIA_PREVIEW_BYTES).toBe(MAX_VIDEO_BYTES);
  });

  it("passes a 3 MiB image with safe headers", async () => {
    const res = await call(
      vi.fn<typeof fetch>(async () => png(3 * 1024 * 1024)),
      MEDIA,
    );
    expect(res.status).toBe(200);
    expect((await res.arrayBuffer()).byteLength).toBe(3 * 1024 * 1024);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("content-disposition")).toBe("inline");
    expect(res.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
  });

  it("falls back to octet-stream for unsafe content types", async () => {
    const res = await call(
      vi.fn<typeof fetch>(
        async () => new Response("<script>", { headers: { "content-type": "text/html" } }),
      ),
      MEDIA,
    );
    expect(res.headers.get("content-type")).toBe("application/octet-stream");
  });

  it("keeps the 2 MiB cap for other endpoints", async () => {
    const res = await call(
      vi.fn<typeof fetch>(async () => png(3 * 1024 * 1024)),
      "/api/v1/admin/reviews",
    );
    expect(res.status).toBe(502);
  });

  it("R16 P2-08 allows complete config apply receipts up to MAX_CONFIG_RESPONSE_BYTES and caps larger bodies", async () => {
    expect(SERVER_CONFIG_RESPONSE_BYTES).toBe(MAX_CONFIG_RESPONSE_BYTES);
    const receiptBody = JSON.stringify({
      ok: true,
      pad: "x".repeat(2_600_000),
    });
    const okRes = await call(
      vi.fn<typeof fetch>(
        async () => new Response(receiptBody, { headers: { "content-type": "application/json" } }),
      ),
      "/api/v1/config/apply",
      {
        method: "POST",
        headers: {
          authorization: "Bearer lead-token",
          "content-type": "application/json",
        },
        body: "{}",
      },
    );
    expect(okRes.status).toBe(200);
    expect((await okRes.arrayBuffer()).byteLength).toBe(Buffer.byteLength(receiptBody));

    const tooLarge = await call(
      vi.fn<typeof fetch>(
        async () =>
          new Response(new Uint8Array(MAX_CONFIG_RESPONSE_BYTES + 1), {
            headers: { "content-type": "application/json" },
          }),
      ),
      "/api/v1/config/apply",
      {
        method: "POST",
        headers: {
          authorization: "Bearer lead-token",
          "content-type": "application/json",
        },
        body: "{}",
      },
    );
    expect(tooLarge.status).toBe(502);
  });
});

const frameUrl = (shop: string) => new URL(`https://s.test/?shop=${shop}&host=${HOST}`);

describe("Shopify frame store resolution", () => {
  const stores = JSON.stringify([
    { name: "Store A", domain: "a.myshopify.com", timezone: "America/Chicago" },
    { name: "Store B", domain: "b.myshopify.com", timezone: "UTC" },
  ]);

  it("matches the configured store by frame shop", () => {
    const s = buildStudioSession(frameUrl("b.myshopify.com"), {
      SHOPIFY_API_KEY: "k",
      REVIEWS_STORES_JSON: stores,
      REVIEWS_API_URL: "https://api.example.test",
    });
    expect(s.storeName).toBe("Store B");
    expect(s.stores).toHaveLength(1);
  });

  it("never borrows another store's name for an unconfigured shop", () => {
    const s = buildStudioSession(frameUrl("c.myshopify.com"), {
      SHOPIFY_API_KEY: "k",
      REVIEWS_STORES_JSON: stores,
      REVIEWS_API_URL: "https://api.example.test",
    });
    expect(s.storeName).toBe("c.myshopify.com");
    expect(s.storeDomain).toBe("c.myshopify.com");
    expect(s.stores.map((x) => x.name)).toEqual(["c.myshopify.com"]);
  });
});

describe("how long the Studio waits for an answer", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  /** An API that answers after `ms`, unless the Studio gives up first. */
  const answersAfter = (ms: number) =>
    vi.fn<typeof fetch>(
      (_url, init) =>
        new Promise((resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
          setTimeout(() => resolve(Response.json({ ok: true }, { status: 201 })), ms);
        }),
    );

  async function statusOf(path: string, method: string, ms: number) {
    const response = call(answersAfter(ms), `/api/v1/admin/${path}`, {
      method,
      headers: { authorization: "Bearer mine" },
      ...(method === "GET" ? {} : { body: "{}" }),
    });
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    return (await response).status;
  }

  /** The slowest mail service there is: Klaviyo, when no try is ever answered. */
  async function slowestMail() {
    const klaviyo = createKlaviyoEventMailProvider({
      apiKey: "key",
      resolveHostIps: async () => ["93.184.216.34"],
      transport: ({ timeoutMs }) =>
        new Promise((_resolve, reject) => setTimeout(() => reject(new Error("lost")), timeoutMs)),
    });
    const started = Date.now();
    const took = klaviyo
      .sendRaw({
        workspaceId: "w",
        tenantKey: "t",
        idempotencyKey: "k",
        fromName: "Store",
        fromEmail: "store@example.com",
        toEmail: "sam@example.com",
        subject: "A reply",
        html: "",
        text: "",
        headers: { "x-archway-event": "reply_posted" },
      })
      .then(
        () => 0,
        () => Date.now() - started,
      );
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    return took;
  }

  it("outlasts the slowest mail service for a reply, and keeps 15 seconds elsewhere", async () => {
    vi.useFakeTimers();
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException("timed out", "TimeoutError")), ms);
      return controller.signal;
    });
    const mail = await slowestMail();
    expect(mail).toBeGreaterThan(45_000);

    const databaseTime = 30_000;
    expect(await statusOf("reviews/r1/replies", "POST", mail + databaseTime)).toBe(201);
    expect(await statusOf("reviews/r1/replies", "POST", 5 * 60_000)).toBe(502);
    expect(await statusOf("reviews/r1/replies", "GET", 16_000)).toBe(502);
    expect(await statusOf("reviews/r1/affiliation", "POST", 16_000)).toBe(502);
    expect(await statusOf("reviews/r1/affiliation", "POST", 14_000)).toBe(201);
  });
});
