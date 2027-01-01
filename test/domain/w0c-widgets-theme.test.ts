import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { withRenderedSnippets } from "./theme-liquid-source.ts";
import { renderStarBadgeHtml as coreRenderStarBadgeHtml } from "../../src/domain/rich-snippets.ts";
import {
  DEFAULT_WIDGET_THEME,
  publicWidgetTheme,
  widgetThemeCssVars,
} from "../../src/domain/widget-theme.ts";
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
  "floating-tab.liquid",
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
  const reviews = read("blocks", "reviews.liquid");
  const reviewsWithSnippets = withRenderedSnippets(reviews);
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
    expect(reviews).toContain("'reviews.count' | t: count: review_count");
    expect(read("blocks", "star-rating.liquid")).toContain("'reviews.count' | t: count:");
  });

  it("renders visual stars with an accessible label on every review card", () => {
    const liquid = reviews;
    expect(liquid).toContain("★");
    expect(liquid).toContain("☆");
    expect(liquid).toContain("'reviews.stars_label' | t: rating: rating_int");
    expect(lookup(storefrontLocale, "reviews.stars_label")).toBe("{{ rating }} out of 5 stars");
    expect(liquid).not.toMatch(/\{\{ rev\.rating \| escape \}\} \/ 5/);
  });

  it("draws the histogram from summary.histogram without dividing by zero", () => {
    const liquid = reviews;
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
    const liquid = reviewsWithSnippets;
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

  it("keeps translated text and its original independent of the theme direction", () => {
    expect(
      reviews.split(
        `{% if tl_to_primary == 'ar' or tl_to_primary == 'he' %} dir="rtl"{% elsif ui_primary == 'ar' or ui_primary == 'he' %} dir="ltr"{% endif %}`,
      ),
    ).toHaveLength(3);
    expect(reviews).toContain(
      `{% if tl_from_primary == 'ar' or tl_from_primary == 'he' %} dir="rtl"{% endif %}`,
    );
    expect(reviews).toContain('<h3 dir="auto">{{ rev.originalTitle | escape }}');
    expect(reviews).toContain('<p dir="auto">{{ rev.originalBody | escape }}');
  });

  it("isolates untranslated buyer text in RTL theme sections", () => {
    for (const field of ["title", "body"]) {
      expect(reviews).toContain(
        `{% elsif ui_primary == 'ar' or ui_primary == 'he' %} dir="auto"{% endif %}>{{ rev.${field} | escape }}`,
      );
    }
  });

  it("never lets a toggle hide the insider or incentive disclosures (FTC 16 CFR 465)", () => {
    const liquid = reviewsWithSnippets;
    const labels = liquid.split("capture review_badges")[1]!.split("endcapture")[0]!;
    expect(labels).toContain(`{% if rev.verifiedBuyer and show_verified %}`);
    expect(labels.indexOf("rev.insiderLabel")).toBeGreaterThan(labels.indexOf("endif"));
    expect(labels).toContain(`{% elsif rev.insiderLabel != blank %}`);
    expect(labels).toContain(
      `<span class="archway-insider">{{ rev.insiderLabel | escape }}</span>`,
    );
    expect(labels).toContain(
      `{% elsif rev.incentiveDisclosed or rev.incentiveDisclosure != blank %}`,
    );
    expect(labels).toContain(
      `<span class="archway-incentive">{{ 'reviews.incentivized' | t }}</span>`,
    );
    expect(labels).toContain("{{ rev.incentiveDisclosure | escape }}");
    expect(liquid).toContain(`<summary>{{ review_badges }}</summary>`);
    for (const key of [
      "employee",
      "affiliate",
      "sample",
      "note_insider",
      "note_incentive",
      "note_verified",
    ])
      expect(liquid).toContain(`'archway_reviews.widget.${key}' | t | escape`);
    expect(lookup(storefrontLocale, "reviews.incentivized")).toBe("Incentivized review");
    // The disclosures stay in the JSON-LD review body too, in the package's order.
    const insiderAt = liquid.indexOf("[Disclosure: {{ rev.insiderLabel }}] ");
    const incentiveAt = liquid.indexOf("[Incentivized review] ");
    const bodyAt = liquid.indexOf(
      "{%- assign disclosed_body = disclosed_prefix | append: ld_body -%}",
    );
    expect(insiderAt).toBeGreaterThan(-1);
    expect(incentiveAt).toBeGreaterThan(insiderAt);
    expect(bodyAt).toBeGreaterThan(incentiveAt);
  });

  it("guards every JSON-LD value with | json and the < and > escapes", () => {
    const liquid = reviewsWithSnippets;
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
    // A nil or string rating is coerced to a number before it is rounded, compared or printed.
    expect(liquid).toContain(
      "rev.rating | default: 0 | plus: 0 | round | at_least: 1 | at_most: 5",
    );
    expect(liquid).not.toMatch(/rev\.rating \| round/);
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
      // Only these two blocks have default-true checkboxes today. The loop pins any added later.
      if (file === "reviews.liquid" || file === "star-rating.liquid") {
        expect(defaultTrue.length).toBeGreaterThan(0);
      }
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
      "show_media_strip",
      "show_write_review",
      "show_group",
      "hide_when_empty",
    ]);
    expect(ids("star-rating.liquid")).toEqual([
      "show_rating_value",
      "show_count",
      "hide_when_empty",
    ]);
    for (const file of [
      "reviews-carousel.liquid",
      "ugc-gallery.liquid",
      "all-reviews.liquid",
      "floating-tab.liquid",
    ]) {
      expect(ids(file), file).toEqual([]);
    }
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
    const liquid = reviews;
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
    expect(reviews).toContain(
      "block.settings.hide_when_empty != false and request.design_mode != true",
    );
    // The outer <archway-reviews> host carries shopify_attributes, not the inner section.
    const host = /<archway-reviews\n[\s\S]*?\n {2}>/.exec(reviews)?.[0];
    expect(host).toContain("{{ block.shopify_attributes }}");
    const section = /<section\s+class="archway-reviews-section"[\s\S]*?\n {2}>/.exec(reviews)?.[0];
    expect(section).not.toContain("shopify_attributes");

    const stars = read("blocks", "star-rating.liquid");
    expect(stars).toContain(
      "block.settings.hide_when_empty != false and request.design_mode != true",
    );
    expect(stars).toContain("{% elsif hide_empty == false %}");
    // The outer <archway-star-badge> host carries shopify_attributes through badge_common, in both
    // the filled and the empty state, and the element is told to hide only when hide_empty is true.
    const common = /\{%- capture badge_common -%\}([\s\S]*?)\{%- endcapture -%\}/.exec(stars)?.[1];
    expect(common).toContain("{{ block.shopify_attributes }}");
    expect(common).toContain('hide-empty="{{ hide_empty | escape }}"');
    expect(stars.match(/<archway-star-badge \{\{ badge_common \}\}/g)).toHaveLength(2);
    expect(stars).not.toMatch(/<div class="archway-star-rating"[^>]*shopify_attributes/);
  });

  // Theme Editor: a block must never be an invisible 0px box.
  it.each(BLOCKS)("%s branches on request.design_mode", (file) => {
    expect(read("blocks", file)).toContain("request.design_mode");
  });

  it.each([
    ["reviews-carousel.liquid", "archway-reviews-carousel", "design_mode.reviews_carousel"],
    ["ugc-gallery.liquid", "archway-ugc-gallery", "design_mode.ugc_gallery"],
    ["all-reviews.liquid", "archway-all-reviews", "design_mode.all_reviews"],
    ["floating-tab.liquid", "archway-floating-tab", "design_mode.floating_tab"],
  ] as const)(
    "%s shows a labelled wrapper in the Theme Editor and carries shopify_attributes on it",
    (file, tag, key) => {
      const liquid = read("blocks", file);
      expect(liquid).toContain(`'${key}' | t`);
      expect(typeof lookup(storefrontLocale, key), key).toBe("string");
      const wrapper = /<div class="archway-reviews-design-block"[^>]*>/.exec(liquid)?.[0];
      expect(wrapper).toContain("{{ block.shopify_attributes }}");
      expect(liquid).toContain(
        '<p class="archway-reviews-design-note">{{ design_note | escape }}</p>',
      );
      // Outside the editor the attributes sit on the element itself, and only there.
      expect(liquid).toContain(
        "{% unless request.design_mode %}{{ block.shopify_attributes }}{% endunless %}",
      );
      expect(liquid.match(/\{\{ block\.shopify_attributes \}\}/g)).toHaveLength(2);
      expect(liquid).toContain(`></${tag}>`);
    },
  );

  it("shows a labelled note in the Theme Editor for an empty reviews block, a star badge and the embed", () => {
    // render_block can only turn false outside the editor.
    expect(reviews).toMatch(/render_block = false/);
    expect(reviews).toMatch(
      /if has_content == false and [^%]*request\.design_mode != true[^%]*-%\}\{%- assign render_block = false/,
    );
    expect(reviews).toContain("{%- if request.design_mode -%}");
    expect(reviews).toContain(
      '<p class="archway-reviews-design-note">{{ design_note | escape }}</p>',
    );
    expect(typeof lookup(storefrontLocale, "design_mode.reviews")).toBe("string");
    const stars = read("blocks", "star-rating.liquid");
    expect(stars).toContain("'design_mode.star_rating' | t");
    expect(typeof lookup(storefrontLocale, "design_mode.star_rating")).toBe("string");
    // The embed sits in <head>, so the missing-key note is a body::before banner, Theme Editor only.
    const core = read("blocks", "reviews-core.liquid");
    expect(core).toContain("{%- if public_key == blank or api_origin == blank -%}");
    expect(core).toMatch(/if request\.design_mode and archway_connected == false/);
    expect(core).toContain("body::before");
    expect(core).toContain("add your public key");
  });

  it("carousel: media_only is exactly true or absent, per_view tops out at the element's clamp of 4", () => {
    const liquid = read("blocks", "reviews-carousel.liquid");
    expect(liquid).toContain(
      '{% if block.settings.media_only == true %}media-only="true"{% endif %}',
    );
    expect(liquid).not.toContain('media-only=""');
    expect(liquid).not.toMatch(/media-only="\{\{/);
    expect(liquid).not.toMatch(/\{\{\s*block\.settings\.media_only/);
    const perView = parseSchema("reviews-carousel.liquid").settings.find(
      (s) => s.id === "per_view",
    );
    expect(perView).toMatchObject({ type: "range", min: 1, max: 4, default: 3 });
  });

  it("reviews: every show-* attribute is the string true or false computed with != false", () => {
    const liquid = reviews;
    const host = /<archway-reviews\n[\s\S]*?\n {2}>/.exec(liquid)?.[0] ?? "";
    for (const [attribute, flag, setting] of [
      ["show-histogram", "attr_histogram", "show_histogram"],
      ["show-ai-summary", "attr_ai_summary", "show_ai_summary"],
      ["show-attributes", "attr_attributes", "show_attributes"],
      ["show-qa", "attr_qa", "show_qa"],
      ["show-media-strip", "attr_media_strip", "show_media_strip"],
      ["show-write-review", "attr_write_review", "show_write_review"],
      ["show-group", "attr_group", "show_group"],
    ] as const) {
      expect(host, attribute).toContain(`${attribute}="{{ ${flag} | escape }}"`);
      expect(liquid, attribute).toContain(
        `{%- assign ${flag} = 'true' -%}{%- unless block.settings.${setting} != false -%}{%- assign ${flag} = 'false' -%}{%- endunless -%}`,
      );
    }
    // Never a raw setting in an attribute: nil prints "" and the element reads "" as true.
    expect(host).not.toMatch(/="\{\{ block\.settings\.show_/);
    const stars = read("blocks", "star-rating.liquid");
    for (const flag of ["attr_show_count", "attr_show_value"]) {
      expect(stars).toContain(`="{{ ${flag} | escape }}"`);
    }
    expect(stars).not.toMatch(/="\{\{ block\.settings\.(?:show_|hide_)/);
  });

  it("sanitizes font_family before it reaches CSS", () => {
    const core = read("blocks", "reviews-core.liquid");
    expect(core).not.toMatch(/\{\{\s*block\.settings\.font_family/);
    // The removal list covers every CSS breakout character: ; { } < > (and more).
    const list = /assign font_bad = "([^"]*)" \| split: ','/.exec(core)?.[1] ?? "";
    for (const ch of [";", "{", "}", "<", ">"]) expect(list.split(","), ch).toContain(ch);
    expect(core).toContain("{%- assign font_safe = font_safe | remove: bad -%}");
    expect(core).toContain("--ar-font-family: {{ font_safe | escape }};");
    // The raw setting is only ever assigned into font_safe, never printed.
    expect(core.match(/block\.settings\.font_family/g)).toHaveLength(1);
  });

  it("allowlists the exact --ar-* names the theme emits, and refuses unsafe values", () => {
    const names = ["accent", "star", "radius", "font", "bg", "fg", "muted", "border"].map(
      (n) => `--ar-${n}`,
    );
    const emitted = Object.keys(widgetThemeCssVars(DEFAULT_WIDGET_THEME)).toSorted();
    expect(emitted).toEqual(names.toSorted());
    const darkEmitted = Object.keys(
      publicWidgetTheme({ ...DEFAULT_WIDGET_THEME, colorScheme: "auto" }).autoDarkCssVars ?? {},
    ).toSorted();
    expect(darkEmitted).toEqual(["--ar-bg", "--ar-border", "--ar-fg", "--ar-muted"]);
    expect(reviews).toContain(`assign allowed_vars = '${names.join(",")}' | split: ','`);
    expect(reviews).toContain("{%- if allowed_vars contains pair[0] -%}");
    expect(reviews).not.toContain("var_prefix");
    const core = read("blocks", "reviews-core.liquid");
    expect(core).toContain(
      "assign dark_allowed = '--ar-bg,--ar-fg,--ar-muted,--ar-border' | split: ','",
    );
    expect(core).toContain("dark_allowed contains pair[0]");
    expect(core).not.toContain("var_prefix");
    for (const [name, liquid] of [
      ["reviews.liquid", reviews],
      ["reviews-core.liquid", core],
    ] as const) {
      expect(liquid, name).toContain(
        "{%- unless var_value contains ';' or var_value contains '(' or var_value contains ')' or var_value contains '{' or var_value contains '}' -%}",
      );
    }
  });

  it("floating-tab.liquid mounts the element with its observed attributes and a side and label setting", () => {
    const liquid = read("blocks", "floating-tab.liquid");
    const schema = parseSchema("floating-tab.liquid");
    expect(schema.target).toBe("section");
    expect(schema.settings.map((s) => s.id)).toEqual(expect.arrayContaining(["side", "label"]));
    const tag = /<archway-floating-tab[\s\S]*?\n>/.exec(liquid)?.[0] ?? "";
    for (const attribute of ["position", "label", "theme", "star-style"]) {
      expect(tag, attribute).toContain(`${attribute}="{{`);
    }
    expect(tag).toContain('product-id="{{ product.id | escape }}"');
    expect(liquid).toContain("{%- assign tab_side = 'right' -%}");
    expect(liquid).toContain(
      "{%- assign default_tab_label = 'archway_reviews.widget.reviews' | t -%}",
    );
    expect(liquid).toContain("block.settings.label | default: '' | strip");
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

describe("reviews-widgets package: mixed review languages", () => {
  it.each(["ar", "he"])("isolates each review in a %s storefront", (locale) => {
    const html = renderReviewListHtml(
      [
        review({
          id: "translation",
          isTranslated: true,
          translatedTo: "en-US",
          translatedFrom: locale,
          originalTitle: "A & B",
          originalBody: "<original>",
        }),
        review({ id: "untranslated", title: "<title>", body: "A & B" }),
      ],
      { locale },
    );
    expect(html).toContain(
      '<h3 lang="en-US" dir="ltr">Great</h3><p lang="en-US" dir="ltr">Loved it.</p>',
    );
    expect(html).toContain(
      `<div lang="${locale}" dir="rtl"><h3>A &amp; B</h3><p>&lt;original&gt;</p></div>`,
    );
    expect(html).toContain('<h3 dir="auto">&lt;title&gt;</h3><p dir="auto">A &amp; B</p>');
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
