import type { ProfileChange } from "../../../../../src/domain/reviews-profile.ts";
import {
  resolveWidgetTheme,
  WIDGET_THEME_KEYS,
  type WidgetThemeConfig,
} from "../../../../../src/domain/widget-theme.ts";

type ChoiceKey = "starStyle" | "layout" | "colorScheme" | "fontFamily" | "floatingTabPosition";

/** Merchant words for each theme choice. The Studio controls and the plan list both read these. */
export const WIDGET_THEME_CHOICE_LABELS: {
  readonly [K in ChoiceKey]: Readonly<Record<WidgetThemeConfig[K], string>>;
} = {
  starStyle: { stars: "Filled", rounded: "Rounded", trustpilot: "Trustpilot" },
  layout: { list: "List", grid: "Grid", cards: "Cards" },
  colorScheme: { light: "Light", dark: "Dark", auto: "Follow the store" },
  fontFamily: { inherit: "Same as your store", system: "System", serif: "Serif" },
  floatingTabPosition: { left: "Left", right: "Right" },
};

function themeValueLabel(key: keyof WidgetThemeConfig, value: unknown): unknown {
  if (key === "borderRadiusPx") return `${String(value)}px`;
  const labels = (WIDGET_THEME_CHOICE_LABELS as Record<string, Record<string, string>>)[key];
  return labels && typeof value === "string" ? (labels[value] ?? value) : value;
}

/**
 * Plan rows for one profile change, with theme values in merchant words. A whole-theme change
 * becomes one row per setting. An absent theme renders as the defaults, so adding the theme lists
 * only the settings that differ from them. Any other change passes through.
 */
export function widgetThemePlanChanges(change: ProfileChange): readonly ProfileChange[] {
  if (change.path !== "widgets.theme") return [labelThemeSetting(change)];
  const before = resolveWidgetTheme(change.before);
  const after = resolveWidgetTheme(change.after);
  const changed = WIDGET_THEME_KEYS.filter((key) => before[key] !== after[key]);
  if (changed.length === 0) {
    return [
      {
        ...change,
        before: change.before === undefined ? undefined : "Defaults",
        after: change.after === undefined ? undefined : "Defaults",
      },
    ];
  }
  return changed.map((key) => ({
    path: `widgets.theme.${key}`,
    op: "change",
    before: themeValueLabel(key, before[key]),
    after: themeValueLabel(key, after[key]),
  }));
}

/** Theme values for the `widgets.theme.*` changes the server lists one by one. */
function labelThemeSetting(change: ProfileChange): ProfileChange {
  const key = change.path.startsWith("widgets.theme.")
    ? (change.path.slice("widgets.theme.".length) as keyof WidgetThemeConfig)
    : null;
  if (key === null || !WIDGET_THEME_KEYS.includes(key)) return change;
  return {
    ...change,
    before: change.before === undefined ? undefined : themeValueLabel(key, change.before),
    after: change.after === undefined ? undefined : themeValueLabel(key, change.after),
  };
}
