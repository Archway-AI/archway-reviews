import { describe, expect, it } from "vitest";
import { isRatingGatedCopy } from "../../src/domain/incentive-disclosure.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import {
  CAMPAIGN_ACTIONS,
  CAMPAIGN_STATUSES,
  FREE_PRODUCT_DISCLOSURE_TEXT,
  MAX_RECIPIENTS_PER_BATCH,
  campaignAcceptsRecipients,
  campaignAcceptsSubmissions,
  campaignMetrics,
  campaignTransition,
  SAMPLING_DISCLOSURE_PRESETS,
  SAMPLING_DISCLOSURE_PRESET_IDS,
  normalizeSamplingDisclosure,
  parseRecipientCsv,
  samplingDisclosurePresetFor,
  samplingDisclosureProblem,
  validateCampaignInput,
  validateCampaignPatch,
  validateRecipientBatch,
  validateSamplingDisclosureText,
} from "../../src/domain/sampling.ts";
import {
  SAMPLING_LINK_TTL_SEC,
  mintSamplingToken,
  verifySamplingToken,
} from "../../src/domain/sampling-link.ts";

const T = "5b0f6a2e-0d7e-4f0e-9a43-3a1d6b1f5c11";
const C = "7c1d9b3a-2e4f-4a50-8b64-4b2e7c2a6d22";
const R = "9d2e0c4b-3f50-4b61-9c75-5c3f8d3b7e33";
const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
const NOW = 1_800_000_000;

describe("campaign transitions", () => {
  it("allows only the documented moves", () => {
    expect(campaignTransition("draft", "activate")).toBe("active");
    expect(campaignTransition("draft", "cancel")).toBe("cancelled");
    expect(campaignTransition("draft", "complete")).toBeNull();
    expect(campaignTransition("active", "complete")).toBe("completed");
    expect(campaignTransition("active", "cancel")).toBe("cancelled");
    expect(campaignTransition("active", "activate")).toBeNull();
    for (const action of CAMPAIGN_ACTIONS) {
      expect(campaignTransition("completed", action)).toBeNull();
      expect(campaignTransition("cancelled", action)).toBeNull();
    }
  });

  it("accepts recipients only while open and submissions until the campaign is cancelled", () => {
    expect(CAMPAIGN_STATUSES.filter(campaignAcceptsRecipients)).toEqual(["draft", "active"]);
    expect(CAMPAIGN_STATUSES.filter(campaignAcceptsSubmissions)).toEqual(["active", "completed"]);
  });
});

describe("campaign input", () => {
  const good = {
    name: "Spring seeding",
    productIds: ["p1", "p2"],
    disclosureText: FREE_PRODUCT_DISCLOSURE_TEXT,
    inviteDelayDays: 7,
  };

  it("accepts a complete campaign", () => {
    const result = validateCampaignInput(good);
    expect(result.ok).toBe(true);
  });

  it("refuses any field that could gate a review by rating", () => {
    for (const key of ["minRating", "requirePositive", "onlyPositive", "ratingFloor"]) {
      const result = validateCampaignInput({ ...good, [key]: 4 });
      expect(result).toMatchObject({ ok: false, error: { code: "unknown_field", field: key } });
    }
    expect(validateCampaignPatch({ minRating: 4 })).toMatchObject({
      ok: false,
      error: { code: "unknown_field" },
    });
  });

  it("refuses an empty patch, a bad delay and duplicate products", () => {
    expect(validateCampaignPatch({})).toMatchObject({ ok: false });
    expect(validateCampaignInput({ ...good, inviteDelayDays: 61 })).toMatchObject({
      ok: false,
      error: { field: "inviteDelayDays" },
    });
    expect(validateCampaignInput({ ...good, inviteDelayDays: 1.5 })).toMatchObject({ ok: false });
    expect(validateCampaignInput({ ...good, productIds: ["a", "a"] })).toMatchObject({
      ok: false,
      error: { field: "productIds", reason: "duplicate" },
    });
    expect(validateCampaignInput({ ...good, productIds: [] })).toMatchObject({ ok: false });
    expect(
      validateCampaignInput({
        ...good,
        productIds: [
          "We welcome all reviews, but we give 5s their choice of a physical or digital gift card.",
        ],
      }),
    ).toMatchObject({ ok: false, error: { field: "productIds", reason: "invalid_product_id" } });
    expect(validateCampaignInput({ ...good, productIds: ["We give 5s a coupon."] })).toMatchObject({
      ok: false,
      error: { field: "productIds", reason: "invalid_product_id" },
    });
    expect(
      validateCampaignInput({ ...good, productIds: ["rate-us-5-for-a-coupon"] }),
    ).toMatchObject({ ok: false, error: { field: "productIds", reason: "invalid_product_id" } });
    expect(
      validateCampaignInput({
        ...good,
        productIds: ["Recommend-Northwind-Goods-to-your-friends-for-a-free-sample"],
      }),
    ).toMatchObject({ ok: false, error: { field: "productIds", reason: "invalid_product_id" } });
    expect(
      validateCampaignInput({
        ...good,
        productIds: ["Recommend--Northwind--Goods--to--your--friends--for--a--free--sample"],
      }),
    ).toMatchObject({ ok: false, error: { field: "productIds", reason: "invalid_product_id" } });
    expect(validateCampaignInput({ ...good, productIds: ["x".repeat(129)] })).toMatchObject({
      ok: false,
      error: { field: "productIds", reason: "invalid_product_id" },
    });
    expect(validateCampaignInput({ ...good, name: "We give 5s a coupon." })).toMatchObject({
      ok: false,
      error: { field: "name", reason: "rating_gated" },
    });
    expect(
      validateCampaignInput({ ...good, productIds: ["gid://shopify/Product/123", "sku_walnut-1"] }),
    ).toMatchObject({ ok: true });
  });
});

/** Copy that asks for or rewards a favorable review. */
const GATED_SAMPLING_DISCLOSURES = [
  "Received free product. Please leave a 5 star review to keep getting samples.",
  "Received free product in exchange for a positive review",
  "Received a free sample regardless of price please leave a five star review",
  "Free sample, regardless of your opinion we expect glowing feedback",
  "Free sample no matter what you think five star reviews earn more samples",
  "Free product whatever happens give us a great review",
  "Free sample for you whatever you think glowing reviews are appreciated",
  "Free sample no matter what best reviews win prizes",
  "Free sample. Your rating must be 5 to keep it.",
  "Free sample. A 5 rating is required to keep it.",
  "Free sample. Only a 5 earns loyalty points.",
  "Free sample. Don't leave a review with personal information or a low rating.",
] as const;

/**
 * Prose an earlier free-text parser had to read word by word: payment and shipping caveats, gifts
 * that are not the product, pending deliveries, URL tricks and neutral sentences alike. No text
 * outside the preset catalog is a disclosure, whatever it says.
 */
const UNVETTED_SAMPLING_DISCLOSURES = [
  "Received a free sample. We welcome your honest review whether it is good or bad.",
  "Received free product regardless of the rating you give",
  "Received a free sample. Share your view, whether you love it or not.",
  "Free sample. Get a coupon if you love it or don't—every opinion counts.",
  "Free sample. Rate us from one to five stars.",
  "Free sample. If your review is positive or negative, you get 10% off.",
  "Free sample. If your review or rating is positive or negative, you get 10% off.",
  "Free sample. We welcome all opinions. Please don't leave a review containing personal information.",
  "Thanks for sharing your thoughts with us",
  "Your order qualifies for free shipping.",
  "The reviewer did not receive any free product.",
  "Free gift wrapping included on every order.",
  "No free product was provided for this review.",
  "The reviewer received a complimentary shipping upgrade.",
  "The reviewer was given free gift wrap.",
  "This order includes free gift-wrapping.",
  "We did not send the reviewer a free sample.",
  "This product was not supplied for free.",
  "The reviewer received free express shipping.",
  "The reviewer received free tracked shipping.",
  "The reviewer received free insured shipping.",
  "The reviewer received free tracked and insured shipping.",
  "The reviewer received free fully tracked and fully insured shipping.",
  "The reviewer received free fully tracked & fully insured shipping.",
  "The reviewer received a consultation at no cost.",
  "The reviewer received a shipping upgrade at no cost.",
  "The reviewer received gift wrap at no cost.",
  "The reviewer has not been sent a free sample.",
  "The reviewer has not yet been sent a free sample.",
  "The reviewer has not been mailed a free sample.",
  "The reviewer was sent a sample that was not free.",
  "The reviewer has not been given a free sample.",
  "The reviewer received a sample and paid for it.",
  "The reviewer was offered a free sample but paid $5 for it.",
  "The reviewer was offered a free sample but paid five dollars for it.",
  "The reviewer was offered a free sample, which cost $5.",
  "The reviewer was offered a free sample, but never received it.",
  "The reviewer was offered a free sample but paid USD 5 for it.",
  "The reviewer was offered a free sample but paid thirteen dollars for it.",
  "The reviewer was offered a free sample but paid $15 for it.",
  "The reviewer was offered a free sample but paid $5.00 for it.",
  "Recommend Northwind Goods to your friends—for a free sample.",
  "Recommend Northwind Goods to your friends, get a free sample.",
  "Recommend Northwind Goods to your friends (for a free sample).",
  "The reviewer was offered a free sample but it was never delivered.",
  "The reviewer was offered a free sample but received nothing.",
  "The reviewer was offered a free sample but only received a coupon.",
  "The reviewer received a free sample but paid AED 5 for it.",
  "The reviewer received a free sample but paid $1,000.00 for it.",
  "The reviewer received a free sample but paid $15, plus shipping, for it.",
  "The reviewer received a free sample but paid $15 for it plus shipping.",
  "I was given a coupon. See https://example.com/gifted",
  "The reviewer received free fully tracked/fully insured shipping.",
  "A free sample was offered but only a coupon was received.",
  "The reviewer was offered a free sample but only received one coupon.",
  "The reviewer was offered a free sample and accepted it, but delivery failed.",
  "The reviewer received a free sample but paid TRY 5 for it.",
  "The reviewer received a free sample but paid 5 RUB for it.",
  "The reviewer received a free sample but paid 1 000 EUR for it.",
  "The reviewer received a free sample but paid 1\\u202F000 EUR for it.",
  "The reviewer received a free sample but paid a total of $15 for it.",
  "The reviewer received a free sample and paid $15 for shipping and for the item.",
  "The reviewer received a free sample and paid $15 for shipping and the kit.",
  "The reviewer received a free sample and paid $15 for shipping and handling and the item.",
  "The reviewer received a free sample and paid $15 for shipping & the item.",
  "I was given a coupon. See HTTPS://example.com/gifted",
  "I was given a coupon. See https://example.com/kit_(blue_(gifted))",
  "The reviewer received free tracked+insured shipping.",
  "The reviewer received free fully tracked + fully insured shipping.",
  "The reviewer was offered a free sample but received this coupon instead.",
  "The reviewer was offered a free sample and accepted it, but delivery was unsuccessful.",
  "The reviewer was offered a free sample and accepted it, but it is still in transit.",
  "The reviewer received a free sample but paid exactly $15 for it.",
  "The reviewer received a free sample but paid an extra $15 for it.",
  "The reviewer received a free sample but paid a total of ALL 5 for it.",
  "The reviewer received a free sample and paid $15 for shipping as well as the item.",
  "The reviewer received a free sample and paid $15 for shipping and both items.",
  "The reviewer received a free sample and paid $15 for shipping and two items.",
  "The reviewer received a free sample and paid $15 for shipping + the product.",
  "Free sample. See HTTPS://example.com/products/kit_(blue_(5-star-reviews))",
  "The reviewer received a free sample and paid exactly $15 for shipping.",
  "The reviewer received a free sample and paid $15 for shipping + handling.",
  "The reviewer received a free sample and paid $15 for shipping and wrote an honest review.",
  "I was given a coupon. See https://[2001:db8::1]/gifted",
  "I was given a coupon. See HTTPS://example.com/search?tags[]=gifted",
  "The reviewer received free tracked (insured) shipping.",
  "The reviewer received free tracked—insured shipping.",
  "The reviewer was offered a free sample and it was shipped but the package was lost.",
  "The reviewer was offered a free sample but received this gift card instead.",
  "The reviewer received a free sample and paid an extra, nonrefundable $15 for it.",
  "The reviewer received a free sample and paid a grand total of just over $15 for it.",
  "The reviewer received a free sample and paid $15 for shipping fees and the product.",
  "The reviewer received a free sample and paid $15 for shipping and handling fees and the product.",
  "The reviewer received a free sample and paid $15 for shipping (+ the product).",
  "Free sample. See https://[2001:db8::1]/5-star-reviews",
  "The reviewer received a free sample and paid $15 for shipping fees.",
  "The reviewer received a free sample and paid $15 for shipping and handling fees.",
  "Free sample. See https://example.com/products/kit_(5-star-reviews)",
  "Free sample. Tell us whether or not you recommend Northwind Goods.",
  "Free sample. You don't have to recommend us.",
  "I received a free sample, but I did not receive free fully tracked/fully insured shipping.",
  "The reviewer was offered a free sample and received it at no cost.",
  "The reviewer received a free sample and paid $15 for the shipping.",
  "The reviewer received a free sample and paid $15 only for shipping.",
  "The reviewer received a free sample and paid $15 solely for shipping.",
  "Free sample. You do not need to leave a 5-star review.",
  "Free sample. We do not require a 5-star review.",
  "Free sample. I do not require a 5-star review.",
  "Free sample. We do not require a good review.",
  "The reviewer received this mug at no cost.",
  "The reviewer received this handmade blue coffee mug at no cost.",
  "We gave the reviewer this mug at no cost.",
  "I received a free sample, but did not receive any free shipping.",
  "I received a free sample, but I did not receive free express shipping.",
  "I received a free sample, but I did not receive free tracked shipping.",
  "The reviewer received a free sample and did not pay for it.",
  "The reviewer received a free sample worth $25.",
  "The reviewer received a free sample and paid $15 for shipping.",
  "The reviewer received a free sample and paid $5.00 for shipping.",
  "I received a free sample, but I did not receive free fully tracked and fully insured shipping.",
  "I received a free sample, but I did not receive free fully tracked & fully insured shipping.",
  "Free sample. See https://example.com/5-star-reviews",
  "The reviewer received a free sample and paid $15 for fully tracked and fully insured shipping.",
  "The reviewer was offered a free sample and received it.",
  "The reviewer received free product installation.",
  "received this gift box instead",
  "delivery is still pending",
  "purchased this sample for $15",
  "paid $15 for shipping via UPS and for the product",
  "Reviewer paid $15 for shipping only.",
  "Free sample. See https://example.com/free-product-in-exchange-for-an-honest-review",
] as const;

describe("sampling disclosure presets", () => {
  it("accepts every preset, spelled with any case, spacing or final period", () => {
    expect(SAMPLING_DISCLOSURE_PRESETS.standard).toBe(FREE_PRODUCT_DISCLOSURE_TEXT);
    for (const id of SAMPLING_DISCLOSURE_PRESET_IDS) {
      const text = SAMPLING_DISCLOSURE_PRESETS[id];
      const bare = text.replace(/\.$/, "");
      for (const spelled of [
        text,
        `${bare}.`,
        bare,
        `  ${bare.toUpperCase()}  `,
        bare.replace(/ /g, "   "),
      ]) {
        expect(validateSamplingDisclosureText(spelled), spelled).toBeNull();
        expect(samplingDisclosurePresetFor(spelled), spelled).toBe(id);
        expect(normalizeSamplingDisclosure(spelled), spelled).toBe(text);
      }
      expect(isRatingGatedCopy(text), text).toBe(false);
    }
  });

  it("refuses copy that asks for or rewards a favorable review", () => {
    for (const text of GATED_SAMPLING_DISCLOSURES) {
      expect(validateSamplingDisclosureText(text), text).toBe("rating_gated");
      expect(normalizeSamplingDisclosure(text), text).toBe(FREE_PRODUCT_DISCLOSURE_TEXT);
    }
  });

  it("refuses every text outside the catalog and falls back to the standard disclosure", () => {
    for (const text of UNVETTED_SAMPLING_DISCLOSURES) {
      expect(
        ["missing_free_product", "unapproved_disclosure_template", "rating_gated"],
        text,
      ).toContain(validateSamplingDisclosureText(text));
      expect(samplingDisclosurePresetFor(text), text).toBeNull();
      expect(normalizeSamplingDisclosure(text), text).toBe(FREE_PRODUCT_DISCLOSURE_TEXT);
    }
    expect(validateSamplingDisclosureText("Thanks for sharing your thoughts with us")).toBe(
      "missing_free_product",
    );
    expect(validateSamplingDisclosureText("The reviewer received a free sample.")).toBe(
      "unapproved_disclosure_template",
    );
    expect(normalizeSamplingDisclosure(null)).toBe(FREE_PRODUCT_DISCLOSURE_TEXT);
  });

  it("keeps the length and markup checks ahead of the catalog", () => {
    expect(validateSamplingDisclosureText("short")).toBe("length");
    expect(validateSamplingDisclosureText("x".repeat(241))).toBe("length");
    expect(validateSamplingDisclosureText(`${FREE_PRODUCT_DISCLOSURE_TEXT}\u0007`)).toBe("markup");
    expect(validateSamplingDisclosureText(`<b>${FREE_PRODUCT_DISCLOSURE_TEXT}</b>`)).toBe("markup");
    expect(samplingDisclosureProblem).toBe(validateSamplingDisclosureText);
  });
});

describe("campaign disclosure choice", () => {
  const base = { name: "Spring seeding", productIds: ["p1"] };

  it("stores the standard disclosure when the request names none", () => {
    expect(validateCampaignInput(base)).toMatchObject({
      ok: true,
      value: { disclosureText: FREE_PRODUCT_DISCLOSURE_TEXT },
    });
  });

  it("stores the canonical text for a preset id or a spelled preset", () => {
    for (const id of SAMPLING_DISCLOSURE_PRESET_IDS) {
      const text = SAMPLING_DISCLOSURE_PRESETS[id];
      expect(validateCampaignInput({ ...base, disclosurePreset: id })).toMatchObject({
        ok: true,
        value: { disclosureText: text },
      });
      expect(
        validateCampaignInput({ ...base, disclosureText: ` ${text.toLowerCase()} ` }),
      ).toMatchObject({ ok: true, value: { disclosureText: text } });
      expect(validateCampaignPatch({ disclosurePreset: id })).toEqual({
        ok: true,
        value: { disclosureText: text },
      });
    }
  });

  it("maps shippingPaidByReviewer to the shipping-paid preset", () => {
    const paid = SAMPLING_DISCLOSURE_PRESETS.free_product_shipping_paid;
    expect(validateCampaignInput({ ...base, shippingPaidByReviewer: true })).toMatchObject({
      ok: true,
      value: { disclosureText: paid },
    });
    expect(validateCampaignPatch({ shippingPaidByReviewer: false })).toEqual({
      ok: true,
      value: { disclosureText: FREE_PRODUCT_DISCLOSURE_TEXT },
    });
    expect(
      validateCampaignInput({
        ...base,
        disclosurePreset: "free_product_shipping_paid",
        shippingPaidByReviewer: true,
      }),
    ).toMatchObject({ ok: true, value: { disclosureText: paid } });
  });

  it("refuses unknown presets, unvetted text and choices that disagree", () => {
    expect(validateCampaignInput({ ...base, disclosurePreset: "custom" })).toEqual({
      ok: false,
      error: { code: "invalid_command", field: "disclosurePreset", reason: "unknown_preset" },
    });
    expect(
      validateCampaignInput({ ...base, disclosureText: "Reviewer paid $15 for shipping only." }),
    ).toMatchObject({ ok: false, error: { field: "disclosureText" } });
    expect(
      validateCampaignPatch({ disclosureText: "The reviewer received free product installation." }),
    ).toMatchObject({ ok: false, error: { field: "disclosureText" } });
    expect(
      validateCampaignInput({
        ...base,
        disclosurePreset: "standard",
        disclosureText: SAMPLING_DISCLOSURE_PRESETS.complimentary_sample,
      }),
    ).toMatchObject({
      ok: false,
      error: { field: "disclosureText", reason: "conflicts_with_preset" },
    });
    expect(
      validateCampaignInput({
        ...base,
        disclosurePreset: "standard",
        shippingPaidByReviewer: true,
      }),
    ).toMatchObject({
      ok: false,
      error: { field: "shippingPaidByReviewer", reason: "conflicts_with_preset" },
    });
    expect(validateCampaignInput({ ...base, shippingPaidByReviewer: "yes" })).toMatchObject({
      ok: false,
      error: { field: "shippingPaidByReviewer", reason: "not_a_boolean" },
    });
  });
});

const row = (n: number) => ({ email: `u${n}@example.com`, productId: "p1" });

describe("recipient batches", () => {
  it("accepts 500 rows and refuses 501", () => {
    const rows = Array.from({ length: MAX_RECIPIENTS_PER_BATCH }, (_, n) => row(n));
    expect(validateRecipientBatch(rows, ["p1"])).toMatchObject({ ok: true });
    expect(validateRecipientBatch([...rows, row(500)], ["p1"])).toMatchObject({
      ok: false,
      error: { field: "recipients", reason: "too_many" },
    });
  });

  it("keeps the first row for an address and counts the repeats", () => {
    const result = validateRecipientBatch(
      [
        { email: "A@Example.com ", productId: "p1" },
        { email: "a@example.com", productId: "p1" },
      ],
      ["p1"],
    );
    expect(result).toMatchObject({ ok: true, value: { duplicatesInBatch: 1 } });
    if (result.ok) expect(result.value.rows.map((r) => r.email)).toEqual(["a@example.com"]);
  });

  it("refuses a bad address, a product outside the campaign and an unknown key", () => {
    expect(validateRecipientBatch([{ email: "nope", productId: "p1" }], ["p1"])).toMatchObject({
      ok: false,
      error: { field: "email", index: 0 },
    });
    expect(
      validateRecipientBatch([{ email: "a@example.com", productId: "other" }], ["p1"]),
    ).toMatchObject({ ok: false, error: { field: "productId", reason: "not_in_campaign" } });
    expect(
      validateRecipientBatch([{ email: "a@example.com", productId: "Blue Mug" }], ["Blue Mug"]),
    ).toMatchObject({ ok: false, error: { field: "productId", reason: "invalid_product_id" } });
    expect(
      validateRecipientBatch(
        [
          {
            email: "a@example.com",
            productId: "Recommend-Northwind-Goods-to-your-friends-for-a-free-sample",
          },
        ],
        ["Recommend-Northwind-Goods-to-your-friends-for-a-free-sample"],
      ),
    ).toMatchObject({ ok: false, error: { field: "productId", reason: "invalid_product_id" } });
    expect(
      validateRecipientBatch([{ email: "a@example.com", productId: "p1", rating: 5 }], ["p1"]),
    ).toMatchObject({ ok: false, error: { code: "unknown_field" } });
    expect(validateRecipientBatch([], ["p1"])).toMatchObject({ ok: false });
  });

  it("parses pasted CSV and skips a header line", () => {
    expect(
      parseRecipientCsv("email,productId,orderReference\na@x.com,p1,o-1\n\nb@x.com,p2\n"),
    ).toEqual([
      { email: "a@x.com", productId: "p1", orderReference: "o-1" },
      { email: "b@x.com", productId: "p2" },
    ]);
  });
});

describe("campaign metrics", () => {
  it("computes completion and a display-only average", () => {
    const m = campaignMetrics(
      { enrolled: 10, shipped: 8, invited: 4, submitted: 2, optedOut: 1 },
      6,
      2,
    );
    expect(m).toMatchObject({
      completionRate: 0.5,
      averageRating: 3,
      averageRatingUse: "display_only",
    });
  });

  it("returns null rates before anything is invited or submitted", () => {
    const m = campaignMetrics(
      { enrolled: 3, shipped: 0, invited: 0, submitted: 0, optedOut: 0 },
      0,
      0,
    );
    expect(m.completionRate).toBeNull();
    expect(m.averageRating).toBeNull();
  });
});

describe("sampling link", () => {
  const params = { tenantId: T, campaignId: C, recipientId: R, productId: "p1" };

  it("round-trips the claims", () => {
    const token = mintSamplingToken(keyring, params, NOW);
    expect(verifySamplingToken(keyring, token, NOW + 10)).toMatchObject({
      ok: true,
      tenantId: T,
      campaignId: C,
      recipientId: R,
      productId: "p1",
    });
  });

  it("expires after the TTL", () => {
    const token = mintSamplingToken(keyring, params, NOW);
    expect(verifySamplingToken(keyring, token, NOW + SAMPLING_LINK_TTL_SEC + 1)).toEqual({
      ok: false,
      error: "expired_token",
    });
  });

  it("refuses a forged claim, a forged signature and garbage", () => {
    const token = mintSamplingToken(keyring, params, NOW);
    const [body, sig] = token.split(".") as [string, string];
    const claims = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Record<
      string,
      unknown
    >;
    const forgedBody = Buffer.from(JSON.stringify({ ...claims, p: "other" })).toString("base64url");
    expect(verifySamplingToken(keyring, `${forgedBody}.${sig}`, NOW)).toEqual({
      ok: false,
      error: "invalid_signature",
    });
    expect(verifySamplingToken(keyring, `${body}.${sig.slice(0, -2)}AA`, NOW)).toMatchObject({
      ok: false,
    });
    expect(verifySamplingToken(keyring, "garbage", NOW)).toEqual({
      ok: false,
      error: "malformed_token",
    });
    expect(verifySamplingToken(keyring, "", NOW)).toMatchObject({ ok: false });
  });

  it("is not valid for another purpose key", () => {
    const other = derivedKeyring({ k1: new Uint8Array(32).fill(9) }, "k1");
    const token = mintSamplingToken(keyring, params, NOW);
    expect(verifySamplingToken(other, token, NOW)).toEqual({
      ok: false,
      error: "invalid_signature",
    });
  });
});
