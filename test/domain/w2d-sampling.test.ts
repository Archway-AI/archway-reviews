import { describe, expect, it } from "vitest";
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
  parseRecipientCsv,
  samplingDisclosureProblem,
  validateCampaignInput,
  validateCampaignPatch,
  validateRecipientBatch,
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

describe("disclosure neutrality lint", () => {
  it("accepts the standard text", () => {
    expect(samplingDisclosureProblem(FREE_PRODUCT_DISCLOSURE_TEXT)).toBeNull();
  });

  it("refuses text that asks for or rewards a positive review", () => {
    expect(
      samplingDisclosureProblem(
        "Received free product. Please leave a 5 star review to keep getting samples.",
      ),
    ).not.toBeNull();
    expect(
      samplingDisclosureProblem("Received free product in exchange for a positive review"),
    ).not.toBeNull();
  });

  it("still checks the copy that follows a neutral lead-in", () => {
    for (const text of [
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
    ]) {
      expect(["rating_gated", "not_neutral"], text).toContain(samplingDisclosureProblem(text));
    }
  });

  it("accepts a neutral lead-in that ends the sentence", () => {
    for (const text of [
      "Received a free sample. We welcome your honest review whether it is good or bad.",
      "Received free product regardless of the rating you give",
      "Received a free sample. Share your view, whether you love it or not.",
      "Free sample. Get a coupon if you love it or don't—every opinion counts.",
      "Free sample. Rate us from one to five stars.",
      "Free sample. If your review is positive or negative, you get 10% off.",
      "Free sample. If your review or rating is positive or negative, you get 10% off.",
      "Free sample. We welcome all opinions. Please don't leave a review containing personal information.",
    ]) {
      expect(samplingDisclosureProblem(text), text).toBeNull();
    }
  });

  it("refuses text that does not say the product was free", () => {
    expect(samplingDisclosureProblem("Thanks for sharing your thoughts with us")).not.toBeNull();
    expect(samplingDisclosureProblem("Your order qualifies for free shipping.")).toBe(
      "missing_free_product",
    );
    expect(samplingDisclosureProblem("The reviewer did not receive any free product.")).toBe(
      "missing_free_product",
    );
    expect(samplingDisclosureProblem("Free gift wrapping included on every order.")).toBe(
      "missing_free_product",
    );
    expect(samplingDisclosureProblem("No free product was provided for this review.")).toBe(
      "missing_free_product",
    );
    expect(
      samplingDisclosureProblem("The reviewer received a complimentary shipping upgrade."),
    ).toBe("missing_free_product");
    expect(samplingDisclosureProblem("The reviewer was given free gift wrap.")).toBe(
      "missing_free_product",
    );
    expect(samplingDisclosureProblem("This order includes free gift-wrapping.")).toBe(
      "missing_free_product",
    );
    expect(samplingDisclosureProblem("We did not send the reviewer a free sample.")).toBe(
      "missing_free_product",
    );
    expect(samplingDisclosureProblem("This product was not supplied for free.")).toBe(
      "missing_free_product",
    );
    expect(samplingDisclosureProblem("The reviewer received free express shipping.")).toBe(
      "missing_free_product",
    );
    expect(samplingDisclosureProblem("The reviewer received free tracked shipping.")).toBe(
      "missing_free_product",
    );
    expect(samplingDisclosureProblem("The reviewer received free insured shipping.")).toBe(
      "missing_free_product",
    );
    expect(
      samplingDisclosureProblem("The reviewer received free tracked and insured shipping."),
    ).toBe("missing_free_product");
    expect(
      samplingDisclosureProblem(
        "The reviewer received free fully tracked and fully insured shipping.",
      ),
    ).toBe("missing_free_product");
    expect(
      samplingDisclosureProblem(
        "The reviewer received free fully tracked & fully insured shipping.",
      ),
    ).toBe("missing_free_product");
    expect(samplingDisclosureProblem("The reviewer received a consultation at no cost.")).toBe(
      "missing_free_product",
    );
    expect(samplingDisclosureProblem("The reviewer received a shipping upgrade at no cost.")).toBe(
      "missing_free_product",
    );
    expect(samplingDisclosureProblem("The reviewer received gift wrap at no cost.")).toBe(
      "missing_free_product",
    );
    expect(samplingDisclosureProblem("The reviewer has not been sent a free sample.")).toBe(
      "missing_free_product",
    );
    expect(samplingDisclosureProblem("The reviewer has not yet been sent a free sample.")).toBe(
      "missing_free_product",
    );
    expect(samplingDisclosureProblem("The reviewer has not been mailed a free sample.")).toBe(
      "missing_free_product",
    );
    expect(samplingDisclosureProblem("The reviewer was sent a sample that was not free.")).toBe(
      "missing_free_product",
    );
    expect(samplingDisclosureProblem("The reviewer has not been given a free sample.")).toBe(
      "missing_free_product",
    );
    expect(samplingDisclosureProblem("The reviewer received a sample and paid for it.")).toBe(
      "missing_free_product",
    );
    expect(
      samplingDisclosureProblem("The reviewer was offered a free sample but paid $5 for it."),
    ).toBe("missing_free_product");
    expect(
      samplingDisclosureProblem(
        "The reviewer was offered a free sample but paid five dollars for it.",
      ),
    ).toBe("missing_free_product");
    expect(
      samplingDisclosureProblem("The reviewer was offered a free sample, which cost $5."),
    ).toBe("missing_free_product");
    expect(
      samplingDisclosureProblem("The reviewer was offered a free sample, but never received it."),
    ).toBe("missing_free_product");
    expect(
      samplingDisclosureProblem("The reviewer was offered a free sample but paid USD 5 for it."),
    ).toBe("missing_free_product");
    expect(
      samplingDisclosureProblem(
        "The reviewer was offered a free sample but paid thirteen dollars for it.",
      ),
    ).toBe("missing_free_product");
    expect(
      samplingDisclosureProblem("The reviewer was offered a free sample but paid $15 for it."),
    ).toBe("missing_free_product");
    expect(
      samplingDisclosureProblem("The reviewer was offered a free sample but paid $5.00 for it."),
    ).toBe("missing_free_product");
    expect(
      samplingDisclosureProblem("Recommend Northwind Goods to your friends—for a free sample."),
    ).not.toBeNull();
    expect(
      samplingDisclosureProblem("Recommend Northwind Goods to your friends, get a free sample."),
    ).not.toBeNull();
    expect(
      samplingDisclosureProblem("Recommend Northwind Goods to your friends (for a free sample)."),
    ).not.toBeNull();
    expect(
      samplingDisclosureProblem(
        "The reviewer was offered a free sample but it was never delivered.",
      ),
    ).toBe("missing_free_product");
    expect(
      samplingDisclosureProblem("The reviewer was offered a free sample but received nothing."),
    ).toBe("missing_free_product");
    expect(
      samplingDisclosureProblem(
        "The reviewer was offered a free sample but only received a coupon.",
      ),
    ).toBe("missing_free_product");
    expect(
      samplingDisclosureProblem("The reviewer received a free sample but paid AED 5 for it."),
    ).toBe("missing_free_product");
    expect(
      samplingDisclosureProblem("The reviewer received a free sample but paid $1,000.00 for it."),
    ).toBe("missing_free_product");
    expect(
      samplingDisclosureProblem(
        "The reviewer received a free sample but paid $15, plus shipping, for it.",
      ),
    ).toBe("missing_free_product");
    expect(
      samplingDisclosureProblem(
        "The reviewer received a free sample but paid $15 for it plus shipping.",
      ),
    ).toBe("missing_free_product");
    expect(samplingDisclosureProblem("I was given a coupon. See https://example.com/gifted")).toBe(
      "missing_free_product",
    );
    expect(
      samplingDisclosureProblem("The reviewer received free fully tracked/fully insured shipping."),
    ).toBe("missing_free_product");
    expect(
      samplingDisclosureProblem("A free sample was offered but only a coupon was received."),
    ).toBe("missing_free_product");
    expect(
      samplingDisclosureProblem(
        "The reviewer was offered a free sample but only received one coupon.",
      ),
    ).toBe("missing_free_product");
    expect(
      samplingDisclosureProblem(
        "The reviewer was offered a free sample and accepted it, but delivery failed.",
      ),
    ).toBe("missing_free_product");
    expect(
      samplingDisclosureProblem("The reviewer received a free sample but paid TRY 5 for it."),
    ).toBe("missing_free_product");
    expect(
      samplingDisclosureProblem("The reviewer received a free sample but paid 5 RUB for it."),
    ).toBe("missing_free_product");
    expect(
      samplingDisclosureProblem("The reviewer received a free sample but paid 1 000 EUR for it."),
    ).toBe("missing_free_product");
    expect(
      samplingDisclosureProblem(
        "The reviewer received a free sample but paid 1\u202F000 EUR for it.",
      ),
    ).toBe("missing_free_product");
    expect(
      samplingDisclosureProblem(
        "The reviewer received a free sample but paid a total of $15 for it.",
      ),
    ).toBe("missing_free_product");
    expect(
      samplingDisclosureProblem(
        "The reviewer received a free sample and paid $15 for shipping and for the item.",
      ),
    ).toBe("missing_free_product");
    expect(
      samplingDisclosureProblem(
        "The reviewer received a free sample and paid $15 for shipping and the kit.",
      ),
    ).toBe("missing_free_product");
    expect(
      samplingDisclosureProblem(
        "The reviewer received a free sample and paid $15 for shipping and handling and the item.",
      ),
    ).toBe("missing_free_product");
    expect(
      samplingDisclosureProblem(
        "The reviewer received a free sample and paid $15 for shipping & the item.",
      ),
    ).toBe("missing_free_product");
    expect(samplingDisclosureProblem("I was given a coupon. See HTTPS://example.com/gifted")).toBe(
      "missing_free_product",
    );
    expect(
      samplingDisclosureProblem(
        "I was given a coupon. See https://example.com/kit_(blue_(gifted))",
      ),
    ).toBe("missing_free_product");
    expect(samplingDisclosureProblem("The reviewer received free tracked+insured shipping.")).toBe(
      "missing_free_product",
    );
    expect(
      samplingDisclosureProblem(
        "The reviewer received free fully tracked + fully insured shipping.",
      ),
    ).toBe("missing_free_product");
    expect(
      samplingDisclosureProblem(
        "The reviewer was offered a free sample but received this coupon instead.",
      ),
    ).toBe("missing_free_product");
    expect(
      samplingDisclosureProblem(
        "The reviewer was offered a free sample and accepted it, but delivery was unsuccessful.",
      ),
    ).toBe("missing_free_product");
    expect(
      samplingDisclosureProblem(
        "The reviewer was offered a free sample and accepted it, but it is still in transit.",
      ),
    ).toBe("missing_free_product");
    expect(
      samplingDisclosureProblem("The reviewer received a free sample but paid exactly $15 for it."),
    ).toBe("missing_free_product");
    expect(
      samplingDisclosureProblem(
        "The reviewer received a free sample but paid an extra $15 for it.",
      ),
    ).toBe("missing_free_product");
    expect(
      samplingDisclosureProblem(
        "The reviewer received a free sample but paid a total of ALL 5 for it.",
      ),
    ).toBe("missing_free_product");
    expect(
      samplingDisclosureProblem(
        "The reviewer received a free sample and paid $15 for shipping as well as the item.",
      ),
    ).toBe("missing_free_product");
    expect(
      samplingDisclosureProblem(
        "The reviewer received a free sample and paid $15 for shipping and both items.",
      ),
    ).toBe("missing_free_product");
    expect(
      samplingDisclosureProblem(
        "The reviewer received a free sample and paid $15 for shipping and two items.",
      ),
    ).toBe("missing_free_product");
    expect(
      samplingDisclosureProblem(
        "The reviewer received a free sample and paid $15 for shipping + the product.",
      ),
    ).toBe("missing_free_product");
    expect(
      samplingDisclosureProblem(
        "Free sample. See HTTPS://example.com/products/kit_(blue_(5-star-reviews))",
      ),
    ).toBeNull();
    expect(
      samplingDisclosureProblem(
        "The reviewer received a free sample and paid exactly $15 for shipping.",
      ),
    ).toBeNull();
    expect(
      samplingDisclosureProblem(
        "The reviewer received a free sample and paid $15 for shipping + handling.",
      ),
    ).toBeNull();
    expect(
      samplingDisclosureProblem(
        "The reviewer received a free sample and paid $15 for shipping and wrote an honest review.",
      ),
    ).toBeNull();
    expect(
      samplingDisclosureProblem("I was given a coupon. See https://[2001:db8::1]/gifted"),
    ).toBe("missing_free_product");
    expect(
      samplingDisclosureProblem(
        "I was given a coupon. See HTTPS://example.com/search?tags[]=gifted",
      ),
    ).toBe("missing_free_product");
    expect(
      samplingDisclosureProblem("The reviewer received free tracked (insured) shipping."),
    ).toBe("missing_free_product");
    expect(samplingDisclosureProblem("The reviewer received free tracked—insured shipping.")).toBe(
      "missing_free_product",
    );
    expect(
      samplingDisclosureProblem(
        "The reviewer was offered a free sample and it was shipped but the package was lost.",
      ),
    ).toBe("missing_free_product");
    expect(
      samplingDisclosureProblem(
        "The reviewer was offered a free sample but received this gift card instead.",
      ),
    ).toBe("missing_free_product");
    expect(
      samplingDisclosureProblem(
        "The reviewer received a free sample and paid an extra, nonrefundable $15 for it.",
      ),
    ).toBe("missing_free_product");
    expect(
      samplingDisclosureProblem(
        "The reviewer received a free sample and paid a grand total of just over $15 for it.",
      ),
    ).toBe("missing_free_product");
    expect(
      samplingDisclosureProblem(
        "The reviewer received a free sample and paid $15 for shipping fees and the product.",
      ),
    ).toBe("missing_free_product");
    expect(
      samplingDisclosureProblem(
        "The reviewer received a free sample and paid $15 for shipping and handling fees and the product.",
      ),
    ).toBe("missing_free_product");
    expect(
      samplingDisclosureProblem(
        "The reviewer received a free sample and paid $15 for shipping (+ the product).",
      ),
    ).toBe("missing_free_product");
    expect(
      samplingDisclosureProblem("Free sample. See https://[2001:db8::1]/5-star-reviews"),
    ).toBeNull();
    expect(
      samplingDisclosureProblem(
        "The reviewer received a free sample and paid $15 for shipping fees.",
      ),
    ).toBeNull();
    expect(
      samplingDisclosureProblem(
        "The reviewer received a free sample and paid $15 for shipping and handling fees.",
      ),
    ).toBeNull();
    expect(
      samplingDisclosureProblem(
        "Free sample. See https://example.com/products/kit_(5-star-reviews)",
      ),
    ).toBeNull();
    expect(
      samplingDisclosureProblem(
        "Free sample. Tell us whether or not you recommend Northwind Goods.",
      ),
    ).toBeNull();
    expect(samplingDisclosureProblem("Free sample. You don't have to recommend us.")).toBeNull();
    expect(
      samplingDisclosureProblem(
        "I received a free sample, but I did not receive free fully tracked/fully insured shipping.",
      ),
    ).toBeNull();
    expect(
      samplingDisclosureProblem(
        "The reviewer was offered a free sample and received it at no cost.",
      ),
    ).toBeNull();
    expect(
      samplingDisclosureProblem(
        "The reviewer received a free sample and paid $15 for the shipping.",
      ),
    ).toBeNull();
    expect(
      samplingDisclosureProblem(
        "The reviewer received a free sample and paid $15 only for shipping.",
      ),
    ).toBeNull();
    expect(
      samplingDisclosureProblem(
        "The reviewer received a free sample and paid $15 solely for shipping.",
      ),
    ).toBeNull();
    expect(
      samplingDisclosureProblem("Free sample. You do not need to leave a 5-star review."),
    ).toBeNull();
    expect(samplingDisclosureProblem("Free sample. We do not require a 5-star review.")).toBeNull();
    expect(samplingDisclosureProblem("Free sample. I do not require a 5-star review.")).toBeNull();
    expect(samplingDisclosureProblem("Free sample. We do not require a good review.")).toBeNull();
    expect(samplingDisclosureProblem("The reviewer received this mug at no cost.")).toBeNull();
    expect(
      samplingDisclosureProblem("The reviewer received this handmade blue coffee mug at no cost."),
    ).toBeNull();
    expect(samplingDisclosureProblem("We gave the reviewer this mug at no cost.")).toBeNull();
    expect(
      samplingDisclosureProblem("I received a free sample, but did not receive any free shipping."),
    ).toBeNull();
    expect(
      samplingDisclosureProblem(
        "I received a free sample, but I did not receive free express shipping.",
      ),
    ).toBeNull();
    expect(
      samplingDisclosureProblem(
        "I received a free sample, but I did not receive free tracked shipping.",
      ),
    ).toBeNull();
    expect(
      samplingDisclosureProblem("The reviewer received a free sample and did not pay for it."),
    ).toBeNull();
    expect(samplingDisclosureProblem("The reviewer received a free sample worth $25.")).toBeNull();
    expect(
      samplingDisclosureProblem("The reviewer received a free sample and paid $15 for shipping."),
    ).toBeNull();
    expect(
      samplingDisclosureProblem("The reviewer received a free sample and paid $5.00 for shipping."),
    ).toBeNull();
    expect(
      samplingDisclosureProblem(
        "I received a free sample, but I did not receive free fully tracked and fully insured shipping.",
      ),
    ).toBeNull();
    expect(
      samplingDisclosureProblem(
        "I received a free sample, but I did not receive free fully tracked & fully insured shipping.",
      ),
    ).toBeNull();
    expect(
      samplingDisclosureProblem("Free sample. See https://example.com/5-star-reviews"),
    ).toBeNull();
    expect(
      samplingDisclosureProblem(
        "The reviewer received a free sample and paid $15 for fully tracked and fully insured shipping.",
      ),
    ).toBeNull();
    expect(
      samplingDisclosureProblem("The reviewer was offered a free sample and received it."),
    ).toBeNull();
  });
});

describe("recipient batches", () => {
  const row = (n: number) => ({ email: `u${n}@example.com`, productId: "p1" });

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
