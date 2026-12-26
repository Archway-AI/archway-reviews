import { describe, expect, it } from "vitest";
import {
  escapeWidgetHtml,
  fetchProductReviews,
  hydrateReviewsWidgets,
  parseWidgetConfigAttr,
  renderCheckoutCroPreviewBadgeHtml,
  renderProductGroupBadgeHtml,
  renderReviewListHtml,
  renderReviewsWidgetSectionHtml,
  renderStarBadgeHtml,
  renderStarSummaryHtml,
  serializeWidgetConfigAttr,
  type HydratableWidgetElement,
  type WidgetRatingSummary,
  type WidgetReviewItem,
} from "../../packages/reviews-widgets/src/index.ts";

const XSS = '</script><script>alert("xss")</script>" onclick="alert(1)';

function review(overrides: Partial<WidgetReviewItem> = {}): WidgetReviewItem {
  return {
    id: "r1",
    subjectKind: "product",
    productId: "prod-1",
    rating: 5,
    title: "Great",
    body: "Loved it.",
    authorName: "Sam",
    verifiedBuyer: false,
    insiderLabel: null,
    incentiveDisclosed: false,
    language: "en",
    submittedAt: "2026-12-01T10:00:00.000Z",
    replies: [],
    media: [],
    ...overrides,
  };
}

const summary: WidgetRatingSummary = {
  count: 3,
  average: 4.3333,
  histogram: { "1": 0, "2": 0, "3": 1, "4": 0, "5": 2 },
};

/** Every `<script` must be the single JSON-LD opener; any raw `onclick="` means an attribute escaped. */
function assertNoInjection(html: string): void {
  expect(html).not.toContain("<script>alert");
  expect(html).not.toContain('" onclick="');
  const scripts = html.match(/<script\b/g) ?? [];
  const jsonLd = html.match(/<script type="application\/ld\+json">/g) ?? [];
  expect(scripts.length).toBe(jsonLd.length);
}

function makeHost(config: string | null): HydratableWidgetElement {
  return {
    innerHTML: "",
    getAttribute: (name) => (name === "data-archway-reviews-config" ? config : null),
  };
}

describe("Wave 2 storefront widgets", () => {
  it("omits a widget with an invalid subject kind", () => {
    const input = { subjectKind: "product" as const, summary, reviews: [review()] };
    Reflect.set(input, "subjectKind", XSS);
    expect(renderReviewsWidgetSectionHtml(input)).toBe("");
  });

  it.each([".", "..", "part/../other"])(
    "rejects dot segments in either widget key: %s",
    async (key) => {
      const opts = {
        apiOrigin: "https://reviews.example.com",
        publicKey: "pk",
        productId: "p1",
        fetchImpl: async () => Response.json({ summary, reviews: [], nextCursor: null }),
      };
      await expect(fetchProductReviews({ ...opts, publicKey: key })).rejects.toThrow();
      await expect(fetchProductReviews({ ...opts, productId: key })).rejects.toThrow();
    },
  );

  it("rejects malformed public review pages before hydration", async () => {
    const page = { summary, reviews: [review()], nextCursor: null };
    for (const body of [
      null,
      { ...page, summary: { ...summary, average: "4" } },
      { ...page, summary: { ...summary, count: "invalid" } },
      { ...page, reviews: {} },
      { ...page, reviews: [null] },
      { ...page, reviews: [{ ...review(), media: null }] },
      { ...page, reviews: [{ ...review(), replies: [{ body: 1, postedAt: null }] }] },
      { ...page, nextCursor: 3 },
    ]) {
      await expect(
        fetchProductReviews({
          apiOrigin: "https://reviews.example.com",
          publicKey: "pk",
          productId: "p1",
          fetchImpl: async () => Response.json(body),
        }),
      ).rejects.toThrow("Invalid Archway Reviews response");
    }
  });

  it("keeps the existing renderers and aliases compatible", () => {
    expect(renderStarSummaryHtml({ average: 4.5, count: 10 })).toBe(
      renderStarBadgeHtml({ average: 4.5, count: 10 }),
    );
    expect(escapeWidgetHtml(`<a href="x">'&'</a>`)).toBe(
      "&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;",
    );
  });

  it("renders an accessible SKU-family rollup badge", () => {
    const html = renderProductGroupBadgeHtml({
      averageRating: 4.94,
      reviewCount: 142,
      variantCount: 4,
      includesCrossStoreShares: true,
      verifiedReviewCount: 120,
      scopeLabel: "SKU family",
    });
    expect(html).toContain("4.9 ★");
    expect(html).toContain("142 reviews across 4 variants · 120 verified");
    expect(html).toContain('aria-label="4.9 out of 5 stars"');
    expect(html).toContain('data-cross-store="true"');
    expect(html).toContain("Includes reviews shared from our other stores");

    const plain = renderProductGroupBadgeHtml({
      averageRating: 4,
      reviewCount: 1,
      variantCount: 1,
      includesCrossStoreShares: false,
    });
    expect(plain).toContain("1 review<");
    expect(plain).not.toContain("verified");
    expect(plain).not.toContain("across");

    const empty = renderProductGroupBadgeHtml({
      averageRating: null,
      reviewCount: 0,
      variantCount: 3,
      includesCrossStoreShares: false,
    });
    expect(empty).toContain("No reviews yet");
  });

  it("escapes XSS payloads in the group badge scope label", () => {
    const html = renderProductGroupBadgeHtml({
      averageRating: 4.2,
      reviewCount: 9,
      variantCount: 2,
      includesCrossStoreShares: false,
      scopeLabel: XSS,
    });
    assertNoInjection(html);
    expect(html).toContain("&lt;/script&gt;&lt;script&gt;");
    expect(html).toContain("&quot; onclick=&quot;");
  });

  it("renders the Checkout CRO preview badge with an escaped variant key", () => {
    const html = renderCheckoutCroPreviewBadgeHtml({
      averageRating: 4.71,
      reviewCount: 2000,
      variantKey: XSS,
    });
    expect(html).toContain("4.7 ★");
    expect(html).toContain("2,000 reviews");
    assertNoInjection(html);
  });

  it("renders a full product section with disclosures, pagination, and one safe JSON-LD block", () => {
    const html = renderReviewsWidgetSectionHtml({
      subjectKind: "product",
      summary,
      reviews: [
        review({ id: "r1", body: XSS, authorName: XSS, verifiedBuyer: true }),
        review({ id: "r2", insiderLabel: "Employee", title: XSS }),
        review({ id: "r3", incentiveDisclosed: true }),
        review({ id: "r4" }),
      ],
      group: {
        averageRating: 4.3,
        reviewCount: 3,
        variantCount: 2,
        includesCrossStoreShares: false,
      },
      page: { pageSize: 3, nextCursor: 'c2"><img src=x onerror=alert(1)>' },
      jsonLd: {
        productName: XSS,
        productUrl: "https://shop.example.com/products/p",
        productId: "prod-1",
      },
      config: { publicKey: "pk_public", productId: "prod-1", limit: 3 },
    });

    assertNoInjection(html);
    expect(html).not.toContain("<img src=x");
    expect(html.match(/<script type="application\/ld\+json">/g)).toHaveLength(1);
    expect(html).toContain("\\u003c/script\\u003e");

    expect(html).toContain('class="archway-badge-verified">Verified Buyer');
    expect(html).toContain('class="archway-badge-insider">Employee');
    expect(html).toContain("archway-disclosure-verified");
    expect(html).toContain("archway-disclosure-insider");
    expect(html).toContain("FTC 16 CFR 465");
    expect(html).toContain("archway-disclosure-incentive");

    expect(html).toContain('id="review-r3"');
    expect(html).not.toContain('id="review-r4"');
    expect(html).toContain("data-next-cursor=");
    expect(html).toContain("across 2 variants");
    expect(html).toContain("data-archway-reviews-widget");
    expect(html).toContain(
      'data-archway-reviews-config="{&quot;publicKey&quot;:&quot;pk_public&quot;,',
    );
  });

  it("never emits JSON-LD or rich-result markup for store reviews (J11)", () => {
    const storeReviews = [review({ subjectKind: "store", productId: null })];
    const html = renderReviewsWidgetSectionHtml({
      subjectKind: "store",
      summary,
      reviews: storeReviews,
      jsonLd: { productName: "Store", productUrl: "https://shop.example.com", productId: "x" },
    });
    expect(html).not.toContain("application/ld+json");
    expect(html).not.toContain("aggregateRating");
    expect(html).toContain(renderReviewListHtml(storeReviews));

    const mixed = renderReviewsWidgetSectionHtml({
      subjectKind: "product",
      summary,
      reviews: [review({ id: "store-1", subjectKind: "store", productId: null, body: "STORE" })],
      jsonLd: { productName: "P", productUrl: "https://shop.example.com/p", productId: "prod-1" },
    });
    const ld = mixed.slice(mixed.indexOf('<script type="application/ld+json">'));
    expect(ld).not.toContain("STORE");
    expect(ld).not.toContain('"review"');
  });

  it("round-trips primitive-only widget config and rejects garbage", () => {
    const attr = serializeWidgetConfigAttr({
      publicKey: "pk",
      productId: XSS,
      limit: 5,
      bad: Number.NaN,
    });
    expect(attr).not.toContain('"');
    expect(attr).not.toContain("<");
    const unescaped = attr
      .replaceAll("&quot;", '"')
      .replaceAll("&lt;", "<")
      .replaceAll("&gt;", ">")
      .replaceAll("&#39;", "'")
      .replaceAll("&amp;", "&");
    expect(parseWidgetConfigAttr(unescaped)).toEqual({ publicKey: "pk", productId: XSS, limit: 5 });
    expect(parseWidgetConfigAttr("not json")).toBeNull();
    expect(parseWidgetConfigAttr("[1,2]")).toBeNull();
    expect(parseWidgetConfigAttr(null)).toBeNull();
    expect(parseWidgetConfigAttr('{"a":{"nested":true},"b":1}')).toEqual({ b: 1 });
  });

  it("hydrates widget hosts with escaped markup and skips hosts without config", async () => {
    const good = makeHost(JSON.stringify({ publicKey: "pk 1", productId: "prod/1", limit: 2 }));
    const missing = makeHost(null);
    const urls: string[] = [];
    const fetchImpl = (async (url: string) => {
      urls.push(url);
      return new Response(
        JSON.stringify({
          reviews: [review({ body: XSS })],
          summary,
          nextCursor: null,
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const count = await hydrateReviewsWidgets({
      root: { querySelectorAll: () => [good, missing] },
      apiOrigin: "https://reviews.example.com/",
      fetchImpl,
    });
    expect(count).toBe(1);
    expect(urls).toEqual([
      "https://reviews.example.com/v1/pk%201/products/prod%2F1/reviews?limit=2",
      // The hydrator asks for the product's topic chips beside the first page.
      "https://reviews.example.com/v1/public/pk%201/products/prod%2F1/topics",
    ]);
    expect(good.innerHTML).toContain("archway-reviews-list");
    expect(good.innerHTML).not.toContain('<section class="archway-reviews-widget"');
    assertNoInjection(good.innerHTML);
    expect(missing.innerHTML).toBe("");
  });
});
