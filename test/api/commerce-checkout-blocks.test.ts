import { randomSecret } from "@archwayai/host-kit/testing";
import { createHmac, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createReviewsAppHandler } from "../../src/api/app.ts";
import {
  COMMERCE_MAX_PROVIDER_RESPONSE_BYTES,
  assignExperimentVariant,
  formatCommerceQuoteAttribution,
  parseCommerceCheckoutRenderRequest,
  signCheckoutBlockPayload,
  toCommerceProviderBlock,
  type RenderedCheckoutBlock,
} from "../../src/domain/checkout-cro.ts";
import { parseProfile, type ReviewsProfileV1 } from "../../src/domain/reviews-profile.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp } from "../../src/runtime/server.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { createWorld, lead, reviewInput, type World } from "../support/world.ts";

const COMMERCE_FORBIDDEN_PLACEMENT_KEYS = [
  "id",
  "slot",
  "enabled",
  "order",
  "source",
  "variants",
] as const;

const PLAIN_FORBIDDEN_RE = /[<>]|[\p{Cc}\u2028\u2029]/u;
const IDENTIFIER_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

/** Mirrors `archway-commerce#182` `readProviderResult()` + `parseCheckoutBlocks()` strict checks. */
function assertMatchesCommerceReadProviderResult(raw: unknown) {
  expect(raw).toBeTruthy();
  expect(typeof raw).toBe("object");
  expect(Array.isArray(raw)).toBe(false);
  const obj = raw as Record<string, unknown>;
  for (const forbidden of COMMERCE_FORBIDDEN_PLACEMENT_KEYS) {
    expect(Object.hasOwn(obj, forbidden)).toBe(false);
  }
  expect(Buffer.byteLength(JSON.stringify(obj), "utf8")).toBeLessThanOrEqual(
    COMMERCE_MAX_PROVIDER_RESPONSE_BYTES,
  );
  if (obj.experiment !== undefined) {
    const exp = obj.experiment as Record<string, unknown>;
    expect(Object.keys(exp).toSorted()).toEqual(["experimentId", "variantKey"]);
    expect(IDENTIFIER_RE.test(String(exp.experimentId))).toBe(true);
    expect(IDENTIFIER_RE.test(String(exp.variantKey))).toBe(true);
  }
  const allowedByType: Record<string, readonly string[]> = {
    rating_banner: [
      "type",
      "score",
      "maxStars",
      "starStyle",
      "starColor",
      "label",
      "backgroundColor",
      "backgroundEndColor",
      "borderColor",
      "textColor",
      "experiment",
    ],
    trust_grid: ["type", "columns", "items", "experiment"],
    callout_banner: ["type", "tone", "title", "body", "experiment"],
    quote_card: ["type", "quote", "attribution", "experiment"],
    control_holdout: ["type", "experiment"],
  };
  const type = String(obj.type);
  expect(allowedByType[type]).toBeDefined();
  for (const key of Object.keys(obj)) {
    expect(allowedByType[type]).toContain(key);
  }
  if (type === "quote_card") {
    expect(typeof obj.quote).toBe("string");
    expect(typeof obj.attribution).toBe("string");
    expect(PLAIN_FORBIDDEN_RE.test(String(obj.quote))).toBe(false);
    expect(PLAIN_FORBIDDEN_RE.test(String(obj.attribution))).toBe(false);
    expect([...String(obj.quote)].length).toBeLessThanOrEqual(400);
    expect([...String(obj.attribution)].length).toBeLessThanOrEqual(100);
  }
}

describe("CHECKOUTBLOCKS1B-v1 pure domain mapping", () => {
  it("parses Commerce decimal subtotal strings, zero-decimal currencies, and nullable countryCode", () => {
    const usd = parseCommerceCheckoutRenderRequest({
      orgId: "00000000-0000-4000-8000-000000000001",
      clientId: "app_reviews_1",
      slot: "before_express_checkout",
      cartToken: "pub_cart_1",
      cartLines: [
        {
          productId: "gid://shopify/Product/101",
          variantId: "gid://shopify/ProductVariant/202",
          quantity: 2,
        },
      ],
      subtotal: "34.99",
      countryCode: null,
      currencyCode: "USD",
    });
    expect(usd.subtotal).toBe(3499);
    expect(usd.countryCode).toBeUndefined();
    expect(usd.orgId).toBe("00000000-0000-4000-8000-000000000001");

    const jpy = parseCommerceCheckoutRenderRequest({
      slot: "before_express_checkout",
      cartToken: "pub_cart_2",
      cartLines: [],
      subtotal: "1500",
      currencyCode: "JPY",
    });
    expect(jpy.subtotal).toBe(1500);
    expect(() =>
      parseCommerceCheckoutRenderRequest({
        slot: "before_express_checkout",
        cartToken: "pub_cart_3",
        cartLines: [],
        subtotal: "15.50",
        currencyCode: "JPY",
      }),
    ).toThrow();
  });

  it("maps every rendered block type to Commerce's strict single content block and preserves FTC disclosures", () => {
    const samples: RenderedCheckoutBlock[] = [
      {
        id: "b1",
        slot: "before_express_checkout",
        order: 1,
        type: "rating_banner",
        score: "4.9",
        maxStars: 5,
        starStyle: "trustpilot",
        starColor: "#00B67A",
        label: "4.9 / 5 · 1,200+ Verified Reviews",
        backgroundColor: "#FFFFFF",
        experiment: {
          experimentId: "exp_rating_v1",
          variantKey: "banner",
          sourceApp: "archway-reviews",
        },
      },
      {
        id: "b2",
        slot: "after_order_summary",
        order: 1,
        type: "trust_grid",
        columns: 2,
        items: [
          { icon: "shield-check", title: "Quality", subtitle: "Archival paper" },
          { icon: "truck", title: "Fast Ship", subtitle: "Tracked delivery" },
        ],
      },
      {
        id: "b3",
        slot: "before_pay_button",
        order: 1,
        type: "callout_banner",
        tone: "success",
        title: "<b>30-Day Guarantee</b>",
        body: "Love your book\nor we reprint free.",
      },
      {
        id: "b4",
        slot: "before_express_checkout",
        order: 1,
        type: "quote_card",
        heading: "What parents say",
        quote: "<b>Best gift</b> we bought all year!\nKids read it nightly.",
        rating: 5,
        authorName:
          "Alexandria-Very-Long-Reviewer-Display-Name-That-Should-Trim-Before-Disclosures",
        verifiedBuyer: true,
        incentiveDisclosed: true,
        insiderLabel: "Employee of this brand",
        matchedProductId: "101",
        reviewId: "rev-1",
        backgroundColor: "#FFFFFF",
        experiment: {
          experimentId: "exp_quote_v1",
          variantKey: "quote",
          sourceApp: "archway-reviews",
        },
      },
      {
        id: "b5",
        slot: "before_express_checkout",
        order: 1,
        type: "control_holdout",
        experiment: {
          experimentId: "exp_quote_v1",
          variantKey: "control",
          sourceApp: "archway-reviews",
        },
      },
    ];

    for (const sample of samples) {
      const mapped = toCommerceProviderBlock([sample]);
      assertMatchesCommerceReadProviderResult(mapped);
    }

    const quote = toCommerceProviderBlock([samples[3]!]);
    expect(quote).toMatchObject({
      type: "quote_card",
      quote: "b Best gift /b we bought all year! Kids read it nightly.",
      experiment: { experimentId: "exp_quote_v1", variantKey: "quote" },
    });
    const attr = (quote as { attribution: string }).attribution;
    expect(attr).toContain("Verified Buyer");
    expect(attr).toContain("Employee of this brand");
    expect(attr).toContain("Incentivized review");
    expect([...attr].length).toBeLessThanOrEqual(100);
    expect(
      formatCommerceQuoteAttribution({
        authorName: "Jordan",
        verifiedBuyer: true,
        insiderLabel: null,
        incentiveDisclosed: false,
      }),
    ).toBe("Jordan · Verified Buyer");
  });
});

describe("POST /v1/checkout-blocks/commerce-render HTTP adapter", () => {
  const commerceClientId = "cm_app_reviews_pilot";
  const commerceClientSecret = randomSecret();
  const orgId = "00000000-0000-4000-8000-000000000001";
  const baseEnv = {
    DATABASE_URL: "postgresql://localhost/reviews",
    APP_BASE_URL: "https://reviews.example.org",
    KEYRING_JSON: JSON.stringify({ primary: randomBytes(32).toString("base64") }),
    KEYRING_PRIMARY_KEY_ID: "primary",
    CHECKOUT_SIGNING_SECRET: randomSecret(),
    SENDER_HMAC_SECRET: randomSecret(),
    ADMIN_HMAC_SECRET: randomSecret(),
    COMMERCE_API_ORIGIN: "https://commerce.example.org",
    COMMERCE_CLIENT_ID: commerceClientId,
    COMMERCE_CLIENT_SECRET: commerceClientSecret,
  };

  let w: World;
  let app: (request: Request) => Promise<Response>;
  let tenantId: string;
  let tenantPublicKey: string;
  let profile: ReviewsProfileV1;
  let checkoutSigningSecret: string;
  let croBucketingSecret: string;

  function signedCommerceRequest(
    bodyObj: Record<string, unknown>,
    overrides?: {
      clientId?: string | null;
      orgId?: string | null;
      timestamp?: string | null;
      secret?: string;
    },
  ): Request {
    const rawBody = JSON.stringify(bodyObj);
    const ts =
      overrides?.timestamp !== undefined
        ? overrides.timestamp
        : String(Math.floor(w.clock.now().getTime() / 1000));
    const secret = overrides?.secret ?? commerceClientSecret;
    const headers: Record<string, string> = {
      "content-type": "application/json",
    };
    const cid = overrides?.clientId !== undefined ? overrides.clientId : commerceClientId;
    const oid = overrides?.orgId !== undefined ? overrides.orgId : orgId;
    if (cid !== null) headers["x-archway-client-id"] = cid;
    if (oid !== null) headers["x-archway-org-id"] = oid;
    if (ts !== null) {
      headers["x-archway-timestamp"] = ts;
      headers["x-archway-signature"] = signCheckoutBlockPayload(rawBody, secret, ts);
    } else {
      headers["x-archway-signature"] = signCheckoutBlockPayload(rawBody, secret);
    }
    return new Request(`${baseEnv.APP_BASE_URL}/v1/checkout-blocks/commerce-render`, {
      method: "POST",
      headers,
      body: rawBody,
    });
  }

  function appFor(env: Record<string, string>) {
    return createReviewsAppHandler(composeReviewsApp(w.pool, parseRuntimeConfig(env), w.clock));
  }

  beforeAll(async () => {
    w = await createWorld();
    const config = parseRuntimeConfig(baseEnv);
    const deps = composeReviewsApp(w.pool, config, w.clock);
    app = createReviewsAppHandler(deps);

    const tenant = await deps.core.createTenant({ host: "commerce", shopKey: orgId });
    tenantId = tenant.id;
    tenantPublicKey = tenant.publicKey;
    await deps.billing.recordSubscriptionUpdate(tenantId, { planTier: "growth", status: "active" });
    await withTenantTransaction(w.pool, tenantId, (db) =>
      db.query(
        `insert into host_install (tenant_id, host, shop_domain, install_state, installed_at, updated_at)
         values ($1, 'commerce', $2, 'installed', now(), now())`,
        [tenantId, orgId],
      ),
    );
    checkoutSigningSecret = createHmac("sha256", baseEnv.CHECKOUT_SIGNING_SECRET)
      .update(tenantId)
      .digest("hex");
    croBucketingSecret = createHmac("sha256", baseEnv.CHECKOUT_SIGNING_SECRET)
      .update(`cro-bucketing:${tenantId}`)
      .digest("hex");

    const baseProfile = parseProfile(
      JSON.parse(
        readFileSync(
          new URL("../../examples/magic-story-pilot.reviews-profile.json", import.meta.url),
          "utf8",
        ),
      ),
    );
    profile = {
      ...baseProfile,
      host: { ...baseProfile.host, kind: "commerce", shopDomain: "pilot.example.com" },
      checkoutCro: {
        ...baseProfile.checkoutCro,
        experiments: [
          {
            ...baseProfile.checkoutCro.experiments[0]!,
            variants: [
              {
                variantKey: "quote_only",
                weight: 50,
                blocks: [
                  {
                    id: "quote-card",
                    order: 1,
                    block: {
                      type: "quote_card",
                      heading: "Parents love it",
                      matchMode: "cart_product_first",
                      verifiedOnly: true,
                      minRating: 4,
                      maxBodyChars: 220,
                    },
                  },
                ],
              },
              {
                variantKey: "control",
                weight: 50,
                isHoldout: true,
                blocks: [
                  {
                    id: "holdout",
                    order: 1,
                    block: { type: "control_holdout" },
                  },
                ],
              },
            ],
          },
        ],
      },
    };
    const plan = await deps.core.planProfile(tenantId, profile);
    await deps.core.applyProfile(tenantId, profile, plan, lead);
    profile = (await deps.core.exportProfile(tenantId)).profile;

    // Seed a HIGHER-rated (5-star) review on another product so matching product "101" (4-star)
    // via `gid://shopify/Product/101` strictly proves GID-to-numeric matching rather than fallback.
    const { reviewId: otherReviewId } = await deps.core.submitReview(
      tenantId,
      reviewInput({
        subject: { kind: "product", productId: "999" },
        content: {
          title: "Unrelated five-star item",
          body: "Unrelated store-wide top review that must not win when cart has product 101.",
          rating: 5,
        },
        author: { displayName: "StoreFallback" },
        verification: {
          status: "verified_buyer",
          method: "signed_link",
          verifiedAt: w.clock.now(),
        },
      }),
    );
    await deps.core.decide(
      tenantId,
      otherReviewId,
      { action: "publish", revision: 1 },
      lead,
      "pub-999",
    );

    const { reviewId } = await deps.core.submitReview(
      tenantId,
      reviewInput({
        subject: { kind: "product", productId: "101" },
        content: {
          title: "Keepsake quality",
          body: "Our five-year-old asks to read this personalized book every night.",
          rating: 4,
        },
        author: { displayName: "Morgan" },
        verification: {
          status: "verified_buyer",
          method: "signed_link",
          verifiedAt: w.clock.now(),
        },
      }),
    );
    await deps.core.decide(tenantId, reviewId, { action: "publish", revision: 1 }, lead, "pub-101");
  });

  afterAll(() => w.close());

  it("returns Commerce's exact single top-level block for quote_card and control_holdout and keeps /render untouched", async () => {
    const exp = profile.checkoutCro.experiments[0]!;
    const bucket = (secret: string, token: string) =>
      assignExperimentVariant(secret, tenantId, exp.experimentId, token, exp.variants);
    const quoteCartToken = Array.from({ length: 256 }, (_, i) => `pub_quote_${i}`).find(
      (token) =>
        bucket(croBucketingSecret, token) === "quote_only" &&
        bucket(checkoutSigningSecret, token) === "control",
    )!;
    const controlCartToken = Array.from({ length: 256 }, (_, i) => `pub_ctrl_${i}`).find(
      (token) =>
        bucket(croBucketingSecret, token) === "control" &&
        bucket(checkoutSigningSecret, token) === "quote_only",
    )!;

    // GID productId matches numeric stored review product_id "101"!
    const quoteRes = await app(
      signedCommerceRequest({
        orgId,
        clientId: commerceClientId,
        slot: "before_express_checkout",
        cartToken: quoteCartToken,
        cartLines: [
          {
            productId: "gid://shopify/Product/101",
            variantId: "gid://shopify/ProductVariant/999",
            quantity: 1,
          },
        ],
        subtotal: "34.99",
        countryCode: "US",
        currencyCode: "USD",
      }),
    );
    expect(quoteRes.status).toBe(200);
    expect(quoteRes.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase()).toBe(
      "application/json",
    );
    const quoteBlock = (await quoteRes.json()) as Record<string, unknown>;
    assertMatchesCommerceReadProviderResult(quoteBlock);
    expect(quoteBlock).toEqual({
      type: "quote_card",
      quote: "Our five-year-old asks to read this personalized book every night.",
      attribution: "Morgan · Verified Buyer",
      experiment: {
        experimentId: exp.experimentId,
        variantKey: "quote_only",
      },
    });

    const ctrlRes = await app(
      signedCommerceRequest({
        orgId,
        clientId: commerceClientId,
        slot: "before_express_checkout",
        cartToken: controlCartToken,
        cartLines: [],
        subtotal: "34.99",
        countryCode: null,
        currencyCode: "USD",
      }),
    );
    expect(ctrlRes.status).toBe(200);
    const ctrlBlock = (await ctrlRes.json()) as Record<string, unknown>;
    assertMatchesCommerceReadProviderResult(ctrlBlock);
    expect(ctrlBlock).toEqual({
      type: "control_holdout",
      experiment: {
        experimentId: exp.experimentId,
        variantKey: "control",
      },
    });

    // Empty slot returns 204 No Content so Commerce falls back cleanly.
    const emptyRes = await app(
      signedCommerceRequest({
        orgId,
        clientId: commerceClientId,
        slot: "before_pay_button",
        cartToken: quoteCartToken,
        cartLines: [],
        subtotal: "34.99",
        currencyCode: "USD",
      }),
    );
    expect(emptyRes.status).toBe(204);

    // Existing `/v1/checkout-blocks/render` remains 100% untouched ({ blocks: [...] } envelope).
    const legacyTs = String(Math.floor(w.clock.now().getTime() / 1000));
    const legacyBody = JSON.stringify({
      slot: "before_express_checkout",
      cartToken: quoteCartToken,
      cartLines: [{ productId: "101", quantity: 1 }],
      subtotal: 3499,
      currencyCode: "USD",
    });
    const legacyRes = await app(
      new Request(`${baseEnv.APP_BASE_URL}/v1/checkout-blocks/render`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-archway-public-key": tenantPublicKey,
          "x-archway-timestamp": legacyTs,
          "x-archway-signature": signCheckoutBlockPayload(
            legacyBody,
            checkoutSigningSecret,
            legacyTs,
          ),
        },
        body: legacyBody,
      }),
    );
    expect(legacyRes.status).toBe(200);
    const legacyJson = (await legacyRes.json()) as { blocks: Array<{ id: string; slot: string }> };
    expect(legacyJson.blocks).toHaveLength(1);
    expect(legacyJson.blocks[0]).toMatchObject({
      id: "quote-card",
      slot: "before_express_checkout",
    });
  });

  it("mounts the Commerce route only with Commerce config and binds it to COMMERCE_ORG_ID in either case", async () => {
    const payload = {
      orgId,
      clientId: commerceClientId,
      slot: "before_express_checkout",
      cartToken: "pub_org_binding",
      cartLines: [],
      subtotal: "19.99",
      currencyCode: "USD",
    };
    const {
      COMMERCE_API_ORIGIN: _origin,
      COMMERCE_CLIENT_ID: _clientId,
      COMMERCE_CLIENT_SECRET: _clientSecret,
      ...withoutCommerce
    } = baseEnv;
    expect((await appFor(withoutCommerce)(signedCommerceRequest(payload))).status).toBe(404);
    expect(
      (
        await appFor(withoutCommerce)(
          signedCommerceRequest(payload, { secret: withoutCommerce.CHECKOUT_SIGNING_SECRET }),
        )
      ).status,
    ).toBe(404);

    const otherOrg = appFor({
      ...baseEnv,
      COMMERCE_ORG_ID: "00000000-0000-4000-8000-0000000000aa",
    });
    expect((await otherOrg(signedCommerceRequest(payload))).status).toBe(401);

    const boundOrg = appFor({ ...baseEnv, COMMERCE_ORG_ID: tenantId.toUpperCase() });
    expect((await boundOrg(signedCommerceRequest(payload))).status).toBe(200);
    expect((await app(signedCommerceRequest(payload))).status).toBe(200);
  });

  it("enforces headers, replay window, HMAC signature, header/body tenant agreement, and install state", async () => {
    const validPayload = {
      orgId,
      clientId: commerceClientId,
      slot: "before_express_checkout",
      cartToken: "pub_auth_test",
      cartLines: [],
      subtotal: "19.99",
      currencyCode: "USD",
    };

    // Missing headers
    expect((await app(signedCommerceRequest(validPayload, { clientId: null }))).status).toBe(401);
    expect((await app(signedCommerceRequest(validPayload, { orgId: null }))).status).toBe(401);
    // Wrong clientId / unknown orgId
    expect((await app(signedCommerceRequest(validPayload, { clientId: "other_app" }))).status).toBe(
      401,
    );
    expect(
      (
        await app(
          signedCommerceRequest(validPayload, {
            orgId: "00000000-0000-4000-8000-999999999999",
          }),
        )
      ).status,
    ).toBe(401);
    // Missing or stale timestamp
    expect((await app(signedCommerceRequest(validPayload, { timestamp: null }))).status).toBe(401);
    const staleTs = String(Math.floor(w.clock.now().getTime() / 1000) - 301);
    expect((await app(signedCommerceRequest(validPayload, { timestamp: staleTs }))).status).toBe(
      401,
    );
    // Wrong secret
    expect(
      (await app(signedCommerceRequest(validPayload, { secret: "wrong-secret" }))).status,
    ).toBe(401);
    // Header/body orgId or clientId mismatch
    expect(
      (
        await app(
          signedCommerceRequest({
            ...validPayload,
            orgId: "00000000-0000-4000-8000-111111111111",
          }),
        )
      ).status,
    ).toBe(401);
    expect(
      (
        await app(
          signedCommerceRequest({
            ...validPayload,
            clientId: "other_app",
          }),
        )
      ).status,
    ).toBe(401);

    // Missing orgId or clientId in signed payload (prevents cross-tenant replay under shared secret)
    const { orgId: _dropOrg, ...withoutOrgId } = validPayload;
    expect((await app(signedCommerceRequest(withoutOrgId))).status).toBe(401);
    const { clientId: _dropClient, ...withoutClientId } = validPayload;
    expect((await app(signedCommerceRequest(withoutClientId))).status).toBe(401);

    // Provisioned commerce tenant without an installed host_install row is denied.
    const uninstalledOrg = "00000000-0000-4000-8000-000000000002";
    await w.core.createTenant({ host: "commerce", shopKey: uninstalledOrg });
    expect(
      (
        await app(
          signedCommerceRequest(
            { ...validPayload, orgId: uninstalledOrg },
            { orgId: uninstalledOrg },
          ),
        )
      ).status,
    ).toBe(401);

    // Uninstalled commerce host_install denies rendering.
    await withTenantTransaction(w.pool, tenantId, (db) =>
      db.query(
        `update host_install
         set install_state = 'uninstalled', uninstalled_at = now(), updated_at = now()
         where tenant_id = $1 and host = 'commerce'`,
        [tenantId],
      ),
    );
    expect((await app(signedCommerceRequest(validPayload))).status).toBe(401);
  });
});
