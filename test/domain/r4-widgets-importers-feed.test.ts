import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { renderGoogleProductReviewsFeedV24 } from "../../src/domain/google-feed.ts";
import {
  deriveImportKey,
  importKeyWindow,
  parseJudgemeCsv,
  parseOkendoCsv,
  parseTrustpilotCsv,
} from "../../src/domain/import-key.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import {
  buildProductReviewsJsonLd,
  renderReviewListHtml,
  renderStarBadgeHtml,
  serializeSafeJsonLd,
} from "../../src/domain/rich-snippets.ts";
import { isPrivateOrReservedIp, validateHttpsMediaUrl } from "../../src/domain/ssrf.ts";

const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(42) }, "k1");
const TENANT_ID = "33333333-3333-4333-8333-333333333333";

describe("Unit R4 domain: rich snippets, XSS escaping, import keys, CSV parsers, SSRF & Google v2.4 XML", () => {
  it("builds Product JSON-LD with escaped </script> XSS payload and never emits star markup for store reviews", () => {
    const xssBody = 'Great book! </script><script>alert("xss")</script>';
    const doc = buildProductReviewsJsonLd({
      productName: "Hero Storybook",
      productUrl: "https://shop.example.com/products/hero-storybook",
      productId: "prod-1",
      summary: { count: 2, average: 4.5, histogram: { "1": 0, "2": 0, "3": 0, "4": 1, "5": 1 } },
      reviews: [
        {
          id: "rev-1",
          subjectKind: "product",
          productId: "prod-1",
          rating: 5,
          title: "<b>Best</b>",
          body: xssBody,
          authorName: "Alex <script>",
          verifiedBuyer: true,
          insiderLabel: "Employee of this brand",
          incentiveDisclosed: false,
          language: "en",
          submittedAt: "2026-12-01T10:00:00.000Z",
          replies: [],
          media: [],
        },
        {
          id: "rev-store",
          subjectKind: "store",
          productId: null,
          rating: 5,
          title: "Great shop",
          body: "Fast checkout",
          authorName: "Sam",
          verifiedBuyer: true,
          insiderLabel: null,
          incentiveDisclosed: false,
          language: "en",
          submittedAt: "2026-12-02T10:00:00.000Z",
          replies: [],
          media: [],
        },
      ],
    });

    expect(doc["@type"]).toBe("Product");
    expect(doc.aggregateRating).toEqual({
      "@type": "AggregateRating",
      ratingValue: "4.5",
      ratingCount: 2,
      bestRating: 5,
      worstRating: 1,
    });
    // Store review filtered out of Product JSON-LD!
    expect(doc.review).toHaveLength(1);

    const serialized = serializeSafeJsonLd(doc);
    expect(serialized).not.toContain("</script>");
    expect(serialized).toContain("\\u003c/script\\u003e");

    // HTML renderers escape user text and render #review-{id} anchors & insider disclosure
    const html = renderReviewListHtml([
      {
        id: "rev-1",
        subjectKind: "product",
        productId: "prod-1",
        rating: 5,
        title: "<b>Best</b>",
        body: xssBody,
        authorName: "Alex <script>",
        verifiedBuyer: true,
        insiderLabel: "Employee of this brand",
        incentiveDisclosed: true,
        language: "en",
        submittedAt: "2026-12-01T10:00:00.000Z",
        replies: [{ body: "Thank you!", postedAt: "2026-12-02T00:00:00.000Z" }],
        media: [],
      },
    ]);
    expect(html).toContain('id="review-rev-1"');
    expect(html).toContain("Employee of this brand");
    expect(html).not.toContain("<script>");
    expect(renderStarBadgeHtml({ average: 4.9, count: 9412 })).toContain("4.9");
  });

  it("derives vendor-agnostic import keys with +/- 1 UTC day window and parses Judge.me, Okendo, and Trustpilot CSVs", () => {
    const kDay1 = deriveImportKey(keyring, TENANT_ID, {
      emailOrName: "  Alice@Example.com ",
      productMatchKey: "prod-1",
      submittedAt: new Date("2026-12-01T23:55:00.000Z"),
      body: "Loved  the\nbook!",
    });
    const windowNextDay = importKeyWindow(keyring, TENANT_ID, {
      emailOrName: "alice@example.com",
      productMatchKey: "prod-1",
      submittedAt: new Date("2026-12-02T00:05:00.000Z"),
      body: "Loved the book!",
    });
    expect(windowNextDay).toContain(kDay1.importKey);

    const jmRows = parseJudgemeCsv(
      [
        "title,body,rating,review_date,reviewer_name,reviewer_email,product_id,product_handle,reply,reply_date,picture_urls,curated",
        '"Great","Loved it, really!",5,2026-12-01 12:00:00 UTC,Alice,alice@example.com,101,hero-book,"Thanks!",2026-12-02,https://cdn.example.com/a.jpg,ok',
        '"Hidden","Not shown",1,2026-12-01 12:00:00 UTC,Bob,bob@example.com,101,hero-book,,, ,spam',
      ].join("\n"),
    );
    expect(jmRows).toHaveLength(2);
    expect(jmRows[0]).toMatchObject({
      source: "import_judgeme",
      sourceStatus: "published",
      replyBody: "Thanks!",
      productHandle: "hero-book",
    });
    expect(jmRows[1]?.sourceStatus).toBe("hidden");

    const okRows = parseOkendoCsv(
      [
        "name,email,body,rating,dateCreated,handle,isVerifiedBuyer,reply,replyIsPublic,status",
        'Carol,carol@example.com,"Wonderful gift",5,2026-12-01T10:00:00Z,site_review,true,"Appreciate it",true,published',
      ].join("\n"),
    );
    expect(okRows).toHaveLength(1);
    expect(okRows[0]).toMatchObject({
      source: "import_okendo",
      subjectKind: "store",
      replyIsPublic: true,
    });

    const tpRows = parseTrustpilotCsv(
      [
        "review_id,title,body,rating,created_at,consumer_name,consumer_email,sku,status",
        'tp-99,"Fast","Arrived quickly",5,2026-12-01T08:00:00Z,Dan,dan@example.com,SKU-1,published',
      ].join("\n"),
    );
    expect(tpRows).toHaveLength(1);
    expect(tpRows[0]).toMatchObject({
      source: "import_trustpilot",
      sourceId: "tp-99",
      sku: "SKU-1",
    });
  });

  it("blocks private, loopback, link-local, metadata, and non-HTTPS URLs in SSRF guard", () => {
    expect(validateHttpsMediaUrl("http://169.254.169.254/latest/meta-data/").ok).toBe(false);
    expect(validateHttpsMediaUrl("https://localhost/img.jpg").ok).toBe(false);
    expect(validateHttpsMediaUrl("https://cdn.example.com/photo.jpg").ok).toBe(true);
    expect(isPrivateOrReservedIp("169.254.169.254")).toBe(true);
    expect(isPrivateOrReservedIp("127.0.0.1")).toBe(true);
    expect(isPrivateOrReservedIp("10.0.0.5")).toBe(true);
    expect(isPrivateOrReservedIp("192.168.1.1")).toBe(true);
    expect(isPrivateOrReservedIp("::1")).toBe(true);
    expect(isPrivateOrReservedIp("::ffff:169.254.169.254")).toBe(true);
    expect(isPrivateOrReservedIp("93.184.216.34")).toBe(false);
  });

  it("generates valid Google Product Reviews v2.4 XML including low-star and is_spam rows with zero aggregator tag", () => {
    const xml = renderGoogleProductReviewsFeedV24({
      publisherName: "Pilot Books",
      reviews: [
        {
          reviewId: "rev-low-1",
          reviewerName: "Sam <B>",
          timestampIso: "2026-12-01T10:00:00.000Z",
          title: "Too small & thin",
          content: "Expected thicker pages.",
          productUrl: "https://shop.example.com/products/hero-book",
          productName: "Hero Book",
          rating: 2,
          gtin: "0123456789012",
          sku: "HERO-1",
          brand: "Pilot Books",
          isVerifiedPurchase: true,
          collectionMethod: "post_fulfillment",
          transactionId: "ord-1",
          isIncentivized: false,
          isSpam: false,
        },
        {
          reviewId: "rev-spam-2",
          reviewerName: "Spammer",
          timestampIso: "2026-12-02T10:00:00.000Z",
          title: null,
          content: "Buy cheap pills",
          productUrl: "https://shop.example.com/products/hero-book",
          productName: "Hero Book",
          rating: 5,
          isVerifiedPurchase: false,
          collectionMethod: "unsolicited",
          isIncentivized: false,
          isSpam: true,
        },
      ],
    });

    expect(xml).toContain("<version>2.4</version>");
    expect(xml).not.toContain("<aggregator>");
    expect(xml).toContain('<overall min="1" max="5">2</overall>');
    expect(xml).toContain("<is_spam>true</is_spam>");
    expect(xml).toContain("https://shop.example.com/products/hero-book#review-rev-low-1");
    expect(xml).toContain("Sam &lt;B&gt;");
    expect(xml).toContain("Too small &amp; thin");

    // Verify Shopify Theme App Extension Liquid templates escape user content!
    const liquid = readFileSync(
      join(
        import.meta.dirname,
        "..",
        "..",
        "extensions",
        "theme-app-extension",
        "blocks",
        "reviews.liquid",
      ),
      "utf8",
    );
    expect(liquid).toContain("| escape");
    expect(liquid).toContain("| json");
  });
});
