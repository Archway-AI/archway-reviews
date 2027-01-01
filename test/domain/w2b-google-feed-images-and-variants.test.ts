import { describe, expect, it } from "vitest";
import {
  normalizeGtin,
  renderGoogleProductReviewsFeedV24,
  reviewerImageHref,
  type GoogleFeedReviewItem,
} from "../../src/domain/google-feed.ts";

const base: GoogleFeedReviewItem = {
  reviewId: "r1",
  reviewerName: "Ada",
  timestampIso: "2026-12-01T09:00:00.000Z",
  title: "Great",
  content: "Loved it",
  productUrl: "https://shop.example.com/products/mug",
  productName: "Mug",
  rating: 5,
  isVerifiedPurchase: true,
  collectionMethod: "post_fulfillment",
  isIncentivized: false,
  isSpam: false,
};

function productIds(xml: string): string {
  return /<product_ids>.*<\/product_ids>/.exec(xml)?.[0] ?? "";
}

describe("normalizeGtin", () => {
  it("accepts GTIN-8, 12, 13 and 14 with a correct check digit", () => {
    expect(normalizeGtin("96385074")).toBe("96385074");
    expect(normalizeGtin("036000291452")).toBe("036000291452");
    expect(normalizeGtin("0123456789012")).toBe("0123456789012");
    expect(normalizeGtin("10036000291459")).toBe("10036000291459");
    expect(normalizeGtin(" 0123-4567 89012 ")).toBe("0123456789012");
  });

  it("rejects a wrong check digit, a wrong length and non-digits", () => {
    for (const bad of ["0123456789013", "12345", "1234567890123456", "GTIN-1001", "", null]) {
      expect(normalizeGtin(bad)).toBeNull();
    }
  });
});

describe("reviewerImageHref", () => {
  it("keeps absolute https URLs only", () => {
    expect(reviewerImageHref("https://cdn.example.com/a.jpg")).toBe(
      "https://cdn.example.com/a.jpg",
    );
    for (const bad of [
      "http://cdn.example.com/a.jpg",
      "//cdn.example.com/a.jpg",
      "/media/a.jpg",
      "javascript:alert(1)",
      "https://user:pw@cdn.example.com/a.jpg",
      "not a url",
    ]) {
      expect(reviewerImageHref(bad)).toBeNull();
    }
  });
});

describe("Google feed reviewer images", () => {
  it("writes reviewer_images after review_url and before ratings, escaped and deduped", () => {
    const xml = renderGoogleProductReviewsFeedV24({
      publisherName: "Shop",
      reviews: [
        {
          ...base,
          reviewerImageUrls: [
            "https://cdn.example.com/a.jpg?x=1&y=2",
            "https://cdn.example.com/a.jpg?x=1&y=2",
            "http://insecure.example.com/b.jpg",
            "https://cdn.example.com/c.jpg",
          ],
        },
      ],
    });
    expect(xml).toContain(
      [
        '      <review_url type="group">https://shop.example.com/products/mug#review-r1</review_url>',
        "      <reviewer_images>",
        "        <reviewer_image><url>https://cdn.example.com/a.jpg?x=1&amp;y=2</url></reviewer_image>",
        "        <reviewer_image><url>https://cdn.example.com/c.jpg</url></reviewer_image>",
        "      </reviewer_images>",
        '      <ratings><overall min="1" max="5">5</overall></ratings>',
      ].join("\n"),
    );
  });

  it("omits the element without usable images", () => {
    for (const reviewerImageUrls of [undefined, [], ["http://x.example.com/a.jpg"]]) {
      const xml = renderGoogleProductReviewsFeedV24({
        publisherName: "Shop",
        reviews: [{ ...base, ...(reviewerImageUrls ? { reviewerImageUrls } : {}) }],
      });
      expect(xml).not.toContain("reviewer_image");
    }
  });
});

describe("Google feed product identifiers", () => {
  it("emits every variant once, sorted, and drops invalid GTINs", () => {
    const xml = renderGoogleProductReviewsFeedV24({
      publisherName: "Shop",
      reviews: [
        {
          ...base,
          gtin: "0123456789012",
          sku: "SKU-B",
          mpn: "MPN-1",
          brand: "Mug Co",
          gtins: ["96385074", "0123456789012", "GTIN-BAD", "0123456789013", null],
          skus: ["SKU-C", "SKU-A", "SKU-B", " ", null],
          mpns: ["MPN-1"],
        },
      ],
    });
    expect(productIds(xml)).toBe(
      "<product_ids>" +
        "<gtins><gtin>0123456789012</gtin><gtin>96385074</gtin></gtins>" +
        "<mpns><mpn>MPN-1</mpn></mpns>" +
        "<skus><sku>SKU-A</sku><sku>SKU-B</sku><sku>SKU-C</sku></skus>" +
        "<brands><brand>Mug Co</brand></brands>" +
        "</product_ids>",
    );
  });

  it("drops the GTIN container when every GTIN is invalid, and keeps an invalid-only item stable", () => {
    const xml = renderGoogleProductReviewsFeedV24({
      publisherName: "Shop",
      reviews: [{ ...base, gtin: "GTIN-1", sku: "S1" }],
    });
    expect(productIds(xml)).toBe("<product_ids><skus><sku>S1</sku></skus></product_ids>");
  });
});
