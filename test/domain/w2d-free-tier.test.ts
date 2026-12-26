import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DEFAULT_SUBSCRIPTION,
  PLAN_CATALOG,
  PLAN_TIERS,
  parseSubscriptionUpdate,
  planCyclePriceUsd,
  resolveEntitlements,
  hasCapability,
  allowsSyndicationChannel,
} from "../../src/domain/billing.ts";
import {
  createBillingService,
  createMemoryBillingProvider,
} from "../../src/service/webhooks-and-billing.ts";
import { createWorld, lead, type World } from "../support/world.ts";

describe("free plan catalog", () => {
  it("lists free first and defines it at $0 with 100 orders", () => {
    expect(PLAN_TIERS).toEqual(["free", "starter", "growth", "scale", "enterprise"]);
    expect(PLAN_CATALOG.free).toMatchObject({
      tier: "free",
      name: "Free",
      monthlyPriceUsd: 0,
      annualMonthlyPriceUsd: 0,
      monthlyOrderLimit: 100,
      capabilities: {
        checkoutCro: false,
        productGroups: false,
        qaAndAi: false,
        outboundWebhooks: false,
        mcpAccess: false,
        videoReviews: false,
        incentiveCoupons: false,
        syndicationChannels: ["google_v2_4"],
      },
    });
  });

  it("leaves the paid tiers unchanged", () => {
    const summary = Object.fromEntries(
      (["starter", "growth", "scale", "enterprise"] as const).map((tier) => [
        tier,
        [
          PLAN_CATALOG[tier].monthlyPriceUsd,
          PLAN_CATALOG[tier].annualMonthlyPriceUsd,
          PLAN_CATALOG[tier].monthlyOrderLimit,
        ],
      ]),
    );
    expect(summary).toEqual({
      starter: [49, 41, 2500],
      growth: [149, 125, 15000],
      scale: [499, 399, null],
      enterprise: [null, null, null],
    });
    expect(DEFAULT_SUBSCRIPTION).toEqual({
      planTier: "starter",
      billingInterval: "monthly",
      status: "trial",
    });
  });

  it("prices free at 0 for both intervals", () => {
    expect(planCyclePriceUsd("free", "monthly")).toBe(0);
    expect(planCyclePriceUsd("free", "annual")).toBe(0);
    expect(planCyclePriceUsd("starter", "annual")).toBe(492);
  });

  it("resolves entitlements for active and cancelled free plans", () => {
    const active = resolveEntitlements({ planTier: "free", status: "active" });
    expect(active).toMatchObject({ active: true, monthlyOrderLimit: 100 });
    expect(allowsSyndicationChannel(active, "google_v2_4")).toBe(true);
    expect(allowsSyndicationChannel(active, "meta_commerce")).toBe(false);
    expect(hasCapability(active, "videoReviews")).toBe(false);
    const cancelled = resolveEntitlements({ planTier: "free", status: "cancelled" });
    expect(cancelled).toMatchObject({ active: false, monthlyOrderLimit: 0 });
    expect(allowsSyndicationChannel(cancelled, "google_v2_4")).toBe(false);
  });

  it("accepts free in a subscription update", () => {
    const parsed = parseSubscriptionUpdate({ planTier: "free", status: "active" });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.value).toMatchObject({ planTier: "free", status: "active" });
  });
});

describe("choosing the free plan", () => {
  let w: World;
  const provider = createMemoryBillingProvider();
  let billing: ReturnType<typeof createBillingService>;
  const returnUrl = "https://admin.example.com/billing";

  beforeAll(async () => {
    w = await createWorld();
    billing = createBillingService({ pool: w.pool, clock: w.clock, provider });
  });
  afterAll(() => w.close());

  it("records free as active locally and never calls the host", async () => {
    const { id } = await w.tenant();
    const before = provider.requests.length;
    const result = await billing.createSubscriptionCheckout(
      id,
      { planTier: "free", returnUrl },
      lead,
    );
    expect(provider.requests.length).toBe(before);
    expect(result.subscription).toMatchObject({
      planTier: "free",
      status: "active",
      externalSubscriptionId: null,
      monthlyOrderLimit: 100,
    });
    expect(result.entitlements).toMatchObject({ active: true, monthlyOrderLimit: 100 });
    expect(result.requested).toMatchObject({ planTier: "free", priceUsd: 0 });
  });

  it("works without a billing provider", async () => {
    const { id } = await w.tenant();
    const bare = createBillingService({ pool: w.pool, clock: w.clock });
    const result = await bare.createSubscriptionCheckout(
      id,
      { planTier: "free", billingInterval: "annual", returnUrl },
      lead,
    );
    expect(result.subscription).toMatchObject({ planTier: "free", billingInterval: "monthly" });
  });

  it("refuses to leave a live paid subscription for free", async () => {
    const { id } = await w.tenant();
    await billing.recordSubscriptionUpdate(id, {
      planTier: "growth",
      status: "ACTIVE",
      externalSubscriptionId: "gid://shopify/AppSubscription/1",
    });
    await expect(
      billing.createSubscriptionCheckout(id, { planTier: "free", returnUrl }, lead),
    ).rejects.toMatchObject({ detail: { reason: "cancel_paid_subscription_first" } });
    expect((await billing.getSubscription(id)).subscription).toMatchObject({
      planTier: "growth",
      status: "active",
    });
  });

  it("allows free once the paid subscription is cancelled, and ignores its late webhooks", async () => {
    const { id } = await w.tenant();
    const ext = "gid://shopify/AppSubscription/2";
    await billing.recordSubscriptionUpdate(id, {
      planTier: "growth",
      status: "ACTIVE",
      externalSubscriptionId: ext,
    });
    await billing.recordSubscriptionUpdate(id, {
      planTier: "growth",
      status: "CANCELLED",
      externalSubscriptionId: ext,
    });
    await billing.createSubscriptionCheckout(id, { planTier: "free", returnUrl }, lead);
    await billing.recordSubscriptionUpdate(id, {
      planTier: "growth",
      status: "CANCELLED",
      externalSubscriptionId: ext,
    });
    expect((await billing.getSubscription(id)).subscription).toMatchObject({
      planTier: "free",
      status: "active",
    });
  });
});
