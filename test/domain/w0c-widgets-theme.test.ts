import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { renderStarBadgeHtml as coreRenderStarBadgeHtml } from "../../src/domain/rich-snippets.ts";
import {
  fetchProductReviews,
  hydrateReviewsWidgets,
  renderReviewListHtml,
  renderReviewsWidgetSectionHtml,
  renderStarBadgeHtml,
  renderStarSummaryHtml,
  type HydratableWidgetElement,
  type WidgetAiSummary,
  type WidgetAttributeSummary,
  type WidgetQaItem,
  type WidgetRatingSummary,
  type WidgetReviewItem,
} from "../../packages/reviews-widgets/src/index.ts";

const EXT = join(import.meta.dirname, "..", "..", "extensions", "theme-app-extension");
const read = (...parts: string[]) => readFileSync(join(EXT, ...parts), "utf8");
const readJson = (...parts: string[]) => JSON.parse(read(...parts)) as Record<string, unknown>;

const BLOCKS = [
  "reviews.liquid",
  "star-rating.liquid",
  "reviews-core.liquid",
  "reviews-carousel.liquid",
  "ugc-gallery.liquid",
  "all-reviews.liquid",
] as const;

// -------------------------------------------------------------------------------------------------
// Theme app extension: static checks. No Liquid engine, `shopify` CLI or `theme-check` is installed
// in this workspace, so these tests stand in for Theme Check's schema, translation and escaping rules.
// -------------------------------------------------------------------------------------------------

const VALID_SETTING_TYPES = new Set([
  "article",
  "blog",
  "checkbox",
  "collection",
  "collection_list",
  "color",
  "color_background",
  "color_scheme",
  "color_scheme_group",
  "font_picker",
  "header",
  "html",
  "image_picker",
  "inline_richtext",
  "link_list",
  "liquid",
  "metaobject",
  "metaobject_list",
  "number",
  "page",
  "paragraph",
  "product",
  "product_list",
  "radio",
  "range",
  "richtext",
  "select",
  "text",
  "text_alignment",
  "textarea",
  "url",
  "video",
  "video_url",
]);

interface BlockSchema {
  readonly name: string;
  readonly target: string;
  readonly settings: readonly {
    readonly type: string;
    readonly id?: string;
    readonly label?: string;
    readonly info?: string;
    readonly default?: unknown;
  }[];
}

function parseSchema(file: string): BlockSchema {
  const match = /\{% schema %\}([\s\S]*?)\{% endschema %\}/.exec(read("blocks", file));
  if (!match?.[1]) throw new Error(`${file} has no schema`);
  return JSON.parse(match[1]) as BlockSchema;
}

function lookup(tree: unknown, dotted: string): unknown {
  let node: unknown = tree;
  for (const part of dotted.split(".")) {
    if (typeof node !== "object" || node === null) return undefined;
    node = (node as Record<string, unknown>)[part];
  }
  return node;
}

function leafStrings(node: unknown): string[] {
  if (typeof node === "string") return [node];
  if (typeof node === "object" && node !== null) return Object.values(node).flatMap(leafStrings);
  return [];
}

describe("theme app extension: schema, locales and Liquid contracts", () => {
  const schemaLocale = readJson("locales", "en.default.schema.json");
  const storefrontLocale = readJson("locales", "en.default.json");

  it.each(BLOCKS)("%s has a valid schema with unique setting ids and valid input types", (file) => {
    const schema = parseSchema(file);
    expect(["section", "head"]).toContain(schema.target);
    const ids = schema.settings.filter((s) => s.id).map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const setting of schema.settings) {
      expect(VALID_SETTING_TYPES.has(setting.type), `${file}: ${setting.type}`).toBe(true);
      if (setting.type === "checkbox") expect(typeof setting.default).toBe("boolean");
      if (setting.type === "color") expect(String(setting.default)).toMatch(/^#[0-9a-f]{6}$/i);
    }
  });

  it("gives the reviews and star-rating blocks real settings", () => {
    const reviewIds = parseSchema("reviews.liquid").settings.map((s) => s.id);
    expect(reviewIds).toEqual(
      expect.arrayContaining([
        "heading",
        "star_color",
        "accent_color",
        "show_ai_summary",
        "show_qa",
        "show_histogram",
        "hide_when_empty",
      ]),
    );
    const starIds = parseSchema("star-rating.liquid").settings.map((s) => s.id);
    expect(starIds).toEqual(expect.arrayContaining(["star_color", "hide_when_empty"]));
  });

  it.each(BLOCKS)("%s: every t: schema key exists in en.default.schema.json", (file) => {
    const raw = /\{% schema %\}([\s\S]*?)\{% endschema %\}/.exec(read("blocks", file))?.[1] ?? "";
    const keys = [...raw.matchAll(/"t:([\w.]+)"/g)].map((m) => m[1] as string);
    expect(keys.length).toBeGreaterThan(0);
    for (const key of keys) {
      expect(typeof lookup(schemaLocale, key), `${file}: t:${key}`).toBe("string");
    }
  });

  it.each(BLOCKS)("%s: every 'key' | t exists in en.default.json with its variables", (file) => {
    const source = read("blocks", file);
    const calls = [...source.matchAll(/'([\w.]+)' \| t((?::[^}%]*?)?)\s*-?(?:%\}|\}\})/g)];
    if (file === "reviews-core.liquid") expect(calls).toHaveLength(0);
    for (const [, key = "", args = ""] of calls) {
      const entry = lookup(storefrontLocale, key);
      expect(entry, `${file}: ${key}`).toBeDefined();
      const passed = new Set([...args.matchAll(/(\w+):/g)].map((m) => m[1]));
      for (const text of leafStrings(entry)) {
        for (const [, variable = ""] of text.matchAll(/\{\{\s*(\w+)\s*\}\}/g)) {
          expect(passed.has(variable), `${file}: ${key} needs ${variable}`).toBe(true);
        }
      }
    }
  });

  it("pluralizes the review count with one and other", () => {
    expect(lookup(storefrontLocale, "reviews.count")).toEqual({
      one: "{{ count }} review",
      other: "{{ count }} reviews",
    });
    expect(read("blocks", "reviews.liquid")).toContain("'reviews.count' | t: count: review_count");
    expect(read("blocks", "star-rating.liquid")).toContain("'reviews.count' | t: count:");
  });

  it("renders visual stars with an accessible label on every review card", () => {
    const liquid = read("blocks", "reviews.liquid");
    expect(liquid).toContain("★");
    expect(liquid).toContain("☆");
    expect(liquid).toContain("'reviews.stars_label' | t: rating: rating_int");
    expect(lookup(storefrontLocale, "reviews.stars_label")).toBe("{{ rating }} out of 5 stars");
    expect(liquid).not.toMatch(/\{\{ rev\.rating \| escape \}\} \/ 5/);
  });

  it("draws the histogram from summary.histogram without dividing by zero", () => {
    const liquid = read("blocks", "reviews.liquid");
    expect(liquid).toContain("payload.summary.histogram");
    expect(liquid).toContain("for star in (1..5) reversed");
    expect(liquid).toContain('style="width: {{ hist_pct }}%"');
    const guardAt = liquid.indexOf("{%- if hist_total > 0 -%}");
    const divideAt = liquid.indexOf("divided_by: hist_total");
    expect(guardAt).toBeGreaterThan(-1);
    expect(divideAt).toBeGreaterThan(guardAt);
    expect(liquid).toContain("{{ hist_n }}");
  });

  it("honors the payload toggles and treats a missing config as all on", () => {
    const liquid = read("blocks", "reviews.liquid");
    expect(liquid).toContain("{%- assign show_verified = true -%}");
    expect(liquid).toContain("{%- assign show_photos = true -%}");
    expect(liquid).toContain("{%- assign show_product_jsonld = true -%}");
    expect(liquid).toContain("payload.config.showVerifiedBadge == false");
    expect(liquid).toContain("payload.config.showPhotos == false");
    expect(liquid).toContain("payload.config.richSnippetsProductJsonLd == false");
    expect(liquid).toContain("{% if rev.verifiedBuyer and show_verified %}");
    expect(liquid).toContain("{% if show_photos %}");
    expect(liquid).toContain("review_count > 0 and show_product_jsonld");
  });

  it("never lets a toggle hide the insider or incentive disclosures (FTC 16 CFR 465)", () => {
    const liquid = read("blocks", "reviews.liquid");
    expect(liquid).toContain(
      `{% if rev.insiderLabel %}<span class="archway-insider">{{ rev.insiderLabel | escape }}</span>{% endif %}`,
    );
    expect(liquid).toContain(
      `{% if rev.incentiveDisclosed %}<span class="archway-incentive">{{ 'reviews.incentivized' | t }}</span>{% endif %}`,
    );
    expect(lookup(storefrontLocale, "reviews.incentivized")).toBe("Incentivized review");
    // The disclosures stay in the JSON-LD review body too, in the package's order.
    const insiderAt = liquid.indexOf("[Disclosure: {{ rev.insiderLabel }}] ");
    const incentiveAt = liquid.indexOf("[Incentivized review] ");
    const bodyAt = liquid.search(/\{\{ rev\.body \}\}\s*\{%- endcapture -%\}/);
    expect(insiderAt).toBeGreaterThan(-1);
    expect(incentiveAt).toBeGreaterThan(insiderAt);
    expect(bodyAt).toBeGreaterThan(incentiveAt);
  });

  it("guards every JSON-LD value with | json and the < and > escapes", () => {
    const liquid = read("blocks", "reviews.liquid");
    const outputs = [...liquid.matchAll(/\{\{[^}]*\|\s*json[^}]*\}\}/g)].map((m) => m[0]);
    expect(outputs.length).toBeGreaterThanOrEqual(10);
    for (const output of outputs) {
      expect(output, output).toContain("replace: '<', json_lt");
      expect(output, output).toContain("replace: '>', json_gt");
    }
    // json_lt and json_gt must be a literal backslash, "u", then the hex digits (the JSON escape).
    expect(liquid).toMatch(/\{%-? capture json_lt -?%\}\\u\{\{ '003c' \}\}\{% endcapture -?%\}/);
    expect(liquid).toMatch(/\{%-? capture json_gt -?%\}\\u\{\{ '003e' \}\}\{% endcapture -?%\}/);
    // Review nodes: up to 10, store reviews never emit JSON-LD, 1-5 rating, first 10 chars of date.
    expect(liquid).toContain("ld_count >= 10");
    expect(liquid).toContain("rev.subjectKind == 'store'");
    expect(liquid).toContain("rev.submittedAt | slice: 0, 10 | json");
    expect(liquid).toContain("rev.rating | round | at_least: 1 | at_most: 5");
    expect(liquid).toContain('"@type": "FAQPage"');
    expect(liquid).toContain("question.answers.size > 0");
    expect(liquid).not.toMatch(/<script[^>]*>\s*\{\{ *(?:rev|question|answer)/);
  });

  it("scopes every core stylesheet rule under .archway-reviews-* or .archway-star-rating", () => {
    const css = /<style>([\s\S]*?)<\/style>/.exec(read("blocks", "reviews-core.liquid"))?.[1] ?? "";
    const rules = [...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{[^{}]*\}/g)];
    expect(rules.length).toBeGreaterThan(20);
    for (const [, selectorList = ""] of rules) {
      for (const selector of selectorList.split(",").map((s) => s.trim())) {
        // The seven archway-* custom element tags are as scoped as the .archway- classes: only our elements match.
        expect(selector, selector).toMatch(
          /^(?:\.archway-(?:reviews-|star-rating)|archway-(?:star-badge|reviews|reviews-carousel|ugc-gallery|floating-tab|all-reviews|media-lightbox)(?![\w-]))/,
        );
      }
    }
    expect(css).toContain("archway-reviews-histogram-fill");
    expect(css).toContain("archway-ai-summary");
    expect(css).toContain("archway-qa");
    expect(css).toContain("archway-attributes");
  });

  it("applies colors as inline custom properties on the block element", () => {
    const reviews = read("blocks", "reviews.liquid");
    expect(reviews).toContain("--archway-star-color: {{ block.settings.star_color | escape }}");
    expect(reviews).toContain("--archway-accent-color: {{ block.settings.accent_color | escape }}");
    expect(reviews).toContain("{{ block.shopify_attributes }}");
    expect(read("blocks", "star-rating.liquid")).toContain(
      "--archway-star-color: {{ block.settings.star_color | escape }}",
    );
  });

  it.each(BLOCKS.filter((file) => file !== "reviews-core.liquid"))(
    "%s: every default-true checkbox is read with != false so an unsaved setting stays on",
    (file) => {
      const liquid = read("blocks", file);
      const defaultTrue = parseSchema(file)
        .settings.filter((s) => s.type === "checkbox" && s.default === true)
        .map((s) => s.id as string);
      expect(defaultTrue.length).toBeGreaterThan(0);
      for (const id of defaultTrue) {
        expect(liquid, `${file}: ${id}`).toContain(`block.settings.${id} != false`);
        // A bare truthiness check hides the feature when the setting is nil.
        expect(liquid, `${file}: ${id}`).not.toMatch(
          new RegExp(`\\bif block\\.settings\\.${id}\\s*(?:-?%\\}|and\\b|or\\b)`),
        );
        expect(liquid, `${file}: ${id}`).not.toContain(`block.settings.${id} == false`);
      }
    },
  );

  it("lists every default-true setting this suite expects", () => {
    const ids = (file: string) =>
      parseSchema(file)
        .settings.filter((s) => s.default === true)
        .map((s) => s.id);
    expect(ids("reviews.liquid")).toEqual([
      "show_histogram",
      "show_ai_summary",
      "show_attributes",
      "show_qa",
      "hide_when_empty",
    ]);
    expect(ids("star-rating.liquid")).toEqual([
      "show_rating_value",
      "show_count",
      "hide_when_empty",
    ]);
  });

  it.each(["reviews.liquid", "star-rating.liquid"] as const)(
    "%s: a blank or transparent color setting emits no CSS value",
    (file) => {
      const liquid = read("blocks", file);
      const colorIds = parseSchema(file)
        .settings.filter((s) => s.type === "color")
        .map((s) => s.id as string);
      expect(colorIds.length).toBeGreaterThan(0);
      for (const id of colorIds) {
        const guard = `block.settings.${id} != blank and block.settings.${id}.alpha != 0`;
        const guardAt = liquid.indexOf(guard);
        const outputAt = liquid.indexOf(`{{ block.settings.${id} | escape }}`);
        expect(guardAt, `${file}: ${id} guard`).toBeGreaterThan(-1);
        expect(outputAt, `${file}: ${id} output`).toBeGreaterThan(guardAt);
      }
    },
  );

  it("reviews.liquid assigns published_questions before deciding render_block and counts it as content", () => {
    const liquid = read("blocks", "reviews.liquid");
    const questionsAt = liquid.indexOf("{%- assign published_questions = payload.qa | where:");
    const decideAt = liquid.indexOf("{%- assign render_block = true -%}");
    const hideAt = liquid.indexOf("{%- assign render_block = false -%}");
    const renderIfAt = liquid.indexOf("{%- if render_block -%}");
    expect(questionsAt).toBeGreaterThan(-1);
    expect(decideAt).toBeGreaterThan(questionsAt);
    expect(hideAt).toBeGreaterThan(decideAt);
    expect(renderIfAt).toBeGreaterThan(hideAt);
    // It is assigned once, not again inside the render branch.
    expect(liquid.match(/assign published_questions =/g)).toHaveLength(1);
    // Published Q&A counts as content, so 0 reviews plus Q&A still renders when hide_when_empty is on.
    const contentGuard = liquid.indexOf(
      "{%- if block.settings.show_qa != false and published_questions != blank -%}{%- assign has_content = true -%}",
    );
    expect(contentGuard).toBeGreaterThan(questionsAt);
    expect(contentGuard).toBeLessThan(decideAt);
    expect(liquid).toContain("{%- assign has_content = has_reviews -%}");
    expect(liquid).toMatch(/if has_content == false and block\.settings\.hide_when_empty != false/);
    expect(liquid).not.toMatch(/if has_reviews == false and block\.settings\.hide_when_empty/);
  });

  it("bypasses hide_when_empty in the Theme Editor and keeps shopify_attributes on the root element", () => {
    const reviews = read("blocks", "reviews.liquid");
    expect(reviews).toContain(
      "block.settings.hide_when_empty != false and request.design_mode != true",
    );
    const root = /<section\s+class="archway-reviews-section"[\s\S]*?\n {2}>/.exec(reviews)?.[0];
    expect(root).toContain("{{ block.shopify_attributes }}");

    const stars = read("blocks", "star-rating.liquid");
    expect(stars).toContain(
      "block.settings.hide_when_empty != false and request.design_mode != true",
    );
    expect(stars).toContain("{% elsif hide_empty == false %}");
    // Both the filled and the empty-state root carry shopify_attributes.
    const roots = [...stars.matchAll(/<div class="archway-star-rating"[^>]*>/g)].map((m) => m[0]);
    expect(roots).toHaveLength(2);
    for (const root of roots) expect(root).toContain("{{ block.shopify_attributes }}");
  });
});

// -------------------------------------------------------------------------------------------------
// @archway-ai/reviews-widgets package.
// -------------------------------------------------------------------------------------------------

const XSS = '</script><script>alert("xss")</script>';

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

const IMAGE = {
  id: "m1",
  kind: "image",
  url: "https://cdn.example.com/a.jpg",
  width: 10,
  height: 10,
};
const VIDEO = {
  id: "m2",
  kind: "video",
  url: "https://cdn.example.com/a.mp4",
  playbackUrl: "https://cdn.example.com/a.m3u8",
  width: null,
  height: null,
};

const summary: WidgetRatingSummary = {
  count: 3,
  average: 4.3333,
  histogram: { "1": 0, "2": 0, "3": 1, "4": 0, "5": 2 },
};

const aiSummary: WidgetAiSummary = {
  summaryText: "Buyers love the fit.",
  sourceReviewCount: 3,
  minRatingSeen: 3,
  maxRatingSeen: 5,
  positiveThemes: ["fit"],
  criticalThemes: [],
};
const attributes: WidgetAttributeSummary[] = [
  {
    attributeKey: "fit",
    label: "Fit",
    totalResponses: 2,
    averageScale: 4,
    valueCounts: [{ value: "True to size", count: 2 }],
  },
];
const qa: WidgetQaItem[] = [
  {
    id: "q1",
    state: "published",
    body: "Does it run small?",
    authorDisplayName: "Pat",
    answers: [{ authorKind: "merchant", authorDisplayName: "Shop", body: `No. ${XSS}` }],
  },
  { id: "q2", state: "published", body: "Unanswered?", authorDisplayName: null, answers: [] },
];

const jsonLd = {
  productName: "Hero Book",
  productUrl: "https://shop.example.com/products/hero",
  productId: "prod-1",
};

function ldScripts(html: string): string[] {
  return [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map(
    (m) => m[1] as string,
  );
}

describe("reviews-widgets package: copy", () => {
  it("says '1 review' for one and '2 reviews' for two, in the package and in core", () => {
    const one = { average: 5, count: 1 };
    const two = { average: 4.5, count: 2 };
    expect(renderStarBadgeHtml(one)).toContain("(1 review)");
    expect(renderStarBadgeHtml(one)).not.toContain("1 reviews");
    expect(renderStarBadgeHtml(two)).toContain("(2 reviews)");
    expect(renderStarSummaryHtml(one)).toContain("(1 review)");
    expect(renderStarSummaryHtml(two)).toContain("(2 reviews)");
    expect(coreRenderStarBadgeHtml(one)).toBe(renderStarBadgeHtml(one));
    expect(coreRenderStarBadgeHtml(two)).toBe(renderStarBadgeHtml(two));
    expect(renderStarBadgeHtml({ average: 4.9, count: 9412 })).toContain("(9,412 reviews)");
  });
});

describe("reviews-widgets package: toggles", () => {
  const reviews = [
    review({ id: "a", verifiedBuyer: true, media: [IMAGE, VIDEO] }),
    review({ id: "b", insiderLabel: "Employee", incentiveDisclosed: true, verifiedBuyer: true }),
  ];

  it("shows the verified badge and photos by default", () => {
    const html = renderReviewListHtml(reviews);
    expect(html).toContain("archway-badge-verified");
    expect(html).toContain("<img");
    expect(html).toContain("<video");
    expect(renderReviewListHtml(reviews, {})).toBe(html);
  });

  it("hides the verified badge but keeps the insider and incentive labels", () => {
    const html = renderReviewListHtml(reviews, { showVerifiedBadge: false });
    expect(html).not.toContain("archway-badge-verified");
    expect(html).not.toContain("Verified Buyer");
    expect(html).toContain('class="archway-badge-insider">Employee');
    expect(html).toContain("archway-badge-incentive");
    expect(html).toContain("<img");
  });

  it("hides photos and videos without touching the rest of the card", () => {
    const html = renderReviewListHtml(reviews, { showPhotos: false });
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<video");
    expect(html).toContain("archway-badge-verified");
    expect(html).toContain('id="review-a"');
  });
});

describe("reviews-widgets package: widget section", () => {
  const base = {
    subjectKind: "product" as const,
    summary,
    reviews: [
      review({ id: "r1", body: XSS, verifiedBuyer: true, media: [IMAGE] }),
      review({ id: "r2", insiderLabel: "Employee", incentiveDisclosed: true }),
    ],
    jsonLd,
    aiSummary,
    attributes,
    qa,
  };

  it("renders the AI summary, attributes and Q&A", () => {
    const html = renderReviewsWidgetSectionHtml(base);
    expect(html).toContain('<section class="archway-ai-summary">');
    expect(html).toContain("Buyers love the fit.");
    expect(html).toContain("archway-attributes");
    expect(html).toContain("True to size");
    expect(html).toContain('<section class="archway-qa">');
    expect(html).toContain('id="question-q1"');
    expect(html).toContain("Merchant");
  });

  it("omits the rich sections when none are supplied", () => {
    const html = renderReviewsWidgetSectionHtml({ subjectKind: "product", summary, reviews: [] });
    expect(html).not.toContain("archway-ai-summary");
    expect(html).not.toContain("archway-attributes");
    expect(html).not.toContain("archway-qa");
    expect(ldScripts(html)).toHaveLength(0);
  });

  it("escapes a </script> review body in the Product JSON-LD and the FAQ JSON-LD", () => {
    const html = renderReviewsWidgetSectionHtml(base);
    const scripts = ldScripts(html);
    expect(scripts).toHaveLength(2);
    expect(html.match(/<script\b/g)).toHaveLength(2);
    expect(html).not.toContain("<script>alert");
    const [product = "", faq = ""] = scripts;
    for (const script of scripts) {
      expect(script).not.toContain("<");
      expect(script).not.toContain(">");
    }
    expect(product).toContain("\\u003c/script\\u003e\\u003cscript\\u003ealert");
    expect(JSON.parse(product).review[0].reviewBody).toBe(XSS);
    expect(JSON.parse(product).aggregateRating.ratingCount).toBe(3);
    expect(JSON.parse(faq)["@type"]).toBe("FAQPage");
    expect(JSON.parse(faq).mainEntity).toHaveLength(1);
    expect(faq).toContain("\\u003c/script\\u003e");
  });

  it("keeps insider and incentive disclosures in JSON-LD and HTML with every toggle off", () => {
    const html = renderReviewsWidgetSectionHtml({
      ...base,
      display: { showVerifiedBadge: false, showPhotos: false, richSnippetsProductJsonLd: true },
    });
    expect(html).not.toContain("archway-badge-verified");
    expect(html).not.toContain("archway-disclosure-verified");
    expect(html).not.toContain("<img");
    expect(html).toContain('class="archway-badge-insider">Employee');
    expect(html).toContain("archway-badge-incentive");
    expect(html).toContain("archway-disclosure-insider");
    expect(html).toContain("archway-disclosure-incentive");
    const product = JSON.parse(ldScripts(html)[0] ?? "{}");
    expect(product.review[1].reviewBody).toBe(
      "[Disclosure: Employee] [Incentivized review] Loved it.",
    );
  });

  it("omits Product JSON-LD when richSnippetsProductJsonLd is false but keeps the FAQ", () => {
    const html = renderReviewsWidgetSectionHtml({
      ...base,
      display: { richSnippetsProductJsonLd: false },
    });
    const scripts = ldScripts(html);
    expect(scripts).toHaveLength(1);
    expect(html).not.toContain('"@type":"Product"');
    expect(html).not.toContain("aggregateRating");
    expect(scripts[0]).toContain("FAQPage");
    expect(html).toContain("archway-badge-verified");
  });

  it("emits no FAQPage script without a published, answered question", () => {
    const html = renderReviewsWidgetSectionHtml({
      ...base,
      qa: [
        { id: "q3", state: "pending", body: "Hidden?", authorDisplayName: null, answers: [] },
        { id: "q4", state: "published", body: "None yet", authorDisplayName: null, answers: [] },
      ],
    });
    expect(ldScripts(html)).toHaveLength(1);
    expect(html).not.toContain("FAQPage");
  });

  it("never emits Product or FAQ JSON-LD for a store section", () => {
    const html = renderReviewsWidgetSectionHtml({
      ...base,
      subjectKind: "store",
      reviews: [review({ subjectKind: "store", productId: null })],
    });
    expect(ldScripts(html)).toHaveLength(0);
    expect(html).not.toContain("aggregateRating");
    expect(html).not.toContain("FAQPage");
    expect(html).toContain("archway-qa");
  });
});

const fetchWith = (body: unknown) => async () => Response.json(body);

function hostFor(html: string): HydratableWidgetElement {
  return {
    innerHTML: html,
    getAttribute: (name) =>
      name === "data-archway-reviews-config"
        ? JSON.stringify({ publicKey: "pk", productId: "prod-1" })
        : null,
  };
}

describe("reviews-widgets package: fetch and hydration config", () => {
  const page = { reviews: [review()], summary, nextCursor: null };
  const opts = { apiOrigin: "https://reviews.example.com", publicKey: "pk", productId: "p1" };

  it("returns a valid config and omits it when absent", async () => {
    const config = { showVerifiedBadge: false, showPhotos: true, pageSize: 10 };
    const withConfig = await fetchProductReviews({
      ...opts,
      fetchImpl: fetchWith({ ...page, config, extra: "ignored" }) as unknown as typeof fetch,
    });
    expect(withConfig.config).toEqual(config);
    const without = await fetchProductReviews({
      ...opts,
      fetchImpl: fetchWith(page) as unknown as typeof fetch,
    });
    expect("config" in without).toBe(false);
  });

  it.each([
    { showVerifiedBadge: "false", showPhotos: true },
    { showVerifiedBadge: true },
    { showVerifiedBadge: true, showPhotos: true, pageSize: "10" },
    "nope",
    [],
  ])("rejects an invalid config: %j", async (config) => {
    await expect(
      fetchProductReviews({
        ...opts,
        fetchImpl: fetchWith({ ...page, config }) as unknown as typeof fetch,
      }),
    ).rejects.toThrow("Invalid Archway Reviews response");
  });

  it("honors the page config on re-render and keeps SSR sections and JSON-LD", async () => {
    const ssr = renderReviewsWidgetSectionHtml({
      subjectKind: "product",
      summary,
      reviews: [review({ verifiedBuyer: true })],
      jsonLd,
      aiSummary,
      attributes,
      qa,
    });
    const host = hostFor(ssr);
    const served = [
      review({
        id: "n1",
        verifiedBuyer: true,
        insiderLabel: "Employee",
        incentiveDisclosed: true,
        media: [IMAGE],
      }),
    ];
    const fetchImpl = (async () =>
      Response.json({
        reviews: served,
        summary,
        nextCursor: null,
        config: { showVerifiedBadge: false, showPhotos: false },
      })) as unknown as typeof fetch;

    await hydrateReviewsWidgets({
      root: { querySelectorAll: () => [host] },
      apiOrigin: "https://reviews.example.com",
      fetchImpl,
    });

    expect(host.innerHTML).toContain('id="review-n1"');
    expect(host.innerHTML).not.toContain("archway-badge-verified");
    expect(host.innerHTML).not.toContain("<img");
    expect(host.innerHTML).toContain("archway-badge-insider");
    expect(host.innerHTML).toContain("archway-badge-incentive");
    expect(host.innerHTML).toContain('<section class="archway-ai-summary">');
    expect(host.innerHTML).toContain("archway-attributes");
    expect(host.innerHTML).toContain('<section class="archway-qa">');
    const scripts = ldScripts(host.innerHTML);
    expect(scripts).toHaveLength(2);
    expect(scripts.some((s) => s.includes('"Product"'))).toBe(true);
    expect(scripts.some((s) => s.includes("FAQPage"))).toBe(true);
  });

  it("shows everything when the page response carries no config", async () => {
    const host = hostFor("");
    const fetchImpl = (async () =>
      Response.json({
        reviews: [review({ verifiedBuyer: true, media: [IMAGE] })],
        summary,
        nextCursor: null,
      })) as unknown as typeof fetch;
    await hydrateReviewsWidgets({
      root: { querySelectorAll: () => [host] },
      apiOrigin: "https://reviews.example.com",
      fetchImpl,
    });
    expect(host.innerHTML).toContain("archway-badge-verified");
    expect(host.innerHTML).toContain("<img");
  });
});
