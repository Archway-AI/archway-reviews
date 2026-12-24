import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  canonicalizeReviewsConfigV1,
  createDefaultReviewsConfigV1,
  fromReviewsProfileV1,
  toReviewsProfileV1,
  validateReviewsConfigV1,
} from "../../src/domain/config-v1.ts";
import {
  DEFAULT_REVIEWS_PROFILE,
  parseProfile,
  profileSha256,
} from "../../src/domain/reviews-profile.ts";
import {
  DEFAULT_WIDGET_THEME,
  WIDGET_DARK_PALETTE,
  WIDGET_THEME_KEYS,
  parseWidgetTheme,
  publicWidgetTheme,
  resolveWidgetTheme,
  widgetThemeCssVars,
  type WidgetThemeConfig,
} from "../../src/domain/widget-theme.ts";

function readSchema(name: string) {
  return JSON.parse(readFileSync(join(import.meta.dirname, "..", "..", "schemas", name), "utf8"));
}

function parse(raw: unknown, base?: WidgetThemeConfig) {
  const issues: string[] = [];
  const theme = parseWidgetTheme(raw, base, "widgets.theme", issues);
  return { theme, issues };
}

describe("parseWidgetTheme", () => {
  it("keeps the base on undefined and clears on null", () => {
    expect(parse(undefined, DEFAULT_WIDGET_THEME).theme).toBe(DEFAULT_WIDGET_THEME);
    expect(parse(undefined).theme).toBeUndefined();
    expect(parse(null, DEFAULT_WIDGET_THEME)).toEqual({ theme: undefined, issues: [] });
  });

  it("merges a partial object onto the defaults and uppercases hex colors", () => {
    const { theme, issues } = parse({ accentColor: "#0f766e", borderRadiusPx: 12, showQa: false });
    expect(issues).toEqual([]);
    expect(theme).toEqual({
      ...DEFAULT_WIDGET_THEME,
      accentColor: "#0F766E",
      borderRadiusPx: 12,
      showQa: false,
    });
  });

  it("merges onto a given base instead of the defaults", () => {
    const base = { ...DEFAULT_WIDGET_THEME, layout: "grid" as const };
    expect(parse({ starStyle: "rounded" }, base).theme).toEqual({
      ...base,
      starStyle: "rounded",
    });
  });

  it.each([
    [{ accentColor: "red" }, /accentColor must be a #RRGGBB/],
    [{ starColor: "#12345" }, /starColor must be a #RRGGBB/],
    [{ borderRadiusPx: 25 }, /borderRadiusPx must be an integer from 0 to 24/],
    [{ borderRadiusPx: 1.5 }, /borderRadiusPx/],
    [{ borderRadiusPx: -1 }, /borderRadiusPx/],
    [{ layout: "masonry" }, /layout must be one of: list, grid, cards/],
    [{ colorScheme: "blue" }, /colorScheme must be one of/],
    [{ fontFamily: "Comic Sans" }, /fontFamily must be one of/],
    [{ floatingTabPosition: "top" }, /floatingTabPosition must be one of/],
    [{ showQa: "yes" }, /showQa must be boolean/],
    [{ customCss: "body{}" }, /unknown key: customCss/],
  ])("refuses %j", (raw, message) => {
    const { issues } = parse(raw);
    expect(issues).toEqual(expect.arrayContaining([expect.stringMatching(message)]));
  });

  it("refuses a non-object", () => {
    expect(parse("dark", undefined).issues).toEqual(["widgets.theme must be an object or null"]);
    expect(parse([], undefined).issues).toEqual(["widgets.theme must be an object or null"]);
  });
});

describe("resolveWidgetTheme", () => {
  it("falls back to defaults for missing or invalid input", () => {
    expect(resolveWidgetTheme(undefined)).toEqual(DEFAULT_WIDGET_THEME);
    expect(resolveWidgetTheme("nope")).toEqual(DEFAULT_WIDGET_THEME);
    expect(
      resolveWidgetTheme({
        accentColor: "javascript:1",
        starColor: "#abcdef",
        layout: "cards",
        colorScheme: "neon",
        borderRadiusPx: 99,
        showHistogram: "no",
        showMediaStrip: true,
        extra: 1,
      }),
    ).toEqual({
      ...DEFAULT_WIDGET_THEME,
      starColor: "#ABCDEF",
      layout: "cards",
      showMediaStrip: true,
    });
  });

  it("returns keys in the documented order", () => {
    expect(Object.keys(resolveWidgetTheme({ layout: "grid" }))).toEqual([...WIDGET_THEME_KEYS]);
  });
});

describe("widgetThemeCssVars", () => {
  it("returns light values for light and auto", () => {
    const light = widgetThemeCssVars(DEFAULT_WIDGET_THEME);
    expect(light).toEqual({
      "--ar-accent": "#111827",
      "--ar-star": "#F59E0B",
      "--ar-radius": "8px",
      "--ar-font": "inherit",
      "--ar-bg": "#FFFFFF",
      "--ar-fg": "#111827",
      "--ar-muted": "#6B7280",
      "--ar-border": "#E5E7EB",
    });
    expect(widgetThemeCssVars({ ...DEFAULT_WIDGET_THEME, colorScheme: "auto" })).toEqual(light);
  });

  it("returns dark values for dark and maps font and radius", () => {
    const dark = widgetThemeCssVars({
      ...DEFAULT_WIDGET_THEME,
      colorScheme: "dark",
      fontFamily: "serif",
      borderRadiusPx: 24,
    });
    expect(dark["--ar-bg"]).toBe(WIDGET_DARK_PALETTE.bg);
    expect(dark["--ar-fg"]).toBe(WIDGET_DARK_PALETTE.fg);
    expect(dark["--ar-muted"]).toBe(WIDGET_DARK_PALETTE.muted);
    expect(dark["--ar-border"]).toBe(WIDGET_DARK_PALETTE.border);
    expect(dark["--ar-radius"]).toBe("24px");
    expect(dark["--ar-font"]).toMatch(/serif$/);
    expect(
      widgetThemeCssVars({ ...DEFAULT_WIDGET_THEME, fontFamily: "system" })["--ar-font"],
    ).toMatch(/^system-ui/);
  });

  it("only emits characters that cannot break out of a declaration", () => {
    for (const fontFamily of ["inherit", "system", "serif"] as const) {
      for (const value of Object.values(
        widgetThemeCssVars({ ...DEFAULT_WIDGET_THEME, fontFamily }),
      )) {
        expect(value).not.toMatch(/[;{}<>\\]/);
      }
    }
  });
});

describe("publicWidgetTheme", () => {
  it("carries the settings, the inline vars and no dark set outside auto", () => {
    const theme = {
      ...DEFAULT_WIDGET_THEME,
      colorScheme: "dark" as const,
      layout: "grid" as const,
    };
    expect(publicWidgetTheme(theme)).toEqual({
      ...theme,
      cssVars: widgetThemeCssVars(theme),
      autoDarkCssVars: null,
    });
    expect(publicWidgetTheme(DEFAULT_WIDGET_THEME).autoDarkCssVars).toBeNull();
  });

  it("adds the dark palette vars for auto", () => {
    const auto = publicWidgetTheme({ ...DEFAULT_WIDGET_THEME, colorScheme: "auto" });
    expect(auto.cssVars["--ar-bg"]).toBe("#FFFFFF");
    expect(auto.autoDarkCssVars).toEqual({
      "--ar-bg": WIDGET_DARK_PALETTE.bg,
      "--ar-fg": WIDGET_DARK_PALETTE.fg,
      "--ar-muted": WIDGET_DARK_PALETTE.muted,
      "--ar-border": WIDGET_DARK_PALETTE.border,
    });
  });
});

describe("widgets.theme in the profile and config v1", () => {
  const theme: WidgetThemeConfig = {
    ...DEFAULT_WIDGET_THEME,
    accentColor: "#0F766E",
    layout: "cards",
    colorScheme: "auto",
    floatingTabEnabled: true,
    floatingTabPosition: "left",
  };

  it("keeps profiles without a theme byte-identical", () => {
    const parsed = parseProfile(DEFAULT_REVIEWS_PROFILE);
    expect("theme" in parsed.widgets).toBe(false);
    expect(profileSha256(parsed)).toBe(profileSha256(DEFAULT_REVIEWS_PROFILE));
    expect(createDefaultReviewsConfigV1().resources.widgets).not.toHaveProperty("theme");
  });

  it("round-trips profile -> config v1 -> profile", () => {
    const profile = parseProfile({
      ...DEFAULT_REVIEWS_PROFILE,
      widgets: { ...DEFAULT_REVIEWS_PROFILE.widgets, theme },
    });
    expect(profile.widgets.theme).toEqual(theme);
    const doc = fromReviewsProfileV1(profile);
    expect(doc.resources.widgets.theme).toMatchObject({
      accent_color: "#0F766E",
      color_scheme: "auto",
      floating_tab_position: "left",
      border_radius_px: 8,
    });
    const validated = validateReviewsConfigV1(JSON.parse(JSON.stringify(doc)));
    expect(validated.valid).toBe(true);
    expect(toReviewsProfileV1(validated.canonical!)).toEqual(profile);
    expect(toReviewsProfileV1(doc)).toEqual(profile);
    const again = canonicalizeReviewsConfigV1(JSON.parse(JSON.stringify(doc)));
    expect(again.content_sha256).toBe(doc.content_sha256);
  });

  it("clears the theme with null", () => {
    const withTheme = parseProfile({
      ...DEFAULT_REVIEWS_PROFILE,
      widgets: { ...DEFAULT_REVIEWS_PROFILE.widgets, theme },
    });
    const cleared = parseProfile(
      { schemaVersion: withTheme.schemaVersion, widgets: { theme: null } },
      withTheme,
    );
    expect(cleared.widgets).not.toHaveProperty("theme");
  });

  it("refuses a bad theme in the profile with the field path", () => {
    expect(() =>
      parseProfile({ ...DEFAULT_REVIEWS_PROFILE, widgets: { theme: { borderRadiusPx: 25 } } }),
    ).toThrow(
      expect.objectContaining({
        code: "profile_invalid",
        detail: {
          issues: expect.arrayContaining([expect.stringMatching(/widgets\.theme\.borderRadiusPx/)]),
        },
      }),
    );
  });

  it("validates snake_case theme in config v1, unknown keys included", () => {
    const base = createDefaultReviewsConfigV1();
    const withTheme = (value: unknown) => ({
      ...base,
      resources: { ...base.resources, widgets: { ...base.resources.widgets, theme: value } },
    });
    const ok = validateReviewsConfigV1(withTheme({ accent_color: "#0f766e", show_qa: false }));
    expect(ok.valid).toBe(true);
    expect(ok.canonical?.resources.widgets.theme).toEqual({
      accent_color: "#0F766E",
      star_color: "#F59E0B",
      star_style: "stars",
      layout: "list",
      color_scheme: "light",
      font_family: "inherit",
      border_radius_px: 8,
      show_histogram: true,
      show_ai_summary: true,
      show_attributes: true,
      show_qa: false,
      show_media_strip: false,
      floating_tab_enabled: false,
      floating_tab_position: "right",
    });
    for (const bad of [{ border_radius_px: 25 }, { accent_color: "red" }, { nope: 1 }]) {
      expect(validateReviewsConfigV1(withTheme(bad)).valid).toBe(false);
    }
  });

  it("publishes matching JSON schemas for both documents", () => {
    const profileSchema = readSchema("reviews-profile.v1.schema.json");
    const configSchema = readSchema("reviews-config.v1.schema.json");
    const camel = Object.keys(profileSchema.properties.widgets.properties.theme.properties);
    const snake = Object.keys(
      configSchema.properties.resources.properties.widgets.properties.theme.properties,
    );
    expect(camel.toSorted()).toEqual(Object.keys(DEFAULT_WIDGET_THEME).toSorted());
    expect(snake).toEqual(camel.map((key) => key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)));
  });
});
