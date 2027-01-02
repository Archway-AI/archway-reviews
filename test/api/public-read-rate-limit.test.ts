import { randomSecret } from "@archwayai/host-kit/testing";
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createReviewsAppHandler } from "../../src/api/app.ts";
import { createPublicReadHandler } from "../../src/api/public-read.ts";
import {
  clientIpFromRequest,
  createSlidingWindowCounterLimiter,
  createWindowLimiter,
  publicReadRateGate,
  rateLimitedResponse,
  rateLimiterFor,
  type RateWindow,
  type SharedRateLimit,
} from "../../src/api/rate-limit.ts";
import { signAdminS2SRequest } from "../../src/domain/s2s-auth.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp } from "../../src/runtime/server.ts";
import { createWorld, lead, MINUTE, reviewInput, type World } from "../support/world.ts";

const APP = "https://reviews.example.org";
const adminSecret = randomSecret();
const env = {
  DATABASE_URL: "postgresql://localhost/reviews",
  APP_BASE_URL: APP,
  KEYRING_JSON: JSON.stringify({ primary: randomBytes(32).toString("base64") }),
  KEYRING_PRIMARY_KEY_ID: "primary",
  CHECKOUT_SIGNING_SECRET: randomSecret(),
  SENDER_HMAC_SECRET: randomSecret(),
  BILLING_MODE: "shopify",
  ADMIN_HMAC_SECRET: adminSecret,
};

function manualClock(start = 10 * MINUTE) {
  let time = start;
  return {
    now: () => time,
    advance(ms: number) {
      time += ms;
    },
  };
}

function allowedOf(limit: (key: string) => { allowed: boolean }, key: string, attempts: number) {
  let allowed = 0;
  for (let n = 0; n < attempts; n++) if (limit(key).allowed) allowed += 1;
  return allowed;
}

const ipFrom = (headers: Record<string, string>) =>
  clientIpFromRequest(new Request(APP, { headers }));

const readRequest = (ip: string, path: string) =>
  new Request(APP + path, { headers: { "x-forwarded-for": ip } });

const postQuestion = (
  handler: (request: Request) => Promise<Response>,
  publicKey: string,
  ip: string,
  n: number,
) =>
  handler(
    new Request(`${APP}/v1/public/${publicKey}/products/prod-1/questions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": ip },
      body: JSON.stringify({ body: `Does lid number ${n} fit a travel cup holder?` }),
    }),
  );

describe("sliding-window counter limiter", () => {
  it("allows exactly the limit inside one window and tells a refused caller when to retry", () => {
    const clock = manualClock();
    const limit = createSlidingWindowCounterLimiter(5, clock.now);
    for (let n = 0; n < 5; n++) expect(limit("a")).toEqual({ allowed: true, retryAfterSec: 0 });
    expect(limit("a")).toEqual({ allowed: false, retryAfterSec: 61 });
    clock.advance(45_500);
    expect(limit("a")).toEqual({ allowed: false, retryAfterSec: 15 });
    expect(limit("b")).toEqual({ allowed: true, retryAfterSec: 0 });
    clock.advance(14_499);
    expect(limit("a")).toEqual({ allowed: false, retryAfterSec: 1 });
  });

  it("smooths across the window boundary, so a burst cannot repeat at the start of the next minute", () => {
    const clock = manualClock();
    const limit = createSlidingWindowCounterLimiter(100, clock.now);
    clock.advance(59_000);
    expect(allowedOf(limit, "a", 150)).toBe(100);
    clock.advance(1_000);
    expect(allowedOf(limit, "a", 150)).toBe(0);
    clock.advance(6_000);
    expect(allowedOf(limit, "a", 150)).toBe(10);
    clock.advance(54_000 - 1);
    const burst = allowedOf(limit, "a", 150);
    expect(burst).toBeGreaterThan(80);
    expect(burst).toBeLessThanOrEqual(90);
    clock.advance(2 * MINUTE);
    expect(allowedOf(limit, "a", 150)).toBe(100);
  });

  it("holds a steady flood to the limit in every true 60 second span", () => {
    const clock = manualClock();
    const limit = createSlidingWindowCounterLimiter(60, clock.now);
    const stamps: number[] = [];
    for (let step = 0; step < 6000; step++) {
      if (limit("a").allowed) stamps.push(clock.now());
      clock.advance(37);
    }
    let worst = 0;
    for (let i = 0, start = 0; i < stamps.length; i++) {
      while ((stamps[i] ?? 0) - (stamps[start] ?? 0) >= MINUTE) start += 1;
      worst = Math.max(worst, i - start + 1);
    }
    expect(stamps.length).toBeGreaterThan(200);
    expect(worst).toBeLessThanOrEqual(61);
  });

  it("always answers a refusal with a whole number of seconds from 1 to 61", () => {
    for (const limitPerMinute of [1, 2, 7, 600]) {
      const clock = manualClock(7 * MINUTE);
      const limit = createSlidingWindowCounterLimiter(limitPerMinute, clock.now);
      let refused = 0;
      for (let step = 0; step < 20_000; step++) {
        const result = limit("a");
        if (!result.allowed) {
          refused += 1;
          expect(Number.isInteger(result.retryAfterSec)).toBe(true);
          expect(result.retryAfterSec).toBeGreaterThanOrEqual(1);
          expect(result.retryAfterSec).toBeLessThanOrEqual(61);
        }
        clock.advance(step % 7 === 0 ? 97 : 3);
      }
      expect(refused).toBeGreaterThan(0);
    }
  });

  it("lets a caller that waits out retryAfterSec back in, at every offset in the minute", () => {
    for (const limitPerMinute of [1, 3, 7, 600]) {
      for (const offset of [0, 1, 500, 999, 1000, 30_000, 50_000, 59_000, 59_001, 59_999]) {
        const clock = manualClock(10 * MINUTE + offset);
        const limit = createSlidingWindowCounterLimiter(limitPerMinute, clock.now);
        for (let round = 0; round < 6; round++) {
          let refused = limit("a");
          while (refused.allowed) refused = limit("a");
          clock.advance(refused.retryAfterSec * 1000);
          expect(limit("a").allowed).toBe(true);
        }
      }
    }
  });

  it.each([
    { offset: 0, retryAfterSec: 61 },
    { offset: 1, retryAfterSec: 60 },
    { offset: 50_000, retryAfterSec: 11 },
  ])(
    "names $retryAfterSec seconds for a full minute at offset $offset, and no sooner whole second fits",
    ({ offset, retryAfterSec }) => {
      const early = manualClock(10 * MINUTE + offset);
      const refusing = createSlidingWindowCounterLimiter(3, early.now);
      expect(allowedOf(refusing, "a", 3)).toBe(3);
      expect(refusing("a")).toEqual({ allowed: false, retryAfterSec });
      early.advance((retryAfterSec - 1) * 1000);
      expect(refusing("a").allowed).toBe(false);

      const clock = manualClock(10 * MINUTE + offset);
      const limit = createSlidingWindowCounterLimiter(3, clock.now);
      expect(allowedOf(limit, "a", 4)).toBe(3);
      clock.advance(retryAfterSec * 1000);
      expect(limit("a")).toEqual({ allowed: true, retryAfterSec: 0 });
    },
  );

  it("keeps a refusal when the clock steps back across a minute boundary", () => {
    const clock = manualClock(10 * MINUTE);
    const limit = createSlidingWindowCounterLimiter(3, clock.now);
    expect(allowedOf(limit, "a", 4)).toBe(3);
    clock.advance(-1);
    expect(limit("a")).toEqual({ allowed: false, retryAfterSec: 61 });
    expect(limit("b")).toEqual({ allowed: true, retryAfterSec: 0 });
    clock.advance(1 + 61_000);
    expect(limit("a").allowed).toBe(true);
  });

  it("bounds the keys it holds, drops stale keys first and then the least recently seen", () => {
    const clock = manualClock();
    const limit = createSlidingWindowCounterLimiter(1, clock.now, 3);
    for (const key of ["a", "b", "c"]) expect(limit(key).allowed).toBe(true);
    for (const key of ["a", "b", "c"]) expect(limit(key).allowed).toBe(false);
    expect(limit("d").allowed).toBe(true);
    expect(limit("b").allowed).toBe(false);
    expect(limit("c").allowed).toBe(false);
    expect(limit("a").allowed).toBe(true);

    clock.advance(2 * MINUTE);
    expect(limit("z").allowed).toBe(true);
    for (const key of ["b", "c", "a"]) expect(limit(key).allowed).toBe(true);
    expect(limit("z").allowed).toBe(true);
  });

  it("keeps a key that is hit during a spray, allowed or refused, while the cold keys go", () => {
    const clock = manualClock();
    const limit = createSlidingWindowCounterLimiter(2, clock.now, 8);
    expect(limit("hot").allowed).toBe(true);
    for (let n = 0; n < 1000; n++) {
      expect(limit(`cold-${n}`).allowed).toBe(true);
      expect(limit(`cold-${n}`).allowed).toBe(true);
      expect(limit(`cold-${n}`).allowed).toBe(false);
      if (n === 3) expect(limit("hot").allowed).toBe(true);
      if (n > 3 && n % 5 === 0) expect(limit("hot").allowed).toBe(false);
    }
    expect(limit("hot").allowed).toBe(false);
    expect(limit("cold-999").allowed).toBe(false);
    expect(limit("cold-0").allowed).toBe(true);
    expect(limit("cold-990").allowed).toBe(true);
  });

  it("is disabled by a limit of 0", () => {
    const limit = createSlidingWindowCounterLimiter(0);
    expect(allowedOf(limit, "a", 5000)).toBe(5000);
    expect(limit("a")).toEqual({ allowed: true, retryAfterSec: 0 });
    expect(publicReadRateGate(0, undefined)).toBeUndefined();
    const shared = vi.fn<SharedRateLimit>();
    expect(publicReadRateGate(0, shared)).toBeUndefined();
    expect(shared).not.toHaveBeenCalled();
  });
});

describe("public read rate gate", () => {
  it("answers 429 rate_limited, uncached, with retry-after", async () => {
    const response = rateLimitedResponse(17);
    expect(response.status).toBe(429);
    expect(Object.fromEntries(response.headers)).toEqual({
      "cache-control": "no-store",
      "content-type": "application/json; charset=utf-8",
      "retry-after": "17",
      "x-content-type-options": "nosniff",
    });
    expect(await response.json()).toEqual({ error: "rate_limited" });
  });

  it("reads the client address the server resolved", () => {
    expect(ipFrom({ "x-forwarded-for": " 203.0.113.7 , 10.0.0.1" })).toBe("203.0.113.7");
    expect(ipFrom({ "cf-connecting-ip": "203.0.113.8" })).toBe("203.0.113.8");
    expect(ipFrom({ "x-forwarded-for": "", "cf-connecting-ip": "203.0.113.9" })).toBe(
      "203.0.113.9",
    );
    expect(ipFrom({})).toBe("unknown");
  });

  it("asks the shared limiter by IP alone, in the public-reads scope and the counter window", async () => {
    const ask = vi.fn(async (_scope: string, key: string, _limit: number, _window?: RateWindow) =>
      key === "203.0.113.1"
        ? { allowed: false, retryAfterSec: 9 }
        : { allowed: true, retryAfterSec: 0 },
    );
    const gate = publicReadRateGate(600, Object.assign(ask, { checkAll: vi.fn() }));
    expect(await gate?.(readRequest("203.0.113.2", "/v1/pk_a/products/p/reviews"))).toBeNull();
    const refused = await gate?.(readRequest("203.0.113.1", "/v1/pk_b/reviews/r"));
    expect(refused?.status).toBe(429);
    expect(refused?.headers.get("retry-after")).toBe("9");
    expect(ask.mock.calls).toEqual([
      ["public-reads", "203.0.113.2", 600, "counter"],
      ["public-reads", "203.0.113.1", 600, "counter"],
    ]);
  });

  it("keeps the write limiters on the exact window when shared", async () => {
    const primary = new Map<string, ReturnType<typeof createWindowLimiter>>();
    const calls: string[] = [];
    const ask = async (
      scope: string,
      key: string,
      limitPerMinute: number,
      window: RateWindow = "exact",
    ) => {
      calls.push(`${scope} ${window}`);
      const name = `${scope} ${limitPerMinute} ${window}`;
      const limiter = primary.get(name) ?? createWindowLimiter(window, limitPerMinute);
      primary.set(name, limiter);
      return limiter(key);
    };
    const shared: SharedRateLimit = Object.assign(ask, { checkAll: vi.fn() });
    const allowWrite = rateLimiterFor("public-questions", 2, shared);
    expect([await allowWrite("k"), await allowWrite("k"), await allowWrite("k")]).toEqual([
      true,
      true,
      false,
    ]);
    expect(await shared("public-questions", "k", 2)).toEqual({ allowed: false, retryAfterSec: 60 });
    expect(new Set(calls)).toEqual(new Set(["public-questions exact"]));
  });
});

describe("public read limit across every public storefront read route", () => {
  let w: World;
  let tenant: { id: string; publicKey: string };
  let reviewId: string;
  let readPaths: string[];

  beforeAll(async () => {
    w = await createWorld();
    tenant = await w.tenant();
    reviewId = (await w.core.submitReview(tenant.id, reviewInput())).reviewId;
    await w.decide(tenant.id, reviewId, { action: "publish" }, lead, "cmd-read-limit-publish");
    const key = tenant.publicKey;
    readPaths = [
      `/v1/${key}/products/prod-1/reviews`,
      `/v1/${key}/reviews/${reviewId}`,
      `/v1/${key}/media/00000000-0000-4000-8000-000000000000`,
      `/v1/public/${key}/products/prod-1/qa`,
      `/v1/public/${key}/products/prod-1/attributes`,
      `/v1/public/${key}/products/prod-1/summary-ai`,
      `/v1/public/${key}/products/prod-1/group-rollup`,
      `/v1/public/${key}/products/prod-1/group-reviews`,
    ];
  });
  afterAll(() => w.close());

  function spray(n: number): string {
    const key = `pk_spray_${n}_${randomBytes(4).toString("hex")}`;
    const paths = [
      `/v1/${key}/products/prod-1/reviews`,
      `/v1/${key}/reviews/${reviewId}`,
      `/v1/public/${key}/products/prod-1/qa`,
      `/v1/public/${key}/products/prod-1/group-rollup`,
    ];
    return paths[n % paths.length] ?? "";
  }

  function appWith(limit: string | undefined) {
    const config = parseRuntimeConfig({
      ...env,
      ...(limit === undefined ? {} : { PUBLIC_READ_RATE_LIMIT_PER_MINUTE: limit }),
    });
    const handler = createReviewsAppHandler(composeReviewsApp(w.pool, config, w.clock));
    const get = (path: string, ip: string) =>
      handler(new Request(APP + path, { headers: { "x-forwarded-for": ip } }));
    return { handler, get };
  }

  it("shares one budget per IP across all eight read routes", async () => {
    const { get } = appWith("8");
    const first: number[] = [];
    for (const path of readPaths) first.push((await get(path, "203.0.113.20")).status);
    expect(first).toEqual([200, 200, 404, 200, 200, 404, 200, 200]);

    for (const path of readPaths) {
      const refused = await get(path, "203.0.113.20");
      expect([path, refused.status]).toEqual([path, 429]);
      expect(refused.headers.get("cache-control")).toBe("no-store");
      expect(refused.headers.get("x-content-type-options")).toBe("nosniff");
      expect(refused.headers.get("retry-after")).toMatch(/^([1-9]|[1-5]\d|6[01])$/);
      expect(await refused.json()).toEqual({ error: "rate_limited" });
    }
    for (const path of readPaths.slice(0, 2)) {
      expect((await get(path, "203.0.113.21")).status).toBe(200);
    }

    w.clock.advance(2 * MINUTE);
    expect((await get(readPaths[0] ?? "", "203.0.113.20")).status).toBe(200);
  });

  it("counts the canonical and /v1/public spellings of a read against one budget", async () => {
    const { get } = appWith("4");
    const key = tenant.publicKey;
    const ip = "203.0.113.25";
    const pairs = [
      [`/v1/${key}/products/prod-1/reviews`, `/v1/public/${key}/products/prod-1/reviews`],
      [`/v1/${key}/products/prod-1/qa`, `/v1/public/${key}/products/prod-1/qa`],
    ];
    const first = [];
    for (const pair of pairs) for (const path of pair) first.push((await get(path, ip)).status);
    expect(first).toEqual([200, 200, 200, 200]);
    for (const path of pairs.flat())
      expect([path, (await get(path, ip)).status]).toEqual([path, 429]);
  });

  it("refuses a public key spray from one IP before any database read", async () => {
    const { get } = appWith("5");
    for (let n = 0; n < 5; n++) {
      expect((await get(spray(n), "203.0.113.30")).status).toBe(404);
    }
    const query = vi.spyOn(w.pool, "query");
    const connect = vi.spyOn(w.pool, "connect");
    try {
      for (let n = 0; n < 40; n++) {
        expect((await get(spray(n), "203.0.113.30")).status).toBe(429);
      }
      expect(query).not.toHaveBeenCalled();
      expect(connect).not.toHaveBeenCalled();
      expect((await get(spray(0), "203.0.113.31")).status).toBe(404);
      expect(query.mock.calls.length + connect.mock.calls.length).toBeGreaterThan(0);
    } finally {
      query.mockRestore();
      connect.mockRestore();
    }
  });

  it("accepts ten questions a minute on the Growth plan whatever the read budget, then refuses the eleventh", async () => {
    const config = parseRuntimeConfig({ ...env, PUBLIC_READ_RATE_LIMIT_PER_MINUTE: "2" });
    const deps = composeReviewsApp(w.pool, config, w.clock);
    const handler = createReviewsAppHandler(deps);
    const growth = await w.tenant();
    await deps.billing.recordSubscriptionUpdate(growth.id, {
      planTier: "growth",
      status: "ACTIVE",
    });
    const ip = "203.0.113.45";
    const read = () =>
      handler(readRequest(ip, `/v1/public/${growth.publicKey}/products/prod-1/qa`));
    expect([(await read()).status, (await read()).status, (await read()).status]).toEqual([
      200, 200, 429,
    ]);

    const posted: number[] = [];
    for (let n = 0; n < 10; n++) {
      posted.push((await postQuestion(handler, growth.publicKey, ip, n)).status);
    }
    expect(posted).toEqual(Array.from({ length: 10 }, () => 201));
    const eleventh = await postQuestion(handler, growth.publicKey, ip, 10);
    expect(eleventh.status).toBe(429);
    expect(eleventh.headers.get("retry-after")).toBeNull();
    expect((await postQuestion(handler, growth.publicKey, "203.0.113.46", 11)).status).toBe(201);
  });

  it("leaves the Starter question route and the admin routes on their own budgets", async () => {
    const { handler, get } = appWith("2");
    const ip = "203.0.113.40";
    const posted: number[] = [];
    for (let n = 0; n < 3; n++) {
      posted.push((await postQuestion(handler, tenant.publicKey, ip, n)).status);
    }

    expect((await get(readPaths[0] ?? "", ip)).status).toBe(200);
    expect((await get(readPaths[3] ?? "", ip)).status).toBe(200);
    expect((await get(readPaths[0] ?? "", ip)).status).toBe(429);

    for (let n = 3; n < 10; n++) {
      posted.push((await postQuestion(handler, tenant.publicKey, ip, n)).status);
    }
    expect(posted).toEqual(Array.from({ length: 10 }, () => 404));
    const eleventh = await postQuestion(handler, tenant.publicKey, ip, 10);
    expect(eleventh.status).toBe(429);
    expect(eleventh.headers.get("retry-after")).toBeNull();

    const admin = (path: string) => {
      const timestamp = Math.floor(w.clock.now().getTime() / 1000);
      const signature = signAdminS2SRequest({
        secret: adminSecret,
        timestamp,
        method: "GET",
        pathnameAndQuery: path,
        rawBody: "",
        tenantId: tenant.id,
        actorId: lead.id,
        actorKind: "person",
        role: "lead",
      });
      return handler(
        new Request(APP + path, {
          headers: {
            "x-forwarded-for": ip,
            "x-archway-timestamp": String(timestamp),
            "x-archway-tenant": tenant.id,
            "x-archway-actor": lead.id,
            "x-archway-actor-kind": "person",
            "x-archway-role": "lead",
            "x-archway-admin-signature": signature,
          },
        }),
      );
    };
    for (let n = 0; n < 6; n++) {
      expect((await admin("/v1/admin/product-groups")).status).toBe(200);
      expect((await admin("/v1/admin/moderation/queue")).status).toBe(200);
    }
    expect((await handler(new Request(`${APP}/healthz`))).status).toBe(200);
  });

  it("does not count a path that is no public read", async () => {
    const { handler, get } = appWith("1");
    const ip = "203.0.113.50";
    for (let n = 0; n < 5; n++) {
      const post = await handler(
        new Request(APP + (readPaths[1] ?? ""), {
          method: "POST",
          headers: { "x-forwarded-for": ip },
        }),
      );
      expect(post.status).toBe(404);
      expect((await get("/v1/nothing", ip)).status).toBe(404);
    }
    expect((await get(readPaths[0] ?? "", ip)).status).toBe(200);
    expect((await get(readPaths[0] ?? "", ip)).status).toBe(429);
  });

  it.each([
    "/v1/admin/unknown/path",
    "/v1/checkout-blocks/unknown/path",
    "/v1/pk/products/p/unknown",
    "/v1/public/pk/products/p/unknown",
  ])("answers 404 for %s without spending read quota or looking the tenant up", async (path) => {
    const { get } = appWith("2");
    const ip = "203.0.113.60";
    expect((await get(readPaths[0] ?? "", ip)).status).toBe(200);
    const query = vi.spyOn(w.pool, "query");
    const connect = vi.spyOn(w.pool, "connect");
    try {
      for (let n = 0; n < 5; n++) expect((await get(path, ip)).status).toBe(404);
      expect(query).not.toHaveBeenCalled();
      expect(connect).not.toHaveBeenCalled();
    } finally {
      query.mockRestore();
      connect.mockRestore();
    }
    expect((await get(readPaths[1] ?? "", ip)).status).toBe(200);
    expect((await get(readPaths[0] ?? "", ip)).status).toBe(429);
    expect((await get(path, ip)).status).toBe(404);
  });

  it("asks the gate only for the public read shapes, and before the tenant lookup", async () => {
    const gated: string[] = [];
    const pool = {
      query: () => Promise.reject(new Error("no database read is expected")),
      connect: () => Promise.reject(new Error("no database read is expected")),
    };
    const handler = createPublicReadHandler({
      pool: pool as unknown as World["pool"],
      limitPublicRead: async (request) => {
        gated.push(new URL(request.url).pathname);
        return rateLimitedResponse(7);
      },
    });
    const statuses: Record<string, number> = {};
    statuses["POST /v1/pk_unknown/products/ratings-batch"] = (
      await handler(
        new Request(`${APP}/v1/pk_unknown/products/ratings-batch`, { method: "POST", body: "{}" }),
      )
    ).status;
    statuses["POST /v1/pk_unknown/reviews"] = (
      await handler(new Request(`${APP}/v1/pk_unknown/reviews`, { method: "POST", body: "{}" }))
    ).status;
    for (const path of [
      "/v1/pk_unknown/media/m1",
      "/v1/pk_unknown/reviews/r1",
      "/v1/pk_unknown/products/p1/reviews",
      "/v1/admin/unknown/path",
      "/v1/checkout-blocks/unknown/path",
      "/v1/pk_unknown/products/p1/other",
      "/v1/pk_unknown/reviews",
      "/v1/pk_unknown/reviews/r1/extra",
      "/v2/pk_unknown/reviews/r1",
    ]) {
      statuses[path] = (await handler(new Request(APP + path))).status;
    }
    expect(statuses).toEqual({
      "POST /v1/pk_unknown/products/ratings-batch": 429,
      "POST /v1/pk_unknown/reviews": 404,
      "/v1/pk_unknown/media/m1": 429,
      "/v1/pk_unknown/reviews/r1": 429,
      "/v1/pk_unknown/products/p1/reviews": 429,
      "/v1/admin/unknown/path": 404,
      "/v1/checkout-blocks/unknown/path": 404,
      "/v1/pk_unknown/products/p1/other": 404,
      "/v1/pk_unknown/reviews": 429,
      "/v1/pk_unknown/reviews/r1/extra": 404,
      "/v2/pk_unknown/reviews/r1": 404,
    });
    expect(gated).toEqual([
      "/v1/pk_unknown/products/ratings-batch",
      "/v1/pk_unknown/media/m1",
      "/v1/pk_unknown/reviews/r1",
      "/v1/pk_unknown/products/p1/reviews",
      "/v1/pk_unknown/reviews",
    ]);
  });

  it("defaults to 600 a minute and is off at 0", async () => {
    expect(parseRuntimeConfig(env).publicReadRateLimitPerMinute).toBe(600);
    const byDefault = appWith(undefined);
    const statuses = new Map<number, number>();
    for (let n = 0; n < 605; n++) {
      const { status } = await byDefault.get(`/v1/pk_default_${n}/reviews/x`, "203.0.113.60");
      statuses.set(status, (statuses.get(status) ?? 0) + 1);
    }
    expect([...statuses]).toEqual([
      [404, 600],
      [429, 5],
    ]);

    const off = appWith("0");
    for (let n = 0; n < 700; n++) {
      expect((await off.get(`/v1/pk_off_${n}/reviews/x`, "203.0.113.61")).status).toBe(404);
    }
  });
});
