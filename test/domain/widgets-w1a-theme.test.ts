import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { withRenderedSnippets } from "./theme-liquid-source.ts";

const EXT = join(import.meta.dirname, "..", "..", "extensions", "theme-app-extension");
const read = (...parts: string[]) => readFileSync(join(EXT, ...parts), "utf8");

const NEW_BLOCKS = [
  "reviews-carousel.liquid",
  "ugc-gallery.liquid",
  "all-reviews.liquid",
  "floating-tab.liquid",
] as const;

interface Schema {
  readonly target: string;
  readonly settings: readonly {
    readonly type: string;
    readonly id?: string;
    readonly default?: unknown;
    readonly min?: number;
    readonly max?: number;
    readonly options?: readonly { readonly value: string }[];
  }[];
}

function schemaOf(file: string): Schema {
  const match = /\{% schema %\}([\s\S]*?)\{% endschema %\}/.exec(read("blocks", file));
  return JSON.parse(match?.[1] ?? "null") as Schema;
}

/** Every `{{ ... }}` output that sits inside an HTML tag, outside Liquid tags. */
function outputs(source: string): string[] {
  const body = source.replace(/\{% schema %\}[\s\S]*?\{% endschema %\}/, "");
  return [...body.matchAll(/\{\{([^}]*)\}\}/g)].map((m) => m[1] ?? "");
}

describe("widgets W1A theme extension: app embed", () => {
  const core = read("blocks", "reviews-core.liquid");

  it("loads the storefront script deferred from the extension assets", () => {
    expect(core).toContain(`<script src="{{ 'archway-reviews.js' | asset_url }}" defer></script>`);
  });

  it("hides the featured element until its script supports store picks", () => {
    expect(core).toContain("archway-featured-reviews:not(:defined) { display: none; }");
  });

  it("writes the page config as JSON through | json with the < and > guard", () => {
    const script =
      /<script type="application\/json" id="archway-reviews-config">([\s\S]*?)<\/script>/.exec(
        core,
      )?.[1];
    expect(script).toBeDefined();
    const values = [...(script ?? "").matchAll(/\{\{[^}]*\}\}/g)].map((m) => m[0]);
    expect(values.length).toBeGreaterThanOrEqual(5);
    for (const value of values) {
      expect(value, value).toContain("| json");
      expect(value, value).toContain("replace: '<', json_lt");
      expect(value, value).toContain("replace: '>', json_gt");
    }
    for (const key of ["publicKey", "apiOrigin", "theme", "floatingTab", "position", "label"]) {
      expect(script).toContain(`"${key}"`);
    }
    expect(core).toMatch(/\{%-? capture json_lt %\}\\u\{\{ '003c' \}\}\{% endcapture -?%\}/);
    expect(core).toMatch(/\{%-? capture json_gt %\}\\u\{\{ '003e' \}\}\{% endcapture -?%\}/);
  });

  it("only writes a floating tab when the merchant turns it on", () => {
    expect(core).toMatch(/\{%-? if block\.settings\.floating_tab_enabled -?%\}/);
    const ids = schemaOf("reviews-core.liquid").settings.map((s) => s.id);
    expect(ids).toEqual(
      expect.arrayContaining([
        "public_key",
        "api_origin",
        "theme_mode",
        "font_family",
        "accent_color",
        "star_color",
        "star_empty_color",
        "background_color",
        "surface_color",
        "border_color",
        "text_color",
        "muted_color",
        "radius",
        "floating_tab_enabled",
        "floating_tab_position",
        "floating_tab_label",
      ]),
    );
    const enabled = schemaOf("reviews-core.liquid").settings.find(
      (s) => s.id === "floating_tab_enabled",
    );
    expect(enabled?.default).toBe(false);
    const radius = schemaOf("reviews-core.liquid").settings.find((s) => s.id === "radius");
    expect([radius?.type, radius?.min, radius?.max]).toEqual(["range", 0, 24]);
  });

  it("applies the --ar-* tokens with a rule that lists the widget element tags", () => {
    const rule = /(archway-star-badge,[\s\S]*?archway-media-lightbox)\s*\{([\s\S]*?)\n {2}\}/.exec(
      core,
    );
    expect(rule).not.toBeNull();
    const tags = (rule?.[1] ?? "").split(",").map((t) => t.trim());
    expect(tags).toEqual([
      "archway-star-badge",
      "archway-reviews",
      "archway-reviews-carousel",
      "archway-featured-reviews",
      "archway-ugc-gallery",
      "archway-floating-tab",
      "archway-all-reviews",
      "archway-media-lightbox",
    ]);
    for (const token of [
      "--ar-accent",
      "--ar-star-color",
      "--ar-radius",
      "--ar-font-family",
      "--ar-star-empty",
      "--ar-bg",
      "--ar-surface",
      "--ar-border",
      "--ar-text",
      "--ar-muted",
    ]) {
      expect(rule?.[2], token).toContain(`${token}:`);
    }
    // The dark palette must not be forced: neutral colors apply only when the merchant opts in.
    expect(rule?.[2]).toMatch(/\{%-? if block\.settings\.custom_colors %\}[\s\S]*--ar-bg:/);
  });

  it("escapes every setting written outside the JSON scripts", () => {
    // The config and widget-string scripts use `| json` with the < and > escapes instead.
    const head = core.replace(/<script type="application\/json"[\s\S]*?<\/script>/g, "");
    for (const out of outputs(head)) {
      if (out.includes("asset_url") || out.includes("'003")) continue;
      expect(out, out).toContain("| escape");
    }
  });
});

describe("widgets W1A theme extension: progressive enhancement of existing blocks", () => {
  it("wraps the SSR section and JSON-LD in <archway-reviews> with every show-* attribute", () => {
    const liquid = read("blocks", "reviews.liquid");
    const open = liquid.indexOf("<archway-reviews");
    const close = liquid.indexOf("</archway-reviews>");
    expect(open).toBeGreaterThan(-1);
    expect(close).toBeGreaterThan(open);
    const tag = liquid.slice(open, liquid.indexOf("\n  >", open));
    // Each is the string "true" or "false", computed with != false, so an unsaved setting stays on.
    for (const [attribute, flag] of [
      ["show-histogram", "attr_histogram"],
      ["show-ai-summary", "attr_ai_summary"],
      ["show-attributes", "attr_attributes"],
      ["show-qa", "attr_qa"],
      ["show-media-strip", "attr_media_strip"],
      ["show-write-review", "attr_write_review"],
      ["show-group", "attr_group"],
    ] as const) {
      expect(tag, attribute).toContain(`${attribute}="{{ ${flag} | escape }}"`);
    }
    for (const attribute of ["product-id", "product-name", "product-url", "theme", "star-style"]) {
      expect(tag, attribute).toMatch(new RegExp(`${attribute}="\\{\\{[^}]*\\| escape \\}\\}"`));
    }
    expect(tag).toContain("page-size=");
    // The SSR section sits between the tags, and so does the render of the JSON-LD snippet,
    // which holds both scripts and the FAQ.
    const inside = liquid.slice(open, close);
    expect(inside).toContain('<section\n    class="archway-reviews-section"');
    expect(inside).toContain("{%- render 'archway-review-jsonld'");
    const rendered = withRenderedSnippets(inside);
    expect(rendered).toContain('<script type="application/ld+json">');
    expect(rendered).toContain('"@type": "FAQPage"');
    // The SSR already prints JSON-LD, so the element must not print it again.
    expect(tag).not.toMatch(/\sjsonld[\s=>]/);
  });

  it("adds the new reviews settings with valid defaults", () => {
    const settings = schemaOf("reviews.liquid").settings;
    const byId = (id: string) => settings.find((s) => s.id === id);
    for (const id of ["show_media_strip", "show_write_review", "show_group"]) {
      expect(byId(id)?.type).toBe("checkbox");
      expect(byId(id)?.default).toBe(true);
    }
    expect(byId("page_size")?.type).toBe("range");
    expect(byId("theme_mode")?.options?.map((o) => o.value)).toEqual(["light", "dark", "auto"]);
    expect(byId("star_style")?.options?.map((o) => o.value)).toEqual(["star", "heart", "circle"]);
  });

  it("keeps an empty product visible while the write review form is on", () => {
    const liquid = read("blocks", "reviews.liquid");
    // Hiding needs: no content, hide_when_empty on, not the Theme Editor, and the write form off.
    expect(liquid).toMatch(
      /if has_content == false and block\.settings\.hide_when_empty != false and request\.design_mode != true and write_review_on == false -%\}/,
    );
    expect(liquid).toContain(
      "{%- if block.settings.show_write_review != false -%}{%- assign write_review_on = true -%}{%- endif -%}",
    );
  });

  it("wraps the star rating in <archway-star-badge> with rating and count, and aligns it", () => {
    const liquid = read("blocks", "star-rating.liquid");
    expect(liquid).toMatch(
      /<archway-star-badge \{\{ badge_common \}\} rating="\{\{ badge_rating \| escape \}\}" count="\{\{ rating_count \| escape \}\}">/,
    );
    expect(liquid).toContain("</archway-star-badge>");
    expect(liquid).toContain('<div class="archway-star-rating" data-rating=');
    const common = /\{%- capture badge_common -%\}([\s\S]*?)\{%- endcapture -%\}/.exec(liquid)?.[1];
    for (const attribute of [
      "product-id",
      "hide-empty",
      "show-count",
      "show-value",
      "theme",
      "star-style",
    ]) {
      expect(common, attribute).toContain(`${attribute}="{{`);
    }
    expect(common).toContain("justify-content: {{ badge_justify | escape }}");
    expect(common).toContain("text-align: {{ badge_align | escape }}");
    const align = schemaOf("star-rating.liquid").settings.find((s) => s.id === "alignment");
    expect(align?.options?.map((o) => o.value)).toEqual(["left", "center", "right"]);
    expect(align?.default).toBe("left");
  });
});

describe("widgets W1A theme extension: new section blocks", () => {
  const sections = new Map(NEW_BLOCKS.map((file) => [file, read("blocks", file)] as const));
  const carousel = sections.get("reviews-carousel.liquid")!;
  const common = /\{%- capture carousel_common -%\}([\s\S]*?)\{%- endcapture -%\}/.exec(
    carousel,
  )?.[1];
  const MOUNTS = {
    "reviews-carousel.liquid": [
      "archway-reviews-carousel",
      ["scope", "per-view", "media-only", "limit", "heading", "theme", "star-style"],
    ],
    "ugc-gallery.liquid": [
      "archway-ugc-gallery",
      ["scope", "limit", "columns", "layout", "heading", "theme", "star-style"],
    ],
    "floating-tab.liquid": ["archway-floating-tab", ["position", "label", "theme", "star-style"]],
    "all-reviews.liquid": [
      "archway-all-reviews",
      ["scope", "page-size", "heading", "theme", "star-style"],
    ],
  } as const;

  it.each(NEW_BLOCKS)("%s is a section block that mounts its element", (file) => {
    const [tag, attributes] = MOUNTS[file];
    const liquid = sections.get(file)!;
    expect(schemaOf(file).target).toBe("section");
    expect(liquid).toContain(`<${tag}`);
    expect(liquid).toContain(`></${tag}>`);
    expect(liquid).toContain("{{ block.shopify_attributes }}");
    for (const attribute of attributes) {
      // media-only is written only when the checkbox is exactly true, see the Liquid contract suite.
      if (attribute === "media-only") {
        expect(liquid).toContain('media-only="true"');
        continue;
      }
      expect(liquid, attribute).toContain(`${attribute}="{{`);
    }
  });

  it.each(NEW_BLOCKS)("%s escapes every setting and every product value", (file) => {
    const liquid = sections.get(file)!;
    const expanded =
      file === "reviews-carousel.liquid" && common
        ? liquid.replaceAll("{{ carousel_common }}", common)
        : liquid;
    for (const out of outputs(expanded)) {
      if (out.trim() === "block.shopify_attributes") continue;
      expect(out, out).toContain("| escape");
    }
  });

  it("opts into an empty, dedicated element for store picks with no recent feed fallback", () => {
    const scope = schemaOf("reviews-carousel.liquid").settings.find((s) => s.id === "scope");
    expect(scope?.default).toBe("product");
    expect(scope?.options?.map((o) => o.value)).toEqual(["product", "store", "all", "featured"]);
    expect(carousel).toContain("assign carousel_scope = block.settings.scope | default: 'product'");
    const featured = carousel
      .split("{% if carousel_scope == 'featured' %}")[1]
      ?.split("{% elsif")[0];
    expect(featured?.trim()).toBe(
      "<archway-featured-reviews {{ carousel_common }}></archway-featured-reviews>",
    );
    expect(common).not.toMatch(/product-id|scope|media-only|limit/);
    for (const name of ["per-view", "heading", "theme", "star-style", "locale"]) {
      expect(common).toContain(`${name}="{{`);
    }
    expect(common).toContain("{% unless request.design_mode %}{{ block.shopify_attributes }}");
    expect(carousel.match(/\{\{ carousel_common \}\}/g)).toHaveLength(2);
  });

  it("falls back to all reviews where a product-scoped block has no product", () => {
    for (const file of ["reviews-carousel.liquid", "ugc-gallery.liquid"] as const) {
      expect(sections.get(file)).toMatch(/== 'product' and product == blank/);
    }
  });

  it.each(NEW_BLOCKS)("%s select defaults are one of their options", (file) => {
    for (const setting of schemaOf(file).settings) {
      if (setting.type === "select") {
        expect(
          setting.options?.map((o) => o.value),
          `${file}: ${setting.id}`,
        ).toContain(setting.default);
      }
    }
  });
});

describe("widgets W1A theme extension: locales", () => {
  const json = (file: string) => JSON.parse(read("locales", file)) as Record<string, unknown>;

  it("parses both locale files", () => {
    expect(() => json("en.default.json")).not.toThrow();
    expect(() => json("en.default.schema.json")).not.toThrow();
  });

  it("defines a label for every setting of every block and no key is unused", () => {
    const schema = json("en.default.schema.json");
    const blocks = ["reviews.liquid", "star-rating.liquid", "reviews-core.liquid", ...NEW_BLOCKS];
    const used = new Set<string>();
    for (const file of blocks) {
      const raw = /\{% schema %\}([\s\S]*?)\{% endschema %\}/.exec(read("blocks", file))?.[1] ?? "";
      for (const match of raw.matchAll(/"t:([\w.]+)"/g)) used.add(match[1] ?? "");
    }
    const defined: string[] = [];
    const walk = (node: unknown, path: string[]) => {
      if (typeof node === "string") defined.push(path.join("."));
      else if (typeof node === "object" && node !== null) {
        for (const [key, value] of Object.entries(node)) walk(value, [...path, key]);
      }
    };
    walk(schema, []);
    for (const key of used) expect(defined, key).toContain(key);
    for (const key of defined) expect(used.has(key), `unused schema key ${key}`).toBe(true);
  });
});
