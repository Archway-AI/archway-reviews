import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_REVIEWS_PROFILE,
  REVIEWS_PROFILE_SCHEMA_VERSION,
  diffProfile,
  exportProfile,
  parseProfile,
  validateProfile,
  type ReviewsProfileV1,
} from "../../src/domain/reviews-profile.ts";

const TENANT_ID = "11111111-1111-4111-8111-111111111111";

const pilotFixture = JSON.parse(
  readFileSync(
    join(import.meta.dirname, "..", "..", "examples", "magic-story-pilot.reviews-profile.json"),
    "utf8",
  ),
) as unknown;

describe("reviews-profile.json domain contract", () => {
  it("parses the default profile and pilot fixture cleanly with deterministic canonical ordering", () => {
    const parsedDefault = parseProfile(DEFAULT_REVIEWS_PROFILE);
    expect(parsedDefault.schemaVersion).toBe(REVIEWS_PROFILE_SCHEMA_VERSION);
    expect(parsedDefault).toEqual(DEFAULT_REVIEWS_PROFILE);

    const parsedPilot = parseProfile(pilotFixture);
    expect(parsedPilot.checkoutCro.blocks).toHaveLength(2);
    expect(parsedPilot.checkoutCro.experiments).toHaveLength(1);

    const exported = exportProfile(TENANT_ID, 1, parsedPilot);
    const noopPlan = diffProfile(exported, exported.profile);
    expect(noopPlan.changes).toEqual([]);
    expect(JSON.stringify(noopPlan.desired)).toBe(JSON.stringify(exported.profile));
  });

  it("canonicalizes array ordering so shuffled equivalent profiles produce identical JSON and zero diff", () => {
    const base = parseProfile(pilotFixture);
    const shuffled: ReviewsProfileV1 = {
      ...base,
      requestPolicy: {
        ...base.requestPolicy,
        excludedProductIds: ["prod-z", "prod-a", "prod-m"],
      },
      checkoutCro: {
        blocks: base.checkoutCro.blocks.toReversed(),
        experiments: base.checkoutCro.experiments.map((exp) => ({
          ...exp,
          variants: exp.variants.toReversed(),
        })),
      },
    };
    const canonical = parseProfile(shuffled);
    expect(canonical.requestPolicy.excludedProductIds).toEqual(["prod-a", "prod-m", "prod-z"]);
    expect(canonical.checkoutCro.blocks.map((b) => b.id)).toEqual([
      "pilot-reviews-banner",
      "pilot-trust-highlights",
    ]);
    expect(canonical.checkoutCro.experiments[0]?.variants.map((v) => v.variantKey)).toEqual([
      "control",
      "product_quote",
      "rating_banner_only",
      "rating_plus_trust_grid",
    ]);

    const current = exportProfile(TENANT_ID, 1, canonical);
    expect(diffProfile(current, shuffled).changes).toEqual([]);
  });

  it("refuses FTC 16 CFR 465 forbidden signals in both publishPolicy and requestPolicy", () => {
    expect(() =>
      validateProfile({
        schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
        publishPolicy: { checks: { sentiment: true } },
      }),
    ).toThrow("policy_names_forbidden_signal");

    expect(() =>
      validateProfile({
        schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
        requestPolicy: { skipRefundedOrders: true },
      }),
    ).toThrow("policy_names_forbidden_signal");

    expect(() =>
      validateProfile({
        schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
        requestPolicy: { minSatisfactionScore: 4 },
      }),
    ).toThrow("policy_names_forbidden_signal");
  });

  it("refuses plaintext secrets, tokens, or PII in profiles while permitting named secret slots", () => {
    for (const bad of [
      {
        schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
        host: { apiKey: "abc" },
      },
      {
        schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
        host: {
          secretSlots: {
            hostClientSecretSlot: "shpat_1234567890abcdef",
          },
        },
      },
      {
        schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
        host: {
          secretSlots: {
            checkoutSigningSecretSlot: "whsec_rawsecret",
          },
        },
      },
      {
        schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
        requestPolicy: {
          senderName: "Bearer sk_live_abc123",
        },
      },
      {
        schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
        requestPolicy: {
          customerEmail: "alice@example.com",
        },
      },
    ]) {
      expect(() => validateProfile(bad)).toThrow();
    }
  });

  it("enforces CAN-SPAM postal address & sender name before requests can be enabled", () => {
    expect(() =>
      validateProfile({
        schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
        requestPolicy: { enabled: true, postalAddress: null, senderName: "Shop" },
      }),
    ).toThrow("profile_invalid");

    expect(() =>
      validateProfile({
        schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
        requestPolicy: {
          enabled: true,
          postalAddress: "123 Main St, Austin, TX 78701",
          senderName: "Shop",
        },
      }),
    ).not.toThrow();
  });

  it("locks widgets defaultSort to most_recent and store review JSON-LD to false", () => {
    expect(() =>
      validateProfile({
        schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
        widgets: { defaultSort: "highest_rating" },
      }),
    ).toThrow("profile_invalid");

    expect(() =>
      validateProfile({
        schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
        widgets: { richSnippetsStoreReviewsJsonLd: true },
      }),
    ).toThrow("profile_invalid");
  });

  it("enforces checkoutCro block schema, hex colors, experiment weight sum = 100, and single running experiment per slot", () => {
    expect(() =>
      validateProfile({
        schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
        checkoutCro: {
          blocks: [
            {
              id: "bad-hex",
              slot: "before_express_checkout",
              order: 1,
              enabled: true,
              block: {
                type: "rating_banner",
                scoreMode: "live",
                maxStars: 5,
                starStyle: "trustpilot",
                starColor: "red; background:url(javascript:alert(1))",
                labelTemplate: "Average Rating",
                backgroundColor: "#162447",
              },
            },
          ],
        },
      }),
    ).toThrow("profile_invalid");

    expect(() =>
      validateProfile({
        schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
        checkoutCro: {
          experiments: [
            {
              experimentId: "exp_bad_weights",
              name: "Bad Weights",
              slot: "before_express_checkout",
              status: "running",
              winnerVariantKey: null,
              variants: [
                {
                  variantKey: "control",
                  weight: 50,
                  blocks: [{ id: "b1", order: 1, block: { type: "control_holdout" } }],
                },
                {
                  variantKey: "treatment",
                  weight: 40,
                  blocks: [{ id: "b2", order: 1, block: { type: "control_holdout" } }],
                },
              ],
            },
          ],
        },
      }),
    ).toThrow("profile_invalid");

    // Two running experiments on the same slot must be rejected
    expect(() =>
      validateProfile({
        schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
        checkoutCro: {
          experiments: [
            {
              experimentId: "exp_a",
              name: "A",
              slot: "before_express_checkout",
              status: "running",
              winnerVariantKey: null,
              variants: [
                {
                  variantKey: "control",
                  weight: 100,
                  blocks: [{ id: "a1", order: 1, block: { type: "control_holdout" } }],
                },
              ],
            },
            {
              experimentId: "exp_b",
              name: "B",
              slot: "before_express_checkout",
              status: "running",
              winnerVariantKey: null,
              variants: [
                {
                  variantKey: "control",
                  weight: 100,
                  blocks: [{ id: "b1", order: 1, block: { type: "control_holdout" } }],
                },
              ],
            },
          ],
        },
      }),
    ).toThrow("profile_invalid");
  });
});
