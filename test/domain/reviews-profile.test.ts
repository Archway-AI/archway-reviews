import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_REVIEWS_PROFILE,
  REVIEWS_PROFILE_SCHEMA_VERSION,
  canonicalJson,
  diffProfile,
  exportProfile,
  normalizeStoredProfile,
  parseProfile,
  validateProfile,
  type ReviewsProfileV1,
} from "../../src/domain/reviews-profile.ts";

const TENANT_ID = "11111111-1111-4111-8111-111111111111";
const schema = JSON.parse(
  readFileSync(join(import.meta.dirname, "../../schemas/reviews-profile.v1.schema.json"), "utf8"),
);

const pilotFixture = JSON.parse(
  readFileSync(
    join(import.meta.dirname, "..", "..", "examples", "magic-story-pilot.reviews-profile.json"),
    "utf8",
  ),
) as unknown;

function withIcon(url: string, alt = "Shipping") {
  return parseProfile({
    ...DEFAULT_REVIEWS_PROFILE,
    checkoutCro: {
      blocks: [
        {
          id: "trust",
          slot: "before_express_checkout",
          enabled: true,
          order: 1,
          block: {
            type: "trust_grid",
            columns: 2,
            items: [
              { icon: { url, alt }, title: "Shipping", subtitle: "Fast" },
              { icon: "star", title: "Support", subtitle: "Friendly" },
            ],
          },
        },
      ],
    },
  });
}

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

  it("orders JSON keys and checkout identifiers by code unit, including mixed case", () => {
    expect(canonicalJson({ a: 1, Z: 2 })).toBe('{"Z":2,"a":1}');
    const ids = ["a", "Z"];
    const blocks = ids.map((id) => ({ id, order: 1, block: { type: "control_holdout" } }));
    const slot = "before_express_checkout";
    const profile = parseProfile({
      schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
      checkoutCro: {
        blocks: blocks.map((block) => ({ ...block, slot, enabled: true })),
        experiments: ids.map((experimentId) => ({
          experimentId,
          name: experimentId,
          slot,
          status: "draft",
          variants: ids.map((variantKey) => ({ variantKey, weight: 50, blocks })),
        })),
      },
    });
    const { blocks: sorted, experiments } = profile.checkoutCro;
    expect(sorted.map((b) => b.id)).toEqual(["Z", "a"]);
    expect(experiments.map((e) => e.experimentId)).toEqual(["Z", "a"]);
    expect(experiments[0]?.variants.map((v) => v.variantKey)).toEqual(["Z", "a"]);
    expect(experiments[0]?.variants[0]?.blocks.map((b) => b.id)).toEqual(["Z", "a"]);
  });

  it("allows literal merchant details and product IDs while checking nested request rules", () => {
    const requestPolicy = {
      senderName: "North Star Books",
      senderDomain: "star.example",
      postalAddress: "123 Star Ave",
      excludedProductIds: ["star-book"],
    };
    expect(parseProfile({ ...DEFAULT_REVIEWS_PROFILE, requestPolicy }).requestPolicy).toMatchObject(
      requestPolicy,
    );
    expect(() =>
      parseProfile({
        ...DEFAULT_REVIEWS_PROFILE,
        requestPolicy: { ...requestPolicy, rules: [{ tag: "five-stars" }] },
      }),
    ).toThrow("policy_names_forbidden_signal");
  });

  it.each(["https://alice@example.com", "https://:pass@example.com"])(
    "rejects storefront userinfo in %s",
    (storefrontBaseUrl) => {
      expect(() =>
        parseProfile({ ...DEFAULT_REVIEWS_PROFILE, host: { storefrontBaseUrl } }),
      ).toThrow("profile_invalid");
    },
  );

  it("preserves icon paths and query strings", () => {
    const url = "https://cdn.example/icons/?size=32&v=a%2Fb";
    expect(withIcon(url).checkoutCro.blocks[0]?.block).toMatchObject({
      items: [{ icon: { url } }, {}],
    });
  });

  it.each([
    "http://cdn.example/icon",
    "https://user:pass@cdn.example/icon",
    "https://cdn.example/icon#part",
    "https://cdn.example/icon#",
    "https://cdn.example/ic\non",
  ])("rejects invalid icon URL %j", (url) => {
    expect(() => withIcon(url)).toThrow("profile_invalid");
  });

  it.each([
    { scoreMode: "fixed" },
    { fallbackScore: "4.9" },
    { minReviewsToShow: 0 },
    { labelTemplate: "Verified Reviews" },
    { labelTemplate: "50,000+ Verified Reviews" },
    { labelTemplate: "{count} Reviews. Rated 5 stars" },
    ...["４.９", "٤٫٩", "⁵", "①", "Ⅴ", "㋀"].map((value) => ({
      labelTemplate: `{count} Reviews. Rated ${value} stars`,
    })),
  ])("rejects static rating banner claims %j", (override) => {
    const { checkoutCro } = parseProfile(pilotFixture);
    const blocks = checkoutCro.blocks.map((entry) =>
      entry.block.type === "rating_banner"
        ? { ...entry, block: { ...entry.block, ...override } }
        : entry,
    );
    expect(() => parseProfile({ ...DEFAULT_REVIEWS_PROFILE, checkoutCro: { blocks } })).toThrow(
      "profile_invalid",
    );
  });

  it("upgrades stored experiment banners without changing the original proposal", () => {
    const banner = parseProfile(pilotFixture).checkoutCro.blocks[0]?.block;
    const block = {
      ...banner,
      scoreMode: "fixed",
      fallbackScore: "4.9",
      minReviewsToShow: 0,
      labelTemplate: "{count} reviews · Ⅴ stars",
    };
    const variant = {
      variantKey: "treatment",
      weight: 100,
      blocks: [{ id: "rating", order: 1, block }],
    };
    const experiment = {
      experimentId: "test",
      name: "Test",
      slot: "before_pay_button",
      status: "draft",
      variants: [variant],
    };
    const legacy = {
      schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
      checkoutCro: { experiments: [experiment] },
    };
    const { experiments } = normalizeStoredProfile(legacy).checkoutCro;
    expect(experiments[0]?.variants[0]?.blocks[0]?.block).toEqual({
      ...banner,
      labelTemplate: "{count} reviews",
    });
    expect(() => parseProfile(legacy)).toThrow("profile_invalid");
  });

  it("requires a count placeholder and rejects literal numerals in the published schema", () => {
    const banner = schema.$defs.checkoutBlockSpec.oneOf[1];
    const { pattern } = banner.properties.labelTemplate;
    expect(banner.properties).not.toHaveProperty("fallbackScore");
    for (const flags of ["", "u"]) {
      const regex = new RegExp(pattern, flags);
      expect("{count} Reviews · {score} stars").toMatch(regex);
      expect("Reviews").not.toMatch(regex);
      expect("4.9 stars · {count} Reviews").not.toMatch(regex);
    }
    const unicode = new RegExp(pattern, "u");
    for (const numeral of ["４.９", "٤٫٩", "⁵", "①", "Ⅴ"]) {
      expect(`${numeral} stars · {count} Reviews`).not.toMatch(unicode);
    }
  });

  it("rejects email addresses embedded in checkout display text and templates", () => {
    const copy = "{count} Reviews. Contact alice+shop@example.com for help";
    expect(() => withIcon("https://cdn.example/icon", copy)).toThrow("profile_invalid");
    const base = parseProfile(pilotFixture);
    const blocks = base.checkoutCro.blocks.map((entry) =>
      entry.block.type === "rating_banner"
        ? { ...entry, block: { ...entry.block, labelTemplate: copy } }
        : entry,
    );
    expect(() => parseProfile({ ...base, checkoutCro: { blocks } })).toThrow("profile_invalid");
  });

  it("requires a non-null winner only for concluded experiments in the published schema", () => {
    const experiment = schema.properties.checkoutCro.properties.experiments.items;
    expect(experiment.required).not.toContain("winnerVariantKey");
    expect(experiment.properties.winnerVariantKey.type).toContain("null");
    expect(experiment.if.properties.status.const).toBe("concluded");
    expect(experiment.then.required).toContain("winnerVariantKey");
    expect(experiment.then.properties.winnerVariantKey.type).toBe("string");
  });

  it("round-trips optional verified-only banners and explicit holdout flags", () => {
    const { blocks, experiments } = parseProfile(pilotFixture).checkoutCro;
    const input = (verifiedOnly: unknown, isHoldout: unknown) => ({
      ...DEFAULT_REVIEWS_PROFILE,
      checkoutCro: {
        blocks: [{ ...blocks[0], block: { ...blocks[0]?.block, verifiedOnly } }],
        experiments: experiments.map((exp) => ({
          ...exp,
          variants: exp.variants.map((v) => ({
            ...v,
            isHoldout: v.variantKey === "control" ? isHoldout : false,
          })),
        })),
      },
    });
    expect(parseProfile(input(false, true)).checkoutCro).toEqual(input(false, true).checkoutCro);
    expect(() => parseProfile(input("false", true))).toThrow("profile_invalid");
    expect(() => parseProfile(input(false, 1))).toThrow("profile_invalid");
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
                labelTemplate: "{count} Reviews",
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
