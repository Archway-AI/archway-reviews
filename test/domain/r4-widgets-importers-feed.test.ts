import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { withRenderedSnippets } from "./theme-liquid-source.ts";
import {
  renderGoogleProductReviewsFeedV24,
  stripXmlInvalidChars,
} from "../../src/domain/google-feed.ts";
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
import * as widgets from "../../packages/reviews-widgets/src/index.ts";

const ctl = (code: number): string => String.fromCharCode(code);

const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(42) }, "k1");
const TENANT_ID = "33333333-3333-4333-8333-333333333333";

function renderLiquidVideo(template: string, vars: Readonly<Record<string, string>>): string {
  const value = (name: string) => (name === "blank" ? "" : (vars[name] ?? ""));
  return template
    .replace(
      /\{% if (.+?) %\}([\s\S]*?)\{% endif %\}/g,
      (_match, condition: string, body: string) =>
        condition.split(" and ").every((clause) => {
          const [left = "", right = ""] = clause.split(" != ");
          return value(left.trim()) !== value(right.trim());
        })
          ? body
          : "",
    )
    .replace(/\{\{ (\w+) \| escape \}\}/g, (_match, name: string) => value(name))
    .replace(/\s+/g, " ")
    .replace(/ >/g, ">");
}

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
    expect(doc.review?.[0]?.reviewBody).toBe(`[Disclosure: Employee of this brand] ${xssBody}`);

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

  it("keeps @archwayai/reviews-widgets self-contained with output identical to the core renderers", () => {
    const source = readFileSync(
      join(import.meta.dirname, "..", "..", "packages", "reviews-widgets", "src", "index.ts"),
      "utf8",
    );
    expect(source).not.toMatch(/from\s+["']\.\.\//);
    expect(source).not.toMatch(/import\(["']\.\.\//);
    expect(source).not.toContain("src/domain");

    const review = {
      id: 'rev-"1"',
      subjectKind: "product" as const,
      productId: "prod-1",
      rating: 3,
      title: "<i>Ok</i>",
      body: "Fine </script><script>alert(1)</script> \u2028",
      authorName: "Jo & Co",
      verifiedBuyer: true,
      insiderLabel: "Affiliated with this brand",
      incentiveDisclosed: true,
      language: "en",
      submittedAt: "2026-12-03T10:00:00.000Z",
      replies: [{ body: "<b>Thanks</b>", postedAt: "2026-12-04T00:00:00.000Z" }],
      media: [],
    };
    const params = {
      productName: "Mug",
      productUrl: "https://shop.example.com/products/mug",
      productId: "prod-1",
      sku: "MUG-1",
      summary: { count: 1, average: 3, histogram: { "1": 0, "2": 0, "3": 1, "4": 0, "5": 0 } },
      reviews: [
        review,
        { ...review, id: "store-1", subjectKind: "store" as const, productId: null },
      ],
    };
    expect(widgets.buildProductReviewsJsonLd(params)).toEqual(buildProductReviewsJsonLd(params));
    expect(buildProductReviewsJsonLd(params).review?.[0]?.reviewBody).toBe(
      `[Disclosure: Affiliated with this brand] [Incentivized review] ${review.body}`,
    );
    expect(widgets.serializeSafeJsonLd(widgets.buildProductReviewsJsonLd(params))).toBe(
      serializeSafeJsonLd(buildProductReviewsJsonLd(params)),
    );
    expect(widgets.renderReviewListHtml([review])).toBe(renderReviewListHtml([review]));
    expect(widgets.renderReviewListHtml([])).toBe(renderReviewListHtml([]));
    for (const [rating, expected] of [
      [-1, 1],
      [3.6, 4],
      [11, 5],
      [NaN, 1],
    ] as const) {
      const reviews = [{ ...review, rating }];
      const html = renderReviewListHtml(reviews);
      expect(html).toContain(`data-rating="${expected}"`);
      expect(widgets.renderReviewListHtml(reviews)).toBe(html);
      const doc = buildProductReviewsJsonLd({ ...params, reviews });
      expect(doc.review?.[0]?.reviewRating.ratingValue).toBe(expected);
      expect(widgets.buildProductReviewsJsonLd({ ...params, reviews })).toEqual(doc);
    }
    const invalidCount = { count: 5, average: 4 };
    Reflect.set(invalidCount, "count", "<script>");
    expect(renderStarBadgeHtml(invalidCount)).toContain('data-count="0"');
    expect(widgets.renderStarBadgeHtml(invalidCount)).toBe(renderStarBadgeHtml(invalidCount));
    expect(renderStarBadgeHtml({ count: 4.8, average: 4 })).toContain('data-count="4"');
    for (const summary of [
      { average: 4.26, count: 1234 },
      { average: null, count: 0 },
    ]) {
      expect(widgets.renderStarBadgeHtml(summary)).toBe(renderStarBadgeHtml(summary));
    }
    expect(widgets.escapeHtml(`<a href="x">'&'</a>`)).toBe(
      `&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;`,
    );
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
    expect(
      parseJudgemeCsv(
        "title,body,rating,review_date,curated\nWait,Not checked yet,4,2026-12-01,not-yet",
      )[0]?.sourceStatus,
    ).toBe("pending");

    const okendoExport = parseOkendoCsv(
      [
        "body,dateCreated,email,handle,isVerifiedBuyer,name,productId,rating,reply,replyDateCreated,replyIsPublic,status",
        "Lovely mug,2026-11-02T10:00:00Z,a@example.com,mug,true,Ada,111,5,Thank you,2026-11-04T09:30:00Z,true,approved",
      ].join("\n"),
    );
    expect(okendoExport[0]).toMatchObject({
      sourceStatus: "published",
      replyBody: "Thank you",
      replyDate: new Date("2026-11-04T09:30:00Z"),
      replyIsPublic: true,
    });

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

  it("rejects every IPv4-mapped IPv6 literal form (dotted and WHATWG-normalized hex)", () => {
    for (const url of [
      "https://[::ffff:127.0.0.1]/photo.jpg",
      "https://[::ffff:169.254.169.254]/latest/meta-data/",
      "https://[::ffff:7f00:1]/photo.jpg",
      "https://[0:0:0:0:0:ffff:7f00:1]/photo.jpg",
      "https://[::ffff:5db8:d822]/public-ip-still-mapped.jpg",
      "https://[::1]/x.jpg",
      "https://[fe80::1]/x.jpg",
      "https://[fd12:3456::1]/x.jpg",
      "https://[ff02::1]/x.jpg",
    ]) {
      expect(validateHttpsMediaUrl(url), url).toEqual({ ok: false, reason: "private_ip" });
    }
    expect(isPrivateOrReservedIp("::ffff:7f00:1")).toBe(true);
    expect(isPrivateOrReservedIp("0:0:0:0:0:ffff:127.0.0.1")).toBe(true);
    expect(isPrivateOrReservedIp("::ffff:93.184.216.34")).toBe(true);
    expect(isPrivateOrReservedIp("2606:2800:220:1:248:1893:25c8:1946")).toBe(false);
    expect(validateHttpsMediaUrl("https://[2606:2800:220:1:248:1893:25c8:1946]/a.jpg").ok).toBe(
      true,
    );
  });

  it("never applies IPv6 prefix rules to ordinary DNS hostnames", () => {
    for (const url of [
      "https://fcdn.example.com/photo.jpg",
      "https://ff.example.com/img.png",
      "https://fd.example.net/a.jpg",
      "https://fe80.example.org/b.jpg",
    ]) {
      expect(validateHttpsMediaUrl(url).ok, url).toBe(true);
    }
    expect(isPrivateOrReservedIp("fcdn.example.com")).toBe(false);
    expect(isPrivateOrReservedIp("ff.example.com")).toBe(false);
  });

  it("strips XML 1.0 illegal control characters from Google v2.4 feed text", () => {
    expect(
      stripXmlInvalidChars(`a${ctl(0)}b${ctl(0x1f)}c${ctl(0x7f)}d${ctl(0xfffe)}e${ctl(0xffff)}f`),
    ).toBe("abcdef");
    expect(stripXmlInvalidChars("tab\tlf\ncr\r ok \u00e9 \u{1F600}")).toBe(
      "tab\tlf\ncr\r ok \u00e9 \u{1F600}",
    );
    const xml = renderGoogleProductReviewsFeedV24({
      publisherName: `Pub${ctl(1)}`,
      reviews: [
        {
          reviewId: "rev-ctl",
          reviewerName: `Ann${ctl(8)}`,
          timestampIso: "2026-12-01T10:00:00.000Z",
          title: `Bad${ctl(0x0b)}title`,
          content: `Body${ctl(0x0c)}${ctl(0x7f)}text`,
          productUrl: "https://shop.example.com/products/p",
          productName: "P",
          rating: 3,
          isVerifiedPurchase: false,
          collectionMethod: "unsolicited",
          isIncentivized: false,
          isSpam: false,
        },
      ],
    });
    for (let code = 0; code < 0x20; code++) {
      if (code === 0x09 || code === 0x0a || code === 0x0d) continue;
      expect(xml.includes(ctl(code)), `U+${code.toString(16)}`).toBe(false);
    }
    expect(xml.includes(ctl(0x7f))).toBe(false);
    expect(xml).toContain("<content>Bodytext</content>");
    expect(xml).toContain("<name>Ann</name>");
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
    expect(xml).toContain('<review_url type="group">');
    expect(xml).not.toContain('type="singleton"');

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

  it("ships a Shopify-compliant theme app extension: toml, head block, disclosures and dynamic stars", () => {
    const ext = join(import.meta.dirname, "..", "..", "extensions", "theme-app-extension");
    const read = (...parts: string[]) => readFileSync(join(ext, ...parts), "utf8");

    const toml = read("shopify.extension.toml");
    expect(toml).toMatch(/^api_version = "2026-10"$/m);
    expect(toml).toMatch(/^name = "Archway Reviews Theme Extension"$/m);
    expect(toml).toMatch(/^type = "theme"$/m);

    // Theme app extensions only allow blocks/, so the head embed lives there with target "head".
    expect(existsSync(join(ext, "embeds"))).toBe(false);
    expect(existsSync(join(ext, "locales", "en.default.json"))).toBe(true);
    expect(read("blocks", "reviews-core.liquid")).toMatch(/"target":\s*"head"/);

    const reviews = withRenderedSnippets(read("blocks", "reviews.liquid"));
    expect(reviews).toContain(
      'width="{{ img_width | escape }}" height="{{ img_height | escape }}"',
    );
    expect(reviews).toMatch(
      /\{% elsif rev\.incentiveDisclosed or rev\.incentiveDisclosure != blank %\}\s*<span class="archway-incentive">\{\{ 'reviews\.incentivized' \| t \}\}<\/span>\s*\{% endif %\}/,
    );
    expect(reviews).toContain("rev.verifiedBuyer");
    expect(reviews).toContain("rev.insiderLabel");
    expect(reviews).toContain("playbackUrl");
    const videoTemplate = /<video[\s\S]*?<\/video>/.exec(reviews)?.[0] ?? "";
    const hls = "https://video.example.com/ready.m3u8";
    const hlsSource = `<source src="${hls}" type="application/vnd.apple.mpegurl">`;
    expect(renderLiquidVideo(videoTemplate, { playback: hls, media_src: hls })).toBe(
      `<video controls preload="metadata" playsinline> ${hlsSource} </video>`,
    );
    expect(renderLiquidVideo(videoTemplate, { playback: hls, media_src: "/raw.mp4" })).toBe(
      `<video controls preload="metadata" playsinline> ${hlsSource} <source src="/raw.mp4"> </video>`,
    );
    expect(renderLiquidVideo(videoTemplate, { media_src: "/raw.mp4", poster: "/p.jpg" })).toBe(
      '<video controls preload="metadata" playsinline poster="/p.jpg"> <source src="/raw.mp4"> </video>',
    );
    expect(reviews).not.toMatch(/<video[^>]* src=/);

    const stars = read("blocks", "star-rating.liquid");
    expect(stars).not.toContain("rating_obj.value");
    // W1-D: the rating is coerced to a number before it is rounded into filled stars.
    expect(stars).toContain("label_rating = rating_obj.rating | default: 0 | plus: 0");
    expect(stars).toContain("filled_stars = label_rating | round");
    expect(stars).not.toContain("★★★★★");
    expect(stars).toMatch(/for star in \(1\.\.scale_max\)/);
    expect(stars).toContain("{{ 'reviews.count' | t: count: rating_count }}");
  });
});
