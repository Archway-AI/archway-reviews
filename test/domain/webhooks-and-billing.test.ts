import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { checkRepoHygiene } from "../../scripts/check-boundaries.ts";
import {
  SES_SIGNATURE_HEADER,
  SES_TIMESTAMP_HEADER,
  sesFeedbackSignatureValid,
  signSesFeedback,
} from "../../src/api/webhooks.ts";
import {
  INCENTIVE_DISCLOSURE,
  buildOrderReviewsViewModel,
  fetchCustomerOrderReviewStatus,
} from "../../extensions/customer-account-ui/src/OrderReviewsBlock.ts";
import {
  BILLING_INTERVALS,
  PLAN_CATALOG,
  PLAN_TIERS,
  SUBSCRIPTION_STATUSES,
  allowsSyndicationChannel,
  hasCapability,
  mapShopifySubscriptionStatus,
  parseSubscriptionUpdate,
  planCyclePriceUsd,
  resolveEntitlements,
} from "../../src/domain/billing.ts";
import {
  MAX_DELIVERY_ATTEMPTS,
  MAX_WEBHOOK_ENDPOINTS_PER_TENANT,
  OUTBOUND_WEBHOOK_TOPICS,
  allResolvedIpsArePublic,
  buildOutboundEnvelope,
  generateWebhookSigningSecret,
  isValidEventId,
  nextWebhookRetryAt,
  deliveryRetryAfter,
  prepareOutboundPayload,
  signOutboundWebhookPayload,
  validateOutboundWebhookInput,
  verifyOutboundWebhookSignature,
} from "../../src/domain/outbound-webhooks.ts";

const list = (xs: readonly string[]) => xs.map((x) => `'${x}'`).join(", ");
const okResponse = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

describe("outbound webhook domain", () => {
  it("exposes the topic catalog and limits", () => {
    expect(OUTBOUND_WEBHOOK_TOPICS).toEqual([
      "review.submitted",
      "review.published",
      "review.rejected",
      "question.submitted",
      "question.published",
      "answer.published",
      "checkout.experiment_converted",
      "incentive.issued",
      "moderation.sla_breached",
      "moderation.flagged_day_3",
      "moderation.flagged_day_10",
      "moderation.abuse_reported",
    ]);
    expect(MAX_WEBHOOK_ENDPOINTS_PER_TENANT).toBe(10);
    expect(MAX_DELIVERY_ATTEMPTS).toBe(6);
  });

  it("accepts a public HTTPS endpoint and de-duplicates topics", () => {
    expect(
      validateOutboundWebhookInput({
        url: " https://hooks.example.com/archway?x=1 ",
        topics: ["review.published", "review.published", "question.submitted"],
      }),
    ).toEqual({
      ok: true,
      value: {
        url: "https://hooks.example.com/archway?x=1",
        topics: ["review.published", "question.submitted"],
        enabled: true,
      },
    });
    expect(
      validateOutboundWebhookInput({
        url: "https://hooks.example.com",
        topics: ["incentive.issued"],
        enabled: false,
      }),
    ).toMatchObject({ ok: true, value: { enabled: false } });
  });

  it.each([
    [null, "invalid_body"],
    [{ url: "https://a.example", topics: ["review.published"], secret: "x" }, "invalid_body"],
    [{ topics: ["review.published"] }, "invalid_url"],
    [{ url: "http://hooks.example.com", topics: ["review.published"] }, "https_only"],
    [{ url: "https://u:p@hooks.example.com", topics: ["review.published"] }, "credentials_in_url"],
    [{ url: "https://localhost/hook", topics: ["review.published"] }, "forbidden_host"],
    [{ url: "https://metadata.google.internal/", topics: ["review.published"] }, "forbidden_host"],
    [{ url: "https://169.254.169.254/latest", topics: ["review.published"] }, "private_ip"],
    [{ url: "https://10.0.0.5/hook", topics: ["review.published"] }, "private_ip"],
    [{ url: "https://100.64.1.1/hook", topics: ["review.published"] }, "private_ip"],
    [{ url: "https://[::1]/hook", topics: ["review.published"] }, "private_ip"],
    [{ url: "https://[::ffff:127.0.0.1]/hook", topics: ["review.published"] }, "private_ip"],
    [
      { url: "https://hooks.example.com/#frag", topics: ["review.published"] },
      "fragment_not_allowed",
    ],
    [
      { url: `https://a.example/${"x".repeat(2100)}`, topics: ["review.published"] },
      "url_too_long",
    ],
    [{ url: "https://hooks.example.com", topics: [] }, "topics_required"],
    [{ url: "https://hooks.example.com", topics: ["review.deleted"] }, "unknown_topic"],
    [
      { url: "https://hooks.example.com", topics: ["review.published"], enabled: "yes" },
      "invalid_enabled",
    ],
  ])("refuses %j with %s", (raw, error) => {
    expect(validateOutboundWebhookInput(raw)).toEqual({ ok: false, error });
  });

  it("refuses any private, loopback, link-local or CGNAT resolution", () => {
    expect(allResolvedIpsArePublic(["93.184.216.34", "2606:2800:220:1::1"])).toBe(true);
    for (const ip of [
      "127.0.0.1",
      "10.1.2.3",
      "172.16.0.1",
      "192.168.1.1",
      "169.254.1.1",
      "100.100.1.1",
      "fe80::1",
      "fd00::1",
      "::1",
    ]) {
      expect(allResolvedIpsArePublic(["93.184.216.34", ip])).toBe(false);
    }
    expect(allResolvedIpsArePublic([])).toBe(false);
  });

  it("generates unique whsec_ secrets with 256 bits of entropy", () => {
    const a = generateWebhookSigningSecret();
    const b = generateWebhookSigningSecret();
    expect(a).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
    expect(a).not.toBe(b);
  });

  it("signs v1 HMAC-SHA256 over timestamp.eventId.topic.body and verifies within 300s", () => {
    const input = {
      secret: "whsec_test",
      timestampSec: 1_800_000_000,
      eventId: "evt_1",
      topic: "review.published",
      rawBody: '{"id":"evt_1"}',
    };
    const signature = signOutboundWebhookPayload(input);
    expect(signature).toMatch(/^v1=[0-9a-f]{64}$/);
    const expected = createHmac("sha256", "whsec_test")
      .update('1800000000.evt_1.review.published.{"id":"evt_1"}')
      .digest("hex");
    expect(signature).toBe(`v1=${expected}`);
    expect(
      verifyOutboundWebhookSignature({ ...input, signature, nowSec: input.timestampSec + 300 }),
    ).toBe(true);
    expect(
      verifyOutboundWebhookSignature({ ...input, signature, nowSec: input.timestampSec - 300 }),
    ).toBe(true);
    expect(
      verifyOutboundWebhookSignature({ ...input, signature, nowSec: input.timestampSec + 301 }),
    ).toBe(false);
    expect(
      verifyOutboundWebhookSignature({
        ...input,
        signature,
        nowSec: input.timestampSec,
        rawBody: '{"id":"evt_2"}',
      }),
    ).toBe(false);
    expect(
      verifyOutboundWebhookSignature({
        ...input,
        signature,
        nowSec: input.timestampSec,
        topic: "review.rejected",
      }),
    ).toBe(false);
    expect(
      verifyOutboundWebhookSignature({ ...input, signature: "v1=00", nowSec: input.timestampSec }),
    ).toBe(false);
    expect(
      verifyOutboundWebhookSignature({
        ...input,
        secret: "whsec_other",
        signature,
        nowSec: input.timestampSec,
      }),
    ).toBe(false);
  });

  it("backs off 1m, 5m, 30m, 2h, 12h and dead-letters at the sixth failure", () => {
    const now = new Date("2026-12-01T00:00:00Z");
    const delays = [1, 2, 3, 4, 5].map(
      (n) => (nextWebhookRetryAt(n, now)!.getTime() - now.getTime()) / 1000,
    );
    expect(delays).toEqual([60, 300, 1800, 7200, 43200]);
    expect(nextWebhookRetryAt(6, now)).toBeNull();
    expect(nextWebhookRetryAt(9, now)).toBeNull();
  });

  it("checks custom transport hints against the status and clock", () => {
    const now = new Date("2026-12-01T00:00:00Z");
    const normal = nextWebhookRetryAt(1, now);
    for (const status of [null, 408, 500, 502])
      expect(nextWebhookRetryAt(1, now, status, { seconds: 3600 })).toEqual(normal);
    // JS transport adapters may return values outside the declared contract.
    for (const hint of ["120", 120, [], {}, { seconds: 120, atMs: now.getTime() }]) {
      expect(nextWebhookRetryAt(1, now, 429, hint)).toEqual(normal);
    }
    for (const status of [429, 503]) {
      expect(nextWebhookRetryAt(1, now, status, { seconds: NaN })).toEqual(normal);
      expect(nextWebhookRetryAt(1, now, status, { atMs: Infinity })).toEqual(normal);
      expect(nextWebhookRetryAt(1, now, status, { seconds: 3600 })).toEqual(
        new Date("2026-12-01T01:00:00Z"),
      );
    }
  });

  it("keeps Retry-After between the normal backoff and the longest retry window", () => {
    const now = new Date("2026-12-01T00:00:00Z");
    const due = (values: string[], attempts = 1) =>
      nextWebhookRetryAt(attempts, now, 429, deliveryRetryAfter(values))?.toISOString();
    expect(due([" 00120 "])).toBe("2026-12-01T00:02:00.000Z");
    expect(due(["Tue, 01 Dec 2026 00:03:01 GMT"])).toBe("2026-12-01T00:03:01.000Z");
    expect(due(["120"], 2)).toBe("2026-12-01T00:05:00.000Z");
    expect(due(["9".repeat(400)])).toBe("2026-12-01T12:00:00.000Z");
    expect(due(["Wed, 02 Dec 2026 00:03:01 GMT"])).toBe("2026-12-01T12:00:00.000Z");
    expect(due(["99999"], 6)).toBeUndefined();
    for (const values of [
      [],
      [""],
      ["120", "180"],
      ["120, 180"],
      ["-120"],
      ["1e3"],
      ["99.99"],
      ["Mon, 30 Nov 2026 00:00:00 GMT"],
      ["2027-01-01"],
      ["Sat, 01 Jan 10000 00:00:00 GMT"],
      ["Mon, 01 Dec 2026 00:05:00 GMT"],
    ])
      expect(due(values)).toBe("2026-12-01T00:01:00.000Z");
  });

  it("strips every rating-like field from unpublished-content events (FTC 16 CFR 465)", () => {
    const payload = {
      reviewId: "r1",
      rating: 2,
      review: { title: "Meh", stars: 2, nested: [{ score: 1, ratingValue: 1, keep: true }] },
    };
    for (const topic of ["review.submitted", "review.rejected", "question.submitted"] as const) {
      const shaped = prepareOutboundPayload(topic, payload);
      expect(shaped).toEqual({
        ok: true,
        value: { reviewId: "r1", review: { title: "Meh", nested: [{ keep: true }] } },
      });
      expect(JSON.stringify(shaped)).not.toMatch(/rating|stars|score/i);
    }
    expect(prepareOutboundPayload("review.published", payload)).toEqual({
      ok: true,
      value: payload,
    });
    expect(prepareOutboundPayload("review.published", [1])).toEqual({
      ok: false,
      error: "payload_not_object",
    });
    expect(prepareOutboundPayload("review.published", { big: "x".repeat(70_000) })).toEqual({
      ok: false,
      error: "payload_too_large",
    });
  });

  it("builds a stable envelope and validates event ids", () => {
    expect(
      buildOutboundEnvelope({
        eventId: "evt_1",
        topic: "review.published",
        createdAt: new Date("2026-12-01T00:00:00Z"),
        data: { a: 1 },
      }),
    ).toBe(
      '{"id":"evt_1","topic":"review.published","created_at":"2026-12-01T00:00:00.000Z","data":{"a":1}}',
    );
    expect(isValidEventId("review.published:3f1c-1")).toBe(true);
    expect(isValidEventId("")).toBe(false);
    expect(isValidEventId("has space")).toBe(false);
    expect(isValidEventId("x".repeat(201))).toBe(false);
  });
});

describe("billing domain", () => {
  it("lists tiers, intervals and statuses", () => {
    expect(PLAN_TIERS).toEqual(["free", "starter", "growth", "scale", "enterprise"]);
    expect(BILLING_INTERVALS).toEqual(["monthly", "annual"]);
    expect(SUBSCRIPTION_STATUSES).toEqual([
      "pending",
      "trial",
      "active",
      "past_due",
      "cancelled",
      "frozen",
    ]);
  });

  it("prices and limits each tier", () => {
    expect(
      PLAN_TIERS.map((t) => [
        t,
        PLAN_CATALOG[t].monthlyPriceUsd,
        PLAN_CATALOG[t].annualMonthlyPriceUsd,
        PLAN_CATALOG[t].monthlyOrderLimit,
      ]),
    ).toEqual([
      ["free", 0, 0, 100],
      ["starter", 49, 41, 2500],
      ["growth", 149, 125, 15000],
      ["scale", 499, 399, null],
      ["enterprise", null, null, null],
    ]);
    expect(planCyclePriceUsd("growth", "monthly")).toBe(149);
    expect(planCyclePriceUsd("growth", "annual")).toBe(1500);
    expect(planCyclePriceUsd("enterprise", "annual")).toBeNull();
  });

  it("matches the capability matrix", () => {
    expect(PLAN_CATALOG.starter.capabilities).toEqual({
      checkoutCro: false,
      productGroups: false,
      qaAndAi: false,
      outboundWebhooks: false,
      mcpAccess: false,
      videoReviews: false,
      incentiveCoupons: true,
      syndicationChannels: ["google_v2_4"],
    });
    expect(PLAN_CATALOG.growth.capabilities).toEqual({
      checkoutCro: true,
      productGroups: true,
      qaAndAi: true,
      outboundWebhooks: true,
      mcpAccess: false,
      videoReviews: true,
      incentiveCoupons: true,
      syndicationChannels: ["google_v2_4", "meta_commerce", "tiktok_shop"],
    });
    for (const tier of ["scale", "enterprise"] as const) {
      const { syndicationChannels, ...flags } = PLAN_CATALOG[tier].capabilities;
      expect(Object.values(flags).every(Boolean)).toBe(true);
      expect(syndicationChannels).toEqual([
        "google_v2_4",
        "meta_commerce",
        "tiktok_shop",
        "retail_syndication",
      ]);
    }
  });

  it("unlocks the tier for trial/active/past_due and nothing for cancelled/frozen", () => {
    for (const status of ["trial", "active", "past_due"] as const) {
      const e = resolveEntitlements({ planTier: "growth", status });
      expect(e.active).toBe(true);
      expect(e.inGracePeriod).toBe(status === "past_due");
      expect(e.monthlyOrderLimit).toBe(15000);
      expect(hasCapability(e, "outboundWebhooks")).toBe(true);
      expect(allowsSyndicationChannel(e, "tiktok_shop")).toBe(true);
      expect(allowsSyndicationChannel(e, "retail_syndication")).toBe(false);
    }
    for (const status of ["pending", "cancelled", "frozen"] as const) {
      const e = resolveEntitlements({ planTier: "scale", status });
      expect(e).toMatchObject({ active: false, monthlyOrderLimit: 0 });
      const { syndicationChannels, ...flags } = e.capabilities;
      expect(Object.values(flags).some(Boolean)).toBe(false);
      expect(syndicationChannels).toEqual([]);
    }
  });

  it("maps Shopify AppSubscriptionStatus values, failing closed", () => {
    expect(
      [
        "ACTIVE",
        "PENDING",
        "TRIAL",
        "FROZEN",
        "CANCELLED",
        "DECLINED",
        "EXPIRED",
        "active",
        "WEIRD",
      ].map(mapShopifySubscriptionStatus),
    ).toEqual([
      "active",
      "pending",
      "trial",
      "frozen",
      "cancelled",
      "cancelled",
      "cancelled",
      "active",
      "cancelled",
    ]);
  });

  it("parses subscription updates", () => {
    expect(
      parseSubscriptionUpdate({
        planTier: "growth",
        status: "ACTIVE",
        externalSubscriptionId: "gid://shopify/AppSubscription/1",
        currentPeriodEnd: "2027-01-01T00:00:00Z",
      }),
    ).toEqual({
      ok: true,
      value: {
        planTier: "growth",
        billingInterval: "monthly",
        status: "active",
        externalSubscriptionId: "gid://shopify/AppSubscription/1",
        currentPeriodEnd: new Date("2027-01-01T00:00:00Z"),
      },
    });
    expect(parseSubscriptionUpdate({ planTier: "gold", status: "active" })).toEqual({
      ok: false,
      error: "invalid_plan_tier",
    });
    expect(parseSubscriptionUpdate({ planTier: "growth", status: "nope" })).toEqual({
      ok: false,
      error: "invalid_status",
    });
    expect(
      parseSubscriptionUpdate({ planTier: "growth", status: "active", billingInterval: "weekly" }),
    ).toEqual({ ok: false, error: "invalid_billing_interval" });
    expect(
      parseSubscriptionUpdate({ planTier: "growth", status: "active", currentPeriodEnd: "soon" }),
    ).toEqual({ ok: false, error: "invalid_period_end" });
  });

  it("keeps the migration's check constraints equal to the TypeScript lists", () => {
    const sql = readFileSync(
      new URL("../../migrations/0014_outbound_webhooks_and_billing.sql", import.meta.url),
      "utf8",
    );
    // 0014 created the paid tiers; 0044 widened the check to add `free`.
    expect(sql).toContain(`plan_tier in (${list(PLAN_TIERS.filter((t) => t !== "free"))})`);
    const sql0044 = readFileSync(
      new URL("../../migrations/0044_w2d_sampling_and_syndication_sftp.sql", import.meta.url),
      "utf8",
    );
    expect(sql0044).toContain(`plan_tier in (${list(PLAN_TIERS)})`);
    expect(sql).toContain(`billing_interval in (${list(BILLING_INTERVALS)})`);
    expect(sql).toContain(`status in (${list(SUBSCRIPTION_STATUSES)})`);
    for (const table of [
      "outbound_webhook_endpoint",
      "outbound_webhook_delivery",
      "tenant_billing_subscription",
    ]) {
      expect(sql).toContain(`alter table ${table} force row level security`);
    }
  });
});

describe("Shopify extensions", () => {
  it("targets the Customer Accounts order-status block", () => {
    const toml = readFileSync(
      new URL("../../extensions/customer-account-ui/shopify.extension.toml", import.meta.url),
      "utf8",
    );
    expect(toml).toContain('target = "customer-account.order-status.block.render"');
    expect(toml).toContain('module = "./src/OrderReviewsBlock.ts"');
    const repoRoot = resolve(join(import.meta.dirname, "..", ".."));
    expect(checkRepoHygiene(repoRoot)).toEqual([]);
  });

  it("fetches order review status with the session token and sanitizes items", async () => {
    const calls: { url: string; init: RequestInit | undefined }[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return okResponse({
        incentiveOffered: true,
        items: [
          {
            productId: "1",
            title: "Mug",
            status: "not_reviewed",
            reviewUrl: "https://reviews.example/v1/collect/tok-1?productId=1",
            rating: 5,
          },
          {
            productId: "2",
            title: "Cup",
            status: "published",
            reviewUrl: "https://reviews.example/v1/collect/tok-2",
          },
          {
            productId: "3",
            title: "Bad",
            status: "not_reviewed",
            reviewUrl: "javascript:alert(1)",
          },
          { productId: "", title: "x", status: "published" },
          { productId: "4", title: "x", status: "hidden" },
          ...[
            "https://evil.example/v1/collect/tok-5",
            "https://reviews.example/phish/v1/collect/tok-5",
            "http://reviews.example/v1/collect/tok-5",
            "https://reviews.example:8443/v1/collect/tok-5",
            "https://user@reviews.example/v1/collect/tok-5",
          ].map((reviewUrl) => ({
            productId: "5",
            title: "Off",
            status: "not_reviewed",
            reviewUrl,
          })),
        ],
      });
    }) as typeof fetch;
    const result = await fetchCustomerOrderReviewStatus({
      apiBaseUrl: "https://reviews.example/api/",
      allowedOrigins: ["https://reviews.example"],
      sessionToken: "tok",
      orderId: "123",
      fetchImpl,
    });
    expect(calls[0]!.url).toBe(
      "https://reviews.example/api/v1/customer-account/orders/123/reviews",
    );
    expect(calls[0]!.init).toMatchObject({
      redirect: "error",
      headers: { authorization: "Bearer tok" },
    });
    expect(result).toEqual({
      ok: true,
      incentiveOffered: true,
      items: [
        {
          productId: "1",
          title: "Mug",
          status: "not_reviewed",
          reviewUrl: "https://reviews.example/v1/collect/tok-1?productId=1",
        },
        { productId: "2", title: "Cup", status: "published" },
        { productId: "3", title: "Bad", status: "not_reviewed" },
        ...Array.from({ length: 5 }, () => ({
          productId: "5",
          title: "Off",
          status: "not_reviewed",
        })),
      ],
    });
  });

  it("keeps a review link only when its path is /v1/collect/ plus one token segment", async () => {
    const origin = "https://reviews.example";
    const kept = [
      "/v1/collect/tok-1",
      "/v1/collect/tok-1/",
      "/v1/collect/tok-1?productId=1",
      "/v1/collect/tok-1/?productId=1#form",
    ];
    const dropped = [
      "/v1/collect/",
      "/v1/collect",
      "/v1/collect//",
      "/v1/collect/?token=tok-1",
      "/v1/collect/tok-1/submit",
      "/v1/collect/tok-1/reviews/r-1/media",
      "/v1/collect/tok-1//",
    ];
    const result = await fetchCustomerOrderReviewStatus({
      apiBaseUrl: origin,
      allowedOrigins: [origin],
      sessionToken: "tok",
      orderId: "123",
      fetchImpl: (async () =>
        okResponse({
          incentiveOffered: false,
          items: [...kept, ...dropped].map((path) => ({
            productId: path,
            title: "Mug",
            status: "not_reviewed",
            reviewUrl: origin + path,
          })),
        })) as typeof fetch,
    });
    expect(result.ok && result.items.map((item) => [item.productId, item.reviewUrl])).toEqual([
      ...kept.map((path) => [path, origin + path]),
      ...dropped.map((path) => [path, undefined]),
    ]);
  });

  it("sends the session token to no origin unless the build names one or accepts any public https origin", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (input: string | URL) => {
      urls.push(String(input));
      return okResponse({ incentiveOffered: false, items: [] });
    }) as typeof fetch;
    const base = { sessionToken: "tok", orderId: "123", fetchImpl };
    // No hosted default origin: an unconfigured build calls nothing.
    expect(
      (await fetchCustomerOrderReviewStatus({ ...base, apiBaseUrl: "https://api.reviews.example" }))
        .ok,
    ).toBe(false);
    expect(urls).toEqual([]);
    // An allowlist is the whole trust decision: only the named origin is called.
    const allowlisted = { ...base, allowedOrigins: ["https://api.reviews.example"] };
    expect(
      (await fetchCustomerOrderReviewStatus({ ...allowlisted, apiBaseUrl: "https://evil.example" }))
        .ok,
    ).toBe(false);
    expect(urls).toEqual([]);
    expect(
      (
        await fetchCustomerOrderReviewStatus({
          ...allowlisted,
          apiBaseUrl: "https://api.reviews.example",
        })
      ).ok,
    ).toBe(true);
    expect(urls).toEqual(["https://api.reviews.example/v1/customer-account/orders/123/reviews"]);
    // Self-hosted builds may accept any public https origin.
    urls.length = 0;
    const anyHttps = { ...base, allowAnyHttpsOrigin: true };
    expect(
      (
        await fetchCustomerOrderReviewStatus({
          ...anyHttps,
          apiBaseUrl: "https://self.example.org",
        })
      ).ok,
    ).toBe(true);
    expect(urls).toEqual(["https://self.example.org/v1/customer-account/orders/123/reviews"]);
    expect(
      (await fetchCustomerOrderReviewStatus({ ...anyHttps, apiBaseUrl: "https://localhost" })).ok,
    ).toBe(false);
    expect(urls).toHaveLength(1);
  });

  it("calls http://localhost only with allowLocalhost and enforces allowedOrigins", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (url: string) => {
      urls.push(url);
      return okResponse({
        items: [
          {
            productId: "1",
            title: "Mug",
            status: "not_reviewed",
            reviewUrl: "http://localhost:3000/v1/collect/tok-1",
          },
        ],
      });
    }) as typeof fetch;
    const base = { sessionToken: "t", orderId: "1", fetchImpl };
    const empty = { ok: false, items: [], incentiveOffered: false };
    expect(
      await fetchCustomerOrderReviewStatus({ ...base, apiBaseUrl: "http://localhost:3000" }),
    ).toEqual(empty);
    expect(
      await fetchCustomerOrderReviewStatus({
        ...base,
        apiBaseUrl: "http://127.0.0.1:3000",
        allowLocalhost: true,
      }),
    ).toEqual(empty);
    const local = await fetchCustomerOrderReviewStatus({
      ...base,
      apiBaseUrl: "http://localhost:3000",
      allowLocalhost: true,
    });
    expect(local.items).toEqual([
      {
        productId: "1",
        title: "Mug",
        status: "not_reviewed",
        reviewUrl: "http://localhost:3000/v1/collect/tok-1",
      },
    ]);
    expect(
      await fetchCustomerOrderReviewStatus({
        ...base,
        apiBaseUrl: "https://reviews.example",
        allowedOrigins: ["https://other.example"],
      }),
    ).toEqual(empty);
    const allowed = await fetchCustomerOrderReviewStatus({
      ...base,
      apiBaseUrl: "https://reviews.example/api/",
      allowedOrigins: ["https://reviews.example"],
    });
    expect(allowed).toMatchObject({
      ok: true,
      items: [{ productId: "1", status: "not_reviewed" }],
    });
    expect(allowed.items[0]?.reviewUrl).toBeUndefined();
    expect(urls).toEqual([
      "http://localhost:3000/v1/customer-account/orders/1/reviews",
      "https://reviews.example/api/v1/customer-account/orders/1/reviews",
    ]);
  });

  it("fails open on bad config, errors, non-2xx and the 800ms budget", async () => {
    const empty = { ok: false, items: [], incentiveOffered: false };
    const base = { sessionToken: "t", orderId: "1" };
    const never = (() => new Promise<Response>(() => {})) as unknown as typeof fetch;
    expect(
      await fetchCustomerOrderReviewStatus({
        ...base,
        apiBaseUrl: "http://evil.example",
        fetchImpl: never,
      }),
    ).toEqual(empty);
    expect(
      await fetchCustomerOrderReviewStatus({
        ...base,
        apiBaseUrl: "https://a.example?x=1",
        fetchImpl: never,
      }),
    ).toEqual(empty);
    expect(
      await fetchCustomerOrderReviewStatus({
        ...base,
        sessionToken: "",
        apiBaseUrl: "https://a.example",
        fetchImpl: never,
      }),
    ).toEqual(empty);
    const boom = (async () => {
      throw new Error("down");
    }) as typeof fetch;
    expect(
      await fetchCustomerOrderReviewStatus({
        ...base,
        apiBaseUrl: "https://a.example",
        fetchImpl: boom,
      }),
    ).toEqual(empty);
    const status500 = (async () => new Response("x", { status: 500 })) as typeof fetch;
    expect(
      await fetchCustomerOrderReviewStatus({
        ...base,
        apiBaseUrl: "https://a.example",
        fetchImpl: status500,
      }),
    ).toEqual(empty);
    const started = Date.now();
    expect(
      await fetchCustomerOrderReviewStatus({
        ...base,
        apiBaseUrl: "https://a.example",
        fetchImpl: never,
        timeoutMs: 5000,
      }),
    ).toEqual(empty);
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it("builds a rating-free view model with an even-handed incentive disclosure", () => {
    const nodes = buildOrderReviewsViewModel(
      {
        ok: true,
        incentiveOffered: true,
        items: [
          {
            productId: "1",
            title: "<b>Mug</b>",
            status: "not_reviewed",
            reviewUrl: "https://r.example/w/1",
          },
          { productId: "2", title: "Cup", status: "submitted" },
          { productId: "3", title: "Pot", status: "published" },
        ],
      },
      { heading: "Tell us what you think" },
    );
    expect(nodes).toEqual([
      { type: "heading", text: "Tell us what you think" },
      {
        type: "item",
        productId: "1",
        title: "Mug",
        statusLabel: "Not reviewed yet",
        action: { label: "Write a review", href: "https://r.example/w/1" },
      },
      {
        type: "item",
        productId: "2",
        title: "Cup",
        statusLabel: "Thanks! Your review was received",
        action: null,
      },
      {
        type: "item",
        productId: "3",
        title: "Pot",
        statusLabel: "Your review is live",
        action: null,
      },
      { type: "disclosure", text: INCENTIVE_DISCLOSURE },
    ]);
    expect(INCENTIVE_DISCLOSURE).toMatch(/positive or negative/);
    expect(buildOrderReviewsViewModel({ ok: false, items: [], incentiveOffered: true })).toEqual(
      [],
    );
    expect(buildOrderReviewsViewModel({ ok: true, items: [], incentiveOffered: false })).toEqual(
      [],
    );

    // Unapproved or rating-gated merchant headings fall back to the default neutral heading.
    for (const prohibited of [
      "Rate Acme Co. 5 for a coupon.",
      "Your rating must be 5 to get the coupon.",
      "Don't leave a negative review.",
    ]) {
      const safe = buildOrderReviewsViewModel(
        {
          ok: true,
          incentiveOffered: true,
          items: [
            {
              productId: "1",
              title: "Mug",
              status: "not_reviewed",
              reviewUrl: "https://r.example/w/1",
            },
          ],
        },
        { heading: prohibited },
      );
      expect(safe[0]).toEqual({ type: "heading", text: "Review your order" });
    }
  });
});

describe("SES feedback signature", () => {
  const secret = "ses-webhook-secret-with-32-bytes-min";
  const now = new Date("2026-12-18T12:00:00Z");
  const timestampSec = Math.floor(now.getTime() / 1000);
  const json = JSON.stringify({ publicKey: "pk_1", eventType: "Delivery", note: "Crème brûlée" });
  const rawWithBom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(json, "utf8")]);
  const headersFor = (signature: string) =>
    new Headers({
      [SES_SIGNATURE_HEADER]: signature,
      [SES_TIMESTAMP_HEADER]: String(timestampSec),
    });

  it("verifies a UTF-8 body with a BOM against the raw bytes, not the decoded text", () => {
    const signature = signSesFeedback(secret, rawWithBom, timestampSec);
    const hmac = createHmac("sha256", secret)
      .update(`${timestampSec}.`)
      .update(rawWithBom)
      .digest("hex");
    expect(signature).toBe(`v1=${hmac}`);
    expect(signSesFeedback(secret, `\uFEFF${json}`, timestampSec)).toBe(signature);

    const decoded = new TextDecoder().decode(rawWithBom);
    expect(decoded).toBe(json);
    expect(sesFeedbackSignatureValid(secret, rawWithBom, headersFor(signature), now)).toBe(true);
    expect(
      sesFeedbackSignatureValid(secret, new Uint8Array(rawWithBom), headersFor(signature), now),
    ).toBe(true);
    expect(sesFeedbackSignatureValid(secret, decoded, headersFor(signature), now)).toBe(false);
    expect(
      sesFeedbackSignatureValid(
        secret,
        rawWithBom,
        headersFor(signSesFeedback(secret, json, timestampSec)),
        now,
      ),
    ).toBe(false);
  });
});
