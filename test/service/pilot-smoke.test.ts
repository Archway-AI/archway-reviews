import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  runMagicStoryPilotSmoke,
  syntheticOkendoCsv,
  syntheticPowerReviewsXml,
} from "../../scripts/pilot-smoke.ts";
import { createWorld, type World } from "../support/world.ts";

describe("Magic Story pilot cutover smoke harness (PG18)", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  it("keeps the synthetic import fixtures free of real addresses", () => {
    const now = new Date("2026-12-01T00:00:00Z");
    const emails = [
      ...syntheticOkendoCsv(now).matchAll(/[\w.+-]+@[\w.-]+/g),
      ...syntheticPowerReviewsXml(now).matchAll(/[\w.+-]+@[\w.-]+/g),
    ].map((m) => m[0]);
    expect(emails).toHaveLength(150);
    expect(emails.every((e) => e.endsWith("@example.com"))).toBe(true);
  });

  it("runs migration-to-feeds end to end and returns a structured receipt", async () => {
    const report = await runMagicStoryPilotSmoke({ pool: w.pool, clock: w.clock });

    expect(report.ok).toBe(true);
    expect(report.profile.version).toBeGreaterThan(0);
    expect(report.profile.planHash).toMatch(/^[0-9a-f]{64}$/);

    expect(report.imports.okendo).toMatchObject({
      total: 120,
      created: 120,
      publishedOnImport: 120,
    });
    expect(report.imports.powerreviewsXml).toMatchObject({
      total: 30,
      created: 30,
      publishedOnImport: 30,
    });
    expect(report.imports.reimportRejected).toBe(true);
    expect(report.imports.reviewsInDb).toBe(150);

    const { rollup } = report.productGroup;
    expect(report.productGroup.productIds).toEqual([
      "pilot-book-hardcover",
      "pilot-book-softcover",
    ]);
    expect(rollup.publishedCount).toBe(150);
    expect(rollup.averageRating).toBeCloseTo(report.productGroup.expectedAverage, 12);
    expect(rollup.groupKeys).toEqual(["pilot-book-family"]);
    for (const stars of [1, 2, 3, 4, 5] as const)
      expect(rollup.histogram[stars]).toBeGreaterThan(0);

    expect(report.checkout.carts).toBe(80);
    expect(Object.values(report.checkout.variants).reduce((a, b) => a + b, 0)).toBe(80);
    expect(report.checkout.sticky).toBe(true);
    expect(report.checkout.p95WarmRenderMs).toBeLessThan(50);
    expect(report.checkout.treatmentBlockTypes).toEqual(
      expect.arrayContaining(["rating_banner", "trust_grid", "quote_card"]),
    );
    expect(report.checkout.treatmentBlockTypes).not.toContain("control_holdout");
    expect(report.checkout.quoteMatchedProductId).toBe("pilot-book-hardcover");
    expect(report.checkout.controlHoldoutOnly).toBe(true);

    expect(report.lift.currencyCode).toBe("USD");
    expect(report.lift.controlVariantKey).toBe("control");
    expect(report.lift.variants.reduce((a, v) => a + v.sessions, 0)).toBe(80);
    const treated = report.lift.variants.filter((v) => v.variantKey !== "control");
    expect(treated.length).toBeGreaterThan(0);
    for (const v of treated) {
      expect(v.completionRate).toBeGreaterThan(0);
      expect(v.revenuePerSessionCents).toBeGreaterThan(0);
      expect(v.aovCents).toBeGreaterThan(0);
      expect(Number.isFinite(v.completionZScore)).toBe(true);
      expect(v.completionPValue).toBeGreaterThanOrEqual(0);
      expect(v.completionPValue).toBeLessThanOrEqual(1);
      expect(v.bayesianProbToBeatControl).toBeGreaterThanOrEqual(0);
      expect(v.bayesianProbToBeatControl).toBeLessThanOrEqual(1);
    }

    expect(report.feeds.google_v2_4.contentType).toContain("xml");
    expect(report.feeds.retail_syndication.reviewCount).toBe(150);
    expect(report.feeds.channelMismatchRejected).toBe(true);

    // The receipt is plain JSON: it survives a round trip unchanged.
    expect(JSON.parse(JSON.stringify(report)).tenantId).toBe(report.tenantId);
  });
});
