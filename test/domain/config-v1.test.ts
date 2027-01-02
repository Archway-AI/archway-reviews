import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  REVIEWS_CONFIG_SCHEMA_ID,
  REVIEWS_CONFIG_SCHEMA_VERSION,
  canonicalizeReviewsConfigV1,
  createDefaultReviewsConfigV1,
  diffReviewsConfigV1,
  fromReviewsProfileV1,
  getReviewsConfigJsonSchema,
  mergeReviewsConfigOverlay,
  parseExpectedRevisionValue,
  parseIdempotencyKeyValue,
  parsePlanHashValue,
  revisionForConfigDocument,
  toReviewsProfileV1,
  validateReviewsConfigV1,
  type ProductReviewGroupConfigV1,
  type ReviewsConfigDocumentV1,
} from "../../src/domain/config-v1.ts";
import {
  CHECKOUT_BLOCK_SLOTS,
  CHECKOUT_EXPERIMENT_ELIGIBLE_SLOTS,
} from "../../src/domain/checkout-cro-spec.ts";
import { REVIEWS_PROFILE_SCHEMA_VERSION } from "../../src/domain/reviews-profile.ts";

type SlotEnumSchema = {
  blocks: { items: { properties: { slot: { enum: string[] } } } };
  experiments: { items: { properties: { slot: { enum: string[] } } } };
};

function readPublishedSchema(file: string): Record<string, unknown> {
  return JSON.parse(
    readFileSync(join(import.meta.dirname, "..", "..", "schemas", file), "utf8"),
  ) as Record<string, unknown>;
}

function fullFixtureInput() {
  return {
    schema: REVIEWS_CONFIG_SCHEMA_ID,
    schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
    resources: {
      host: {
        kind: "shopify" as const,
        shop_domain: "northwind-goods.myshopify.com",
        deployment: "production",
        storefront_base_url: "https://northwind-goods.example",
        secrets: {
          host_client_secret: { $secretRef: "env:REVIEWS_SHOPIFY_CLIENT_SECRET" },
          checkout_signing_secret: { $secretRef: "env:REVIEWS_CHECKOUT_SIGNING_SECRET" },
          revalidate_secret: { $secretRef: "custody:reviews/storefront-revalidate" },
        },
      },
      publish_policy: {
        checks: {
          profanity: true,
          personal_info: true,
          spam_links: true,
          duplicate: true,
        },
        auto_publish_clean: false,
        decision_sla_hours: 36,
        deadline_days: 10,
      },
      request_policy: {
        enabled: true,
        delay_basis: "delivered" as const,
        delay_days: 5,
        fallback_days: 12,
        reminders: 1,
        reminder_delay_days: 6,
        dedup_window_days: 14,
        max_products_per_request: 5,
        consent_mode: "subscribed_only" as const,
        excluded_product_ids: ["sku-gift-card", "sku-sample"],
        sender_name: "Northwind Goods",
        sender_domain: "mail.northwind-goods.example",
        postal_address: "200 Harbor Way, Suite 400, Portland, OR 97201, USA",
        sender_adapter: "capture" as const,
      },
      widgets: {
        default_sort: "most_recent" as const,
        page_size: 12,
        show_verified_badge: true,
        show_photos: true,
        rich_snippets_product_json_ld: true,
        rich_snippets_store_reviews_json_ld: false as const,
        metafield_sync_enabled: true,
      },
      checkout_cro: {
        blocks: [
          {
            id: "checkout-rating-banner",
            slot: "before_express_checkout" as const,
            order: 1,
            enabled: true,
            block: {
              type: "rating_banner" as const,
              scoreMode: "live" as const,
              minReviewsToShow: 10,
              countFormat: "rounded_floor_plus" as const,
              countFloorStep: 100,
              maxStars: 5 as const,
              starStyle: "stars" as const,
              starColor: "#00B67A" as const,
              labelTemplate: "{score} from {count} verified reviews",
              backgroundColor: "#14213D" as const,
              textColor: "#FFFFFF" as const,
            },
          },
        ],
        experiments: [],
      },
      incentive_program: {
        enabled: true,
        reward_type: "percentage_off" as const,
        reward_value: 15,
        currency_code: null,
        min_order_cents: 5000,
        code_prefix: "NORTHWIND",
        expires_in_days: 30,
        require_media: false,
        disclosure_text:
          "Reviewer received a thank-you coupon for 15% off after submitting an honest review (equal reward for all ratings).",
      },
      product_review_groups: [
        {
          group_key: "mug-family",
          scope: "sku_family",
          title: "Ceramic Mug Colorways",
          members: [
            { product_id: "mug-sage", role: "variant" },
            { product_id: "mug-clay", role: "primary" },
          ],
        },
        {
          group_key: "gift-bundle",
          scope: "bundle",
          title: "Morning Coffee Bundle",
          members: [
            { product_id: "bundle-morning", role: "primary" },
            { product_id: "mug-clay", role: "bundle_component" },
          ],
        },
      ] as ProductReviewGroupConfigV1[],
      outbound_webhooks: [
        {
          key: "crm-events",
          url: "https://hooks.northwind-goods.example/reviews",
          topics: ["review.published" as const, "incentive.issued" as const],
          enabled: true,
          signing_secret_ref: { $secretRef: "env:NORTHWIND_WEBHOOK_SECRET" },
        },
      ],
      retail_syndication_targets: [
        {
          partner: "walmart" as const,
          channel: "retail_syndication" as const,
          transport: "https_push" as const,
          endpoint_url: "https://syndication.walmart-partner.example/v1/reviews",
          partner_account_id: "nw-acct-42",
          auth_header_name: "x-api-key",
          auth_secret_ref: { $secretRef: "env:WALMART_SYNDICATION_TOKEN" },
          enabled: true,
        },
      ],
    },
  };
}

describe("archway.reviews.config.v1 pure domain engine", () => {
  it("computes deterministic content_sha256 and cfg_ revision regardless of key or collection order", () => {
    const a = canonicalizeReviewsConfigV1(fullFixtureInput());
    const reordered = fullFixtureInput();
    reordered.resources.product_review_groups =
      reordered.resources.product_review_groups.toReversed();
    const secondGroup = reordered.resources.product_review_groups[1]!;
    reordered.resources.product_review_groups[1] = {
      ...secondGroup,
      members: secondGroup.members.toReversed(),
    };
    reordered.resources.request_policy.excluded_product_ids = ["sku-sample", "sku-gift-card"];
    reordered.resources.outbound_webhooks[0]!.topics = ["incentive.issued", "review.published"];
    const b = canonicalizeReviewsConfigV1(reordered);

    expect(a.schema).toBe(REVIEWS_CONFIG_SCHEMA_ID);
    expect(a.schema_version).toBe("1");
    expect(a.content_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(a.content_sha256).toBe(b.content_sha256);
    expect(revisionForConfigDocument(a)).toBe(`cfg_${a.content_sha256.slice(0, 16)}`);
    expect(a.resources.product_review_groups.map((g) => g.group_key)).toEqual([
      "gift-bundle",
      "mug-family",
    ]);
    expect(a.resources.product_review_groups[1]!.members.map((m) => m.product_id)).toEqual([
      "mug-clay",
      "mug-sage",
    ]);
    expect(a.resources.outbound_webhooks[0]!.topics).toEqual([
      "incentive.issued",
      "review.published",
    ]);
  });

  it("rejects unknown fields strictly instead of stripping them", () => {
    const withExtraTop = { ...fullFixtureInput(), unexpected_top: true };
    expect(validateReviewsConfigV1(withExtraTop)).toMatchObject({
      valid: false,
      issues: expect.arrayContaining([expect.objectContaining({ code: "UNKNOWN_KEY" })]),
    });

    const fixture = fullFixtureInput();
    const withExtraResource = {
      ...fixture,
      resources: { ...fixture.resources, ui_only_flag: true },
    };
    expect(validateReviewsConfigV1(withExtraResource)).toMatchObject({
      valid: false,
      issues: expect.arrayContaining([
        expect.objectContaining({ code: "UNKNOWN_KEY", path: "resources.ui_only_flag" }),
      ]),
    });

    const withExtraWebhookField = fullFixtureInput();
    (withExtraWebhookField.resources.outbound_webhooks[0] as Record<string, unknown>).extra = 1;
    expect(validateReviewsConfigV1(withExtraWebhookField)).toMatchObject({
      valid: false,
      issues: expect.arrayContaining([expect.objectContaining({ code: "UNKNOWN_KEY" })]),
    });
  });

  it("rejects raw secrets, invalid $secretRef values, SSRF URLs, and FTC rating-gated rules", () => {
    const fakeShopifyToken = ["shpat", "abcdef1234567890abcdef"].join("_");
    const fakeWebhookSecret = ["whsec", "abcdef1234567890abcdef"].join("_");
    const fakeStripeSecret = ["sk", "live", "abcdef1234567890"].join("_");
    const fakePem = [
      ["---", "--", "BEG", "IN"].join(""),
      ["PRI", "VATE"].join(""),
      ["KEY", "---", "--"].join(""),
    ].join(" ");

    for (const secret of [fakeShopifyToken, fakeWebhookSecret, fakeStripeSecret, fakePem]) {
      const bad = fullFixtureInput();
      bad.resources.host.secrets.host_client_secret = { $secretRef: secret };
      const res = validateReviewsConfigV1(bad);
      expect(res.valid).toBe(false);
      expect(res.issues.some((i) => i.code === "RAW_SECRET_FORBIDDEN")).toBe(true);
    }

    const badRef = fullFixtureInput();
    badRef.resources.outbound_webhooks[0]!.signing_secret_ref = { $secretRef: "plain-not-a-ref" };
    expect(validateReviewsConfigV1(badRef)).toMatchObject({
      valid: false,
      issues: expect.arrayContaining([expect.objectContaining({ code: "INVALID_SECRET_REF" })]),
    });

    const ssrfWebhook = fullFixtureInput();
    ssrfWebhook.resources.outbound_webhooks[0]!.url = "https://127.0.0.1/internal";
    expect(validateReviewsConfigV1(ssrfWebhook).valid).toBe(false);

    const ratingGatedIncentive = fullFixtureInput();
    ratingGatedIncentive.resources.incentive_program.disclosure_text =
      "Coupon only for 5 star positive reviews.";
    expect(validateReviewsConfigV1(ratingGatedIncentive).valid).toBe(false);

    const ratingGatedPolicy = {
      schema: REVIEWS_CONFIG_SCHEMA_ID,
      schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
      resources: {
        publish_policy: {
          checks: { sentiment: true },
        },
      },
    };
    expect(validateReviewsConfigV1(ratingGatedPolicy)).toMatchObject({
      valid: false,
      issues: expect.arrayContaining([expect.objectContaining({ code: "FORBIDDEN_SIGNAL" })]),
    });
  });

  it("adapts legacy archway.reviews.profile.v1 and legacy publish_policy inputs bidirectionally", () => {
    const legacyProfile = {
      schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
      host: {
        kind: "commerce" as const,
        shopDomain: "legacy-books.example",
        deployment: "staging",
        storefrontBaseUrl: "https://legacy-books.example",
        secretSlots: {
          hostClientSecretSlot: "COMMERCE_CLIENT_SECRET",
          checkoutSigningSecretSlot: "CHECKOUT_SECRET",
          revalidateSecretSlot: null,
        },
      },
      publishPolicy: {
        deadline_days: 7,
      },
    };

    const validated = validateReviewsConfigV1(legacyProfile);
    expect(validated.valid).toBe(true);
    expect(validated.adapted_from).toBe("archway.reviews.profile.v1");
    expect(validated.canonical!.resources.host).toEqual({
      kind: "commerce",
      shop_domain: "legacy-books.example",
      deployment: "staging",
      storefront_base_url: "https://legacy-books.example",
      secrets: {
        host_client_secret: { $secretRef: "env:COMMERCE_CLIENT_SECRET" },
        checkout_signing_secret: { $secretRef: "env:CHECKOUT_SECRET" },
        revalidate_secret: null,
      },
    });
    expect(validated.canonical!.resources.publish_policy.deadline_days).toBe(7);

    // Bidirectional conversion preserves profile fields
    const roundTrippedProfile = toReviewsProfileV1(validated.canonical!);
    expect(roundTrippedProfile.host.secretSlots.hostClientSecretSlot).toBe(
      "COMMERCE_CLIENT_SECRET",
    );
    expect(roundTrippedProfile.publishPolicy.deadline_days).toBe(7);

    const backToV1 = fromReviewsProfileV1(roundTrippedProfile);
    expect(backToV1.resources.host).toEqual(validated.canonical!.resources.host);

    // Legacy review-config.ts publish_policy input
    const legacyPolicyDoc = {
      schema: "archway.reviews.config.v1",
      publish_policy: { checks: { spam_links: false }, deadline_days: 6 },
    };
    const legacyPolicyResult = validateReviewsConfigV1(legacyPolicyDoc);
    expect(legacyPolicyResult.valid).toBe(true);
    expect(legacyPolicyResult.adapted_from).toBe("archway.reviews.config.v1#legacy-publish-policy");
    expect(legacyPolicyResult.canonical!.resources.publish_policy.checks.spam_links).toBe(false);
    expect(legacyPolicyResult.canonical!.resources.publish_policy.deadline_days).toBe(6);
  });

  it("deep-merges overlays, replaces $secretRef atomically, and blocks prototype pollution", () => {
    const base = canonicalizeReviewsConfigV1(fullFixtureInput());
    const overlay = {
      resources: {
        host: {
          deployment: "staging",
          secrets: {
            revalidate_secret: { $secretRef: "env:STAGING_REVALIDATE_SECRET" },
          },
        },
        request_policy: {
          enabled: false,
        },
      },
    };
    const merged = mergeReviewsConfigOverlay(base, overlay);
    const validated = validateReviewsConfigV1(merged);
    expect(validated.valid).toBe(true);
    expect(validated.canonical!.resources.host.deployment).toBe("staging");
    expect(validated.canonical!.resources.host.shop_domain).toBe("northwind-goods.myshopify.com");
    expect(validated.canonical!.resources.host.secrets.revalidate_secret).toEqual({
      $secretRef: "env:STAGING_REVALIDATE_SECRET",
    });
    expect(validated.canonical!.resources.host.secrets.host_client_secret).toEqual({
      $secretRef: "env:REVIEWS_SHOPIFY_CLIENT_SECRET",
    });
    expect(validated.canonical!.resources.request_policy.enabled).toBe(false);
    expect(validated.canonical!.resources.request_policy.sender_name).toBe("Northwind Goods");

    const pollutedOverlay = JSON.parse('{"__proto__":{"polluted":true}}') as Record<
      string,
      unknown
    >;
    expect(() => mergeReviewsConfigOverlay(base, pollutedOverlay)).toThrow(/prototype/i);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    const ctorOverlay = { resources: { constructor: { prototype: { hacked: true } } } };
    expect(() => mergeReviewsConfigOverlay(base, ctorOverlay)).toThrow(/prototype/i);
  });

  it("preserves omitted sections on partial edits, tracks unmanaged items, and computes risk + plan_hash", () => {
    const current: ReviewsConfigDocumentV1 = canonicalizeReviewsConfigV1(fullFixtureInput());

    // Partial edit touching ONLY publish_policy.deadline_days
    const partial = {
      schema: REVIEWS_CONFIG_SCHEMA_ID,
      schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
      resources: {
        publish_policy: { deadline_days: 5 },
      },
    };
    const partialPlan = diffReviewsConfigV1(current, partial, { prune: false });
    expect(partialPlan.has_changes).toBe(true);
    expect(partialPlan.in_sync).toBe(false);
    expect(partialPlan.plan_hash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(partialPlan.summary.update).toBe(1);
    expect(partialPlan.summary.delete).toBe(0);
    expect(partialPlan.unmanaged).toEqual([]);
    expect(partialPlan.desired.resources.incentive_program).toEqual(
      current.resources.incentive_program,
    );
    expect(partialPlan.desired.resources.product_review_groups).toEqual(
      current.resources.product_review_groups,
    );
    expect(partialPlan.desired.resources.outbound_webhooks).toEqual(
      current.resources.outbound_webhooks,
    );
    expect(partialPlan.desired.resources.retail_syndication_targets).toEqual(
      current.resources.retail_syndication_targets,
    );

    // Removing one group with prune=false reports it as unmanaged without deleting
    const oneGroupDesired = fullFixtureInput();
    oneGroupDesired.resources.product_review_groups = [
      oneGroupDesired.resources.product_review_groups[0]!,
    ];
    const noPrunePlan = diffReviewsConfigV1(current, oneGroupDesired, { prune: false });
    expect(noPrunePlan.unmanaged).toEqual(["product_review_groups:gift-bundle"]);
    expect(noPrunePlan.summary.delete).toBe(0);
    expect(noPrunePlan.in_sync).toBe(true);

    // Same diff with prune=true schedules delete and elevates risk
    const prunePlan = diffReviewsConfigV1(current, oneGroupDesired, { prune: true });
    expect(prunePlan.summary.delete).toBe(1);
    expect(prunePlan.has_changes).toBe(true);
    expect(prunePlan.risk.level).toBe("high");
    expect(prunePlan.plan_hash).not.toBe(noPrunePlan.plan_hash);

    // Weakening moderation (auto_publish_clean=true + disabling spam_links) elevates risk to high
    const weakMod = diffReviewsConfigV1(current, {
      schema: REVIEWS_CONFIG_SCHEMA_ID,
      schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
      resources: {
        publish_policy: {
          auto_publish_clean: true,
          checks: { spam_links: false },
        },
      },
    });
    expect(weakMod.risk.level).toBe("high");
    expect(weakMod.risk.reasons.length).toBeGreaterThanOrEqual(2);

    // Empty 2nd diff reports in_sync: true
    const samePlan = diffReviewsConfigV1(current, current);
    expect(samePlan.in_sync).toBe(true);
    expect(samePlan.has_changes).toBe(false);
    expect(samePlan.summary).toMatchObject({ create: 0, update: 0, delete: 0 });
  });

  it("emits a Draft 2020-12 JSON Schema covering all 10 domains and $secretRef", () => {
    const schema = getReviewsConfigJsonSchema();
    expect(schema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
    expect(schema.properties.schema.const).toBe(REVIEWS_CONFIG_SCHEMA_ID);
    expect(schema.properties.schema_version.const).toBe("1");
    expect(Object.keys(schema.properties.resources.properties).toSorted()).toEqual([
      "checkout_cro",
      "ecosystem_integrations",
      "host",
      "incentive_program",
      "outbound_webhooks",
      "product_review_groups",
      "publish_policy",
      "request_policy",
      "retail_syndication_targets",
      "widgets",
    ]);
    expect(schema.$defs.SecretRef).toBeDefined();

    const committed = JSON.parse(
      readFileSync(
        join(import.meta.dirname, "..", "..", "schemas", "reviews-config.v1.schema.json"),
        "utf8",
      ),
    ) as unknown;
    expect(committed).toEqual(schema);

    const def = createDefaultReviewsConfigV1("shopify");
    expect(def.resources.host.kind).toBe("shopify");
    expect(def.content_sha256).toMatch(/^[0-9a-f]{64}$/);

    // NIT-3: experiments[].variants[].blocks[].id enforces slug pattern in JSON Schema
    const expVariantBlockId =
      schema.properties.resources.properties.checkout_cro.properties.experiments.items.properties
        .variants.items.properties.blocks.items.properties.id;
    expect(expVariantBlockId.pattern).toBe(
      schema.properties.resources.properties.checkout_cro.properties.blocks.items.properties.id
        .pattern,
    );
    expect(expVariantBlockId.pattern).toBe("^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$");
  });

  it("publishes Checkout experiment slot enums that match runtime validation exactly", () => {
    const configSchema = readPublishedSchema("reviews-config.v1.schema.json") as {
      properties: { resources: { properties: { checkout_cro: { properties: SlotEnumSchema } } } };
    };
    const profileSchema = readPublishedSchema("reviews-profile.v1.schema.json") as {
      properties: { checkoutCro: { properties: SlotEnumSchema } };
    };
    const checkoutSchemas = [
      configSchema.properties.resources.properties.checkout_cro.properties,
      profileSchema.properties.checkoutCro.properties,
      getReviewsConfigJsonSchema().properties.resources.properties.checkout_cro.properties,
    ];
    for (const checkout of checkoutSchemas) {
      expect(checkout.experiments.items.properties.slot.enum).toEqual([
        ...CHECKOUT_EXPERIMENT_ELIGIBLE_SLOTS,
      ]);
      expect(checkout.experiments.items.properties.slot.enum).not.toContain(
        "thank_you_after_details",
      );
      expect(checkout.experiments.items.properties.slot.enum).not.toContain(
        "order_status_after_details",
      );
      expect(checkout.blocks.items.properties.slot.enum).toEqual([...CHECKOUT_BLOCK_SLOTS]);
    }
  });

  it("enforces strict precondition parsers, URL/SSRF/secret/depth guards, FTC incentive rating gate, and merged webhook limit", () => {
    // P0-1: Strict precondition parsers fail closed on empty, whitespace, quoted-empty, wildcard, malformed
    for (const badRev of [
      "",
      "   ",
      '""',
      'W/""',
      '"   "',
      "*",
      "cfg_short",
      "cfg_ZZZZZZZZZZZZZZZZ",
      123,
    ]) {
      expect(parseExpectedRevisionValue(badRev).ok).toBe(false);
    }
    expect(parseExpectedRevisionValue('"cfg_0123456789abcdef"')).toEqual({
      ok: true,
      value: "cfg_0123456789abcdef",
    });
    expect(parseExpectedRevisionValue('W/"cfg_0123456789abcdef"')).toEqual({
      ok: true,
      value: "cfg_0123456789abcdef",
    });

    for (const badHash of ["", "   ", "sha256:short", "md5:" + "0".repeat(64), null]) {
      expect(parsePlanHashValue(badHash).ok).toBe(false);
    }
    expect(parsePlanHashValue(`sha256:${"a".repeat(64)}`).ok).toBe(true);

    for (const badIdem of ["", "   ", "bad\nkey", "bad\x00key", "x".repeat(257), 42]) {
      expect(parseIdempotencyKeyValue(badIdem).ok).toBe(false);
    }
    expect(parseIdempotencyKeyValue("  idem-ok-1  ")).toEqual({ ok: true, value: "idem-ok-1" });

    // P1-6 & P1-R1: Embedded URL credentials across schemes & Bearer/Basic credentials rejected
    for (const badSecret of [
      "postgres://admin:superpass@db.example/reviews",
      "redis://default:secretpw@cache.example:6379",
      "https://user:pass123@hooks.example/path",
      "Authorization: Bearer tok123",
      "Authorization: Basic abc12345",
      "Bearer tok_1234567890",
      "Basic dXNlcjpwYXNz",
      "Basic YWRtaW46cGFzcw==",
    ]) {
      const doc = fullFixtureInput();
      doc.resources.request_policy.sender_name = badSecret;
      const res = validateReviewsConfigV1(doc);
      expect(res.valid).toBe(false);
      expect(res.issues.some((i) => i.code === "RAW_SECRET_FORBIDDEN")).toBe(true);
    }

    // P1-R1: Ordinary English storefront copy containing "Basic" / "basic" is NOT falsely flagged
    for (const safeCopy of [
      "Basic Cotton Tees",
      "Free basic shipping on orders",
      "Basic Subscription Plan",
    ]) {
      const doc = fullFixtureInput();
      doc.resources.product_review_groups = [
        { ...doc.resources.product_review_groups[0]!, title: safeCopy },
        ...doc.resources.product_review_groups.slice(1),
      ];
      doc.resources.request_policy.sender_name = safeCopy;
      const res = validateReviewsConfigV1(doc);
      expect(res.valid).toBe(true);
    }

    // P1-6: Reject '..' traversal in $secretRef and non-slot chars in env: refs
    for (const badRef of ["custody:reviews/../other-tenant/secret", "env:BAD/PATH", "env:a..b"]) {
      const doc = fullFixtureInput();
      doc.resources.host.secrets.revalidate_secret = { $secretRef: badRef };
      const res = validateReviewsConfigV1(doc);
      expect(res.valid).toBe(false);
      expect(res.issues.some((i) => i.code === "INVALID_SECRET_REF")).toBe(true);
    }

    // P1-6: SSRF + query secret checks on storefront_base_url, trust_grid icon.url, outbound_webhooks[].url
    const ssrfStorefront = fullFixtureInput();
    ssrfStorefront.resources.host.storefront_base_url = "https://169.254.169.254/latest";
    expect(validateReviewsConfigV1(ssrfStorefront).valid).toBe(false);

    const querySecretStorefront = fullFixtureInput();
    querySecretStorefront.resources.host.storefront_base_url =
      "https://northwind-goods.example/?api_key=leak";
    expect(validateReviewsConfigV1(querySecretStorefront)).toMatchObject({
      valid: false,
      issues: expect.arrayContaining([expect.objectContaining({ code: "RAW_SECRET_FORBIDDEN" })]),
    });

    const webhookQuerySecret = fullFixtureInput();
    webhookQuerySecret.resources.outbound_webhooks[0]!.url =
      "https://hooks.northwind-goods.example/reviews?access_token=abc";
    expect(validateReviewsConfigV1(webhookQuerySecret)).toMatchObject({
      valid: false,
      issues: expect.arrayContaining([expect.objectContaining({ code: "RAW_SECRET_FORBIDDEN" })]),
    });

    const ssrfTrustIcon = fullFixtureInput();
    ssrfTrustIcon.resources.checkout_cro = {
      blocks: [
        {
          id: "trust-grid-1",
          slot: "after_order_summary",
          order: 1,
          enabled: true,
          block: {
            type: "trust_grid",
            columns: 2,
            items: [
              {
                icon: { kind: "image_url", url: "https://127.0.0.1/icon.png", alt: "bad" },
                title: "Safe",
                body: "Checkout",
              },
            ],
            cardBackground: "#FFFFFF",
            borderColor: "#E5E7EB",
            titleColor: "#111827",
            bodyColor: "#4B5563",
          },
        },
      ],
      experiments: [],
    } as never;
    expect(validateReviewsConfigV1(ssrfTrustIcon).valid).toBe(false);

    // P1-6: Depth > 32 cap returns structured validation error instead of throwing RangeError
    let deep: Record<string, unknown> = { leaf: true };
    for (let i = 0; i < 40; i++) deep = { nested: deep };
    const deepRes = validateReviewsConfigV1({
      schema: REVIEWS_CONFIG_SCHEMA_ID,
      schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
      resources: deep,
    });
    expect(deepRes.valid).toBe(false);
    expect(deepRes.issues.some((i) => i.code === "STRUCTURE_LIMIT_EXCEEDED")).toBe(true);

    // P2-3: Incentive rating gate reports FORBIDDEN_SIGNAL before UNKNOWN_KEY
    const ratingGateIncentive = {
      schema: REVIEWS_CONFIG_SCHEMA_ID,
      schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
      resources: {
        incentive_program: {
          min_rating: 4,
        },
      },
    };
    expect(validateReviewsConfigV1(ratingGateIncentive)).toMatchObject({
      valid: false,
      issues: expect.arrayContaining([expect.objectContaining({ code: "FORBIDDEN_SIGNAL" })]),
    });

    // P2-4: Merged outbound_webhooks > 10 fails inside diffReviewsConfigV1 (prune=false)
    const manyExisting = fullFixtureInput();
    manyExisting.resources.outbound_webhooks = Array.from({ length: 8 }, (_, idx) => ({
      key: `existing-hook-${idx}`,
      url: `https://hooks.northwind-goods.example/existing-${idx}`,
      topics: ["review.published" as const],
      enabled: true,
      signing_secret_ref: { $secretRef: "env:NORTHWIND_WEBHOOK_SECRET" },
    }));
    const currentWith8 = canonicalizeReviewsConfigV1(manyExisting);
    const desiredWith5New = {
      schema: REVIEWS_CONFIG_SCHEMA_ID,
      schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
      resources: {
        outbound_webhooks: Array.from({ length: 5 }, (_, idx) => ({
          key: `new-hook-${idx}`,
          url: `https://hooks.northwind-goods.example/new-${idx}`,
          topics: ["review.published" as const],
          enabled: true,
          signing_secret_ref: { $secretRef: "env:NORTHWIND_WEBHOOK_SECRET" },
        })),
      },
    };
    expect(() => diffReviewsConfigV1(currentWith8, desiredWith5New, { prune: false })).toThrow(
      /ENDPOINT_LIMIT_EXCEEDED/,
    );
  });
});
