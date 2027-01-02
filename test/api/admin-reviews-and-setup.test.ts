import { randomSecret } from "@archwayai/host-kit/testing";
import { randomBytes } from "node:crypto";
import pg from "pg";
import { describe, expect, it, vi } from "vitest";
import { createAdminModerationHandler } from "../../src/api/admin-moderation.ts";
import type { AdminAuthContext } from "../../src/api/admin-profile.ts";
import { createReviewsAppHandler } from "../../src/api/app.ts";
import { createSyndicationFeedHandler } from "../../src/api/syndication-feed.ts";
import type { Actor } from "../../src/domain/actor.ts";
import type { ReviewAnalytics } from "../../src/domain/analytics.ts";
import { ReviewError } from "../../src/domain/errors.ts";
import { DEFAULT_PUBLISH_POLICY } from "../../src/domain/policy.ts";
import { DEFAULT_REVIEWS_PROFILE } from "../../src/domain/reviews-profile.ts";
import { signShopifySessionToken } from "../../src/domain/shopify-session-token.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp } from "../../src/runtime/server.ts";
import type { AnalyticsService } from "../../src/service/analytics.ts";
import { createReviewCore } from "../../src/service/review-core.ts";
import { createSetupStatusService, type SetupStatus } from "../../src/service/setup-status.ts";
import type { SyndicationChannelStatus } from "../../src/service/syndication-feed.ts";
import {
  escapeLike,
  type DecidedReviewPage,
  type DecidedReviewReplyPage,
} from "../../src/store/decided-reviews.ts";
import { agent, lead, moderator, TestClock } from "../support/world.ts";

const APP = "https://reviews.example.org";
const tenantId = "33333333-3333-4333-8333-333333333333";
const reviewId = "44444444-4444-4444-8444-444444444444";
const SECRET_KEY = /secret|token|hash|password|ciphertext|credential/i;

const emptyPage: DecidedReviewPage = { items: [], total: 0, limit: 25, offset: 0 };
const emptyReplyPage: DecidedReviewReplyPage = { items: [], total: 0, limit: 20, offset: 0 };

function keysDeep(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(keysDeep);
  if (value && typeof value === "object")
    return Object.entries(value).flatMap(([key, child]) => [key, ...keysDeep(child)]);
  return [];
}

const channelStatus = (configured: boolean, count: number): SyndicationChannelStatus => ({
  configured,
  lastRotatedAt: configured ? new Date("2026-12-01T00:00:00.000Z") : null,
  publishedReviewCount: count,
});

const experiment = (experimentId: string, slot: string, status: string) => ({
  experimentId,
  name: experimentId,
  slot,
  status,
  winnerVariantKey: null,
  variants: [
    {
      variantKey: "control",
      weight: 100,
      blocks: [{ id: `${experimentId}-b1`, order: 1, block: { type: "control_holdout" } }],
    },
  ],
});

function setup(actor: Actor | null = lead) {
  const listDecidedReviews = vi.fn(async () => emptyPage);
  const decidedReview = vi.fn(async () => ({ id: reviewId }) as never);
  const listReviewReplies = vi.fn(async () => emptyReplyPage);
  const auditTimeline = vi.fn(async () => [{ kind: "revision", at: new Date(0), n: 1 }] as never);
  const setupStatus = vi.fn(async () => ({ tenantId }) as SetupStatus);
  const analytics = vi.fn<AnalyticsService["analytics"]>(
    async () => ({ range: "30d" }) as ReviewAnalytics,
  );
  const handler = createAdminModerationHandler({
    core: { listDecidedReviews, decidedReview, listReviewReplies, auditTimeline } as never,
    requests: { healthCard: vi.fn() } as never,
    setupStatus: { setupStatus },
    analytics: { analytics },
    authenticate: async () => (actor ? { tenantId, actor } : null),
  });
  const get = (path: string) => handler(new Request(APP + path));
  return {
    get,
    listDecidedReviews,
    decidedReview,
    listReviewReplies,
    auditTimeline,
    setupStatus,
    analytics,
  };
}

describe("GET /v1/admin/reviews", () => {
  it("lists decided reviews with no filters by default", async () => {
    const { get, listDecidedReviews } = setup();
    const res = await get("/v1/admin/reviews");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual(emptyPage);
    expect(listDecidedReviews).toHaveBeenCalledWith(tenantId, {});
  });

  it("passes every filter through typed", async () => {
    const { get, listDecidedReviews } = setup(moderator);
    const query = new URLSearchParams({
      state: "unpublished",
      productId: "gid://shopify/Product/1",
      rating: "5",
      subject: "product",
      replied: "false",
      search: "  50% off_mug  ",
      limit: "10",
      offset: "20",
    });
    expect((await get(`/v1/admin/reviews?${query}`)).status).toBe(200);
    expect(listDecidedReviews).toHaveBeenCalledWith(tenantId, {
      state: "unpublished",
      productId: "gid://shopify/Product/1",
      rating: 5,
      subject: "product",
      replied: false,
      search: "50% off_mug",
      limit: 10,
      offset: 20,
    });
  });

  it.each([
    "state=pending",
    "state=erased",
    "state=received",
    "state=",
    "rating=0",
    "rating=6",
    "rating=4.5",
    "rating=five",
    "subject=shop",
    "replied=yes",
    "limit=-1",
    "limit=ten",
    "offset=1e3",
    "offset=1234567",
    "productId=has%20space",
    "productId=",
    "state=published&state=rejected",
    "search=a%00b",
  ])("refuses %s with invalid_command before reading", async (query) => {
    const { get, listDecidedReviews } = setup();
    const res = await get(`/v1/admin/reviews?${query}`);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_command" });
    expect(listDecidedReviews).not.toHaveBeenCalled();
  });

  it("enforces limit, offset and search length in the core", async () => {
    const core = createReviewCore({
      pool: {} as never,
      clock: new TestClock(),
      keyring: {} as never,
    });
    for (const options of [
      { limit: 0 },
      { limit: 101 },
      { limit: 2.5 },
      { offset: -1 },
      { offset: 10_001 },
      { search: "x".repeat(121) },
      { state: "pending" as never },
      { rating: 0 as never },
    ]) {
      await expect(core.listDecidedReviews(tenantId, options)).rejects.toMatchObject({
        code: "invalid_command",
      });
    }
    await expect(core.listDecidedReviews("not-a-uuid")).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("escapes LIKE wildcards in search", () => {
    expect(escapeLike("50%_off\\now")).toBe("50\\%\\_off\\\\now");
  });
});

describe("GET /v1/admin/reviews/:reviewId and /timeline", () => {
  it("returns the decided view and maps undecided and missing reviews", async () => {
    const { get, decidedReview } = setup();
    const res = await get(`/v1/admin/reviews/${reviewId}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: reviewId });
    expect(decidedReview).toHaveBeenCalledWith(tenantId, reviewId);

    decidedReview.mockRejectedValueOnce(new ReviewError("review_undecided"));
    const pending = await get(`/v1/admin/reviews/${reviewId}`);
    expect(pending.status).toBe(409);
    expect(await pending.json()).toEqual({ error: "review_undecided" });

    decidedReview.mockRejectedValueOnce(new ReviewError("not_found"));
    expect((await get(`/v1/admin/reviews/${reviewId}/`)).status).toBe(404);
  });

  it("pages replies with the requested limit and offset", async () => {
    const { get, listReviewReplies } = setup();
    const res = await get(`/v1/admin/reviews/${reviewId}/replies`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(emptyReplyPage);
    expect(listReviewReplies).toHaveBeenLastCalledWith(tenantId, reviewId, {});
    await get(`/v1/admin/reviews/${reviewId}/replies?limit=5&offset=10`);
    expect(listReviewReplies).toHaveBeenLastCalledWith(tenantId, reviewId, {
      limit: 5,
      offset: 10,
    });
  });

  it.each(["limit=abc", "offset=-1", "limit=1&limit=2", "offset=1.5"])(
    "rejects replies query %s",
    async (query) => {
      const { get, listReviewReplies } = setup();
      const res = await get(`/v1/admin/reviews/${reviewId}/replies?${query}`);
      expect(res.status).toBe(400);
      expect(listReviewReplies).not.toHaveBeenCalled();
    },
  );

  it("maps core refusals on the replies route", async () => {
    const { get, listReviewReplies } = setup();
    listReviewReplies.mockRejectedValueOnce(new ReviewError("not_found"));
    expect((await get(`/v1/admin/reviews/${reviewId}/replies`)).status).toBe(404);
    listReviewReplies.mockRejectedValueOnce(new ReviewError("review_undecided"));
    expect((await get(`/v1/admin/reviews/${reviewId}/replies`)).status).toBe(409);
    expect((await get("/v1/admin/reviews/%E0%A4%A/replies")).status).toBe(404);
  });

  it("wraps the audit timeline with its review id", async () => {
    const { get, auditTimeline } = setup();
    const res = await get(`/v1/admin/reviews/${reviewId}/timeline`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      reviewId,
      entries: [{ kind: "revision", at: new Date(0).toISOString(), n: 1 }],
    });
    expect(auditTimeline).toHaveBeenCalledWith(tenantId, reviewId);
  });

  it("answers 404 for a malformed id segment", async () => {
    const { get, decidedReview } = setup();
    expect((await get("/v1/admin/reviews/%E0%A4%A")).status).toBe(404);
    expect(decidedReview).not.toHaveBeenCalled();
  });
});

describe("person-only reads", () => {
  const paths = [
    "/v1/admin/reviews",
    `/v1/admin/reviews/${reviewId}`,
    `/v1/admin/reviews/${reviewId}/replies`,
    `/v1/admin/reviews/${reviewId}/timeline`,
    "/v1/admin/setup",
    "/v1/admin/analytics",
  ];

  it.each(paths)("refuses an agent at %s", async (path) => {
    const mocks = setup(agent);
    const res = await mocks.get(path);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "actor_not_allowed" });
    for (const fn of [
      mocks.listDecidedReviews,
      mocks.decidedReview,
      mocks.listReviewReplies,
      mocks.auditTimeline,
      mocks.setupStatus,
      mocks.analytics,
    ])
      expect(fn).not.toHaveBeenCalled();
  });

  it("reads analytics for the last 30 days unless another range is named", async () => {
    const { get, analytics } = setup(moderator);
    expect((await get("/v1/admin/analytics")).status).toBe(200);
    expect((await get("/v1/admin/analytics?range=12m")).status).toBe(200);
    expect(analytics.mock.calls).toEqual([
      [tenantId, "30d"],
      [tenantId, "12m"],
    ]);
    expect((await get("/v1/admin/analytics?range=7d")).status).toBe(400);
    expect(analytics).toHaveBeenCalledTimes(2);
  });

  it.each(paths)("refuses an unauthenticated caller at %s", async (path) => {
    expect((await setup(null).get(path)).status).toBe(401);
  });

  it("serves the setup snapshot to a person", async () => {
    const { get, setupStatus } = setup(moderator);
    const res = await get("/v1/admin/setup");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ tenantId, actorRole: "moderator" });
    expect(setupStatus).toHaveBeenCalledWith(tenantId);
  });
});

describe("GET /v1/admin/feeds", () => {
  const channels = {
    google_v2_4: channelStatus(true, 3),
    meta_commerce: channelStatus(false, 4),
    tiktok_shop: channelStatus(false, 4),
    retail_syndication: channelStatus(false, 4),
  };

  function feeds(auth: AdminAuthContext | null) {
    const listChannelStatus = vi.fn(async () => channels);
    const handler = createSyndicationFeedHandler({
      syndicationFeed: { listChannelStatus } as never,
      authenticate: async () => auth,
    });
    return { handler, listChannelStatus };
  }

  it("returns every channel's status with no token material", async () => {
    const { handler, listChannelStatus } = feeds({ tenantId, actor: moderator });
    const res = await handler(new Request(`${APP}/v1/admin/feeds`));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { channels: Record<string, unknown> };
    expect(Object.keys(body.channels).toSorted()).toEqual([
      "google_v2_4",
      "meta_commerce",
      "retail_syndication",
      "tiktok_shop",
    ]);
    expect(body.channels.google_v2_4).toEqual({
      configured: true,
      lastRotatedAt: "2026-12-01T00:00:00.000Z",
      publishedReviewCount: 3,
    });
    expect(keysDeep(body).filter((key) => SECRET_KEY.test(key))).toEqual([]);
    expect(listChannelStatus).toHaveBeenCalledWith(tenantId);
  });

  it("requires authentication and leaves other admin feed routes alone", async () => {
    expect((await feeds(null).handler(new Request(`${APP}/v1/admin/feeds`))).status).toBe(401);
    const { handler, listChannelStatus } = feeds({ tenantId, actor: lead });
    const post = await handler(new Request(`${APP}/v1/admin/feeds`, { method: "POST" }));
    expect(post.status).toBe(404);
    expect(listChannelStatus).not.toHaveBeenCalled();
  });

  it("refuses agents with 403 actor_not_allowed", async () => {
    const { handler, listChannelStatus } = feeds({
      tenantId,
      actor: { kind: "agent", id: "agent-1" },
    });
    const res = await handler(new Request(`${APP}/v1/admin/feeds`));
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: "actor_not_allowed" });
    expect(listChannelStatus).not.toHaveBeenCalled();
  });
});

describe("setup status service", () => {
  const profile = {
    ...DEFAULT_REVIEWS_PROFILE,
    host: {
      ...DEFAULT_REVIEWS_PROFILE.host,
      kind: "shopify" as const,
      shopDomain: "merchant.myshopify.com",
      storefrontBaseUrl: "https://shop.example.com",
      secretSlots: {
        hostClientSecretSlot: "SLOT_CLIENT_SECRET",
        checkoutSigningSecretSlot: "SLOT_SIGNING",
        revalidateSecretSlot: null,
      },
    },
    checkoutCro: {
      ...DEFAULT_REVIEWS_PROFILE.checkoutCro,
      experiments: [
        experiment("exp_a", "before_pay_button", "running"),
        experiment("exp_b", "after_order_summary", "paused"),
        experiment("exp_c", "before_express_checkout", "running"),
      ],
    },
  };

  function fakePool(requestPolicy: unknown) {
    const tenantIds: unknown[] = [];
    const rowsFor = (sql: string): unknown[] => {
      if (sql.includes("from tenant t")) {
        return [
          {
            publicKey: "pk_public",
            host: "shopify",
            shopDomain: "merchant.myshopify.com",
            deployment: "shopify",
            connected: true,
            authorizedAt: new Date("2026-12-01T00:00:00.000Z"),
            tokenExchangeError: null,
            scopes: ["read_orders", "write_products"],
          },
        ];
      }
      if (sql.includes("tenant_profile_revision"))
        return [{ version: 3, profile, profileSha256: "a".repeat(64) }];
      if (sql.includes("from request_policy"))
        return requestPolicy ? [{ version: 2, config: requestPolicy }] : [];
      if (sql.includes("from publish_policy"))
        return [{ version: 1, config: { ...DEFAULT_PUBLISH_POLICY, decision_sla_hours: 36 } }];
      if (sql.includes("syncedProducts")) {
        return [
          {
            syncedProducts: 7,
            pendingProducts: 2,
            failedProducts: 1,
            lastSyncedAt: new Date("2026-12-20T00:00:00.000Z"),
          },
        ];
      }
      if (sql.includes("from widget_refresh_job")) {
        return [
          { pendingJobs: 1, processedProducts: 200, failedProducts: 0, latestStatus: "pending" },
        ];
      }
      if (sql.includes("pendingModeration")) {
        return [
          {
            pendingModeration: 4,
            activeAlerts: 1,
            publishedReviews: 10,
            decidedReviews: 12,
            pendingQuestions: 3,
            productGroups: 2,
            outboundWebhooks: 1,
            retailTargets: 0,
            openRemoderationItems: 5,
          },
        ];
      }
      return [];
    };
    const query = vi.fn(async (sql: string, params?: unknown[]) => {
      if (sql.includes("set_config")) tenantIds.push(params?.[0]);
      return { rows: rowsFor(sql), rowCount: 1 };
    });
    const pool = { connect: async () => ({ query, release: () => {} }) } as never;
    return { pool, query, tenantIds };
  }

  it("builds a non-secret snapshot inside the tenant's transaction", async () => {
    const { pool, tenantIds } = fakePool({
      ...DEFAULT_REVIEWS_PROFILE.requestPolicy,
      enabled: true,
      senderName: "Merchant Reviews",
      postalAddress: "123 Market St, Austin, TX 78701",
      senderAdapter: "resend",
      delayDays: 9,
    });
    const service = createSetupStatusService({ pool, mailProvider: "resend" });
    const status = await service.setupStatus(tenantId.toUpperCase());
    expect(tenantIds).toEqual([tenantId]);
    expect(status).toEqual({
      tenantId,
      publicKey: "pk_public",
      migrationMode: true,
      host: {
        kind: "shopify",
        shopDomain: "merchant.myshopify.com",
        storefrontBaseUrl: "https://shop.example.com",
        deployment: "shopify",
        installed: true,
        authorized: true,
        scopesGranted: ["read_orders", "write_products"],
        missingScopes: ["read_customers", "read_fulfillments", "write_discounts"],
        capabilityScopes: { orders: false, metafields: true, discounts: false },
        tokenExchangeError: null,
        connected: true,
      },
      metafieldSync: {
        enabled: false,
        syncedProducts: 7,
        pendingProducts: 2,
        failedProducts: 1,
        lastSyncedAt: new Date("2026-12-20T00:00:00.000Z"),
        refreshProgress: { pendingJobs: 1, processedProducts: 200, failedProducts: 0 },
        widgetRefresh: {
          pendingJobs: 1,
          processedProducts: 200,
          failedProducts: 0,
          latestStatus: "pending",
        },
      },
      requests: {
        enabled: true,
        senderAdapter: "resend",
        senderConfigured: true,
        senderAvailable: true,
        delayBasis: "delivered",
        delayDays: 9,
      },
      publishPolicy: {
        autoPublishClean: DEFAULT_PUBLISH_POLICY.auto_publish_clean,
        decisionSlaHours: 36,
        deadlineDays: DEFAULT_PUBLISH_POLICY.deadline_days,
      },
      counts: {
        pendingModeration: 4,
        activeAlerts: 1,
        publishedReviews: 10,
        decidedReviews: 12,
        pendingQuestions: 3,
        productGroups: 2,
        runningExperiments: 2,
        outboundWebhooks: 1,
        retailTargets: 0,
        openRemoderationItems: 5,
      },
      shopifyExtensions: {
        appEmbed: "reviews-core",
        starRatingBlock: "star-rating",
        productReviewsBlock: "reviews",
        checkoutBlock: "archway-checkout-social-proof",
        customerAccountBlock: "archway-order-reviews",
      },
      pendingOrderEvents: { exhausted: 0 },
    });
    const json = JSON.stringify(status);
    expect(json).not.toContain("SLOT_CLIENT_SECRET");
    expect(json).not.toContain("SLOT_SIGNING");
    // `tokenExchangeError` names a failure code such as `exchange_refused`, never a token.
    expect(
      keysDeep(JSON.parse(json)).filter(
        (key) => SECRET_KEY.test(key) && key !== "tokenExchangeError",
      ),
    ).toEqual([]);
  });

  it("falls back to the profile's request policy and reports an unconfigured sender", async () => {
    const { pool } = fakePool(null);
    const status = await createSetupStatusService({ pool }).setupStatus(tenantId);
    expect(status.requests).toEqual({
      enabled: DEFAULT_REVIEWS_PROFILE.requestPolicy.enabled,
      senderAdapter: DEFAULT_REVIEWS_PROFILE.requestPolicy.senderAdapter,
      senderConfigured: false,
      senderAvailable: false,
      delayBasis: DEFAULT_REVIEWS_PROFILE.requestPolicy.delayBasis,
      delayDays: DEFAULT_REVIEWS_PROFILE.requestPolicy.delayDays,
    });
  });

  it("never reads token custody", async () => {
    const { pool, query } = fakePool(null);
    await createSetupStatusService({ pool }).setupStatus(tenantId);
    for (const [sql] of query.mock.calls) expect(sql).not.toMatch(/token_custody|feed_token/);
  });

  it("answers not_found for a malformed tenant id without a query", async () => {
    const { pool, query } = fakePool(null);
    await expect(createSetupStatusService({ pool }).setupStatus("nope")).rejects.toMatchObject({
      code: "not_found",
    });
    expect(query).not.toHaveBeenCalled();
  });
});

describe("router and runtime wiring", () => {
  const shopifySecret = "shopify-client-secret-0123456789abcdef";
  const env = {
    DATABASE_URL: "postgresql://localhost/reviews",
    APP_BASE_URL: APP,
    KEYRING_JSON: JSON.stringify({ primary: randomBytes(32).toString("base64") }),
    KEYRING_PRIMARY_KEY_ID: "primary",
    CHECKOUT_SIGNING_SECRET: randomSecret(),
    SENDER_HMAC_SECRET: randomSecret(),
    ADMIN_HMAC_SECRET: randomSecret(),
    SHOPIFY_CLIENT_ID: "shopify-client-id",
    SHOPIFY_CLIENT_SECRET: shopifySecret,
    SHOPIFY_ADMIN_SESSION_AUTH_ENABLED: "true",
  };
  const clock = new TestClock();
  const nowSec = Math.floor(clock.now().getTime() / 1000);

  function compose(overrides: Readonly<Record<string, string | undefined>> = {}) {
    const query = vi.fn(async (sql: string) => ({
      rows: sql.includes("resolve_installed_shopify_tenant") ? [{ tenantId }] : [],
    }));
    const pool = Object.assign(new pg.Pool(), { query });
    const deps = composeReviewsApp(pool, parseRuntimeConfig({ ...env, ...overrides }), clock);
    return { deps, query };
  }

  const shopifyBearer = () =>
    "Bearer " +
    signShopifySessionToken(
      {
        iss: "https://merchant.myshopify.com/admin",
        dest: "https://merchant.myshopify.com",
        aud: "shopify-client-id",
        sub: "77",
        iat: nowSec,
        nbf: nowSec,
        exp: nowSec + 60,
      },
      shopifySecret,
    );

  it("authenticates a Shopify Admin session token against the installed-shop resolver", async () => {
    const { deps, query } = compose();
    const result = await deps.authenticateAdmin.detailed(
      new Request(`${APP}/v1/admin/reviews`, { headers: { authorization: shopifyBearer() } }),
    );
    expect(result).toEqual({
      ok: true,
      context: { tenantId, actor: { kind: "person", id: "shopify:77", role: "moderator" } },
    });
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining("resolve_installed_shopify_tenant"),
      ["merchant.myshopify.com"],
    );
  });

  it("grants the lead role only when SHOPIFY_ADMIN_SESSION_ROLE=lead", async () => {
    const { deps } = compose({ SHOPIFY_ADMIN_SESSION_ROLE: "lead" });
    const result = await deps.authenticateAdmin.detailed(
      new Request(`${APP}/v1/admin/reviews`, { headers: { authorization: shopifyBearer() } }),
    );
    expect(result.ok && result.context.actor).toEqual({
      kind: "person",
      id: "shopify:77",
      role: "lead",
    });
  });

  it("leaves Shopify session auth off unless SHOPIFY_ADMIN_SESSION_AUTH_ENABLED=true", async () => {
    const { deps, query } = compose({ SHOPIFY_ADMIN_SESSION_AUTH_ENABLED: undefined });
    const result = await deps.authenticateAdmin.detailed(
      new Request(`${APP}/v1/admin/reviews`, { headers: { authorization: shopifyBearer() } }),
    );
    expect(result.ok).toBe(false);
    expect(query).not.toHaveBeenCalledWith(
      expect.stringContaining("resolve_installed_shopify_tenant"),
      expect.anything(),
    );
  });

  it.each([
    [{ SHOPIFY_ADMIN_SESSION_ROLE: "owner" }, "SHOPIFY_ADMIN_SESSION_ROLE"],
    [{ SHOPIFY_ADMIN_SESSION_AUTH_ENABLED: "yes" }, "SHOPIFY_ADMIN_SESSION_AUTH_ENABLED"],
    [
      { SHOPIFY_CLIENT_ID: undefined, SHOPIFY_CLIENT_SECRET: undefined },
      "SHOPIFY_ADMIN_SESSION_AUTH_ENABLED",
    ],
  ])("refuses Shopify session auth config %j", (overrides, name) => {
    expect(() => parseRuntimeConfig({ ...env, ...overrides })).toThrow(name);
  });

  it("routes the exact /v1/admin/reviews, /v1/admin/setup and /v1/admin/feeds paths", async () => {
    const { deps } = compose();
    const listDecidedReviews = vi.fn(async () => emptyPage);
    const setupStatus = vi.fn(async () => ({ tenantId }) as SetupStatus);
    const listChannelStatus = vi.fn(async () => ({}) as never);
    const app = createReviewsAppHandler({
      ...deps,
      core: { ...deps.core, listDecidedReviews },
      setupStatus: { setupStatus },
      syndicationFeed: { ...deps.syndicationFeed, listChannelStatus },
    });
    const get = (path: string) =>
      app(new Request(APP + path, { headers: { authorization: shopifyBearer() } }));
    expect((await get("/v1/admin/reviews")).status).toBe(200);
    expect((await get("/v1/admin/reviews/")).status).toBe(200);
    expect(listDecidedReviews).toHaveBeenCalledTimes(2);
    expect((await get("/v1/admin/setup")).status).toBe(200);
    expect(setupStatus).toHaveBeenCalledWith(tenantId);
    expect((await get("/v1/admin/feeds")).status).toBe(200);
    expect(listChannelStatus).toHaveBeenCalledWith(tenantId);
  });

  it.each([
    ["http://studio.example.com", "SHOPIFY_APP_REDIRECT_URL"],
    ["https://user:pw@studio.example.com", "SHOPIFY_APP_REDIRECT_URL"],
    ["https://studio.example.com/?x=1", "SHOPIFY_APP_REDIRECT_URL"],
    ["https://studio.example.com/#top", "SHOPIFY_APP_REDIRECT_URL"],
    ["https://studio.example.com/?", "SHOPIFY_APP_REDIRECT_URL"],
    ["not a url", "SHOPIFY_APP_REDIRECT_URL"],
  ])("refuses app redirect URL %s", (value, name) => {
    expect(() => parseRuntimeConfig({ ...env, [name]: value })).toThrow(name);
  });

  it("reads the app redirect URL only from SHOPIFY_APP_REDIRECT_URL", () => {
    expect(
      parseRuntimeConfig({ ...env, SHOPIFY_APP_REDIRECT_URL: "https://studio.example.com/app" })
        .shopifyAppRedirectUrl,
    ).toBe("https://studio.example.com/app");
    expect(
      parseRuntimeConfig({ ...env, STUDIO_URL: "https://studio.example.com" })
        .shopifyAppRedirectUrl,
    ).toBeUndefined();
    expect(parseRuntimeConfig(env).shopifyAppRedirectUrl).toBeUndefined();
  });
});
