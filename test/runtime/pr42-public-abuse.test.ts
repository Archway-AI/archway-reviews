import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createReviewsAppHandler, isAdminSurface } from "../../src/api/app.ts";
import { createCheckoutBlocksHandler } from "../../src/api/checkout-blocks.ts";
import { createCollectionHandler } from "../../src/api/collection.ts";
import { createGoogleFeedHandler } from "../../src/api/google-feed.ts";
import { trimTrailingSlashes } from "../../src/domain/base-url.ts";
import { createPublicQaAndAiHandler } from "../../src/api/qa-and-ai.ts";
import {
  createRateLimiter,
  createSlidingWindowCounterLimiter,
  publicEndpointRateGate,
} from "../../src/api/rate-limit.ts";
import { createSyndicationFeedHandler } from "../../src/api/syndication-feed.ts";
import { parseRuntimeConfig, resolveClientIp } from "../../src/runtime/config.ts";
import { composeReviewsApp } from "../../src/runtime/server.ts";
import type { SyndicationFeedService } from "../../src/service/syndication-feed.ts";
import { createWorld } from "../support/world.ts";

const secret = () => randomBytes(32).toString("base64");
const config = parseRuntimeConfig({
  DATABASE_URL: "postgresql://localhost/reviews",
  APP_BASE_URL: "https://reviews.example.org",
  KEYRING_JSON: JSON.stringify({ primary: secret() }),
  KEYRING_PRIMARY_KEY_ID: "primary",
  CHECKOUT_SIGNING_SECRET: secret(),
  SENDER_HMAC_SECRET: secret(),
  ADMIN_HMAC_SECRET: secret(),
});

describe("client address normalisation", () => {
  it("maps IPv4-mapped IPv6 addresses to IPv4", () => {
    expect(resolveClientIp("::ffff:203.0.113.7", null)).toBe("203.0.113.7");
    expect(resolveClientIp("::FFFF:cb00:7107", null)).toBe("203.0.113.7");
    expect(resolveClientIp("0:0:0:0:0:ffff:203.0.113.7", null)).toBe("203.0.113.7");
    expect(resolveClientIp("192.0.2.1", "::ffff:198.51.100.9", 1)).toBe("198.51.100.9");
  });

  it("collapses every address of one /64 to one lowercase prefix", () => {
    const hosts = [
      "2001:db8:abcd:1234::1",
      "2001:DB8:ABCD:1234:0:0:0:2",
      "2001:db8:abcd:1234:ffff:ffff:ffff:ffff",
      "2001:db8:abcd:1234:1:2:3:4%eth0",
    ];
    for (const host of hosts) {
      expect(resolveClientIp(host, null)).toBe("2001:db8:abcd:1234::/64");
    }
    expect(resolveClientIp("2001:db8:abcd:1235::1", null)).toBe("2001:db8:abcd:1235::/64");
  });

  it("expands :: in any position", () => {
    expect(resolveClientIp("2001:db8::1", null)).toBe("2001:db8:0:0::/64");
    expect(resolveClientIp("::2:3:4:5:6:7:8", null)).toBe("0:2:3:4::/64");
    expect(resolveClientIp("1:2:3:4:5:6:7::", null)).toBe("1:2:3:4::/64");
    expect(resolveClientIp("1::8", null)).toBe("1:0:0:0::/64");
    expect(resolveClientIp("::", null)).toBe("0:0:0:0::/64");
    expect(resolveClientIp("fe80::dead:beef", null)).toBe("fe80:0:0:0::/64");
  });

  it("keeps loopback and IPv4 as they are, and applies the /64 to forwarded clients", () => {
    expect(resolveClientIp("::1", null)).toBe("::1");
    expect(resolveClientIp("0:0:0:0:0:0:0:1", null)).toBe("::1");
    expect(resolveClientIp("203.0.113.7", null)).toBe("203.0.113.7");
    expect(resolveClientIp("192.0.2.1", "2001:db8:1:2:3:4:5:6", 1)).toBe("2001:db8:1:2::/64");
    expect(resolveClientIp("::ffff:127.0.0.1", null)).toBe("127.0.0.1");
  });
});

const from = (ip: string) =>
  new Request("https://reviews.example.org/v1/collect/x", {
    headers: { "x-forwarded-for": ip },
  });

function oldestLiveKeyAllowedAfterEviction(refuseExpiring: boolean): boolean {
  let now = 0;
  const limit = createSlidingWindowCounterLimiter(1, () => now, 4);
  expect(limit("expiring").allowed).toBe(true);
  now = 60_000;
  for (const key of ["live-0", "live-1", "live-2"]) expect(limit(key).allowed).toBe(true);
  if (refuseExpiring) expect(limit("expiring").allowed).toBe(false);
  now = 120_000;
  expect(limit("newcomer").allowed).toBe(true);
  return limit("live-0").allowed;
}

describe("in-process rate limiter eviction", () => {
  it("evicts expired buckets first and the least recently seen bucket when all are live", () => {
    let now = 1_000_000;
    const allow = createRateLimiter(1, () => now);
    expect(allow("victim")).toBe(true);
    expect(allow("victim")).toBe(false);
    for (let i = 0; i < 4096; i++) allow(`ip-${i}`);
    expect(allow("victim")).toBe(true);

    now += 61_000;
    for (let i = 0; i < 4096; i++) allow(`late-${i}`);
    expect(allow("late-4095")).toBe(false);
    expect(allow("ip-0")).toBe(true);
  });

  it("drops an expired key ahead of a live one when a refusal came between them", () => {
    let now = 0;
    const allow = createRateLimiter(1, () => now);
    expect(allow("stale")).toBe(true);
    now = 30_000;
    for (let i = 0; i < 4095; i++) expect(allow(`live-${i}`)).toBe(true);
    now = 59_000;
    expect(allow("stale")).toBe(false);
    now = 61_000;
    expect(allow("newcomer")).toBe(true);
    expect(allow("live-0")).toBe(false);
    expect(allow("stale")).toBe(true);
  });

  it("inspects a bounded number of map entries when a full map has gone idle", () => {
    let now = 1_000_000;
    const allow = createRateLimiter(1, () => now);
    for (let i = 0; i < 4096; i++) allow(`idle-${i}`);
    now += 61_000;

    let visited = 0;
    const spies = (["entries", "keys", "values", Symbol.iterator] as const).map((name) => {
      const original = Map.prototype[name as "entries"];
      return vi.spyOn(Map.prototype, name as "entries").mockImplementation(function (
        this: Map<unknown, unknown>,
      ) {
        const iterator = original.call(this);
        const next = iterator.next.bind(iterator);
        iterator.next = () => {
          const step = next();
          if (!step.done) visited++;
          return step;
        };
        return iterator;
      });
    });
    try {
      expect(allow("fresh")).toBe(true);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    expect(visited).toBeGreaterThan(0);
    expect(visited).toBeLessThanOrEqual(8);
  });

  it("inspects a bounded number of map entries when a full public collect gate has gone idle", async () => {
    let now = 1_000_000;
    const gate = publicEndpointRateGate("collect", 1200, undefined, () => now)!;
    for (let i = 0; i < 16_384; i++)
      expect(await gate(from(`10.${i >> 8}.${i & 255}.1`))).toBeNull();
    now += 180_000;
    const fresh = from("192.0.2.1");

    let visited = 0;
    const spies = (["entries", "keys", "values", Symbol.iterator] as const).map((name) => {
      const original = Map.prototype[name as "entries"];
      return vi.spyOn(Map.prototype, name as "entries").mockImplementation(function (
        this: Map<unknown, unknown>,
      ) {
        const iterator = original.call(this);
        const next = iterator.next.bind(iterator);
        iterator.next = () => {
          const step = next();
          if (!step.done) visited++;
          return step;
        };
        return iterator;
      });
    });
    try {
      expect(await gate(fresh)).toBeNull();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    expect(visited).toBeGreaterThan(0);
    expect(visited).toBeLessThanOrEqual(8);
  });

  it("evicts an expired counter key ahead of live ones that a refusal re-touched", () => {
    let now = 0;
    const limit = createSlidingWindowCounterLimiter(1, () => now, 4);
    expect(limit("stale").allowed).toBe(true);
    now = 60_000;
    for (const key of ["live-0", "live-1", "live-2"]) expect(limit(key).allowed).toBe(true);
    now = 61_000;
    expect(limit("live-0").allowed).toBe(false);
    now = 120_000;
    expect(limit("newcomer").allowed).toBe(true);
    for (const key of ["live-0", "live-1", "live-2", "newcomer"]) {
      expect(limit(key).allowed).toBe(false);
    }
  });

  it("keeps the oldest live counter key when a refusal hit an expiring key at the minute boundary", () => {
    expect(oldestLiveKeyAllowedAfterEviction(false)).toBe(false);
    expect(oldestLiveKeyAllowedAfterEviction(true)).toBe(false);
  });

  it.each([
    ["collect", 1200],
    ["unsubscribe", 1200],
    ["feeds", 1200],
    ["auth", 1200],
    ["checkout-render", 12_000],
  ])(
    "keeps the oldest live %s count at its default budget after a refusal on an expiring key",
    async (family, budget) => {
      const admittedAfterEviction = async (refuseExpiring: boolean) => {
        let now = 0;
        const gate = publicEndpointRateGate(family, budget, undefined, () => now)!;
        const admitted = async (ip: string, times: number) => {
          let n = 0;
          for (let i = 0; i < times; i++) if ((await gate(from(ip))) === null) n++;
          return n;
        };
        expect(await admitted("192.0.2.1", budget)).toBe(budget);
        now = 60_000;
        for (let i = 0; i < 16_383; i++) await gate(from(`10.${i >> 8}.${i & 255}.1`));
        if (refuseExpiring) expect(await admitted("192.0.2.1", 1)).toBe(0);
        now = 120_000;
        expect(await admitted("198.51.100.1", 1)).toBe(1);
        return admitted("10.0.0.1", budget);
      };
      expect(await admittedAfterEviction(false)).toBe(budget - 1);
      expect(await admittedAfterEviction(true)).toBe(budget - 1);
    },
  );

  it("does not walk the whole map on every eviction", () => {
    const allow = createRateLimiter(1, () => 5_000_000);
    for (let i = 0; i < 4096; i++) allow(`warm-${i}`);
    const started = performance.now();
    for (let i = 0; i < 60_000; i++) allow(`flood-${i}`);
    expect(performance.now() - started).toBeLessThan(1500);
  });
});

describe("linear trailing slash trimming", () => {
  it("trims only trailing slashes", () => {
    expect(trimTrailingSlashes("/v1/admin/")).toBe("/v1/admin");
    expect(trimTrailingSlashes("/v1//admin///")).toBe("/v1//admin");
    expect(trimTrailingSlashes("///")).toBe("");
    expect(trimTrailingSlashes("/v1/x")).toBe("/v1/x");
  });

  it("classifies a very long slash run in linear time", () => {
    const path = `/v1/admin/${"/".repeat(300_000)}x`;
    const started = performance.now();
    expect(isAdminSurface("GET", path)).toBe(true);
    expect(isAdminSurface("GET", `/v1/public${"/".repeat(300_000)}`)).toBe(false);
    expect(performance.now() - started).toBeLessThan(250);
  });
});

describe("per-IP gates on unauthenticated routes", () => {
  const routes: readonly [string, string][] = [
    ["GET", "/v1/collect/not-a-token"],
    ["POST", "/v1/unsubscribe/not-a-token"],
    ["GET", "/v1/feeds/google/gfeed_abcdefghijklmnopqrstuvwxyz012345"],
    ["POST", "/v1/checkout-blocks/render"],
    ["GET", "/v1/auth/shopify/install?shop=x.myshopify.com"],
  ];

  it("gives each route family its own budget per IP, shared across trailing slashes", async () => {
    const w = await createWorld();
    try {
      const app = createReviewsAppHandler({
        ...composeReviewsApp(w.pool, config, w.clock),
        authenticateAdmin: async () => null,
        publicEndpointRateLimitPerMinute: 1,
        checkoutRenderRateLimitPerMinute: 1,
      });
      const call = (method: string, path: string, ip: string) =>
        app(
          new Request(`https://reviews.example.org${path}`, {
            method,
            headers: { "x-forwarded-for": ip },
          }),
        );
      for (const [method, path] of routes) {
        expect((await call(method, path, "203.0.113.1")).status).not.toBe(429);
      }
      const sameFamily = await call(
        "GET",
        "/v1/feeds/meta_commerce/sfeed_abcdefghijklmnopqrstuvwxyz012345",
        "203.0.113.1",
      );
      expect(sameFamily.status).toBe(429);
      for (const [method, path] of routes) {
        const limited = await call(method, `${path.split("?")[0]}///`, "203.0.113.1");
        expect(limited.status).toBe(429);
        expect(limited.headers.get("retry-after")).toMatch(/^\d+$/);
      }
      expect((await call("GET", "/v1/collect/not-a-token", "203.0.113.2")).status).not.toBe(429);
      expect((await call("GET", "/healthz", "203.0.113.1")).status).toBe(200);
    } finally {
      await w.close();
    }
  });

  it("is off at 0 and on by default with room for normal traffic", async () => {
    const w = await createWorld();
    try {
      const deps = composeReviewsApp(w.pool, config, w.clock);
      expect(config.publicEndpointRateLimitPerMinute).toBe(1200);
      expect(config.publicWriteIpRateLimitPerMinute).toBe(30);
      expect(config.checkoutRenderRateLimitPerMinute).toBe(12_000);
      expect(
        parseRuntimeConfig({
          DATABASE_URL: "postgresql://localhost/reviews",
          APP_BASE_URL: "https://reviews.example.org",
          KEYRING_JSON: JSON.stringify({ primary: secret() }),
          KEYRING_PRIMARY_KEY_ID: "primary",
          CHECKOUT_SIGNING_SECRET: secret(),
          SENDER_HMAC_SECRET: secret(),
          PUBLIC_ENDPOINT_RATE_LIMIT_PER_MINUTE: "0",
          PUBLIC_WRITE_IP_RATE_LIMIT_PER_MINUTE: "0",
        }),
      ).toMatchObject({ publicEndpointRateLimitPerMinute: 0, publicWriteIpRateLimitPerMinute: 0 });
      expect(deps.publicEndpointRateLimitPerMinute).toBe(1200);
      const app = createReviewsAppHandler({
        ...deps,
        authenticateAdmin: async () => null,
        publicEndpointRateLimitPerMinute: 0,
      });
      for (let i = 0; i < 25; i++) {
        const response = await app(new Request("https://reviews.example.org/v1/collect/x"));
        expect(response.status).not.toBe(429);
      }
    } finally {
      await w.close();
    }
  });
});

const KEY = "pk_abcdefghij0123456789";

function postJson(url: string, ip: string, body = "{}"): Request {
  return new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": ip },
    body,
  });
}

function reviewSetup(options: {
  tenants?: Record<string, string>;
  perShop?: number;
  perIp?: number;
}) {
  const submitOnsite = vi.fn(async () => ({ reviewId: "r1" }));
  const resolveActiveTenant = vi.fn(async (key: string) => {
    const id = options.tenants?.[key];
    return id ? { id } : undefined;
  });
  const handler = createCollectionHandler({
    collection: { submitOnsite } as never,
    requests: {} as never,
    resolveActiveTenant,
    publicRateLimitPerMinute: options.perShop ?? 100,
    publicIpRateLimitPerMinute: options.perIp ?? 100,
  });
  return { handler, submitOnsite, resolveActiveTenant };
}
describe("on-site review post ordering", () => {
  const review = { productId: "p1", rating: 5, body: "Great" };

  it("counts the IP before reading the key, the lookup or the body", async () => {
    const { handler, resolveActiveTenant } = reviewSetup({ perIp: 2 });
    let pulled = 0;
    const streamed = (ip: string) =>
      new Request(`https://reviews.example.org/v1/${KEY}/reviews`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": ip },
        body: new ReadableStream({
          pull(controller) {
            pulled++;
            controller.close();
          },
        }),
        duplex: "half",
      } as RequestInit);
    for (const [key, status] of [
      ["pk_x", 404],
      ["pk_%00aaaaaaaa", 400],
    ] as const) {
      const response = await handler(
        postJson(`https://reviews.example.org/v1/${key}/reviews`, "203.0.113.5"),
      );
      expect(response.status).toBe(status);
    }
    const request = streamed("203.0.113.5");
    await Promise.resolve();
    const pulledBefore = pulled;
    const limited = await handler(request);
    expect(limited.status).toBe(429);
    expect(request.bodyUsed).toBe(false);
    expect(pulled).toBe(pulledBefore);
    expect(resolveActiveTenant).not.toHaveBeenCalled();
    expect((await handler(streamed("203.0.113.6"))).status).not.toBe(429);
  });

  it("rejects malformed keys before any lookup", async () => {
    const { handler, resolveActiveTenant } = reviewSetup({ tenants: { [KEY]: "t1" } });
    for (const key of ["pk_short", "sk_abcdefghij0123", `pk_${"a".repeat(65)}`]) {
      const response = await handler(
        postJson(`https://reviews.example.org/v1/${key}/reviews`, "203.0.113.5", "{}"),
      );
      expect(response.status).toBe(404);
    }
    const nul = await handler(
      postJson("https://reviews.example.org/v1/pk_abcdefgh%00/reviews", "203.0.113.5", "{}"),
    );
    expect(nul.status).toBe(400);
    expect(resolveActiveTenant).not.toHaveBeenCalled();
  });

  it("answers an unknown key 404 without spending a shop budget, and budgets shops separately", async () => {
    const other = "pk_zyxwvutsrq9876543210";
    const { handler, submitOnsite, resolveActiveTenant } = reviewSetup({
      tenants: { [KEY]: "tenant-a", [other]: "tenant-b" },
      perShop: 1,
    });
    const send = (key: string) =>
      handler(
        postJson(
          `https://reviews.example.org/v1/${key}/reviews`,
          "203.0.113.9",
          JSON.stringify(review),
        ),
      );
    expect((await send("pk_unknownunknown00")).status).toBe(404);
    expect((await send("pk_unknownunknown00")).status).toBe(404);
    expect(submitOnsite).not.toHaveBeenCalled();
    expect((await send(KEY)).status).toBe(201);
    expect((await send(other)).status).toBe(201);
    expect((await send(KEY)).status).toBe(429);
    expect(resolveActiveTenant).toHaveBeenCalledTimes(5);
  });
});

function questionSetup(perIp: number) {
  const query = vi.fn(async (_sql: string, params?: readonly unknown[]) => ({
    rows:
      params?.[0] === KEY
        ? [{ id: "tenant-a", host: "shopify", shopKey: "s", publicKey: KEY }]
        : [],
  }));
  const submitQuestion = vi.fn(async () => ({ id: "q1" }));
  const handler = createPublicQaAndAiHandler({
    pool: { query } as never,
    qaAndAi: { submitQuestion } as never,
    publicRateLimitPerMinute: 100,
    publicIpRateLimitPerMinute: perIp,
  });
  return { handler, query, submitQuestion };
}
const questionUrl = (key: string) =>
  `https://reviews.example.org/v1/public/${key}/products/p1/questions`;

describe("public question post ordering", () => {
  it("counts the IP first and validates the key before the tenant lookup", async () => {
    const { handler, query } = questionSetup(2);
    for (const key of ["pk_short", `pk_${"a".repeat(65)}`]) {
      expect((await handler(postJson(questionUrl(key), "203.0.113.5", "{}"))).status).toBe(404);
    }
    expect(query).not.toHaveBeenCalled();
    const limited = await handler(
      postJson(questionUrl("pk_whatever0123456789"), "203.0.113.5", "not json"),
    );
    expect(limited.status).toBe(429);
    expect(query).not.toHaveBeenCalled();
  });

  it("resolves the active tenant before reading the body and still accepts real keys", async () => {
    const { handler, query, submitQuestion } = questionSetup(10);
    expect(
      (await handler(postJson(questionUrl("pk_unknownunknown00"), "203.0.113.5", "not json")))
        .status,
    ).toBe(404);
    expect(query).toHaveBeenCalledTimes(1);
    const created = await handler(
      postJson(questionUrl(KEY), "203.0.113.5", JSON.stringify({ body: "Does it fit?" })),
    );
    expect(created.status).toBe(201);
    expect(submitQuestion).toHaveBeenCalledWith(
      "tenant-a",
      expect.objectContaining({ productId: "p1" }),
    );
  });
});

describe("feed token syntax", () => {
  const gToken = `gfeed_${randomBytes(24).toString("base64url")}`;
  const sToken = `sfeed_${randomBytes(24).toString("base64url")}`;

  it("never asks the database about a malformed google feed token", async () => {
    const generateFeedForToken = vi.fn(async () => "<feed/>");
    const handler = createGoogleFeedHandler({ feed: { generateFeedForToken } as never });
    const get = (token: string) =>
      handler(new Request(`https://x.example/v1/feeds/google/${token}`));
    for (const bad of [
      "x",
      "gfeed_short",
      `gfeed_${"a".repeat(33)}`,
      `tfeed_${"a".repeat(32)}`,
      `gfeed_${"a".repeat(31)}!`,
      `gfeed_${"a".repeat(31)}%00`,
    ]) {
      expect((await get(bad)).status).toBe(404);
    }
    expect(generateFeedForToken).not.toHaveBeenCalled();
    expect((await get(gToken)).status).toBe(200);
    expect(generateFeedForToken).toHaveBeenCalledWith(gToken);
    expect((await get(sToken)).status).toBe(200);
    expect(generateFeedForToken).toHaveBeenCalledWith(sToken);
  });

  it("never asks the database about a malformed syndication feed token", async () => {
    const generateFeedForToken = vi.fn(async () => ({
      body: "{}",
      contentType: "application/json",
    }));
    const handler = createSyndicationFeedHandler({
      syndicationFeed: { generateFeedForToken } as unknown as SyndicationFeedService,
      authenticate: async () => null,
    });
    const get = (token: string) =>
      handler(new Request(`https://x.example/v1/feeds/meta_commerce/${token}`));
    for (const bad of [
      "sfeed_unknown",
      `sfeed_${"a".repeat(33)}`,
      `gfeed_${"a".repeat(32)}`,
      "a".repeat(38),
    ]) {
      expect((await get(bad)).status).toBe(404);
    }
    expect(generateFeedForToken).not.toHaveBeenCalled();
    expect((await get(sToken)).status).toBe(200);
    expect(generateFeedForToken).toHaveBeenCalledWith(sToken, "meta_commerce");
  });
});

describe("checkout blocks header checks run before the tenant lookup", () => {
  const nowMs = Date.UTC(2026, 11, 20);
  const nowSec = Math.floor(nowMs / 1000);
  const sig = `v1=${"ab".repeat(32)}`;
  function setup() {
    const resolveTenant = vi.fn(async () => null);
    const handler = createCheckoutBlocksHandler({
      cro: {} as never,
      resolveTenant,
      clock: { now: () => new Date(nowMs) },
    });
    const call = (headers: Record<string, string>) =>
      handler(
        new Request("https://reviews.example.org/v1/checkout-blocks/render", {
          method: "POST",
          headers,
          body: "{}",
        }),
      );
    return { resolveTenant, call };
  }

  it("rejects bad timestamps and signatures without a database read", async () => {
    const { resolveTenant, call } = setup();
    const cases: [Record<string, string>, string][] = [
      [{ "x-archway-signature": sig }, "invalid_timestamp"],
      [{ "x-archway-timestamp": "abc", "x-archway-signature": sig }, "invalid_timestamp"],
      [
        { "x-archway-timestamp": String(nowSec - 10_000), "x-archway-signature": sig },
        "timestamp_out_of_window",
      ],
      [{ "x-archway-timestamp": String(nowSec) }, "invalid_signature"],
      [
        { "x-archway-timestamp": String(nowSec), "x-archway-signature": "v1=zz" },
        "invalid_signature",
      ],
      [
        { "x-archway-timestamp": String(nowSec), "x-archway-signature": "ab".repeat(32) },
        "invalid_signature",
      ],
      [
        { "x-archway-timestamp": String(nowSec), "x-archway-signature": `v1=${"ab".repeat(33)}` },
        "invalid_signature",
      ],
    ];
    for (const [headers, error] of cases) {
      const response = await call(headers);
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error });
    }
    expect(resolveTenant).not.toHaveBeenCalled();
  });

  it("looks the tenant up once the headers are well formed", async () => {
    const { resolveTenant, call } = setup();
    const response = await call({
      "x-archway-timestamp": String(nowSec),
      "x-archway-signature": sig,
    });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "unauthorized" });
    expect(resolveTenant).toHaveBeenCalledTimes(1);
  });
});
