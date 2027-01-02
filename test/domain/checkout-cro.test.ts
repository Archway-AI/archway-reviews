import type pg from "pg";
import { assert, describe, expect, it } from "vitest";
import {
  assignExperimentVariant,
  computeCheckoutBucket,
  computeCheckoutExposureHash,
  renderCheckoutBlockSpec,
  signCheckoutBlockPayload,
  verifyCheckoutBlockSignature,
} from "../../src/domain/checkout-cro.ts";
import {
  CHECKOUT_BLOCK_SLOTS,
  CHECKOUT_EXPERIMENT_ELIGIBLE_SLOTS,
  formatReviewCount,
  isCheckoutCroConfig,
  isCheckoutExperimentList,
} from "../../src/domain/checkout-cro-spec.ts";
import { computeExperimentLift } from "../../src/domain/cro-stats.ts";
import {
  DEFAULT_REVIEWS_PROFILE,
  normalizeStoredProfile,
  parseProfile,
  REVIEWS_PROFILE_SCHEMA_VERSION,
  type CheckoutBlockSlot,
  type CheckoutCroConfig,
  type CheckoutCroExperimentConfig,
  type ReviewsProfileV1,
  type StaticCheckoutBlockEntry,
} from "../../src/domain/reviews-profile.ts";
import { createCheckoutCroService } from "../../src/service/checkout-cro.ts";

describe("Checkout CRO domain: signing, sticky bucketing, formatting & lift stats", () => {
  it("signs and verifies X-Archway-Signature (v1=<hex>) in constant time and refuses tampered payloads", () => {
    const secret = "test-tenant-checkout-secret-32bytes!";
    const rawBody = JSON.stringify({ slot: "before_express_checkout", cartToken: "cart_123" });
    const sig = signCheckoutBlockPayload(rawBody, secret);

    expect(sig).toMatch(/^v1=[0-9a-f]{64}$/);
    expect(verifyCheckoutBlockSignature(rawBody, sig, secret)).toBe(true);
    expect(verifyCheckoutBlockSignature(rawBody + " ", sig, secret)).toBe(false);
    expect(verifyCheckoutBlockSignature(rawBody, sig, "wrong-secret")).toBe(false);
    expect(verifyCheckoutBlockSignature(rawBody, "v2=" + sig.slice(3), secret)).toBe(false);
    expect(verifyCheckoutBlockSignature(rawBody, null, secret)).toBe(false);
  });

  it.each(["", "   ", "part\0part"])("rejects %j in every experiment input", (invalid) => {
    const inputs: [string, string, string, string] = ["secret", "tenant", "experiment", "cart"];
    for (const index of inputs.keys()) {
      const args: typeof inputs = [...inputs];
      args[index] = invalid;
      expect(() => computeCheckoutBucket(...args)).toThrow();
      expect(() => computeCheckoutExposureHash(...args)).toThrow();
    }
  });

  it("buckets cartTokens deterministically with zero flicker and uniform distribution across weights", () => {
    const secret = "sticky-secret";
    const tenantId = "11111111-1111-4111-8111-111111111111";
    const experimentId = "exp_checkout_reviews_banner_v1";
    const variants = [
      { variantKey: "control", weight: 20 },
      { variantKey: "product_quote", weight: 20 },
      { variantKey: "rating_banner_only", weight: 20 },
      { variantKey: "rating_plus_trust_grid", weight: 40 },
    ] as const;

    // Identical cartToken always gets the exact same variant across reloads
    const first = assignExperimentVariant(secret, tenantId, experimentId, "cart_abc_999", variants);
    expect(first).toBe("rating_plus_trust_grid"); // Convert bucket 62
    for (let i = 0; i < 20; i++) {
      expect(
        assignExperimentVariant(secret, tenantId, experimentId, "cart_abc_999", variants),
      ).toBe(first);
    }

    // Distribution across 2,000 cart tokens approximates 20 / 20 / 20 / 40
    const counts = new Map<string, number>();
    for (let i = 0; i < 2000; i++) {
      const assigned = assignExperimentVariant(
        secret,
        tenantId,
        experimentId,
        `cart_${i}`,
        variants,
      );
      counts.set(assigned, (counts.get(assigned) ?? 0) + 1);
    }
    expect(counts.get("control") ?? 0).toBeGreaterThan(320);
    expect(counts.get("control") ?? 0).toBeLessThan(480);
    expect(counts.get("rating_plus_trust_grid") ?? 0).toBeGreaterThan(700);
    expect(counts.get("rating_plus_trust_grid") ?? 0).toBeLessThan(900);
  });

  it("formats review counts accurately in exact and rounded_floor_plus modes", () => {
    expect(formatReviewCount(9420, "exact")).toBe("9,420");
    expect(formatReviewCount(9420, "rounded_floor_plus", 1000)).toBe("9,000+");
    expect(formatReviewCount(1000, "rounded_floor_plus", 1000)).toBe("1,000+");
    expect(formatReviewCount(842, "rounded_floor_plus", 1000)).toBe("842");
  });

  it("counts converted carts for inference and all orders for AOV", () => {
    const common = { sessions: 100, revenueCents: 6000, revenueSqSumCents: 720000 };
    const { variants } = computeExperimentLift("exp", [
      { ...common, variantKey: "control", orders: 40, convertedSessions: 25 },
      { ...common, variantKey: "test", orders: 60, convertedSessions: 50 },
      { ...common, variantKey: "legacy", orders: 101 },
    ]);
    expect(variants[0]?.completionRate).toBe(0.25);
    expect(variants[1]?.completionRate).toBe(1);
    expect(variants[2]).toMatchObject({ completionRate: 0.5, orders: 60, aovCents: 100 });
    const lift = variants[2]?.liftVsControl;
    assert.exists(lift);
    expect(lift.completionZScore).toBeCloseTo(3.6514837167, 9);
    expect(lift.completionPValue).toBeCloseTo(0.000260729656, 9);
    expect(lift.bayesianProbToBeatControl).toBeCloseTo(0.99991169498, 9);
  });

  it("computes completion rate, RPS, AOV, relative lift, two-proportion z-test, and Bayesian probability to beat control", () => {
    const report = computeExperimentLift("exp_checkout_reviews_banner_v1", [
      {
        variantKey: "control",
        sessions: 1000,
        orders: 400,
        revenueCents: 2_400_000, // $24,000 -> RPS $24, AOV $60
        revenueSqSumCents: 400 * 6000 * 6000,
      },
      {
        variantKey: "rating_plus_trust_grid",
        sessions: 1000,
        orders: 480,
        revenueCents: 3_120_000, // $31,200 -> RPS $31.20, AOV $65
        revenueSqSumCents: 480 * 6500 * 6500,
      },
    ]);

    expect(report.controlVariantKey).toBe("control");
    const treatment = report.variants.find((v) => v.variantKey === "rating_plus_trust_grid");
    assert.isDefined(treatment);
    expect(treatment.completionRate).toBeCloseTo(0.48, 4);
    expect(treatment.revenuePerSessionCents).toBeCloseTo(3120, 1);
    expect(treatment.aovCents).toBeCloseTo(6500, 1);
    const lift = treatment.liftVsControl;
    assert.isNotNull(lift);
    expect(lift.completionRateRelative).toBeCloseTo(0.2, 3);
    expect(lift.rpsRelative).toBeCloseTo(0.3, 3);
    expect(lift.aovRelative).toBeCloseTo(500 / 6000, 3);
    expect(lift.completionZScore).toBeGreaterThan(3.0);
    expect(lift.completionPValue).toBeLessThan(0.005);
    expect(lift.isStatisticallySignificant).toBe(true);
    expect(lift.bayesianProbToBeatControl).toBeGreaterThan(0.99);
  });
});

describe("Checkout review claims", () => {
  const base = {
    id: "block",
    slot: "before_express_checkout",
    order: 1,
    summary: { publishedCount: 5, verifiedCount: 0, averageRating: 4, verifiedAverageRating: null },
    quote: null,
  } as const;
  const banner = {
    type: "rating_banner",
    scoreMode: "live",
    minReviewsToShow: 2,
    countFormat: "exact",
    maxStars: 5,
    starStyle: "stars",
    starColor: "#FFFFFF",
    backgroundColor: "#000000",
    labelTemplate: "{count} Verified Reviews",
  } as const;
  it.each(["４.９", "٤٫٩", "⁵", "①", "Ⅴ", "㋀"])(
    "omits banners with literal numerals such as %s at render time",
    (numeral) => {
      const spec = { ...banner, labelTemplate: `${numeral} stars · {count} Reviews` };
      expect(renderCheckoutBlockSpec({ ...base, spec })).toBeNull();
    },
  );

  it("omits banners without a live score or enough reviews, even with legacy fallbacks", () => {
    const spec = { ...banner, fallbackScore: "4.9" };
    for (const summary of [
      { ...base.summary, publishedCount: 0, averageRating: null },
      { ...base.summary, publishedCount: 1 },
      { ...base.summary, averageRating: null },
    ]) {
      expect(renderCheckoutBlockSpec({ ...base, summary, spec })).toBeNull();
    }
    expect(
      renderCheckoutBlockSpec({
        ...base,
        summary: { ...base.summary, verifiedCount: 3, verifiedAverageRating: null },
        spec: { ...spec, verifiedOnly: true },
      }),
    ).toBeNull();
    expect(renderCheckoutBlockSpec({ ...base, spec })).toMatchObject({ score: "4.0" });
  });

  it("uses neutral copy for unverified counts and respects verified thresholds", () => {
    expect(
      renderCheckoutBlockSpec({ ...base, spec: { ...banner, verifiedOnly: false } }),
    ).toMatchObject({ label: "5 Customer Reviews" });
    expect(
      renderCheckoutBlockSpec({ ...base, spec: { ...banner, verifiedOnly: true } }),
    ).toBeNull();
    expect(
      renderCheckoutBlockSpec({
        ...base,
        summary: { ...base.summary, verifiedCount: 1, verifiedAverageRating: 5 },
        spec: { ...banner, verifiedOnly: true },
      }),
    ).toBeNull();
  });
  it("does not imply an anonymous unverified buyer is verified and preserves incentives", () => {
    expect(
      renderCheckoutBlockSpec({
        ...base,
        spec: {
          type: "quote_card",
          matchMode: "store_top",
          minRating: 4,
          verifiedOnly: false,
          maxBodyChars: 100,
        },
        quote: {
          reviewId: "id",
          productId: null,
          body: "Great",
          rating: 4,
          authorName: null,
          verifiedBuyer: false,
          incentiveDisclosed: true,
          affiliation: "none",
        },
      }),
    ).toMatchObject({ authorName: "Anonymous", incentiveDisclosed: true });
  });
});

const sum = (values: readonly number[]) => values.reduce((a, b) => a + b, 0);

/** 100 published reviews averaging exactly 3.7, of which `verified` are 5-star verified. */
function mixedCohort(verified: number) {
  const others = 100 - verified;
  const otherSum = 370 - 5 * verified;
  const low = Math.floor(otherSum / others);
  const fours = otherSum - low * others;
  const ratings = [
    ...Array.from({ length: verified }, () => ({ rating: 5, verified: true })),
    ...Array.from({ length: others }, (_, i) => ({
      rating: i < fours ? low + 1 : low,
      verified: false,
    })),
  ];
  const verifiedRatings = ratings.filter((r) => r.verified).map((r) => r.rating);
  return {
    publishedCount: ratings.length,
    verifiedCount: verifiedRatings.length,
    averageRating: sum(ratings.map((r) => r.rating)) / ratings.length,
    verifiedAverageRating: verifiedRatings.length
      ? sum(verifiedRatings) / verifiedRatings.length
      : null,
  };
}

describe("Checkout rating banner verifiedOnly on a mixed cohort", () => {
  const base = {
    id: "block",
    slot: "before_express_checkout",
    order: 1,
    quote: null,
  } as const;
  const banner = {
    type: "rating_banner",
    scoreMode: "live",
    minReviewsToShow: 1,
    countFormat: "exact",
    maxStars: 5,
    starStyle: "stars",
    starColor: "#FFFFFF",
    backgroundColor: "#000000",
    labelTemplate: "{count} Verified Reviews",
  } as const;
  const render = (verified: number, spec: Record<string, unknown>) =>
    renderCheckoutBlockSpec({
      ...base,
      summary: mixedCohort(verified),
      spec: { ...banner, ...spec } as typeof banner,
    });

  it.each([0, 1, 10])("builds a cohort of 100 reviews averaging 3.7 with %i verified", (count) => {
    const summary = mixedCohort(count);
    expect(summary).toMatchObject({ publishedCount: 100, verifiedCount: count });
    expect(summary.averageRating).toBe(3.7);
    expect(summary.verifiedAverageRating).toBe(count === 0 ? null : 5);
  });

  it.each([0, 1, 10])(
    "verifiedOnly false shows all 100 reviews at 3.7 with %i verified",
    (count) => {
      expect(render(count, { verifiedOnly: false })).toMatchObject({
        score: "3.7",
        label: "100 Customer Reviews",
      });
    },
  );

  it.each([0, 1, 10])(
    "an unset verifiedOnly shows all 100 reviews at 3.7 with %i verified",
    (count) => {
      expect(render(count, {})).toMatchObject({ score: "3.7", label: "100 Customer Reviews" });
    },
  );

  it.each([
    { verified: 0, min: 1, expected: null },
    { verified: 1, min: 2, expected: null },
    { verified: 10, min: 11, expected: null },
    { verified: 1, min: 1, expected: { score: "5.0", label: "1 Verified Reviews" } },
    { verified: 10, min: 10, expected: { score: "5.0", label: "10 Verified Reviews" } },
    { verified: 10, min: 2, expected: { score: "5.0", label: "10 Verified Reviews" } },
  ])(
    "verifiedOnly true with $verified verified and a minimum of $min renders $expected",
    ({ verified, min, expected }) => {
      const rendered = render(verified, { verifiedOnly: true, minReviewsToShow: min });
      if (expected === null) expect(rendered).toBeNull();
      else expect(rendered).toMatchObject(expected);
    },
  );

  it("does not fall back to all reviews when verifiedOnly is on and the verified count is under the minimum", () => {
    expect(render(1, { verifiedOnly: true, minReviewsToShow: 5 })).toBeNull();
  });
});

const profileWith = (checkoutCro: unknown) => ({
  schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
  checkoutCro,
});

const request = (slot: CheckoutBlockSlot) => ({
  slot,
  cartToken: "cart-1",
  currencyCode: "USD",
  subtotal: 5000,
  cartLines: [],
});

describe("Checkout experiments only run in pre-purchase slots", () => {
  const POST_PURCHASE = ["thank_you_after_details", "order_status_after_details"] as const;
  const calloutBlock = {
    type: "callout_banner",
    tone: "info",
    title: "Free returns",
    body: "30 days",
  } as const;
  const experimentOn = (
    slot: CheckoutBlockSlot,
    status: CheckoutCroExperimentConfig["status"] = "running",
  ): CheckoutCroExperimentConfig => ({
    experimentId: "exp-1",
    name: "Experiment",
    slot,
    status,
    winnerVariantKey: status === "concluded" ? "treatment" : null,
    variants: [
      {
        variantKey: "treatment",
        weight: 100,
        blocks: [{ id: "variant-callout", order: 1, block: calloutBlock }],
      },
    ],
  });
  const staticOn = (slot: CheckoutBlockSlot): StaticCheckoutBlockEntry => ({
    id: `static-${slot}`,
    slot,
    order: 1,
    enabled: true,
    block: calloutBlock,
  });

  it("derives the eligible slots from the slot list without the post-purchase slots", () => {
    expect(CHECKOUT_EXPERIMENT_ELIGIBLE_SLOTS).toEqual([
      "before_express_checkout",
      "after_order_summary",
      "before_pay_button",
    ]);
    expect(CHECKOUT_EXPERIMENT_ELIGIBLE_SLOTS).toEqual(
      CHECKOUT_BLOCK_SLOTS.filter((slot) => !(POST_PURCHASE as readonly string[]).includes(slot)),
    );
  });

  describe.each(CHECKOUT_BLOCK_SLOTS)("slot %s", (slot) => {
    const eligible = (CHECKOUT_EXPERIMENT_ELIGIBLE_SLOTS as readonly string[]).includes(slot);
    const verb = eligible ? "accepts" : "rejects";

    it(`the spec validator ${verb} an experiment`, () => {
      expect(isCheckoutExperimentList([experimentOn(slot)])).toBe(eligible);
      expect(isCheckoutCroConfig({ blocks: [], experiments: [experimentOn(slot, "draft")] })).toBe(
        eligible,
      );
    });

    it(`the profile validator ${verb} an experiment`, () => {
      const parsed = expect(() => parseProfile(profileWith({ experiments: [experimentOn(slot)] })));
      if (eligible) parsed.not.toThrow();
      else parsed.toThrow("profile_invalid");
    });

    it("both validators accept a static block", () => {
      const blocks = [staticOn(slot)];
      expect(isCheckoutCroConfig({ blocks, experiments: [] })).toBe(true);
      expect(parseProfile(profileWith({ blocks })).checkoutCro.blocks).toHaveLength(1);
    });
  });

  it("names the eligible slots when it rejects an experiment slot", () => {
    expect(() =>
      parseProfile(profileWith({ experiments: [experimentOn("thank_you_after_details")] })),
    ).toThrow(/profile_invalid/);
    try {
      parseProfile(profileWith({ experiments: [experimentOn("order_status_after_details")] }));
      assert.fail("expected the profile to be rejected");
    } catch (error) {
      expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).toContain(
        "before_express_checkout, after_order_summary, before_pay_button",
      );
    }
  });

  it("still loads a stored profile that holds an experiment on a post-purchase slot", () => {
    const stored = normalizeStoredProfile(
      profileWith({ experiments: [experimentOn("thank_you_after_details")] }),
    );
    expect(stored.checkoutCro.experiments[0]?.slot).toBe("thank_you_after_details");
  });

  describe("at render time", () => {
    const tenantId = "11111111-1111-4111-8111-111111111111";
    /** A pool whose one bundle read returns `checkoutCro`, with the cart already in "treatment". */
    function serviceFor(checkoutCro: CheckoutCroConfig) {
      const queries: string[] = [];
      const profile: ReviewsProfileV1 = { ...DEFAULT_REVIEWS_PROFILE, checkoutCro };
      const pool = {
        query: async (sql: string) => {
          queries.push(sql);
          return {
            rows: [
              {
                tenantId,
                lifecycleGeneration: "1",
                planTier: null,
                subscriptionStatus: null,
                profile,
                publishedCount: 0,
                verifiedCount: 0,
                ratingSum: 0,
                verifiedRatingSum: 0,
                assignments: { "exp-1": "treatment" },
                quotes: [],
              },
            ],
          };
        },
      } as unknown as pg.Pool;
      const service = createCheckoutCroService({
        pool,
        clock: { now: () => new Date("2026-12-01T09:00:00.000Z") },
        core: { exportProfile: async () => ({ profile }) as never },
        tenantSecret: () => "test-tenant-secret-32-bytes-long!!",
      });
      return { service, queries };
    }

    it.each(CHECKOUT_EXPERIMENT_ELIGIBLE_SLOTS)(
      "serves a running experiment on %s",
      async (slot) => {
        const { service } = serviceFor({
          blocks: [staticOn(slot)],
          experiments: [experimentOn(slot)],
        });
        const response = await service.renderBlocks(tenantId, request(slot));
        expect(response.blocks.map((block) => block.id)).toEqual(["variant-callout"]);
        expect(response.meta.experiment).toMatchObject({
          experimentId: "exp-1",
          variantKey: "treatment",
        });
      },
    );

    it.each(POST_PURCHASE)(
      "never serves or assigns a running experiment on %s and keeps its static blocks",
      async (slot) => {
        const { service, queries } = serviceFor({
          blocks: [staticOn(slot)],
          experiments: [experimentOn(slot)],
        });
        const response = await service.renderBlocks(tenantId, request(slot));
        expect(response.blocks.map((block) => block.id)).toEqual([`static-${slot}`]);
        expect(response.blocks[0]).not.toHaveProperty("experiment");
        expect(response.meta).not.toHaveProperty("experiment");
        expect(queries).toHaveLength(1);
      },
    );

    it.each(POST_PURCHASE)("never serves a concluded experiment winner on %s", async (slot) => {
      const { service } = serviceFor({
        blocks: [staticOn(slot)],
        experiments: [experimentOn(slot, "concluded")],
      });
      const response = await service.renderBlocks(tenantId, request(slot));
      expect(response.blocks.map((block) => block.id)).toEqual([`static-${slot}`]);
    });
  });
});
