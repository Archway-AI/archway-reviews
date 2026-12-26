// FTC 16 CFR 465.5: a review collected for a free product shows "Received free product in
// exchange for an honest review" on every surface that shows or exports it. A coupon review keeps
// its "Incentivized review" output, and a low rating is never dropped.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPublicReadHandler } from "../../src/api/public-read.ts";
import {
  formatCommerceQuoteAttribution,
  renderCheckoutBlockSpec,
  type QuoteCandidate,
} from "../../src/domain/checkout-cro.ts";
import { renderGoogleProductReviewsFeedV24 } from "../../src/domain/google-feed.ts";
import {
  FREE_PRODUCT_DISCLOSURE_TEXT,
  INCENTIVIZED_REVIEW_LABEL,
  incentiveDisclosureLabel,
  isIncentivizedReview,
} from "../../src/domain/incentive-disclosure.ts";
import {
  RETAIL_SYNDICATION_PARTNERS,
  renderPartnerSyndicationPayload,
} from "../../src/domain/retail-syndication-delivery.ts";
import {
  buildProductReviewsJsonLd,
  renderReviewListHtml,
  type WidgetReviewItem,
} from "../../src/domain/rich-snippets.ts";
import {
  DEFAULT_SYNDICATION_EXPORTERS,
  type SyndicationReviewRecord,
} from "../../src/domain/syndication-feed.ts";
import { createCheckoutCroService } from "../../src/service/checkout-cro.ts";
import { renderReviewListHtml as renderWidgetPackageHtml } from "../../packages/reviews-widgets/src/index.ts";
import { createWorld, lead, reviewInput, type World } from "../support/world.ts";

const FREE = { kind: "free_product", disclosed: true } as const;
const COUPON = { kind: "coupon", disclosed: true } as const;
const NONE = { kind: "none", disclosed: false } as const;

describe("incentiveDisclosureLabel", () => {
  it("maps free_product to the exact text, even when disclosed is false", () => {
    expect(FREE_PRODUCT_DISCLOSURE_TEXT).toBe(
      "Received free product in exchange for an honest review",
    );
    expect(incentiveDisclosureLabel(FREE)).toBe(FREE_PRODUCT_DISCLOSURE_TEXT);
    expect(incentiveDisclosureLabel({ kind: "free_product", disclosed: false })).toBe(
      FREE_PRODUCT_DISCLOSURE_TEXT,
    );
    expect(isIncentivizedReview({ kind: "free_product" })).toBe(true);
  });
  it("keeps the coupon label and returns null for no incentive", () => {
    expect(incentiveDisclosureLabel(COUPON)).toBe(INCENTIVIZED_REVIEW_LABEL);
    expect(incentiveDisclosureLabel({ disclosed: true })).toBe(INCENTIVIZED_REVIEW_LABEL);
    expect(incentiveDisclosureLabel(NONE)).toBeNull();
    expect(incentiveDisclosureLabel(null)).toBeNull();
    expect(incentiveDisclosureLabel(undefined)).toBeNull();
    expect(isIncentivizedReview(NONE)).toBe(false);
  });
});

function widgetReview(incentive: { kind: string; disclosed: boolean }): WidgetReviewItem {
  const label = incentiveDisclosureLabel(incentive);
  return {
    id: "r-1",
    subjectKind: "product",
    productId: "p-1",
    rating: 1,
    title: "Not for me",
    body: "Too sweet.",
    authorName: "Sam",
    verifiedBuyer: false,
    insiderLabel: null,
    incentiveDisclosed: label !== null,
    incentiveDisclosure: label,
    language: null,
    submittedAt: "2026-11-01T10:00:00.000Z",
    replies: [],
    media: [],
  };
}

const jsonLd = (r: WidgetReviewItem) =>
  buildProductReviewsJsonLd({
    productName: "Mug",
    productUrl: "https://shop.example/p-1",
    productId: "p-1",
    summary: { count: 1, average: 5, histogram: { "1": 0, "2": 0, "3": 0, "4": 0, "5": 1 } },
    reviews: [r],
  }).review?.[0]?.reviewBody;

describe("rich snippets and the widget package", () => {
  it("shows the free-product text in the badge and the JSON-LD reviewBody, on a 1-star review", () => {
    const review = widgetReview(FREE);
    const html = renderReviewListHtml([review]);
    expect(html).toContain(
      `<span class="archway-badge-incentive">${FREE_PRODUCT_DISCLOSURE_TEXT}</span>`,
    );
    expect(html).toContain('data-rating="1"');
    const ld = buildProductReviewsJsonLd({
      productName: "Mug",
      productUrl: "https://shop.example/p-1",
      productId: "p-1",
      summary: { count: 1, average: 1, histogram: { "1": 1, "2": 0, "3": 0, "4": 0, "5": 0 } },
      reviews: [review],
    });
    expect(ld.review?.[0]?.reviewBody).toBe(`[${FREE_PRODUCT_DISCLOSURE_TEXT}] Too sweet.`);
    expect(renderWidgetPackageHtml([review])).toBe(html);
  });
  it("leaves a coupon review and a plain review as they were", () => {
    const coupon = widgetReview(COUPON);
    const couponHtml = renderReviewListHtml([coupon]);
    expect(couponHtml).toContain(
      '<span class="archway-badge-incentive">Incentivized Review</span>',
    );
    expect(couponHtml).not.toContain(FREE_PRODUCT_DISCLOSURE_TEXT);
    expect(renderWidgetPackageHtml([coupon])).toBe(couponHtml);
    expect(jsonLd(coupon)).toBe("[Incentivized review] Too sweet.");
    // A review with the flag only (an older payload) renders as before.
    const { incentiveDisclosure: _drop, ...legacy } = coupon;
    expect(renderReviewListHtml([legacy])).toBe(couponHtml);
    expect(jsonLd(legacy)).toBe("[Incentivized review] Too sweet.");
    const plain = widgetReview(NONE);
    expect(renderReviewListHtml([plain])).not.toContain("archway-badge-incentive");
    expect(jsonLd(plain)).toBe("Too sweet.");
  });
});

const candidate = (incentive: NonNullable<QuoteCandidate["incentive"]>): QuoteCandidate => ({
  reviewId: "r-1",
  productId: null,
  body: "Great",
  rating: 5,
  authorName: "Jordan",
  verifiedBuyer: true,
  // The SQL read has always returned this flag, which is false for a free product with no flag.
  incentiveDisclosed: incentive.disclosed === true,
  incentive,
  affiliation: "none",
});

describe("Checkout CRO badges", () => {
  const quoteSpec = {
    type: "quote_card",
    matchMode: "store_top",
    minRating: 4,
    verifiedOnly: false,
    maxBodyChars: 100,
  } as const;
  const base = {
    id: "q",
    slot: "before_express_checkout",
    order: 1,
    summary: { publishedCount: 1, verifiedCount: 1, averageRating: 5, verifiedAverageRating: 5 },
    spec: quoteSpec,
  } as const;

  it("carries the free-product text from the stored incentive and keeps it in the attribution", () => {
    const block = renderCheckoutBlockSpec({ ...base, quote: candidate(FREE) });
    expect(block).toMatchObject({
      incentiveDisclosed: true,
      incentiveDisclosure: FREE_PRODUCT_DISCLOSURE_TEXT,
    });
    const attribution = formatCommerceQuoteAttribution(block as never);
    expect(attribution).toContain(FREE_PRODUCT_DISCLOSURE_TEXT);
    expect(attribution.length).toBeLessThanOrEqual(100);
    // With an insider label the disclosure still fits whole; "Verified Buyer" yields.
    const insider = formatCommerceQuoteAttribution({
      ...(block as never as Record<string, unknown>),
      authorName: "A very long author name that must be cut",
      insiderLabel: "Affiliated with this brand",
    } as never);
    expect(insider).toContain(FREE_PRODUCT_DISCLOSURE_TEXT);
    expect(insider).toContain("Affiliated with this brand");
    expect(insider.length).toBeLessThanOrEqual(100);
  });
  it("keeps the coupon badge and the flag-only payload as they were", () => {
    const coupon = renderCheckoutBlockSpec({ ...base, quote: candidate(COUPON) });
    expect(formatCommerceQuoteAttribution(coupon as never)).toBe(
      "Jordan · Verified Buyer · Incentivized review",
    );
    const { incentive: _drop, ...flagOnly } = candidate(COUPON);
    const legacy = renderCheckoutBlockSpec({ ...base, quote: flagOnly });
    expect(legacy).toMatchObject({ incentiveDisclosed: true });
    expect(formatCommerceQuoteAttribution(legacy as never)).toBe(
      "Jordan · Verified Buyer · Incentivized review",
    );
    const plain = renderCheckoutBlockSpec({ ...base, quote: candidate(NONE) });
    expect(plain).toMatchObject({ incentiveDisclosed: false, incentiveDisclosure: null });
    expect(formatCommerceQuoteAttribution(plain as never)).toBe("Jordan · Verified Buyer");
  });
});

function record(incentive: { kind: string; disclosed: boolean }): SyndicationReviewRecord {
  const label = incentiveDisclosureLabel(incentive);
  return {
    reviewId: "r-1",
    reviewerName: "Sam",
    timestampIso: "2026-11-01T10:00:00.000Z",
    title: "Not for me",
    content: "Too sweet.",
    productUrl: "https://shop.example.com/products/p-1",
    productName: "Mug",
    rating: 1,
    sku: "p-1",
    brand: "Acme",
    isVerifiedPurchase: true,
    collectionMethod: "post_fulfillment",
    isIncentivized: label !== null,
    incentiveDisclosure: label,
    isSpam: false,
    insiderLabel: null,
    merchantReply: null,
  };
}

const withoutField = (r: SyndicationReviewRecord): SyndicationReviewRecord => {
  const { incentiveDisclosure: _drop, ...rest } = r;
  return rest;
};

const outputs = (r: SyndicationReviewRecord): string[] => [
  renderGoogleProductReviewsFeedV24({ publisherName: "Acme", reviews: [r] }),
  ...DEFAULT_SYNDICATION_EXPORTERS.map((e) => e.render({ publisherName: "Acme", reviews: [r] })),
  ...RETAIL_SYNDICATION_PARTNERS.map(
    (partner) =>
      renderPartnerSyndicationPayload({ partner, publisherName: "Acme", reviews: [r] }).body,
  ),
];

describe("feeds and retail partner payloads", () => {
  const free = record(FREE);
  const coupon = record(COUPON);
  const plain = record(NONE);

  it("Google v2.4 puts the text in the review content and keeps the 1-star review", () => {
    const xml = renderGoogleProductReviewsFeedV24({ publisherName: "Acme", reviews: [free] });
    expect(xml).toContain(`<content>[${FREE_PRODUCT_DISCLOSURE_TEXT}] Too sweet.</content>`);
    expect(xml).toContain("<is_incentivized_review>true</is_incentivized_review>");
    expect(xml).toContain('<overall min="1" max="5">1</overall>');
  });
  it("each syndication exporter shows the text for a free product", () => {
    expect(DEFAULT_SYNDICATION_EXPORTERS.map((e) => e.channel)).toEqual([
      "google_v2_4",
      "meta_commerce",
      "tiktok_shop",
      "retail_syndication",
    ]);
    for (const exporter of DEFAULT_SYNDICATION_EXPORTERS) {
      const out = exporter.render({ publisherName: "Acme", reviews: [free] });
      expect(out, exporter.channel).toContain(FREE_PRODUCT_DISCLOSURE_TEXT);
    }
    const meta = JSON.parse(
      DEFAULT_SYNDICATION_EXPORTERS[1]!.render({ publisherName: "Acme", reviews: [free] }),
    );
    expect(meta.reviews[0]).toMatchObject({
      incentivized: true,
      incentive_disclosure: FREE_PRODUCT_DISCLOSURE_TEXT,
      rating: 1,
    });
    const tiktok = JSON.parse(
      DEFAULT_SYNDICATION_EXPORTERS[2]!.render({ publisherName: "Acme", reviews: [free] }),
    );
    expect(tiktok.reviews[0]).toMatchObject({
      is_incentivized: true,
      incentive_disclosure: FREE_PRODUCT_DISCLOSURE_TEXT,
    });
    expect(
      DEFAULT_SYNDICATION_EXPORTERS[3]!.render({ publisherName: "Acme", reviews: [free] }),
    ).toContain(`<disclosure type="incentive">${FREE_PRODUCT_DISCLOSURE_TEXT}</disclosure>`);
  });
  it("every retail partner payload shows the text for a free product", () => {
    for (const partner of RETAIL_SYNDICATION_PARTNERS) {
      const payload = renderPartnerSyndicationPayload({
        partner,
        publisherName: "Acme",
        merchantDomain: "shop.example.com",
        reviews: [free],
      });
      expect(payload.body, partner).toContain(FREE_PRODUCT_DISCLOSURE_TEXT);
      expect(payload.reviewCount, partner).toBe(1);
    }
    const bv = renderPartnerSyndicationPayload({
      partner: "bazaarvoice",
      publisherName: "Acme",
      reviews: [free],
    });
    expect(bv.body).toContain(
      `<IncentiveDisclosure>${FREE_PRODUCT_DISCLOSURE_TEXT}</IncentiveDisclosure>`,
    );
    const walmart = JSON.parse(
      renderPartnerSyndicationPayload({
        partner: "walmart",
        publisherName: "Acme",
        reviews: [free],
      }).body,
    );
    expect(walmart.reviews[0].disclosures).toMatchObject({
      incentivized: true,
      disclosureText: FREE_PRODUCT_DISCLOSURE_TEXT,
    });
  });
  it("a coupon review and a review with no field give the same output as before", () => {
    // The coupon output equals the output of the same record without the new field.
    expect(outputs(coupon)).toEqual(outputs(withoutField(coupon)));
    for (const out of [...outputs(coupon), ...outputs(plain)]) {
      expect(out).not.toContain(FREE_PRODUCT_DISCLOSURE_TEXT);
      expect(out).not.toContain("IncentiveDisclosure>");
    }
    expect(outputs(coupon).join("\n")).toContain("<is_incentivized_review>true<");
    expect(outputs(plain).join("\n")).not.toContain("incentive_disclosure");
  });
});

describe("a free_product review in the database", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  it("carries the disclosure in the public read view, a feed and the checkout quote", async () => {
    // A commerce-host tenant, because the pilot profile that holds the quote card is a commerce one.
    const t = await w.core.createTenant({ host: "commerce", shopKey: "free-product.example.com" });
    const { reviewId } = await w.core.submitReview(
      t.id,
      reviewInput({
        incentive: { kind: "free_product", disclosed: true },
        content: { title: "Meh", body: "Free sample, not for me.", rating: 2 },
        author: { customerId: "c-free", displayName: "Riley", email: "riley@example.com" },
        verification: {
          status: "verified_buyer",
          method: "signed_link",
          verifiedAt: w.clock.now(),
        },
      }),
    );
    await w.decide(t.id, reviewId, { action: "publish" }, lead, "free-1");
    // A 5-star free-product review for the checkout quote (a quote card shows the top review).
    const top = await w.core.submitReview(
      t.id,
      reviewInput({
        incentive: { kind: "free_product", disclosed: true },
        content: { title: "Love it", body: "Free sample, I loved it.", rating: 5 },
        author: { customerId: "c-top", displayName: "Jordan", email: "jordan@example.com" },
        order: { orderId: "order-top", lineItemId: "li-top" },
        verification: {
          status: "verified_buyer",
          method: "signed_link",
          verifiedAt: w.clock.now(),
        },
      }),
    );
    await w.decide(t.id, top.reviewId, { action: "publish" }, lead, "free-2");

    // Public read: one review by id and the product list. The 2-star review is there.
    const handle = createPublicReadHandler({ pool: w.pool });
    const get = (path: string) => handle(new Request(`https://reviews.example${path}`));
    const one = (await (await get(`/v1/${t.publicKey}/reviews/${reviewId}`)).json()) as {
      review: { rating: number; incentiveDisclosed: boolean; incentiveDisclosure: string };
    };
    expect(one.review).toMatchObject({
      rating: 2,
      incentiveDisclosed: true,
      incentiveDisclosure: FREE_PRODUCT_DISCLOSURE_TEXT,
    });
    const list = (await (await get(`/v1/${t.publicKey}/products/prod-1/reviews`)).json()) as {
      reviews: { rating: number; incentiveDisclosure: string | null }[];
    };
    expect(list.reviews.map((r) => r.rating).toSorted()).toEqual([2, 5]);
    expect(list.reviews.every((r) => r.incentiveDisclosure === FREE_PRODUCT_DISCLOSURE_TEXT)).toBe(
      true,
    );

    // Checkout CRO: the SQL top-quote read returns the stored incentive and the block shows it.
    const profile = JSON.parse(
      readFileSync(
        join(import.meta.dirname, "..", "..", "examples", "magic-story-pilot.reviews-profile.json"),
        "utf8",
      ),
    ) as Record<string, unknown>;
    const plan = await w.core.planProfile(t.id, profile);
    await w.core.applyProfile(t.id, profile, plan, lead);
    const cro = createCheckoutCroService({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
      tenantSecret: () => "free-product-checkout-signing-32b",
    });
    let quote: Record<string, unknown> | undefined;
    for (let i = 0; i < 100 && !quote; i++) {
      const resp = await cro.renderBlocks(t.id, {
        slot: "before_express_checkout",
        cartToken: `cart_free_${i}`,
        cartLines: [{ productId: "prod-1", quantity: 1 }],
        subtotal: 4999,
        currencyCode: "USD",
      });
      quote = resp.blocks.find((b) => b.type === "quote_card") as
        Record<string, unknown> | undefined;
    }
    expect(quote).toMatchObject({
      reviewId: top.reviewId,
      incentiveDisclosed: true,
      incentiveDisclosure: FREE_PRODUCT_DISCLOSURE_TEXT,
    });
  });
});
