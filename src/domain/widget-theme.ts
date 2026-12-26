/**
 * Storefront widget theme. Pure and browser-safe, so Studio previews and the widget bundle read the
 * same validated shape. Every CSS value is built from enums, hex colors and integers, never from
 * free text.
 */

export const WIDGET_STAR_STYLES = ["stars", "rounded", "trustpilot"] as const;
export const WIDGET_LAYOUTS = ["list", "grid", "cards"] as const;
export const WIDGET_COLOR_SCHEMES = ["light", "dark", "auto"] as const;
export const WIDGET_FONT_FAMILIES = ["inherit", "system", "serif"] as const;
export const FLOATING_TAB_POSITIONS = ["left", "right"] as const;

export interface WidgetThemeConfig {
  /** #RRGGBB, stored uppercase. */
  readonly accentColor: `#${string}`;
  readonly starColor: `#${string}`;
  readonly starStyle: (typeof WIDGET_STAR_STYLES)[number];
  readonly layout: (typeof WIDGET_LAYOUTS)[number];
  readonly colorScheme: (typeof WIDGET_COLOR_SCHEMES)[number];
  readonly fontFamily: (typeof WIDGET_FONT_FAMILIES)[number];
  /** Integer 0..24. */
  readonly borderRadiusPx: number;
  readonly showHistogram: boolean;
  readonly showAiSummary: boolean;
  readonly showAttributes: boolean;
  readonly showQa: boolean;
  readonly showMediaStrip: boolean;
  readonly floatingTabEnabled: boolean;
  readonly floatingTabPosition: (typeof FLOATING_TAB_POSITIONS)[number];
}

export const DEFAULT_WIDGET_THEME: WidgetThemeConfig = {
  accentColor: "#111827",
  starColor: "#F59E0B",
  starStyle: "stars",
  layout: "list",
  colorScheme: "light",
  fontFamily: "inherit",
  borderRadiusPx: 8,
  showHistogram: true,
  showAiSummary: true,
  showAttributes: true,
  showQa: true,
  showMediaStrip: false,
  floatingTabEnabled: false,
  floatingTabPosition: "right",
};

export const WIDGET_THEME_KEYS: readonly (keyof WidgetThemeConfig)[] = [
  "accentColor",
  "starColor",
  "starStyle",
  "layout",
  "colorScheme",
  "fontFamily",
  "borderRadiusPx",
  "showHistogram",
  "showAiSummary",
  "showAttributes",
  "showQa",
  "showMediaStrip",
  "floatingTabEnabled",
  "floatingTabPosition",
];

export const WIDGET_MAX_RADIUS_PX = 24;

type BooleanKey =
  | "showHistogram"
  | "showAiSummary"
  | "showAttributes"
  | "showQa"
  | "showMediaStrip"
  | "floatingTabEnabled";
const BOOLEAN_KEYS: readonly BooleanKey[] = [
  "showHistogram",
  "showAiSummary",
  "showAttributes",
  "showQa",
  "showMediaStrip",
  "floatingTabEnabled",
];

type EnumKey = "starStyle" | "layout" | "colorScheme" | "fontFamily" | "floatingTabPosition";
const ENUM_VALUES: { readonly [K in EnumKey]: readonly WidgetThemeConfig[K][] } = {
  starStyle: WIDGET_STAR_STYLES,
  layout: WIDGET_LAYOUTS,
  colorScheme: WIDGET_COLOR_SCHEMES,
  fontFamily: WIDGET_FONT_FAMILIES,
  floatingTabPosition: FLOATING_TAB_POSITIONS,
};
const ENUM_KEYS = Object.keys(ENUM_VALUES) as EnumKey[];

const HEX_COLOR = /^#[0-9A-Fa-f]{6}$/;

function isHexColor(value: unknown): value is `#${string}` {
  return typeof value === "string" && HEX_COLOR.test(value);
}

function isRadius(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= WIDGET_MAX_RADIUS_PX
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Strict parse for the profile and config boundaries. `undefined` keeps `base`, `null` clears the
 * theme (widgets then use the defaults), and a partial object merges onto `base`.
 */
export function parseWidgetTheme(
  raw: unknown,
  base: WidgetThemeConfig | undefined,
  label: string,
  issues: string[],
): WidgetThemeConfig | undefined {
  if (raw === undefined) return base;
  if (raw === null) return undefined;
  if (!isRecord(raw)) {
    issues.push(`${label} must be an object or null`);
    return base;
  }
  for (const key of Object.keys(raw)) {
    if (!(WIDGET_THEME_KEYS as readonly string[]).includes(key)) {
      issues.push(`${label}.unknown key: ${key}`);
    }
  }
  const from = base ?? DEFAULT_WIDGET_THEME;
  const pick = (key: keyof WidgetThemeConfig): unknown =>
    raw[key] === undefined ? from[key] : raw[key];

  const color = (key: "accentColor" | "starColor"): `#${string}` => {
    const value = pick(key);
    if (isHexColor(value)) return value.toUpperCase() as `#${string}`;
    issues.push(`${label}.${key} must be a #RRGGBB hex color`);
    return from[key];
  };
  const flag = (key: BooleanKey): boolean => {
    const value = pick(key);
    if (typeof value === "boolean") return value;
    issues.push(`${label}.${key} must be boolean`);
    return from[key];
  };
  const choice = <K extends EnumKey>(key: K): WidgetThemeConfig[K] => {
    const value = pick(key);
    const allowed = ENUM_VALUES[key];
    if ((allowed as readonly unknown[]).includes(value)) return value as WidgetThemeConfig[K];
    issues.push(`${label}.${key} must be one of: ${allowed.join(", ")}`);
    return from[key];
  };
  const radius = pick("borderRadiusPx");
  let borderRadiusPx = from.borderRadiusPx;
  if (isRadius(radius)) borderRadiusPx = radius;
  else issues.push(`${label}.borderRadiusPx must be an integer from 0 to ${WIDGET_MAX_RADIUS_PX}`);

  return {
    accentColor: color("accentColor"),
    starColor: color("starColor"),
    starStyle: choice("starStyle"),
    layout: choice("layout"),
    colorScheme: choice("colorScheme"),
    fontFamily: choice("fontFamily"),
    borderRadiusPx,
    showHistogram: flag("showHistogram"),
    showAiSummary: flag("showAiSummary"),
    showAttributes: flag("showAttributes"),
    showQa: flag("showQa"),
    showMediaStrip: flag("showMediaStrip"),
    floatingTabEnabled: flag("floatingTabEnabled"),
    floatingTabPosition: choice("floatingTabPosition"),
  };
}

/**
 * Lenient read for stored JSON that skipped the strict parse: each invalid or missing field falls
 * back to its default, so rendering never fails and never trusts an unchecked value.
 */
export function resolveWidgetTheme(raw: unknown): WidgetThemeConfig {
  if (!isRecord(raw)) return DEFAULT_WIDGET_THEME;
  const d = DEFAULT_WIDGET_THEME;
  const out: Record<string, unknown> = {
    accentColor: isHexColor(raw.accentColor) ? raw.accentColor.toUpperCase() : d.accentColor,
    starColor: isHexColor(raw.starColor) ? raw.starColor.toUpperCase() : d.starColor,
    borderRadiusPx: isRadius(raw.borderRadiusPx) ? raw.borderRadiusPx : d.borderRadiusPx,
  };
  for (const key of ENUM_KEYS) {
    out[key] = (ENUM_VALUES[key] as readonly unknown[]).includes(raw[key]) ? raw[key] : d[key];
  }
  for (const key of BOOLEAN_KEYS) {
    out[key] = typeof raw[key] === "boolean" ? raw[key] : d[key];
  }
  return Object.fromEntries(
    WIDGET_THEME_KEYS.map((key) => [key, out[key]]),
  ) as unknown as WidgetThemeConfig;
}

/** Whether two stored themes render the same. An absent theme renders as the defaults. */
export function sameWidgetTheme(a: unknown, b: unknown): boolean {
  return JSON.stringify(resolveWidgetTheme(a)) === JSON.stringify(resolveWidgetTheme(b));
}

export interface WidgetPalette {
  readonly bg: string;
  readonly fg: string;
  readonly muted: string;
  readonly border: string;
}

export const WIDGET_LIGHT_PALETTE: WidgetPalette = {
  bg: "#FFFFFF",
  fg: "#111827",
  muted: "#6B7280",
  border: "#E5E7EB",
};

/** Dark values. Consumers use them in a `prefers-color-scheme: dark` query for the auto scheme. */
export const WIDGET_DARK_PALETTE: WidgetPalette = {
  bg: "#0F172A",
  fg: "#F9FAFB",
  muted: "#9CA3AF",
  border: "#334155",
};

const FONT_STACKS: Readonly<Record<WidgetThemeConfig["fontFamily"], string>> = {
  inherit: "inherit",
  system: "system-ui, -apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif",
  serif: "Georgia, 'Times New Roman', Times, serif",
};

/** CSS custom properties for a theme. Light values for `auto`; consumers add the dark query. */
export function widgetThemeCssVars(
  theme: WidgetThemeConfig,
): Readonly<Record<`--ar-${string}`, string>> {
  const palette = theme.colorScheme === "dark" ? WIDGET_DARK_PALETTE : WIDGET_LIGHT_PALETTE;
  return {
    "--ar-accent": theme.accentColor,
    "--ar-star": theme.starColor,
    "--ar-radius": `${theme.borderRadiusPx}px`,
    "--ar-font": FONT_STACKS[theme.fontFamily],
    "--ar-bg": palette.bg,
    "--ar-fg": palette.fg,
    "--ar-muted": palette.muted,
    "--ar-border": palette.border,
  };
}

export type WidgetCssVars = ReturnType<typeof widgetThemeCssVars>;

/**
 * The theme as storefronts receive it: the resolved settings, the `--ar-*` vars to set inline, and
 * for the `auto` scheme the dark palette vars to set under `prefers-color-scheme: dark`.
 */
export interface PublicWidgetTheme extends WidgetThemeConfig {
  readonly cssVars: WidgetCssVars;
  /** Only the palette vars, all `#RRGGBB`. Null unless `colorScheme` is `auto`. */
  readonly autoDarkCssVars: WidgetCssVars | null;
}

export function publicWidgetTheme(theme: WidgetThemeConfig): PublicWidgetTheme {
  return {
    ...theme,
    cssVars: widgetThemeCssVars(theme),
    autoDarkCssVars:
      theme.colorScheme === "auto"
        ? {
            "--ar-bg": WIDGET_DARK_PALETTE.bg,
            "--ar-fg": WIDGET_DARK_PALETTE.fg,
            "--ar-muted": WIDGET_DARK_PALETTE.muted,
            "--ar-border": WIDGET_DARK_PALETTE.border,
          }
        : null,
  };
}
