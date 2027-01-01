import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { withRenderedSnippets } from "./theme-liquid-source.ts";
import {
  DEFAULT_WIDGET_THEME,
  publicWidgetTheme,
  type WidgetThemeConfig,
} from "../../src/domain/widget-theme.ts";
import {
  fetchProductReviews,
  hydrateReviewsWidgets,
  parseWidgetTheme,
  renderReviewListHtml,
  renderReviewsWidgetSectionHtml,
  type HydratableWidgetElement,
  type WidgetRatingSummary,
  type WidgetReviewItem,
} from "../../packages/reviews-widgets/src/index.ts";

function review(overrides: Partial<WidgetReviewItem> = {}): WidgetReviewItem {
  return {
    id: "r1",
    subjectKind: "product",
    productId: "prod-1",
    rating: 4,
    title: "Great",
    body: "Loved it.",
    authorName: "Sam",
    verifiedBuyer: false,
    insiderLabel: null,
    incentiveDisclosed: false,
    language: "en",
    submittedAt: "2026-12-01T10:00:00.000Z",
    replies: [],
    media: [
      { id: "m1", kind: "image", url: "https://cdn.example.com/a.jpg", width: 10, height: 10 },
      { id: "m2", kind: "image", url: "javascript:alert(1)", width: 10, height: 10 },
    ],
    ...overrides,
  };
}

const summary: WidgetRatingSummary = {
  count: 4,
  average: 4.25,
  histogram: { "1": 0, "2": 0, "3": 1, "4": 1, "5": 2 },
};

/** What the public API sends, built with the core helper so the two cannot drift. */
const serverTheme = (overrides: Partial<WidgetThemeConfig> = {}) =>
  JSON.parse(JSON.stringify(publicWidgetTheme({ ...DEFAULT_WIDGET_THEME, ...overrides })));

const section = (theme: unknown, reviews = [review()]) =>
  renderReviewsWidgetSectionHtml({
    subjectKind: "product",
    summary,
    reviews,
    theme: theme as never,
  });

const starsOf = (html: string) =>
  [...html.matchAll(/<span class="archway-star( is-filled)?" aria-hidden="true">(.)<\/span>/g)].map(
    (match) => `${match[1] ? "+" : "-"}${match[2]}`,
  );

describe("themed storefront widget", () => {
  it("puts the core theme's vars, layout, star style and scheme on the section", () => {
    const html = section(
      serverTheme({
        accentColor: "#0F766E",
        layout: "cards",
        starStyle: "trustpilot",
        colorScheme: "auto",
        fontFamily: "system",
      }),
    );
    const root = /<section [^>]*>/.exec(html)?.[0] ?? "";
    expect(root).toContain('data-layout="cards"');
    expect(root).toContain('data-star-style="trustpilot"');
    expect(root).toContain('data-color-scheme="auto"');
    expect(root).toContain("--ar-accent:#0F766E;");
    expect(root).toContain("--ar-radius:8px;");
    expect(root).toContain("--ar-font:system-ui, -apple-system, &#39;Segoe UI&#39;");
    expect(html).toContain(
      '@media (prefers-color-scheme: dark){[data-archway-reviews-widget][data-color-scheme="auto"]{--ar-bg:#0F172A !important;',
    );
    // Trustpilot tiles draw every star as ★ and mark the filled ones.
    expect(starsOf(html)).toEqual(["+★", "+★", "+★", "+★", "-★"]);
  });

  it("draws empty classic stars as ☆", () => {
    expect(starsOf(section(serverTheme({ starStyle: "stars" })))).toEqual([
      "+★",
      "+★",
      "+★",
      "+★",
      "-☆",
    ]);
  });

  it("renders the histogram from 5 to 1 and the media strip only when switched on", () => {
    const on = section(serverTheme({ showHistogram: true, showMediaStrip: true }));
    const shares = [...on.matchAll(/<span>(\d) ★<\/span>.*?width:(\d+)%.*?<span>(\d+)<\/span>/g)];
    expect(shares.map((m) => [m[1], m[2], m[3]])).toEqual([
      ["5", "50", "2"],
      ["4", "25", "1"],
      ["3", "25", "1"],
      ["2", "0", "0"],
      ["1", "0", "0"],
    ]);
    expect(on).toContain(
      '<div class="archway-media-strip"><a href="#review-r1"><img loading="lazy" src="https://cdn.example.com/a.jpg"',
    );
    expect(on).not.toContain("javascript:");

    const off = section(serverTheme({ showHistogram: false, showMediaStrip: false }));
    expect(off).not.toContain('class="archway-histogram');
    expect(off).not.toContain('class="archway-media-strip');
  });

  it("keeps the unthemed output exactly as before", () => {
    const html = section(undefined);
    expect(html).toContain(renderReviewListHtml([review()]));
    expect(html).not.toContain("data-layout");
    expect(html).not.toContain("<style");
    expect(html).not.toContain('class="archway-histogram');
  });

  it("drops every hostile theme value before it reaches HTML or CSS", () => {
    const hostile = {
      layout: '"><script>alert(1)</script>',
      starStyle: 'x" onmouseover="alert(1)',
      colorScheme: "auto",
      cssVars: {
        "--ar-accent": "red;background:url(javascript:alert(1))",
        "--ar-star": "#F59E0B",
        "--ar-radius": "8px;}</style><script>alert(1)</script>",
        "--ar-font": "Comic Sans', x; }",
        '--ar-x" onload="alert(1)': "#000000",
        color: "#000000",
      },
      autoDarkCssVars: { "--ar-bg": "</style><script>alert(1)</script>", "--ar-fg": "8px" },
    };
    const parsed = parseWidgetTheme(hostile);
    expect(parsed).toEqual({
      starStyle: "stars",
      layout: "list",
      colorScheme: "auto",
      showHistogram: true,
      showAiSummary: true,
      showAttributes: true,
      showQa: true,
      showMediaStrip: false,
      cssVars: { "--ar-star": "#F59E0B" },
      autoDarkCssVars: null,
    });
    const html = section(hostile);
    for (const needle of ["<script", "javascript:", "onload", "onmouseover", "Comic", "@media"]) {
      expect(html).not.toContain(needle);
    }
    expect(/<section [^>]*>/.exec(html)?.[0]).toContain('style="--ar-star:#F59E0B;"');
    expect(parseWidgetTheme("dark")).toBeNull();
    expect(parseWidgetTheme(null)).toBeNull();
  });
});

const block = (name: string) =>
  readFileSync(
    join(import.meta.dirname, "..", "..", "extensions", "theme-app-extension", "blocks", name),
    "utf8",
  );

const respond = (body: Record<string, unknown>) => ({
  apiOrigin: "https://reviews.example.com",
  publicKey: "pk_public",
  productId: "prod-1",
  fetchImpl: async () =>
    Response.json({
      reviews: [review()],
      summary,
      nextCursor: null,
      config: { showVerifiedBadge: true, showPhotos: true, ...body },
    }),
});

describe("Shopify theme app extension theme", () => {
  const reviews = withRenderedSnippets(block("reviews.liquid"));
  const core = block("reviews-core.liquid");

  it("anchors the section for QR links and carries the theme attributes and escaped vars", () => {
    const root =
      /<section\s+class="archway-reviews-section"[\s\S]*?\n {2}>/.exec(reviews)?.[0] ?? "";
    expect(root).not.toContain('id="archway-reviews"');
    // The id sits on the custom element host, so `#archway-reviews` links land on the upgraded widget.
    expect(/<archway-reviews\s[^>]*id="archway-reviews"/.test(reviews)).toBe(true);
    expect(root).toContain('data-layout="{{ layout | escape }}"');
    expect(root).toContain('data-star-style="{{ star_style | escape }}"');
    expect(root).toContain('data-color-scheme="{{ color_scheme | escape }}"');
    expect(root).toContain('style="{{ theme_style | strip }}');
    expect(reviews).toContain("{%- for pair in theme.cssVars -%}");
    expect(reviews).toContain("{{- pair[0] | escape }}: {{ var_value | escape }};");
    // The server-rendered floating tab link is gone; the app embed adds <archway-floating-tab>.
    expect(reviews).not.toContain('href="#archway-reviews">Reviews</a>');
    for (const flag of ["showHistogram", "showAiSummary", "showAttributes", "showQa"]) {
      expect(reviews).toContain(`theme.${flag} != false`);
    }
    expect(reviews).toContain("{% if show_photos and theme.showMediaStrip %}");
    expect(reviews).not.toContain("theme.floatingTabEnabled");
    expect(reviews).toContain("histogram[hist_key]");
  });

  it("styles only through --ar-* vars and scopes the auto dark set", () => {
    // A custom property definition (`--ar-star-color: ...`) is where a value enters; every other
    // color or background declaration must read a --ar-* var.
    const colors = core.match(/(?<![\w-])(?:background-color|color|background):\s*[^;]+;/g) ?? [];
    expect(colors.length).toBeGreaterThan(0);
    for (const declaration of colors) {
      if (declaration.includes("rgba(")) continue;
      expect(declaration, declaration).toMatch(/var\(--ar-/);
    }
    expect(core).toContain("@media (prefers-color-scheme: dark)");
    expect(core).toContain('.archway-reviews-section[data-color-scheme="auto"]');
    expect(core).toContain("{{ pair[0] | escape }}: {{ var_value | escape }} !important;");
    for (const selector of [
      '[data-layout="grid"]',
      '[data-layout="cards"]',
      '[data-layout="list"]',
    ]) {
      expect(core).toContain(selector);
    }
    for (const style of ["rounded", "trustpilot"]) {
      expect(core).toContain(`[data-star-style="${style}"]`);
    }
    expect(core).not.toContain(".archway-reviews-tab");
  });
});

describe("fetchProductReviews theme", () => {
  it("returns a validated theme and leaves it out when the API sends none or garbage", async () => {
    const page = await fetchProductReviews(respond({ theme: serverTheme({ layout: "grid" }) }));
    expect(page.config?.theme).toMatchObject({
      layout: "grid",
      cssVars: { "--ar-accent": "#111827" },
    });
    for (const body of [{}, { theme: "dark" }, { theme: null }]) {
      expect((await fetchProductReviews(respond(body))).config).not.toHaveProperty("theme");
    }
    const hostile = await fetchProductReviews(
      respond({ theme: { cssVars: { "--ar-accent": "url(x)" }, layout: "masonry" } }),
    );
    expect(hostile.config?.theme).toMatchObject({ layout: "list", cssVars: {} });
  });
});

describe("hydration with a theme", () => {
  it("applies the attributes and vars to the host and renders the themed body", async () => {
    const attributes = new Map<string, string>();
    const properties = new Map<string, string>();
    const host: HydratableWidgetElement = {
      innerHTML: "",
      getAttribute: (name) =>
        name === "data-archway-reviews-config"
          ? JSON.stringify({ publicKey: "pk_public", productId: "prod-1" })
          : (attributes.get(name) ?? null),
      setAttribute: (name, value) => attributes.set(name, value),
      style: { setProperty: (name, value) => properties.set(name, value) },
    };
    const theme = {
      ...serverTheme({ starStyle: "rounded", layout: "grid", colorScheme: "dark" }),
      cssVars: { ...serverTheme().cssVars, "--ar-accent": "expression(alert(1))" },
    };
    const count = await hydrateReviewsWidgets({
      root: { querySelectorAll: () => [host] },
      apiOrigin: "https://reviews.example.com",
      fetchImpl: (async () =>
        Response.json({
          reviews: [review()],
          summary,
          nextCursor: null,
          config: { showVerifiedBadge: true, showPhotos: true, theme },
        })) as never,
    });
    expect(count).toBe(1);
    expect(Object.fromEntries(attributes)).toEqual({
      "data-layout": "grid",
      "data-star-style": "rounded",
      "data-color-scheme": "dark",
    });
    expect(properties.get("--ar-bg")).toBe("#FFFFFF");
    expect(properties.has("--ar-accent")).toBe(false);
    expect(host.innerHTML).toContain("archway-histogram");
    expect(starsOf(host.innerHTML)).toEqual(["+★", "+★", "+★", "+★", "-★"]);
  });
});
