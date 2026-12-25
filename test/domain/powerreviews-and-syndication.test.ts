import { describe, expect, it } from "vitest";
import { ReviewError } from "../../src/domain/errors.ts";
import {
  IMPORT_SOURCES,
  parsePowerReviewsCsv,
  parsePowerReviewsXml,
  parseYotpoCsv,
} from "../../src/domain/import-key.ts";
import {
  DEFAULT_SYNDICATION_EXPORTERS,
  SYNDICATION_CHANNELS,
  googleV24Exporter,
  metaCommerceExporter,
  retailSyndicationExporter,
  tiktokShopExporter,
  type SyndicationReviewRecord,
} from "../../src/domain/syndication-feed.ts";

const wrappedReview = (id: number, comments: string) =>
  `<review><review_id>s-${id}</review_id><product_id>P-1</product_id><rating>5</rating><comments>${comments}</comments></review>`;
const wrapExport = (reviews: string) => `<export>\n<reviews>${reviews}</reviews>\n</export>`;
const deep = (inner: string) => `${"<p>".repeat(20)}${inner}${"</p>".repeat(20)}`;

describe("PowerReviews & Yotpo parsers", () => {
  it("lists every import source", () => {
    expect(IMPORT_SOURCES).toEqual([
      "import_judgeme",
      "import_okendo",
      "import_trustpilot",
      "import_powerreviews",
      "import_yotpo",
      "import_loox",
      "import_junip",
      "import_klaviyo",
      "import_reviewsio",
      "shop_app",
    ]);
  });

  it("parses PowerReviews CSV with alias columns and keeps low-star rows", () => {
    const csv = [
      "review_id,page_id,sku,rating,headline,comments,nickname,email,created_date,is_verified_buyer,status,merchant_response,merchant_response_date,media_urls",
      'pr-1,PAGE-9,SKU-9,1,"Broke, sadly","Handle snapped on day one",Dana,dana@example.com,2026-11-30T10:00:00Z,true,approved,"Sorry Dana, replacing it",2026-12-01T09:00:00Z,"https://cdn.example.com/a.jpg https://cdn.example.com/b.jpg"',
      "pr-2,,,5,Great shop,Fast shipping,Lee,,2026-11-29T10:00:00Z,false,rejected,,,",
      "pr-3,PAGE-9,,0,Bad rating,Unparseable,Sam,,2026-11-29T10:00:00Z,,,,,",
    ].join("\n");
    const altHeaders = [
      "pr_review_id,merchant_product_id,upc,rating,title,body,author_name,created_at,verified_buyer",
      "pr-4,MP-1,012345678905,3,Okay,Middle of the road,Kim,2026-11-28T00:00:00Z,yes",
    ].join("\n");

    const rows = parsePowerReviewsCsv(csv);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      source: "import_powerreviews",
      sourceId: "pr-1",
      subjectKind: "product",
      productId: "PAGE-9",
      sku: "SKU-9",
      rating: 1,
      title: "Broke, sadly",
      body: "Handle snapped on day one",
      authorName: "Dana",
      authorEmail: "dana@example.com",
      sourceStatus: "published",
      replyBody: "Sorry Dana, replacing it",
      imageUrls: ["https://cdn.example.com/a.jpg", "https://cdn.example.com/b.jpg"],
      vendorVerifiedClaim: true,
    });
    expect(rows[0]!.submittedAt.toISOString()).toBe("2026-11-30T10:00:00.000Z");
    expect(rows[1]).toMatchObject({
      subjectKind: "store",
      productId: null,
      sourceStatus: "rejected",
      vendorVerifiedClaim: false,
    });

    expect(parsePowerReviewsCsv(altHeaders)[0]).toMatchObject({
      sourceId: "pr-4",
      productId: "MP-1",
      sku: "012345678905",
      title: "Okay",
      authorName: "Kim",
      vendorVerifiedClaim: true,
    });
  });

  it("parses PowerReviews XML with CDATA, entities and media URLs", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!-- export -->
<reviews>
  <review>
    <review_id>prx-1</review_id>
    <page_id>PAGE-1</page_id>
    <upc>012345678905</upc>
    <rating>2</rating>
    <headline>Tom &amp; Jerry &lt;3 &#169; &#x263A;</headline>
    <comments><![CDATA[Arrived <b>late</b> & "dented"]]></comments>
    <nickname>O&apos;Brien</nickname>
    <email>ob@example.com</email>
    <created_date>2026-11-01T12:00:00Z</created_date>
    <is_verified_buyer>true</is_verified_buyer>
    <status>approved</status>
    <merchant_response>We&apos;re sorry</merchant_response>
    <merchant_response_date>2026-11-02T12:00:00Z</merchant_response_date>
    <media>
      <url>https://cdn.example.com/x.jpg</url>
      <photo><url>http://10.0.0.5/internal.png</url></photo>
    </media>
  </review>
  <review id="prx-2">
    <product_id>PAGE-2</product_id>
    <rating>5</rating>
    <body>Love it</body>
    <status>pending</status>
  </review>
</reviews>`;
    const rows = parsePowerReviewsXml(xml);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      source: "import_powerreviews",
      sourceId: "prx-1",
      productId: "PAGE-1",
      sku: "012345678905",
      rating: 2,
      title: "Tom & Jerry <3 \u00a9 \u263a",
      body: 'Arrived <b>late</b> & "dented"',
      authorName: "O'Brien",
      replyBody: "We're sorry",
      imageUrls: ["https://cdn.example.com/x.jpg", "http://10.0.0.5/internal.png"],
      vendorVerifiedClaim: true,
      sourceStatus: "published",
    });
    expect(rows[1]).toMatchObject({
      sourceId: "prx-2",
      productId: "PAGE-2",
      sourceStatus: "pending",
    });
  });

  it("does not split tags on `>` inside quoted attribute values", () => {
    const rows = parsePowerReviewsXml(
      `<reviews><review id="pr>42" note='a>b'><product_id>P-1</product_id><rating>4</rating><body>Fine</body></review></reviews>`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ sourceId: "pr>42", productId: "P-1", body: "Fine" });
  });

  it("keeps text nested inside child elements (mixed content)", () => {
    const rows = parsePowerReviewsXml(
      `<reviews><review><review_id>m-1</review_id><product_id>P-1</product_id><rating>3</rating><comments>Arrived <b>late</b> yesterday</comments><headline><i>So</i> so</headline></review></reviews>`,
    );
    expect(rows[0]).toMatchObject({ body: "Arrived late yesterday", title: "So so" });
  });

  it("binds nested text to the review field inside an outer wrapper element", () => {
    const rows = parsePowerReviewsXml(
      `<export generated="2026-12-01"><reviews><review><review_id>w-1</review_id><product_id>P-1</product_id><rating>4</rating><comments>Start mid <b>bold</b> &amp; <![CDATA[strong]]> end</comments><media><photo><url>https://cdn.example.com/w.jpg</url></photo></media></review></reviews></export>`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      sourceId: "w-1",
      body: "Start mid bold & strong end",
      imageUrls: ["https://cdn.example.com/w.jpg"],
    });
  });

  it("parses 2,200 short wrapped reviews and still caps one field's text", () => {
    const short = "Solid <b>mug</b>, keeps coffee hot all morning. ";
    const rows = parsePowerReviewsXml(
      wrapExport(Array.from({ length: 2_200 }, (_, id) => wrappedReview(id, short)).join("\n")),
    );
    expect(rows).toHaveLength(2_200);
    expect(rows[2_199]).toMatchObject({
      sourceId: "s-2199",
      body: "Solid mug, keeps coffee hot all morning.",
    });
    const half = "x".repeat(40 * 1024);
    expect(() =>
      parsePowerReviewsXml(wrapExport(wrappedReview(0, `<p>${half}</p><p>${half}</p>`))),
    ).toThrow(expect.objectContaining({ detail: { reason: "xml_text_too_large" } }));
  });

  it("reads deeply nested text and bounds a field's text across its descendants", () => {
    const review = (comments: string) =>
      `<reviews><review><review_id>d-1</review_id><product_id>P-1</product_id><rating>4</rating><comments>${comments}</comments><media><photo>${deep("<url>https://cdn.example.com/deep.jpg</url>")}</photo></media></review></reviews>`;
    expect(parsePowerReviewsXml(review(deep("Deep <b>bold</b> text")))[0]).toMatchObject({
      body: "Deep bold text",
      imageUrls: ["https://cdn.example.com/deep.jpg"],
    });
    const half = "x".repeat(40 * 1024);
    expect(() => parsePowerReviewsXml(review(`<p>${half}</p><p>${half}</p>`))).toThrow(
      expect.objectContaining({ detail: { reason: "xml_text_too_large" } }),
    );
  });

  it.each([
    [
      "DOCTYPE with external entity",
      `<?xml version="1.0"?><!DOCTYPE r [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><reviews><review><comments>&xxe;</comments></review></reviews>`,
    ],
    ["bare ENTITY", `<reviews><!ENTITY a "b"><review/></reviews>`],
    ["lowercase doctype", `<!doctype reviews><reviews/>`],
    [
      "unknown entity",
      `<reviews><review><comments>&xxe;</comments><rating>5</rating></review></reviews>`,
    ],
    ["mismatched tags", `<reviews><review></reviews>`],
    ["unclosed root", `<reviews><review></review>`],
    ["invalid char ref", `<reviews><review><comments>&#0;</comments></review></reviews>`],
    [
      "prototype entity toString",
      `<reviews><review><comments>&toString;</comments><rating>5</rating></review></reviews>`,
    ],
    [
      "prototype entity constructor",
      `<reviews><review><comments>&constructor;</comments><rating>5</rating></review></reviews>`,
    ],
    [
      "prototype entity __proto__",
      `<reviews><review><comments>&__proto__;</comments><rating>5</rating></review></reviews>`,
    ],
  ])("rejects unsafe or malformed XML: %s", (_label, xml) => {
    let caught: unknown;
    try {
      parsePowerReviewsXml(xml);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ReviewError);
    expect((caught as ReviewError).code).toBe("invalid_content");
  });

  it("parses Yotpo CSV including site reviews, published flag and comments", () => {
    const csv = [
      "review_id,product_id,product_handle,sku,review_score,review_title,review_content,display_name,email,date,published,verified_buyer,comment_content,comment_created_at,published_image_url",
      "y-1,4455,cozy-mug,MUG-1,1,Leaky,Leaks from the seam,Ari,ari@example.com,2026-10-10 08:00:00 UTC,true,true,Sending a new one,2026-10-11,https://cdn.example.com/m.jpg",
      "y-2,yotpo_site_reviews,,,4,Nice store,Good support,Bo,,2026-10-09,false,false,,,",
    ].join("\n");
    const alt = [
      "review_id,product_id,rating,title,body,author_name,created_at,status",
      "y-3,77,5,Yes,Works,Cy,2026-10-08T00:00:00Z,archived",
    ].join("\n");

    const rows = parseYotpoCsv(csv);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      source: "import_yotpo",
      sourceId: "y-1",
      subjectKind: "product",
      productId: "4455",
      productHandle: "cozy-mug",
      sku: "MUG-1",
      rating: 1,
      sourceStatus: "published",
      replyBody: "Sending a new one",
      imageUrls: ["https://cdn.example.com/m.jpg"],
      vendorVerifiedClaim: true,
    });
    expect(rows[0]!.submittedAt.toISOString()).toBe("2026-10-10T08:00:00.000Z");
    expect(rows[1]).toMatchObject({
      subjectKind: "store",
      productId: null,
      sourceStatus: "hidden",
      vendorVerifiedClaim: false,
    });
    expect(parseYotpoCsv(alt)[0]).toMatchObject({
      sourceId: "y-3",
      rating: 5,
      title: "Yes",
      body: "Works",
      authorName: "Cy",
      sourceStatus: "archived",
    });
  });

  it("parses the headers Yotpo documents, and keeps what is not public out of sight", () => {
    const rows = parseYotpoCsv(
      [
        "app_key,Review ID,Review Creation Date,Review Type,Review Status,Review Score,Review Title,Review Content,Published Image URL,Unpublished Image URL,Comment Date,Comment Content,Comment Public,Reviewer Display Name,Reviewer Email,Reviewer Type,Product ID,Product Handle,Product SKU",
        "k,n-1,2026-10-10 08:00:00 UTC,Product review,Published,5,Lovely,Pours well,https://cdn.example.com/a.jpg;https://cdn.example.com/b.jpg,https://cdn.example.com/no.jpg,2026-10-11,Thank you,true,Ari,ari@example.com,Verified Buyer,4455,cozy-mug,MUG-1",
        "k,n-2,2026-10-09,Site review,Published,4,Nice store,Good support,,,2026-10-10,Only for you,false,Bo,bo@example.com,Anonymous,,,",
        "k,n-3,2026-10-08,Product review,Escalated,1,Hm,Needs a look,,,,,,Cy,cy@example.com,Verified Reviewer,4455,cozy-mug,MUG-1",
        "k,n-4,2026-10-08,Product review,Rejected,1,No,Rude words,,,,,,Di,di@example.com,Anonymous,4455,cozy-mug,MUG-1",
      ].join("\n"),
    );
    expect(rows[0]).toMatchObject({
      sourceId: "n-1",
      subjectKind: "product",
      productId: "4455",
      productHandle: "cozy-mug",
      sku: "MUG-1",
      rating: 5,
      title: "Lovely",
      body: "Pours well",
      authorName: "Ari",
      authorEmail: "ari@example.com",
      replyBody: "Thank you",
      replyIsPublic: true,
      imageUrls: ["https://cdn.example.com/a.jpg", "https://cdn.example.com/b.jpg"],
      vendorVerifiedClaim: true,
    });
    expect(rows[0]!.submittedAt.toISOString()).toBe("2026-10-10T08:00:00.000Z");
    expect(rows[1]).toMatchObject({
      subjectKind: "store",
      replyBody: "Only for you",
      replyIsPublic: false,
      vendorVerifiedClaim: false,
    });
    expect(rows.map((row) => row.sourceStatus)).toEqual([
      "published",
      "published",
      "pending",
      "rejected",
    ]);
  });
});

const evil = `</comments><injected attr="1">&</injected><![CDATA[x]]>`;

function record(overrides: Partial<SyndicationReviewRecord> = {}): SyndicationReviewRecord {
  return {
    reviewId: "rev-1",
    reviewerName: "Jo",
    timestampIso: "2026-12-01T09:00:00.000Z",
    title: "Meh",
    content: "Not great",
    productUrl: "https://shop.example.com/products/p-1",
    productName: "Mug",
    rating: 1,
    gtin: "00012345678905",
    mpn: "MPN-1",
    sku: "SKU-1",
    brand: "Brand Co",
    isVerifiedPurchase: true,
    collectionMethod: "post_fulfillment",
    transactionId: null,
    isIncentivized: false,
    isSpam: false,
    upc: "012345678905",
    insiderLabel: null,
    merchantReply: null,
    ...overrides,
  };
}

describe("syndication feed exporters", () => {
  const reviews = [
    record(),
    record({ reviewId: "rev-5", rating: 5, title: "Great", content: "Love it" }),
    record({ reviewId: "rev-spam", rating: 5, isSpam: true }),
  ];

  it("registers one exporter per channel", () => {
    expect(DEFAULT_SYNDICATION_EXPORTERS.map((e) => e.channel)).toEqual([...SYNDICATION_CHANNELS]);
  });

  it("google_v2_4 delegates to the v2.4 renderer, keeping low-star and spam-flagged reviews", () => {
    const xml = googleV24Exporter.render({ publisherName: "Shop", reviews });
    expect(googleV24Exporter.contentType).toBe("application/xml; charset=utf-8");
    expect(xml).toContain("<version>2.4</version>");
    expect(xml).toContain('<overall min="1" max="5">1</overall>');
    expect(xml).toContain("<is_spam>true</is_spam>");
  });

  it("meta_commerce renders JSON with low-star reviews, identifiers and disclosures", () => {
    const body = metaCommerceExporter.render({
      publisherName: "Shop",
      reviews: [
        ...reviews,
        record({
          reviewId: "rev-emp",
          rating: 2,
          insiderLabel: "Employee",
          merchantReply: { body: "Thanks", atIso: "2026-12-02T00:00:00.000Z" },
          content: "<script>alert(1)</script>",
        }),
      ],
    });
    expect(metaCommerceExporter.contentType).toBe("application/json; charset=utf-8");
    expect(body).not.toContain("<script>");
    const parsed = JSON.parse(body) as {
      reviews: Array<{
        review_id: string;
        rating: number;
        content: string;
        material_connection: string | null;
        merchant_response: { content: string } | null;
        product: { product_identifiers: { gtins: string[]; skus: string[] } };
      }>;
    };
    expect(parsed.reviews.map((r) => r.review_id)).toEqual(["rev-1", "rev-5", "rev-emp"]);
    expect(parsed.reviews[0]!.rating).toBe(1);
    expect(parsed.reviews[0]!.product.product_identifiers.gtins).toEqual([
      "00012345678905",
      "012345678905",
    ]);
    expect(parsed.reviews[2]!.content).toBe("<script>alert(1)</script>");
    expect(parsed.reviews[2]!.material_connection).toBe("Employee");
    expect(parsed.reviews[2]!.merchant_response?.content).toBe("Thanks");
  });

  it("tiktok_shop renders JSON with unix timestamps and low-star reviews", () => {
    const body = tiktokShopExporter.render({ publisherName: "Shop", reviews });
    const parsed = JSON.parse(body) as {
      seller_name: string;
      reviews: Array<{ review_id: string; rating: number; create_time: number }>;
    };
    expect(parsed.seller_name).toBe("Shop");
    expect(parsed.reviews.map((r) => [r.review_id, r.rating])).toEqual([
      ["rev-1", 1],
      ["rev-5", 5],
    ]);
    expect(parsed.reviews[0]!.create_time).toBe(Date.parse("2026-12-01T09:00:00.000Z") / 1000);
  });

  it("retail_syndication renders escaped XML v1 with identifiers, badges, disclosure and reply", () => {
    const xml = retailSyndicationExporter.render({
      publisherName: `Shop & "Co"`,
      reviews: [
        record({
          reviewId: `id"><x`,
          title: evil,
          content: `${evil}\u0001\u007f\ufffe\uffff`,
          reviewerName: "<b>Jo</b>",
          insiderLabel: "Employee <of> brand",
          merchantReply: { body: `Reply ${evil}`, atIso: `2026"><x` },
        }),
        record({ reviewId: "rev-spam", isSpam: true }),
      ],
    });
    expect(retailSyndicationExporter.contentType).toBe("application/xml; charset=utf-8");
    expect(xml).toContain('<syndication_feed version="1.0">');
    expect(xml).toContain("<name>Shop &amp; &quot;Co&quot;</name>");
    expect(xml).toContain('<review id="id&quot;&gt;&lt;x">');
    expect(xml).toContain('<rating min="1" max="5">1</rating>');
    expect(xml).toContain(
      "<identifiers><gtin>00012345678905</gtin><upc>012345678905</upc><mpn>MPN-1</mpn><sku>SKU-1</sku><brand>Brand Co</brand></identifiers>",
    );
    expect(xml).toContain("<verified_purchase>true</verified_purchase>");
    expect(xml).toContain('<disclosure type="insider">Employee &lt;of&gt; brand</disclosure>');
    expect(xml).toContain('<merchant_response date="2026&quot;&gt;&lt;x">Reply &lt;/comments&gt;');
    expect(xml).not.toContain("<injected");
    expect(xml).not.toContain("<![CDATA[");
    expect(xml).not.toContain("\u0001");
    expect(xml).not.toContain("\u007f");
    expect(xml).not.toContain("\ufffe");
    expect(xml).not.toContain("\uffff");
    expect(xml).not.toContain("rev-spam");
    expect(xml.match(/<review /g)).toHaveLength(1);
  });
});
