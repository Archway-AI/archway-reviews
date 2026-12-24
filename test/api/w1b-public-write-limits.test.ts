// W1-B: the per-IP limits on the public write routes (votes, reports, batch ratings, on-site store
// reviews). A limit store that is down answers 503 with Retry-After, never a 500, and the
// in-process limits count time on the app clock.
import type pg from "pg";
import { describe, expect, it } from "vitest";
import { createHelpfulnessHandler } from "../../src/api/helpfulness.ts";
import { createPublicReadHandler } from "../../src/api/public-read.ts";
import type { SharedRateLimit } from "../../src/api/rate-limit.ts";
import { createStoreReviewsHandler } from "../../src/api/store-reviews.ts";
import type { Clock } from "../../src/domain/deadline.ts";
import type { HelpfulnessService } from "../../src/service/helpfulness.ts";
import type { PublicReads } from "../../src/service/public-reads.ts";
import type { StoreReviewsService } from "../../src/service/store-reviews.ts";

const APP = "https://reviews.example";
const KEY = "pk_limits_test_1234";
const REVIEW = "5b0f6a2e-0d7e-4f0e-9a43-3a1d6b1f5c11";

const unusedHelpfulness = {} as HelpfulnessService;
const unusedStoreReviews = {} as StoreReviewsService;

async function limitStoreDown(): Promise<never> {
  throw new Error("limit store down");
}
const storeDown = (): SharedRateLimit =>
  Object.assign(limitStoreDown, { checkAll: limitStoreDown });

function fakeClock(): Clock & { advance(ms: number): void } {
  let at = Date.parse("2026-12-01T09:00:00.000Z");
  return { now: () => new Date(at), advance: (ms) => (at += ms) };
}

const post = (path: string, body: unknown) =>
  new Request(`${APP}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.9" },
    body: JSON.stringify(body),
  });

/** Each public write route behind its per-IP limit, with every key unknown. */
const routes = (
  sharedRateLimit: SharedRateLimit | undefined,
  options: { clock?: Clock; perMinute?: number } = {},
) => {
  let lookups = 0;
  const tenantForKey = async () => {
    lookups += 1;
    return null;
  };
  const shared = sharedRateLimit ? { sharedRateLimit } : {};
  const clock = options.clock ? { clock: options.clock } : {};
  const perMinute = options.perMinute ?? 5;
  const helpfulness = createHelpfulnessHandler({
    reads: { tenantForKey },
    helpfulness: unusedHelpfulness,
    voteRateLimitPerMinute: perMinute,
    reportRateLimitPerMinute: perMinute,
    ...shared,
    ...clock,
  });
  const reads = createPublicReadHandler({
    pool: {} as pg.Pool,
    reads: { tenantForKey } as unknown as PublicReads,
    ratingsBatchRateLimitPerMinute: perMinute,
    ...shared,
    ...clock,
  });
  const storeReviews = createStoreReviewsHandler({
    reads: { tenantForKey },
    storeReviews: unusedStoreReviews,
    publicIpRateLimitPerMinute: perMinute,
    publicRateLimitPerMinute: 100,
    ...shared,
    ...clock,
  });
  return {
    lookups: () => lookups,
    send: {
      vote: () => helpfulness(post(`/v1/${KEY}/reviews/${REVIEW}/vote`, { vote: "yes" })),
      report: () => helpfulness(post(`/v1/${KEY}/reviews/${REVIEW}/report`, { reason: "spam" })),
      ratingsBatch: () => reads(post(`/v1/${KEY}/products/ratings-batch`, { productIds: ["mug"] })),
      storeReview: () =>
        storeReviews(post(`/v1/${KEY}/store-reviews`, { rating: 5, body: "Nice" })),
    },
  };
};

describe("W1-B public write limits", () => {
  it("answers 503 with Retry-After, before any key lookup, when the limit store is down", async () => {
    const { send, lookups } = routes(storeDown());
    for (const [name, call] of Object.entries(send)) {
      const res = await call();
      expect(res.status, name).toBe(503);
      expect(res.headers.get("retry-after"), name).toBe("1");
      expect(res.headers.get("cache-control"), name).toBe("no-store");
      expect(await res.json(), name).toEqual({ error: "service_unavailable" });
    }
    expect(lookups()).toBe(0);
  });

  it("answers 503 when the per-shop store review limit cannot be read", async () => {
    const handler = createStoreReviewsHandler({
      reads: { tenantForKey: async () => "6c3c7a1e-2f1e-4a55-9d0c-0d6c1a2b3c4d" },
      storeReviews: unusedStoreReviews,
      publicIpRateLimitPerMinute: 0,
      sharedRateLimit: storeDown(),
    });
    const res = await handler(post(`/v1/${KEY}/store-reviews`, { rating: 5, body: "Nice" }));
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("1");
  });

  it("counts the in-process limits on the app clock", async () => {
    const clock = fakeClock();
    const { send } = routes(undefined, { clock, perMinute: 1 });
    for (const [name, call] of Object.entries(send)) {
      expect((await call()).status, name).toBe(404);
      expect((await call()).status, name).toBe(429);
    }
    clock.advance(61_000);
    for (const [name, call] of Object.entries(send)) {
      expect((await call()).status, name).toBe(404);
    }
  });
});
