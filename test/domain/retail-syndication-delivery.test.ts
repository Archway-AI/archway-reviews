import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  DELIVERY_MAX_ATTEMPTS,
  RETAIL_SYNDICATION_PARTNERS,
  SYNDICATION_RETRY_DELAYS_MS,
  SYNDICATION_TRANSPORTS,
  computeDeliveryNextAttempt,
  evaluateGoogleSellerRatingsEligibility,
  isValidBatchKey,
  renderPartnerSyndicationPayload,
  signSyndicationPayload,
  validateSyndicationTargetInput,
  type RetailSyndicationPartner,
} from "../../src/domain/retail-syndication-delivery.ts";
import type { SyndicationReviewRecord } from "../../src/domain/syndication-feed.ts";

const NOW = new Date("2026-12-01T00:00:00.000Z");
const DAY = 86_400_000;

function record(overrides: Partial<SyndicationReviewRecord> = {}): SyndicationReviewRecord {
  return {
    reviewId: "r-1",
    reviewerName: "Sam",
    timestampIso: "2026-11-01T10:00:00.000Z",
    title: "Fine",
    content: "It works.",
    productUrl: "https://shop.example.com/products/p-1",
    productName: "Mug",
    rating: 5,
    sku: "p-1",
    gtin: "00012345678905",
    upc: "012345678905",
    brand: "Acme",
    isVerifiedPurchase: true,
    collectionMethod: "post_fulfillment",
    isIncentivized: false,
    isSpam: false,
    insiderLabel: null,
    merchantReply: null,
    ...overrides,
  };
}

const target = (overrides: Record<string, unknown> = {}) => ({
  partner: "walmart",
  channel: "retail_syndication",
  transport: "https_push",
  endpointUrl: "https://partner.example.com/ingest",
  ...overrides,
});

describe("validateSyndicationTargetInput", () => {
  it("accepts a well-formed target and defaults the auth header", () => {
    const parsed = validateSyndicationTargetInput(
      target({ partnerAccountId: " seller-42 ", credential: "tok_abc" }),
    );
    expect(parsed).toEqual({
      ok: true,
      value: {
        partner: "walmart",
        channel: "retail_syndication",
        transport: "https_push",
        endpointUrl: "https://partner.example.com/ingest",
        authHeaderName: "authorization",
        partnerAccountId: "seller-42",
        credential: "tok_abc",
        enabled: true,
        expectedUpdatedAt: null,
        sftp: null,
      },
    });
  });

  // sftp_direct takes host fields instead of an endpoint URL: test/domain/w2d-sftp-target-input.test.ts.
  it("covers every partner and URL transport", () => {
    for (const partner of RETAIL_SYNDICATION_PARTNERS) {
      for (const transport of SYNDICATION_TRANSPORTS.filter((t) => t !== "sftp_direct")) {
        expect(validateSyndicationTargetInput(target({ partner, transport })).ok).toBe(true);
      }
    }
  });

  it.each([
    ["https://localhost/x", "endpoint_forbidden_host"],
    ["https://127.0.0.1/x", "endpoint_private_ip"],
    ["https://10.1.2.3/x", "endpoint_private_ip"],
    ["https://172.16.0.9/x", "endpoint_private_ip"],
    ["https://192.168.1.1/x", "endpoint_private_ip"],
    ["https://169.254.169.254/latest/meta-data", "endpoint_private_ip"],
    ["https://metadata.google.internal/x", "endpoint_forbidden_host"],
    ["https://[::1]/x", "endpoint_private_ip"],
    ["http://partner.example.com/x", "endpoint_https_only"],
    ["sftp://partner.example.com/x", "endpoint_https_only"],
    ["https://user:pass@partner.example.com/x", "endpoint_credentials_in_url"],
    ["https://partner.example.com/x#frag", "endpoint_fragment_not_allowed"],
    ["not a url", "endpoint_invalid_url"],
  ])("refuses endpoint %s", (endpointUrl, error) => {
    expect(validateSyndicationTargetInput(target({ endpointUrl }))).toEqual({ ok: false, error });
  });

  it.each([
    [{ partner: "amazon" }, "invalid_partner"],
    [{ channel: "rss" }, "invalid_channel"],
    [{ transport: "ftp" }, "invalid_transport"],
    [{ authHeaderName: "Bad Header" }, "invalid_auth_header_name"],
    [{ authHeaderName: "x-archway-signature" }, "invalid_auth_header_name"],
    [{ authHeaderName: "host" }, "invalid_auth_header_name"],
    [{ partnerAccountId: "a\nb" }, "invalid_partner_account_id"],
    [{ credential: "" }, "invalid_credential"],
    [{ credential: "a\r\nInjected: 1" }, "invalid_credential"],
    [{ credential: "bad\nvalue" }, "invalid_credential"],
    [{ credential: "secret-🔑" }, "invalid_credential"],
    [{ credential: "caf\u00e9" }, "invalid_credential"],
    [{ credential: "tab\there" }, "invalid_credential"],
    [{ credential: " padded " }, "invalid_credential"],
    [{ enabled: "yes" }, "invalid_enabled"],
  ])("refuses %j", (overrides, error) => {
    expect(validateSyndicationTargetInput(target(overrides))).toEqual({ ok: false, error });
  });

  it("accepts a printable ASCII credential with inner spaces", () => {
    const result = validateSyndicationTargetInput(target({ credential: "Bearer tok_abc~!" }));
    expect(result.ok && result.value.credential).toBe("Bearer tok_abc~!");
  });

  it("refuses non-objects", () => {
    expect(validateSyndicationTargetInput(null)).toEqual({ ok: false, error: "invalid_input" });
    expect(validateSyndicationTargetInput([])).toEqual({ ok: false, error: "invalid_input" });
  });
});

describe("renderPartnerSyndicationPayload (FTC 16 CFR 465)", () => {
  const reviews = [
    record({ reviewId: "one-star", rating: 1, content: "Broke on day one." }),
    record({ reviewId: "two-star", rating: 2 }),
    record({ reviewId: "three-star", rating: 3, isIncentivized: true }),
    record({
      reviewId: "four-star",
      rating: 4,
      insiderLabel: "Reviewer is an employee of the brand",
    }),
    record({ reviewId: "five-star", rating: 5 }),
    record({ reviewId: "spam", rating: 5, isSpam: true }),
  ];
  const partners: readonly RetailSyndicationPartner[] = RETAIL_SYNDICATION_PARTNERS;

  it.each(partners)("%s keeps every rating, drops only spam, keeps disclosures", (partner) => {
    const payload = renderPartnerSyndicationPayload({
      partner,
      publisherName: "Acme",
      merchantDomain: "acme.example.com",
      reviews,
    });
    expect(payload.reviewCount).toBe(5);
    for (const id of ["one-star", "two-star", "three-star", "four-star", "five-star"]) {
      expect(payload.body).toContain(id);
    }
    expect(payload.body).not.toContain('"spam"');
    expect(payload.body).not.toContain('id="spam"');
    expect(payload.body).toContain("Reviewer is an employee of the brand");
  });

  it.each(["walmart", "target", "shop_app", "google_seller_ratings"] as const)(
    "%s JSON carries per-review disclosure flags",
    (partner) => {
      const payload = renderPartnerSyndicationPayload({ partner, publisherName: "Acme", reviews });
      expect(payload.contentType).toMatch(/^application\/json/);
      const parsed = JSON.parse(payload.body) as {
        reviews: { reviewId: string; rating: number; disclosures: Record<string, unknown> }[];
      };
      expect(parsed.reviews.map((r) => r.rating).toSorted()).toEqual([1, 2, 3, 4, 5]);
      const three = parsed.reviews.find((r) => r.reviewId === "three-star")!;
      expect(three.disclosures).toMatchObject({ incentivized: true, incentiveDisclosed: true });
      const four = parsed.reviews.find((r) => r.reviewId === "four-star")!;
      expect(four.disclosures).toMatchObject({
        insiderLabel: "Reviewer is an employee of the brand",
      });
    },
  );

  it.each(partners)("%s tells the partner which erased reviews to drop", (partner) => {
    const input = { partner, publisherName: "Acme", reviews };
    const live = renderPartnerSyndicationPayload(input);
    expect(renderPartnerSyndicationPayload({ ...input, removedReviewIds: [] })).toEqual(live);

    const removed = renderPartnerSyndicationPayload({
      ...input,
      removedReviewIds: ["gone-1", 'gone-"2"'],
    });
    expect(removed.reviewCount).toBe(live.reviewCount);
    if (partner === "powerreviews") {
      expect(removed).toEqual(live);
    } else if (partner === "bazaarvoice") {
      expect(removed.body).toContain('<Review id="gone-1" removed="true" />');
      expect(removed.body).toContain('<Review id="gone-&quot;2&quot;" removed="true" />');
      expect(removed.body).toContain('<Review id="one-star" removed="false">');
    } else {
      expect(JSON.parse(removed.body)).toEqual({
        ...JSON.parse(live.body),
        removedReviewIds: ["gone-1", 'gone-"2"'],
      });
    }
  });

  it("walmart carries GTIN and UPC", () => {
    const body = JSON.parse(
      renderPartnerSyndicationPayload({ partner: "walmart", publisherName: "Acme", reviews }).body,
    ) as { schema: string; reviews: { product: { gtin: string; upc: string } }[] };
    expect(body.schema).toBe("walmart.reviews.v1");
    expect(body.reviews[0]!.product).toMatchObject({
      gtin: "00012345678905",
      upc: "012345678905",
    });
  });

  it("bazaarvoice and powerreviews carry the incentive disclosure", () => {
    const bv = renderPartnerSyndicationPayload({
      partner: "bazaarvoice",
      publisherName: "Acme",
      reviews,
    });
    expect(bv.body).toContain("<IncentiveDisclosed>true</IncentiveDisclosed>");
    const pr = renderPartnerSyndicationPayload({
      partner: "powerreviews",
      publisherName: "Acme",
      reviews,
    });
    expect(pr.body).toContain("<incentivized>true</incentivized>");
    expect(pr.body).toContain('<disclosure type="insider">');
  });

  it("google seller ratings reports the true average with low ratings", () => {
    const body = JSON.parse(
      renderPartnerSyndicationPayload({
        partner: "google_seller_ratings",
        publisherName: "Acme",
        merchantDomain: "acme.example.com",
        reviews,
      }).body,
    ) as { merchant: { domain: string }; summary: Record<string, unknown> };
    expect(body.merchant.domain).toBe("acme.example.com");
    expect(body.summary).toEqual({
      reviewCount: 5,
      averageRating: 3,
      ratingHistogram: { "1": 1, "2": 1, "3": 1, "4": 1, "5": 1 },
    });
  });

  it.each(["bazaarvoice", "powerreviews"] as const)("%s escapes XML", (partner) => {
    const nasty = record({
      reviewId: 'x"<y>',
      title: "<script>alert(1)</script>",
      content: 'Tom & Jerry\'s "best" </Review><Review>',
      reviewerName: "<b>me</b>",
      insiderLabel: "a<b",
    });
    const { body } = renderPartnerSyndicationPayload({
      partner,
      publisherName: 'A&B "Co"',
      reviews: [nasty],
    });
    expect(body).not.toContain("<script>");
    expect(body).not.toContain("</Review><Review>");
    expect(body).not.toContain("<b>me</b>");
    expect(body).toContain("&lt;script&gt;");
    expect(body).toContain("Tom &amp; Jerry&apos;s");
    expect(body).toContain("a&lt;b");
  });

  it("JSON payloads stay inert when inlined into HTML", () => {
    const { body } = renderPartnerSyndicationPayload({
      partner: "target",
      publisherName: "Acme",
      reviews: [record({ content: "</script><script>alert(1)</script>" })],
    });
    expect(body).not.toContain("</script>");
    expect(JSON.parse(body).reviews[0].text).toBe("</script><script>alert(1)</script>");
  });
});

function storeReviews(n: number, rating: number, ageDays = 10) {
  return Array.from({ length: n }, (_, i) => ({
    reviewId: `s-${ageDays}-${i}`,
    rating,
    timestampIso: new Date(NOW.getTime() - ageDays * DAY - i * 1000).toISOString(),
  }));
}

describe("evaluateGoogleSellerRatingsEligibility", () => {
  it("passes with 100+ recent reviews averaging 3.5 or more", () => {
    const result = evaluateGoogleSellerRatingsEligibility({
      merchantDomain: "acme.example.com",
      now: NOW,
      reviews: [...storeReviews(60, 5), ...storeReviews(40, 2, 20)],
    });
    expect(result).toEqual({
      eligible: true,
      reviewCount12m: 100,
      averageRating: 3.8,
      issues: [],
    });
  });

  it("fails below 100 reviews", () => {
    const result = evaluateGoogleSellerRatingsEligibility({
      merchantDomain: "acme.example.com",
      now: NOW,
      reviews: storeReviews(99, 5),
    });
    expect(result.eligible).toBe(false);
    expect(result.reviewCount12m).toBe(99);
    expect(result.issues).toEqual(["insufficient_reviews:99<100"]);
  });

  it("fails a low average and reports it unsuppressed", () => {
    const result = evaluateGoogleSellerRatingsEligibility({
      merchantDomain: "acme.example.com",
      now: NOW,
      reviews: [...storeReviews(50, 5), ...storeReviews(70, 1, 30)],
    });
    expect(result.eligible).toBe(false);
    expect(result.reviewCount12m).toBe(120);
    expect(result.averageRating).toBe(2.67);
    expect(result.issues).toEqual(["average_rating_below_minimum:2.666<3.5"]);
  });

  it("compares the unrounded average, so 3.499 fails even though it rounds to 3.50", () => {
    const result = evaluateGoogleSellerRatingsEligibility({
      merchantDomain: "acme.example.com",
      now: NOW,
      reviews: [...storeReviews(499, 4), ...storeReviews(501, 3, 30)],
    });
    expect(result.reviewCount12m).toBe(1000);
    expect(result.averageRating).toBe(3.5);
    expect(result.eligible).toBe(false);
    expect(result.issues).toEqual(["average_rating_below_minimum:3.499<3.5"]);
  });

  it("excludes reviews older than 365 days and counts duplicates once", () => {
    const fresh = storeReviews(100, 5);
    const result = evaluateGoogleSellerRatingsEligibility({
      merchantDomain: "acme.example.com",
      now: NOW,
      reviews: [...fresh.slice(0, 90), ...fresh.slice(0, 10), ...storeReviews(50, 5, 366)],
    });
    expect(result.reviewCount12m).toBe(90);
    expect(result.eligible).toBe(false);
  });

  it("flags missing domain, invalid timestamps and missing ratings", () => {
    const result = evaluateGoogleSellerRatingsEligibility({
      merchantDomain: " ",
      now: NOW,
      reviews: [
        ...storeReviews(100, 5),
        { reviewId: "bad-ts", rating: 5, timestampIso: "yesterday" },
        { reviewId: "no-rating", rating: null, timestampIso: "2026-11-30T00:00:00.000Z" },
      ],
    });
    expect(result.eligible).toBe(false);
    expect(result.issues).toEqual([
      "missing_merchant_domain",
      "invalid_timestamps:1",
      "missing_ratings:1",
    ]);
  });

  it("has no average without reviews", () => {
    const result = evaluateGoogleSellerRatingsEligibility({
      merchantDomain: "acme.example.com",
      now: NOW,
      reviews: [],
    });
    expect(result.averageRating).toBeNull();
    expect(result.issues).toContain("average_rating_below_minimum:none<3.5");
  });
});

describe("retry backoff and signing", () => {
  it("follows the schedule and dead-letters after the last attempt", () => {
    expect(DELIVERY_MAX_ATTEMPTS).toBe(6);
    expect(SYNDICATION_RETRY_DELAYS_MS).toEqual([60_000, 300_000, 900_000, 3_600_000, 21_600_000]);
    for (let attempts = 1; attempts < DELIVERY_MAX_ATTEMPTS; attempts++) {
      expect(computeDeliveryNextAttempt(attempts, NOW)?.getTime()).toBe(
        NOW.getTime() + SYNDICATION_RETRY_DELAYS_MS[attempts - 1]!,
      );
    }
    expect(computeDeliveryNextAttempt(DELIVERY_MAX_ATTEMPTS, NOW)).toBeNull();
    expect(computeDeliveryNextAttempt(DELIVERY_MAX_ATTEMPTS + 1, NOW)).toBeNull();
    expect(() => computeDeliveryNextAttempt(0, NOW)).toThrow(RangeError);
  });

  it("accepts only header-safe batch keys", () => {
    expect(isValidBatchKey("2026-12-01T00:00Z/walmart.v1")).toBe(true);
    expect(isValidBatchKey("a".repeat(200))).toBe(true);
    for (const bad of ["", "a".repeat(201), "has space", "line\nbreak", "caf\u00e9", 42]) {
      expect(isValidBatchKey(bad)).toBe(false);
    }
  });

  it("signs v1=<hex> HMAC-SHA256 over <ts>.<body>", () => {
    const sig = signSyndicationPayload("s3cret", 1_700_000_000, '{"a":1}');
    const expected = createHmac("sha256", "s3cret").update('1700000000.{"a":1}').digest("hex");
    expect(sig).toBe(`v1=${expected}`);
    expect(signSyndicationPayload("s3cret", 1_700_000_001, '{"a":1}')).not.toBe(sig);
    expect(signSyndicationPayload("other", 1_700_000_000, '{"a":1}')).not.toBe(sig);
  });
});
