import { Disclosure } from "@archwayai/ui";
import { formatDay, Segmented, TechnicalDetails } from "../ui.tsx";
import { Badge, Button, FilterChips, Switch, SelectField } from "@archwayai/ui";
import {
  X,
  TriangleAlert,
  Camera,
  Lock,
  Maximize2,
  Monitor,
  Smartphone,
  Columns2,
} from "lucide-react";
import { type CSSProperties, type ReactNode, useId, useState, useSyncExternalStore } from "react";
import type { ProfileExport, WidgetsConfig } from "../../../../../src/domain/reviews-profile.ts";
import {
  DEFAULT_WIDGET_THEME,
  publicWidgetTheme,
  resolveWidgetTheme,
  WIDGET_MAX_RADIUS_PX,
  type WidgetThemeConfig,
} from "../../../../../src/domain/widget-theme.ts";
import { DEFAULT_LOCALE, type Locale } from "../../../../../src/domain/locales.ts";
import { LOCALE_OPTIONS } from "../locale-options.ts";
import { validateExtensionBaseUrl } from "../../../../../extensions/shared/api-base-url.ts";
import { CHECKOUT_CANONICAL_API_ORIGIN, extensionApiBase } from "../session.ts";
import type { AdminSetupStatus } from "../../client.ts";
import { activeTab } from "../routes.ts";
import { type Resource, useStudio } from "../runtime.tsx";
import { themeEditorLinks } from "../setup.ts";
import {
  ToolbarSelect,
  CopyableCodeBlock,
  CopyField,
  Field,
  inputClass,
  Page,
  PageHeader,
  ResourceView,
  RouteTabs,
  SectionCard,
} from "../ui.tsx";
import {
  type FieldErrors,
  hasErrors,
  ProfileApplyFlow,
  useProfileExport,
  validateWidgets,
} from "./profile-edit.tsx";
import { WIDGET_THEME_CHOICE_LABELS } from "./widget-theme-labels.ts";

export const CUSTOMER_ACCOUNT_EXTENSION = "archway-order-reviews";

export type PreviewDevice = "desktop" | "mobile" | "side_by_side";
export type PreviewSurface = "star_badge" | "reviews" | "order_status";

export const PREVIEW_DEVICES = [
  { id: "desktop", label: "Desktop", icon: Monitor },
  { id: "mobile", label: "Phone", icon: Smartphone },
  { id: "side_by_side", label: "Side by side", icon: Columns2 },
] as const;

export const PREVIEW_SURFACES: readonly { readonly id: PreviewSurface; readonly label: string }[] =
  [
    { id: "star_badge", label: "Star rating" },
    { id: "reviews", label: "Product reviews" },
    { id: "order_status", label: "Order status" },
  ];

export interface PreviewReview {
  readonly id: string;
  readonly author: string;
  readonly rating: number;
  readonly title: string;
  readonly body: string;
  readonly date: string;
  readonly verified: boolean;
  readonly photo: boolean;
}

/** Clean-room decided, published reviews, newest first. Stars are allowed because they are decided. */
export const PREVIEW_REVIEWS: readonly PreviewReview[] = [
  {
    id: "pv-1",
    author: "Maren T.",
    rating: 5,
    title: "Pours exactly where I aim",
    body: "The gooseneck spout makes a slow, steady pour. Heats quickly and looks great on the counter.",
    date: formatDay("2026-12-12"),
    verified: true,
    photo: true,
  },
  {
    id: "pv-2",
    author: "Devon R.",
    rating: 4,
    title: "Solid kettle, handle runs warm",
    body: "Boils fast and feels well made. The handle gets warm after a long boil, so use the grip.",
    date: formatDay("2026-12-09"),
    verified: true,
    photo: false,
  },
  {
    id: "pv-3",
    author: "Priya S.",
    rating: 2,
    title: "Lid does not sit tight",
    body: "Brews fine, but the lid rattles and lets steam out. Support replaced it, which helped.",
    date: formatDay("2026-12-04"),
    verified: true,
    photo: false,
  },
  {
    id: "pv-4",
    author: "Cole W.",
    rating: 5,
    title: "Daily driver",
    body: "Three months in and it looks new. The temperature display is easy to read.",
    date: formatDay("2026-11-28"),
    verified: false,
    photo: true,
  },
  {
    id: "pv-5",
    author: "Ines B.",
    rating: 4,
    title: "Great for pour-over",
    body: "Good balance when full. A little heavy, but the pour control makes up for it.",
    date: formatDay("2026-11-21"),
    verified: true,
    photo: false,
  },
  {
    id: "pv-6",
    author: "Theo K.",
    rating: 5,
    title: "Gift that landed",
    body: "Bought it for my sister and she loves it. Packaging was careful and arrived on time.",
    date: formatDay("2026-11-15"),
    verified: true,
    photo: false,
  },
];

const PREVIEW_AI_SUMMARY = {
  positive: ["Steady, controlled pour", "Boils quickly", "Sturdy build"],
  critical: ["Handle gets warm", "Lid can fit loosely"],
};

const PREVIEW_ATTRIBUTES: readonly { readonly label: string; readonly value: string }[] = [
  { label: "Fit", value: "True to size" },
  { label: "Capacity", value: "As described" },
  { label: "Value", value: "Worth the price" },
];

const PREVIEW_QA = {
  question: "Does the lid lock when you pour?",
  answer: "It sits snugly but does not lock. Hold the knob for a full kettle.",
};

const PREVIEW_PRODUCT = "Pour-over kettle";

/** Preview styling read from the `--ar-*` vars, the same vars the storefront stylesheet reads. */
const THEMED = {
  surface: {
    background: "var(--ar-bg)",
    color: "var(--ar-fg)",
    fontFamily: "var(--ar-font)",
  },
  muted: { color: "var(--ar-muted)" },
  line: { borderColor: "var(--ar-border)" },
  pill: {
    border: "1px solid var(--ar-border)",
    borderRadius: "var(--ar-radius)",
    color: "var(--ar-muted)",
  },
  tile: { border: "1px solid var(--ar-border)", borderRadius: "var(--ar-radius)" },
} as const satisfies Record<string, CSSProperties>;

function darkQuery(): MediaQueryList | null {
  return typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia("(prefers-color-scheme: dark)")
    : null;
}

function subscribeDark(onChange: () => void): () => void {
  const query = darkQuery();
  query?.addEventListener("change", onChange);
  return () => query?.removeEventListener("change", onChange);
}

/** Whether the Studio itself is drawn dark. An `auto` theme previews the way it would look here. */
function usePrefersDark(): boolean {
  return useSyncExternalStore(
    subscribeDark,
    () => darkQuery()?.matches ?? false,
    () => false,
  );
}

/**
 * The inline vars for the preview: exactly `widgetThemeCssVars`, plus the auto dark palette when
 * the scheme is auto and the Studio is dark, as the storefront media query would apply it.
 */
export function previewCssVars(
  theme: WidgetThemeConfig,
  prefersDark: boolean,
): Readonly<Record<string, string>> {
  const { cssVars, autoDarkCssVars } = publicWidgetTheme(theme);
  return prefersDark && autoDarkCssVars ? { ...cssVars, ...autoDarkCssVars } : cssVars;
}

function clampPageSize(value: number): number {
  if (!Number.isFinite(value)) return 10;
  return Math.min(50, Math.max(1, Math.trunc(value)));
}

export function previewSummary(): { readonly average: number; readonly count: number } {
  const total = PREVIEW_REVIEWS.reduce((sum, review) => sum + review.rating, 0);
  return { average: total / PREVIEW_REVIEWS.length, count: PREVIEW_REVIEWS.length };
}

/** Five stars in the theme's star style. Classic draws empty stars as ☆; tiles draw every star. */
export function PreviewStars(props: {
  readonly rating: number;
  readonly starStyle: WidgetThemeConfig["starStyle"];
}) {
  const rating = Math.max(0, Math.min(5, Math.round(props.rating)));
  const tile = props.starStyle !== "stars";
  return (
    <span
      role="img"
      aria-label={`${rating} out of 5 stars`}
      data-rating={rating}
      data-preview-stars={props.starStyle}
      className="inline-flex items-center gap-0.5"
    >
      {[1, 2, 3, 4, 5].map((n) => {
        const filled = n <= rating;
        return (
          <span
            key={n}
            aria-hidden="true"
            data-filled={filled ? "true" : "false"}
            className={
              tile
                ? "inline-flex size-4 items-center justify-center text-[0.625rem] leading-none"
                : "text-sm leading-none"
            }
            style={
              tile
                ? {
                    background: filled ? "var(--ar-star)" : "var(--ar-border)",
                    color: "var(--ar-bg)",
                    borderRadius: props.starStyle === "rounded" ? "999px" : "2px",
                  }
                : { color: filled ? "var(--ar-star)" : "var(--ar-border)" }
            }
          >
            {filled || tile ? "★" : "☆"}
          </span>
        );
      })}
    </span>
  );
}

function StarBadgePreview(props: { readonly theme: WidgetThemeConfig }) {
  const { average, count } = previewSummary();
  return (
    <div data-preview-surface="star_badge" className="min-w-0 space-y-3 p-4">
      <p className="text-base font-semibold">{PREVIEW_PRODUCT}</p>
      <div className="flex min-w-0 flex-wrap items-center gap-2 text-sm">
        <PreviewStars rating={average} starStyle={props.theme.starStyle} />
        <span className="font-semibold tabular-nums">{average.toFixed(1)}</span>
        <span className="tabular-nums" style={THEMED.muted}>
          ({count} reviews)
        </span>
      </div>
      <p className="text-xs" style={THEMED.muted}>
        Shown under the product title on product pages.
      </p>
    </div>
  );
}

export function previewHistogram(): readonly { readonly star: number; readonly count: number }[] {
  return [5, 4, 3, 2, 1].map((star) => ({
    star,
    count: PREVIEW_REVIEWS.filter((review) => review.rating === star).length,
  }));
}

function HistogramPreview() {
  const total = PREVIEW_REVIEWS.length;
  return (
    <div data-preview-histogram="" className="grid max-w-sm min-w-0 gap-1 text-xs tabular-nums">
      {previewHistogram().map(({ star, count }) => (
        <div key={star} className="grid grid-cols-[2.5rem_minmax(0,1fr)_1.5rem] items-center gap-2">
          <span>{star} ★</span>
          <span
            className="h-2 overflow-hidden"
            style={{ background: "var(--ar-border)", borderRadius: "var(--ar-radius)" }}
          >
            <span
              className="block h-full"
              style={{
                width: `${Math.round((count * 100) / total)}%`,
                background: "var(--ar-star)",
              }}
            />
          </span>
          <span className="text-right" style={THEMED.muted}>
            {count}
          </span>
        </div>
      ))}
    </div>
  );
}

function PhotoTile(props: { readonly size: "sm" | "lg" }) {
  return (
    <div
      role="img"
      aria-label="Customer photo"
      className={`flex shrink-0 items-center justify-center ${props.size === "lg" ? "size-16" : "size-14"}`}
      style={{ ...THEMED.tile, ...THEMED.muted }}
    >
      <Camera aria-hidden="true" className="size-5" />
    </div>
  );
}

const LAYOUT_LIST: Readonly<Record<WidgetThemeConfig["layout"], CSSProperties>> = {
  list: { display: "grid", gap: "0.75rem" },
  grid: {
    display: "grid",
    gap: "0.75rem",
    gridTemplateColumns: "repeat(auto-fill, minmax(14rem, 1fr))",
  },
  cards: {
    display: "grid",
    gap: "0.75rem",
    gridTemplateColumns: "repeat(auto-fill, minmax(14rem, 1fr))",
  },
};

const LAYOUT_ITEM: Readonly<Record<WidgetThemeConfig["layout"], CSSProperties>> = {
  list: { borderTop: "1px solid var(--ar-border)", paddingTop: "0.75rem" },
  grid: { ...THEMED.tile, padding: "0.75rem" },
  cards: { ...THEMED.tile, padding: "0.75rem", boxShadow: "0 1px 3px rgba(0, 0, 0, 0.12)" },
};

function ReviewsPreview(props: {
  readonly empty: boolean;
  readonly compact: boolean;
  readonly widgets: WidgetsConfig;
  readonly theme: WidgetThemeConfig;
}) {
  const heading = (
    <h4 className={props.compact ? "text-[15px] font-semibold" : "text-lg font-semibold"}>
      Customer reviews
    </h4>
  );
  if (props.empty) {
    return (
      <div data-preview-surface="reviews" className="min-w-0 space-y-2 p-4">
        {heading}
        <p className="text-sm" style={THEMED.muted}>
          No published reviews yet.
        </p>
      </div>
    );
  }
  const { widgets, theme } = props;
  const { average, count } = previewSummary();
  const limit = clampPageSize(widgets.pageSize);
  const shown = PREVIEW_REVIEWS.slice(0, limit);
  const photos = PREVIEW_REVIEWS.filter((review) => review.photo);
  return (
    <div data-preview-surface="reviews" className="min-w-0 space-y-4 p-4">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        {heading}
        <PreviewStars rating={average} starStyle={theme.starStyle} />
        <span className="text-sm tabular-nums" style={THEMED.muted}>
          {average.toFixed(1)} from {count} reviews
        </span>
      </div>
      {theme.showHistogram ? <HistogramPreview /> : null}
      {theme.showAiSummary ? (
        <div data-preview-ai="" className="min-w-0 space-y-2 p-3 text-sm" style={THEMED.tile}>
          <p className="font-medium">What reviewers say</p>
          <div className="flex min-w-0 flex-wrap gap-1.5">
            {[...PREVIEW_AI_SUMMARY.positive, ...PREVIEW_AI_SUMMARY.critical].map((item) => (
              <span key={item} className="px-2 py-0.5 text-xs" style={THEMED.pill}>
                {item}
              </span>
            ))}
          </div>
          <p className="text-xs" style={THEMED.muted}>
            Summary written from published reviews. It includes the critical themes too.
          </p>
        </div>
      ) : null}
      {theme.showAttributes ? (
        <dl data-preview-attributes="" className="grid min-w-0 gap-2 text-sm sm:grid-cols-3">
          {PREVIEW_ATTRIBUTES.map((attribute) => (
            <div key={attribute.label} className="min-w-0 px-2.5 py-1.5" style={THEMED.tile}>
              <dt className="text-xs" style={THEMED.muted}>
                {attribute.label}
              </dt>
              <dd className="font-medium">{attribute.value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      {theme.showMediaStrip ? (
        <div data-preview-media-strip="" className="flex min-w-0 gap-2 overflow-x-auto">
          {photos.map((review) => (
            <PhotoTile key={review.id} size="sm" />
          ))}
        </div>
      ) : null}
      <ul data-preview-layout={theme.layout} className="min-w-0" style={LAYOUT_LIST[theme.layout]}>
        {shown.map((review) => (
          <li
            key={review.id}
            data-preview-review=""
            className="min-w-0 space-y-1.5 text-sm"
            style={LAYOUT_ITEM[theme.layout]}
          >
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <PreviewStars rating={review.rating} starStyle={theme.starStyle} />
              <span className="font-medium">{review.author}</span>
              {widgets.showVerifiedBadge && review.verified ? (
                <span
                  data-preview-verified=""
                  className="px-1.5 text-xs"
                  style={{ ...THEMED.pill, color: "var(--ar-accent)" }}
                >
                  Verified buyer
                </span>
              ) : null}
              <span
                className="text-[13px] leading-[18px]"
                style={{ color: "color-mix(in srgb, var(--ar-fg) 30%, var(--ar-muted))" }}
              >
                {review.date}
              </span>
            </div>
            <p className="font-medium">{review.title}</p>
            <p style={THEMED.muted}>{review.body}</p>
            {widgets.showPhotos && review.photo ? (
              <div data-preview-photo="">
                <PhotoTile size="lg" />
              </div>
            ) : null}
          </li>
        ))}
      </ul>
      <p className="text-xs tabular-nums" style={THEMED.muted} data-preview-count="">
        Showing {shown.length} of {count} reviews, most recent first
      </p>
      {theme.showQa ? (
        <div
          data-preview-qa=""
          className="min-w-0 space-y-1.5 border-t pt-3 text-sm"
          style={THEMED.line}
        >
          <p className="font-medium">Questions and answers</p>
          <p>{PREVIEW_QA.question}</p>
          <p style={THEMED.muted}>
            <span className="font-medium" style={{ color: "var(--ar-accent)" }}>
              Store answer:
            </span>{" "}
            {PREVIEW_QA.answer}
          </p>
        </div>
      ) : null}
    </div>
  );
}

function FloatingTabPreview(props: {
  readonly position: WidgetThemeConfig["floatingTabPosition"];
}) {
  const left = props.position === "left";
  return (
    <span
      data-preview-floating-tab={props.position}
      className="absolute top-1/2 px-2 py-3 text-xs font-semibold"
      style={{
        [props.position]: 0,
        transform: "translateY(-50%)",
        writingMode: "vertical-rl",
        background: "var(--ar-accent)",
        color: "var(--ar-bg)",
        borderRadius: left
          ? "0 var(--ar-radius) var(--ar-radius) 0"
          : "var(--ar-radius) 0 0 var(--ar-radius)",
      }}
    >
      Reviews
    </span>
  );
}

function OrderStatusPreview() {
  return (
    <div data-preview-surface="order_status" className="min-w-0 space-y-3 p-4">
      <p className="text-base font-semibold text-ds-foreground">Order #1042 is on its way</p>
      <div className="min-w-0 space-y-2 rounded-ds-md border border-ds-line bg-ds-subtle p-3 text-sm">
        <p className="font-medium text-ds-foreground">
          How is your {PREVIEW_PRODUCT.toLowerCase()}?
        </p>
        <p className="text-ds-muted">
          Tell other shoppers what you think. It takes about a minute.
        </p>
        <span className="inline-flex rounded-ds-sm bg-ds-foreground px-3 py-1.5 text-xs font-medium text-ds-card">
          Write a review
        </span>
      </div>
    </div>
  );
}

function PreviewFrame(props: {
  readonly label: string;
  readonly mobile: boolean;
  readonly children: ReactNode;
}) {
  return (
    <div
      data-preview-frame={props.mobile ? "mobile" : "desktop"}
      className={`min-w-0 overflow-hidden rounded-ds-md border border-ds-line bg-ds-card ${props.mobile ? "mx-auto w-full max-w-[375px]" : "w-full"}`}
    >
      <div className="sr-only">{props.label}</div>
      <div className="min-w-0 overflow-hidden">{props.children}</div>
    </div>
  );
}

/** Storefront preview built only from the draft widget settings and clean-room sample reviews. */
export function WidgetPreview(props: {
  readonly compact?: boolean;
  readonly emptyReviews?: boolean;
  readonly widgets: WidgetsConfig;
  readonly device: PreviewDevice;
  readonly surface: PreviewSurface;
}) {
  const prefersDark = usePrefersDark();
  // A draft can hold a half-typed color; the preview shows the default until it is valid.
  const theme = resolveWidgetTheme(props.widgets.theme);
  // The order status prompt is drawn by Shopify's customer account page, so the theme skips it.
  const body =
    props.surface === "order_status" ? (
      <OrderStatusPreview />
    ) : (
      <div
        data-preview-theme=""
        data-layout={theme.layout}
        data-star-style={theme.starStyle}
        data-color-scheme={theme.colorScheme}
        className="relative min-h-full min-w-0"
        style={{ ...previewCssVars(theme, prefersDark), ...THEMED.surface }}
      >
        {props.surface === "star_badge" ? (
          <StarBadgePreview theme={theme} />
        ) : (
          <ReviewsPreview
            empty={!!props.emptyReviews}
            compact={!!props.compact}
            widgets={props.widgets}
            theme={theme}
          />
        )}
        {props.surface === "reviews" && !props.emptyReviews && theme.floatingTabEnabled ? (
          <FloatingTabPreview position={theme.floatingTabPosition} />
        ) : null}
      </div>
    );
  return (
    <div data-widget-preview="" data-device={props.device} className="min-w-0 overflow-hidden">
      {props.device === "side_by_side" ? (
        <div className="grid min-w-0 gap-4 md:grid-cols-[minmax(0,1fr)_minmax(0,375px)]">
          <PreviewFrame label="Desktop" mobile={false}>
            {body}
          </PreviewFrame>
          <PreviewFrame label="Mobile" mobile>
            {body}
          </PreviewFrame>
        </div>
      ) : (
        <PreviewFrame
          label={props.device === "mobile" ? "Mobile" : "Desktop"}
          mobile={props.device === "mobile"}
        >
          {body}
        </PreviewFrame>
      )}
    </div>
  );
}

function ToggleRow(props: {
  readonly plain?: boolean;
  readonly label: string;
  readonly description?: string;
  readonly checked: boolean;
  readonly onChange: (checked: boolean) => void;
}) {
  const id = useId();
  return (
    <div className="flex min-w-0 items-start justify-between gap-3">
      <div className="min-w-0">
        <label
          htmlFor={id}
          className={
            props.plain ? "text-sm text-ds-foreground" : "text-sm font-medium text-ds-foreground"
          }
        >
          {props.label}
        </label>
        {props.description ? (
          <p className="text-[13px] leading-[18px] text-ds-muted">{props.description}</p>
        ) : null}
      </div>
      <Switch id={id} checked={props.checked} onCheckedChange={props.onChange} />
    </div>
  );
}

function ComplianceNote(props: { readonly children: ReactNode }) {
  return (
    <li data-compliance="" className="flex min-w-0 items-start gap-2 text-xs text-ds-muted">
      <Lock aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-ds-muted" />
      <span className="min-w-0">{props.children}</span>
    </li>
  );
}

export function ComplianceIndicators() {
  return (
    <ul aria-label="Locked by policy" className="min-w-0 space-y-2">
      <ComplianceNote>Published reviews only</ComplianceNote>
      <ComplianceNote>Store-wide ratings stay out of search results.</ComplianceNote>
    </ul>
  );
}

const HEX_COLOR = /^#[0-9A-F]{6}$/i;

export function validateWidgetTheme(theme: WidgetThemeConfig): FieldErrors<WidgetThemeConfig> {
  const errors: { -readonly [K in keyof WidgetThemeConfig]?: string } = {};
  for (const key of ["accentColor", "starColor"] as const) {
    if (!HEX_COLOR.test(theme[key])) errors[key] = "Enter a hex color like #1A2B3C.";
  }
  const radius = theme.borderRadiusPx;
  if (!Number.isInteger(radius) || radius < 0 || radius > WIDGET_MAX_RADIUS_PX)
    errors.borderRadiusPx = `Enter a whole number from 0 to ${WIDGET_MAX_RADIUS_PX}.`;
  return errors;
}

/** The theme a draft edits. A profile without one starts from the defaults shoppers see now. */
export function draftTheme(widgets: WidgetsConfig): WidgetThemeConfig {
  return widgets.theme ?? DEFAULT_WIDGET_THEME;
}

type ThemeChoiceKey = keyof typeof WIDGET_THEME_CHOICE_LABELS;

function choiceOptions<K extends ThemeChoiceKey>(
  key: K,
): readonly { readonly id: WidgetThemeConfig[K]; readonly label: string }[] {
  return Object.entries(WIDGET_THEME_CHOICE_LABELS[key]).map(([id, label]) => ({
    id: id as WidgetThemeConfig[K],
    label: label as string,
  }));
}

function ChoiceField<T extends string>(props: {
  readonly label: string;
  readonly options: readonly { readonly id: T; readonly label: string }[];
  readonly value: T;
  readonly onChange: (value: T) => void;
}) {
  if (props.label !== "Layout" && props.label !== "Tab side")
    return (
      <Field label={props.label}>
        {(id) => (
          <SelectField
            id={id}
            options={props.options.map(({ id: value, label }) => ({ value, label }))}
            value={props.value}
            onValueChange={(value) => props.onChange(value as T)}
          />
        )}
      </Field>
    );
  return (
    <div className="min-w-0 space-y-1.5">
      <p className="text-[0.8125rem] font-medium text-ds-foreground">{props.label}</p>
      <Segmented {...props} />
    </div>
  );
}

function ColorField(props: {
  readonly label: string;
  readonly hint: string;
  readonly value: string;
  readonly error: string | null;
  readonly onChange: (value: `#${string}`) => void;
}) {
  const set = (raw: string) =>
    props.onChange((raw.startsWith("#") ? raw : `#${raw}`).toUpperCase() as `#${string}`);
  return (
    <Field label={props.label} hint={props.hint} error={props.error}>
      {(id) => (
        <div className="flex min-w-0 gap-2">
          <input
            type="color"
            aria-label={`Pick the ${props.label.toLowerCase()}`}
            className="h-9 w-12 shrink-0 cursor-pointer rounded-ds-sm border border-ds-line-strong bg-ds-card p-1"
            value={HEX_COLOR.test(props.value) ? props.value.toLowerCase() : "#000000"}
            onChange={(event) => set(event.currentTarget.value)}
          />
          <input
            id={id}
            maxLength={7}
            autoComplete="off"
            spellCheck={false}
            className={`${inputClass} font-mono uppercase`}
            value={props.value}
            onChange={(event) => set(event.currentTarget.value)}
          />
        </div>
      )}
    </Field>
  );
}

function NumberField(props: {
  readonly label: string;
  readonly hint: string;
  readonly min: number;
  readonly max: number;
  readonly value: number;
  readonly error: string | null;
  readonly onChange: (value: number) => void;
}) {
  return (
    <Field label={props.label} hint={props.hint} error={props.error}>
      {(id) => (
        <input
          id={id}
          type="number"
          inputMode="numeric"
          min={props.min}
          max={props.max}
          className={`${inputClass} tabular-nums sm:max-w-32`}
          value={Number.isFinite(props.value) ? props.value : ""}
          onChange={(event) => props.onChange(event.currentTarget.valueAsNumber)}
        />
      )}
    </Field>
  );
}

function EditorGroup(props: { readonly title: string; readonly children: ReactNode }) {
  return (
    <fieldset className="min-w-0 space-y-4 border-t border-ds-line pt-4 first:border-t-0 first:pt-0">
      <legend className="text-sm font-semibold">{props.title}</legend>
      {props.children}
    </fieldset>
  );
}

/**
 * Which editor groups a tab shows. Theme Builder edits `widgets.theme` (colors, style, layout and
 * sections); Display edits the rest (page size, badges, rich snippets, sync and language).
 */
export type WidgetEditorGroups = "all" | "display" | "theme";

export function WidgetSettingsEditor(props: {
  readonly draft: WidgetsConfig;
  readonly onChange: (next: WidgetsConfig) => void;
  readonly errors: ReturnType<typeof validateWidgets>;
  readonly themeErrors: FieldErrors<WidgetThemeConfig>;
  readonly groups?: WidgetEditorGroups;
}) {
  const { draft, onChange, errors, themeErrors, groups = "all" } = props;
  const showTheme = groups !== "display";
  const showDisplay = groups !== "theme";
  const theme = draftTheme(draft);
  const setTheme = <K extends keyof WidgetThemeConfig>(key: K, value: WidgetThemeConfig[K]) =>
    onChange({ ...draft, theme: { ...theme, [key]: value } });
  const toggle = (
    label: string,
    description: string,
    key: "showHistogram" | "showAiSummary" | "showAttributes" | "showQa" | "showMediaStrip",
  ) => (
    <ToggleRow
      label={label}
      description={description}
      checked={theme[key]}
      onChange={(checked) => setTheme(key, checked)}
    />
  );
  return (
    <div className="min-w-0 space-y-6">
      {showTheme ? (
        <SectionCard title="Colors and style">
          <div className="grid min-w-0 gap-4 sm:grid-cols-2">
            <ColorField
              label="Accent color"
              hint="Links, badges and the floating tab."
              value={theme.accentColor}
              error={themeErrors.accentColor ?? null}
              onChange={(value) => setTheme("accentColor", value)}
            />
            <ColorField
              label="Star color"
              hint="Filled stars and histogram bars."
              value={theme.starColor}
              error={themeErrors.starColor ?? null}
              onChange={(value) => setTheme("starColor", value)}
            />
          </div>
          <ChoiceField
            label="Star style"
            options={choiceOptions("starStyle")}
            value={theme.starStyle}
            onChange={(value) => setTheme("starStyle", value)}
          />
          <ChoiceField
            label="Color scheme"
            options={choiceOptions("colorScheme")}
            value={theme.colorScheme}
            onChange={(value) => setTheme("colorScheme", value)}
          />
          <ChoiceField
            label="Font"
            options={choiceOptions("fontFamily")}
            value={theme.fontFamily}
            onChange={(value) => setTheme("fontFamily", value)}
          />
          <div className="grid min-w-0 gap-4 sm:grid-cols-2">
            <NumberField
              label="Corner radius"
              hint={`In pixels, from 0 to ${WIDGET_MAX_RADIUS_PX}.`}
              min={0}
              max={WIDGET_MAX_RADIUS_PX}
              value={theme.borderRadiusPx}
              error={themeErrors.borderRadiusPx ?? null}
              onChange={(value) => setTheme("borderRadiusPx", value)}
            />
          </div>
          <ChoiceField
            label="Layout"
            options={choiceOptions("layout")}
            value={theme.layout}
            onChange={(value) => setTheme("layout", value)}
          />
        </SectionCard>
      ) : null}
      {showTheme ? (
        <SectionCard title="Sections">
          {toggle("Photos and video", "", "showMediaStrip")}
          {toggle("What reviewers say", "A summary with the good and the bad", "showAiSummary")}
          {toggle("Questions and answers", "", "showQa")}
          <ToggleRow
            label="Reviews tab at the page edge"

            checked={theme.floatingTabEnabled}
            onChange={(checked) => setTheme("floatingTabEnabled", checked)}
          />
          {theme.floatingTabEnabled ? (
            <ChoiceField
              label="Tab side"
              options={choiceOptions("floatingTabPosition")}
              value={theme.floatingTabPosition}
              onChange={(value) => setTheme("floatingTabPosition", value)}
            />
          ) : null}
          {groups !== "all" ? (
            <ToggleRow
              label="Translate reviews for shoppers"
              description="Reviews in other languages are machine-translated with AI and labelled as translated. The original is one click away. Needs an AI provider."
              checked={draft.autoTranslate ?? false}
              onChange={(autoTranslate) => onChange({ ...draft, autoTranslate })}
            />
          ) : null}
          {toggle("Rating histogram", "Bars for how many reviews gave each star.", "showHistogram")}{" "}
          {toggle(
            "Buyer attributes",
            "Answers such as fit or size that reviewers gave.",
            "showAttributes",
          )}
        </SectionCard>
      ) : null}
      {showDisplay ? (
        <>
          <div className="space-y-3">
            <NumberField
              label="Reviews on each page"
              hint="Between 1 and 50."
              min={1}
              max={50}
              value={draft.pageSize}
              error={errors.pageSize ?? null}
              onChange={(pageSize) => onChange({ ...draft, pageSize })}
            />
            <ToggleRow
              plain
              label="Verified buyer badge"
              checked={draft.showVerifiedBadge}
              onChange={(showVerifiedBadge) => onChange({ ...draft, showVerifiedBadge })}
            />
            <ToggleRow
              plain
              label="Customer photos"
              checked={draft.showPhotos}
              onChange={(showPhotos) => onChange({ ...draft, showPhotos })}
            />
            <ToggleRow
              plain
              label="Star ratings in Google results"
              checked={draft.richSnippetsProductJsonLd}
              onChange={(richSnippetsProductJsonLd) =>
                onChange({ ...draft, richSnippetsProductJsonLd })
              }
            />
            <ToggleRow
              plain
              label="Copy ratings to Shopify products"
              checked={draft.metafieldSyncEnabled}
              onChange={(metafieldSyncEnabled) => onChange({ ...draft, metafieldSyncEnabled })}
            />
            <ComplianceIndicators />
          </div>
          <EditorGroup title="Language">
            <ToggleRow
              label="Translate reviews for shoppers"
              description="Reviews in other languages are machine-translated with AI and labelled as translated. The original is one click away. Needs an AI provider."
              checked={draft.autoTranslate ?? false}
              onChange={(autoTranslate) => onChange({ ...draft, autoTranslate })}
            />
            <Field
              label="Default language"
              hint="The storefront language shoppers see when their own is not detected."
            >
              {(id) => (
                <SelectField
                  id={id}
                  value={draft.defaultLocale ?? DEFAULT_LOCALE}
                  onValueChange={(v) => onChange({ ...draft, defaultLocale: v as Locale })}
                  options={LOCALE_OPTIONS.map((o) => ({ value: o.code, label: o.label }))}
                />
              )}
            </Field>
          </EditorGroup>
        </>
      ) : null}
    </div>
  );
}

function ExternalLink(props: {
  readonly primary?: boolean;
  readonly href: string;
  readonly children: ReactNode;
}) {
  return (
    <a
      href={props.href}
      target="_blank"
      rel="noreferrer"
      className={`inline-flex rounded-ds-sm border border-ds-line px-2.5 py-1.5 text-[13px] leading-[18px] font-medium ${props.primary ? "bg-ds-foreground text-ds-card" : "bg-ds-card text-ds-foreground hover:bg-ds-subtle"}`}
    >
      {props.children}
    </a>
  );
}

export function ThemeEditorCard(props: {
  readonly status: AdminSetupStatus;
  readonly apiKey: string | null;
  readonly embedDone?: boolean;
  readonly blocksDone?: boolean;
}) {
  const links = themeEditorLinks(
    props.status.host.shopDomain,
    props.status.shopifyExtensions,
    props.apiKey,
  );
  const items = [
    {
      label: "Turn on the app embed",
      href: links.appEmbed,
      hint: "Loads the widgets on your pages",
    },
    {
      label: "Add the star rating",
      href: links.starRating,
      hint: "Shows under the product title",
    },
    {
      label: "Add the reviews section",
      href: links.reviews,
      hint: "Shows the review list on product pages.",
    },
  ];
  return (
    <SectionCard
      title="Shopify theme"
      description="Opens your theme editor with each block ready to add."
    >
      {props.status.host.shopDomain ? (
        <ul className="min-w-0 divide-y divide-ds-line [&>li]:py-4">
          {items.map((item, index) => (
            <li
              key={item.label}
              className="flex min-w-0 flex-wrap items-center justify-between gap-2"
            >
              <div>
                <p className="text-sm font-medium">
                  {index + 1}. {item.label}
                </p>
                <span className="min-w-0 text-[13px] text-ds-muted">{item.hint}</span>
              </div>
              {item.href ? (
                <div className="flex items-center gap-2">
                  {(index === 0 ? props.embedDone : props.blocksDone) ? (
                    <Badge tone="ok">Done</Badge>
                  ) : null}
                  <ExternalLink
                    primary={
                      index === (props.embedDone ? 1 : 0) && !(index > 0 && props.blocksDone)
                    }
                    href={item.href}
                  >
                    {index === 0 ? "Open" : "Add"}
                  </ExternalLink>
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-ds-muted">
          Connect your Shopify store to get theme editor links.
        </p>
      )}
    </SectionCard>
  );
}

export function CustomerAccountCard(props: {
  readonly publicApiUrl: string | null;
  readonly allowedOrigins?: readonly string[];
}) {
  const [open, setOpen] = useState(false);
  const allowed = props.allowedOrigins ?? [CHECKOUT_CANONICAL_API_ORIGIN];
  const checked = props.publicApiUrl
    ? validateExtensionBaseUrl(props.publicApiUrl, { allowedOrigins: allowed })
    : null;
  const api = extensionApiBase(props.publicApiUrl, allowed, { fallback: false });
  const originMismatch =
    checked !== null && !checked.ok && checked.reason.includes("not one the extension accepts");
  return (
    <SectionCard title="Order status page">
      <div className="flex items-center justify-between gap-2 text-sm">
        <div>
          Ask for a review after checkout
          <p className="text-xs text-ds-muted">
            In Shopify, Settings, Checkout, Customize, then Customer accounts
          </p>
        </div>
        <Button size="sm" variant="secondary" aria-expanded={open} onClick={() => setOpen(!open)}>
          How
        </Button>
      </div>
      <div hidden={!open}>
        <ol className="min-w-0 list-decimal space-y-1.5 pl-5 text-sm text-ds-muted">
          <li>Open Shopify Settings, Checkout, Customize, then Customer accounts.</li>
          <li>Add the review block to the order status page.</li>
          <li>Paste the API base URL in the block settings and save.</li>
        </ol>
        <p>Setting · api_base_url</p>
      </div>{" "}
      {api.value ? (
        <div hidden={!open}>
          <CopyField label="API base URL for the block" value={api.value} />
        </div>
      ) : checked && !checked.ok ? (
        <div
          role="alert"
          data-customer-account-url-warning=""
          className="min-w-0 rounded-ds-md border border-ds-warning bg-ds-card px-3 py-2.5 text-sm [overflow-wrap:anywhere]"
        >
          <p className="font-medium text-ds-foreground">API URL not accepted by this block</p>
          <p className="mt-0.5 text-xs text-ds-muted">
            {!originMismatch ? `${checked.reason} ` : ""}
            Allowed: <span className="font-mono">{allowed.join(", ")}</span>. Current URL (
            <span className="font-mono">{props.publicApiUrl}</span>) is blocked.
          </p>
        </div>
      ) : (
        <p className="text-xs text-ds-muted">Set your public API URL to copy it here.</p>
      )}
    </SectionCard>
  );
}

function escapeSingleQuotedAttr(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("'", "&#39;");
}

export function buildEmbedSnippet(publicKey: string | null, pageSize: number): string {
  const config = escapeSingleQuotedAttr(
    JSON.stringify({
      publicKey: publicKey ?? "YOUR_PUBLIC_KEY",
      productId: "YOUR_PRODUCT_ID",
      limit: clampPageSize(pageSize),
    }),
  );
  return `<section class="archway-reviews-widget" data-archway-reviews-widget data-archway-reviews-config='${config}'></section>`;
}

export function buildHydrationSnippet(publicApiUrl: string | null): string {
  const origin = (publicApiUrl ?? CHECKOUT_CANONICAL_API_ORIGIN).replace(/\/+$/, "");
  return [
    'import { hydrateReviewsWidgets } from "@archwayai/reviews-widgets";',
    "",
    "await hydrateReviewsWidgets({",
    "  root: document,",
    `  apiOrigin: ${JSON.stringify(origin)},`,
    "});",
  ].join("\n");
}

export function HeadlessEmbedCard(props: {
  readonly publicKey: string | null;
  readonly publicApiUrl?: string | null;
  readonly pageSize: number;
  readonly defaultOpen?: boolean;
}) {
  const htmlSnippet = buildEmbedSnippet(props.publicKey, props.pageSize);
  const loaderSnippet = buildHydrationSnippet(props.publicApiUrl ?? null);
  const content = (
    <div className="min-w-0 space-y-4">
      <p className="text-xs text-ds-muted">
        Install <span className="font-mono">@archwayai/reviews-widgets</span>, place the section on
        your product page (replacing <span className="font-mono">YOUR_PRODUCT_ID</span>), and run
        the loader on page load. For server-side rendering and JSON-LD, render with{" "}
        <span className="font-mono">renderReviewsWidgetSectionHtml</span> first.
      </p>
      <CopyableCodeBlock label="1. Product page container (HTML)" code={htmlSnippet} />
      <CopyableCodeBlock label="2. Client loader (JavaScript)" code={loaderSnippet} wrap={false} />
      <p className="text-xs text-ds-muted">
        The public key is safe to ship to browsers. The section tag stays empty until the loader
        runs or you render reviews server-side.
      </p>
    </div>
  );
  const [open, setOpen] = useState(props.defaultOpen ?? false);
  return (
    <SectionCard title="Your own storefront">
      <div className="flex items-center justify-between gap-2 text-sm">
        <div>
          Add reviews with code<p className="text-xs text-ds-muted">For a headless store</p>
        </div>
        <Button size="sm" variant="secondary" aria-expanded={open} onClick={() => setOpen(!open)}>
          See the code
        </Button>
      </div>
      <div hidden={!open}>{content}</div>
    </SectionCard>
  );
}
function InstallTab(props: {
  readonly setup: Resource<AdminSetupStatus> & { readonly reload: () => void };
  readonly pageSize: number;
}) {
  const { session, confirmedSteps } = useStudio();
  return (
    <div className="max-w-4xl min-w-0 space-y-6">
      <ResourceView resource={props.setup} label="storefront setup">
        {(status) => {
          const publicKey = status.publicKey ?? session.publicKey;
          const headless = (
            <HeadlessEmbedCard
              publicKey={publicKey}
              publicApiUrl={session.publicApiUrl}
              pageSize={props.pageSize}
              defaultOpen={status.host.kind !== "shopify"}
            />
          );
          const themeEditor = (
            <ThemeEditorCard
              embedDone={confirmedSteps.has("app_embed")}
              blocksDone={confirmedSteps.has("theme_blocks")}
              status={status}
              apiKey={session.shopifyApiKey}
            />
          );
          const orderStatus = (
            <CustomerAccountCard
              publicApiUrl={session.publicApiUrl}
              allowedOrigins={session.customerAccountAllowedOrigins}
            />
          );
          return (
            <>
              {status.host.kind === "shopify" ? (
                <>
                  {themeEditor}
                  {orderStatus}
                  {headless}
                </>
              ) : (
                <>
                  {headless}
                  {status.host.shopDomain ? themeEditor : null}
                  {orderStatus}
                </>
              )}
              <div className="rounded-ds-md border border-ds-line p-4">
                {" "}
                <TechnicalDetails>
                  <p className="text-xs text-ds-muted">Extension handles used by these links.</p>
                  <ul className="font-mono text-xs break-all">
                    <li>{status.shopifyExtensions.appEmbed}</li>
                    <li>{status.shopifyExtensions.starRatingBlock}</li>
                    <li>{status.shopifyExtensions.productReviewsBlock}</li>
                  </ul>
                  <p>Block · {CUSTOMER_ACCOUNT_EXTENSION}</p>
                  <p>Setting · api_base_url</p>
                </TechnicalDetails>
              </div>
            </>
          );
        }}
      </ResourceView>
    </div>
  );
}
function DisplayTab(props: {
  readonly exported: ProfileExport;

  readonly groups: Exclude<WidgetEditorGroups, "all">;
}) {
  const { location, setFocus, setTab, setup, session } = useStudio();
  const saved = props.exported.profile.widgets;
  const [draft, setDraft] = useState<WidgetsConfig>(saved);
  const [device, setDevice] = useState<PreviewDevice>("desktop");
  const [surface, setSurface] = useState<PreviewSurface>("reviews");
  const [emptyReviews, setEmptyReviews] = useState(false);
  const emptyExample = surface === "reviews" && emptyReviews;
  const [panel, setPanel] = useState(true);
  const display = props.groups === "display";
  const links =
    setup.status === "ready"
      ? themeEditorLinks(
          setup.data.host.shopDomain,
          setup.data.shopifyExtensions,
          session.shopifyApiKey,
        )
      : null;
  const editor =
    surface === "star_badge" ? links?.starRating : surface === "reviews" ? links?.reviews : null;
  const errors = validateWidgets(draft);
  const themeErrors = validateWidgetTheme(draftTheme(draft));
  const dirty = JSON.stringify(draft) !== JSON.stringify(saved);
  const controls = (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      {display ? (
        <>
          <FilterChips
            label="Preview section"
            value={surface}
            className="min-w-0 flex-1"

            options={PREVIEW_SURFACES.map(({ id, label }) => ({
              value: id,
              label: <span className="text-sm">{label}</span>,
            }))}
            onValueChange={(value) => {
              setSurface(value as PreviewSurface);
              setPanel(true);
            }}
          />
          {!panel ? (
            <Button size="sm" variant="secondary" onClick={() => setPanel(true)}>
              Widget settings
            </Button>
          ) : null}
        </>
      ) : (
        <ToolbarSelect
          label="Preview element"
          value={surface}
          className="w-40"
          options={PREVIEW_SURFACES.map(({ id, label }) => ({ value: id, label }))}
          onValueChange={(value) => setSurface(value as PreviewSurface)}
        />
      )}
      <FilterChips
        label="Compare devices"
        value={device}
        onValueChange={setDevice}
        className="shrink-0"
        options={PREVIEW_DEVICES.slice(0, 2).map(({ id, label, icon: Icon }) => ({
          value: id,
          label: (
            <span title={label} className="flex items-center gap-1">
              <Icon className="size-4" aria-hidden="true" />
              <span>{label}</span>
            </span>
          ),
        }))}
      />
      <Disclosure className="relative" summary="More">
        <div className="absolute right-0 z-10 grid w-56 gap-2 rounded-ds-md border border-ds-line bg-ds-card p-3">
          <Button
            variant="secondary"
            aria-pressed={device === "side_by_side"}
            onClick={() => setDevice("side_by_side")}
          >
            Side by side
          </Button>{" "}
          <Button
            size="sm"
            variant="secondary"
            title={location.focus ? "Exit focus mode" : "Focus mode"}
            aria-pressed={location.focus}
            onClick={() => setFocus(!location.focus)}
          >
            <Maximize2 className="size-4" aria-hidden="true" />
            <span className="text-xs">{location.focus ? "Exit focus mode" : "Focus mode"}</span>
          </Button>
        </div>
      </Disclosure>{" "}
    </div>
  );
  const preview = (
    <>
      {surface === "reviews" ? (
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="text-sm text-ds-muted">Review example</span>
          <ToolbarSelect
            label="Review example"
            className="min-h-11 w-52 max-w-full sm:min-h-9"
            value={emptyExample ? "empty" : "sample"}
            options={[
              { value: "sample", label: "Sample reviews" },
              { value: "empty", label: "No published reviews" },
            ]}
            onValueChange={(value) => setEmptyReviews(value === "empty")}
          />
          <p
            role="status"
            aria-label="Review preview"
            aria-atomic="true"
            className={emptyExample ? "w-full text-sm text-ds-muted" : "sr-only"}
          >
            {emptyExample
              ? "This example hides the review form, questions and floating tab. Choose Sample reviews to check your layout."
              : "Showing sample reviews."}
          </p>
        </div>
      ) : null}
      <WidgetPreview
        compact={!display}
        widgets={draft}
        device={device}
        surface={surface}
        emptyReviews={emptyExample}
      />
    </>
  );
  return (
    <div
      className={`grid min-w-0 gap-6 ${display && !panel ? "" : location.focus ? "lg:grid-cols-[minmax(0,3fr)_minmax(0,1fr)]" : "lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]"}`}
    >
      <aside
        hidden={display && !panel}
        className={display ? "min-w-0 space-y-4 border-l border-ds-line pl-4" : "min-w-0"}
      >
        {display ? (
          <div className="flex justify-between border-b border-ds-line pb-3">
            <div className="text-sm font-semibold">
              {PREVIEW_SURFACES.find((item) => item.id === surface)?.label}
              <p className="text-[13px] leading-[18px] text-ds-muted font-normal">
                {surface === "order_status" ? "After checkout" : "On product pages"}
              </p>
            </div>
            <Button
              size="sm"
              variant="ghost"
              aria-label="Close widget settings"
              onClick={() => setPanel(false)}
            >
              <X className="size-4" />
            </Button>
          </div>
        ) : null}
        <WidgetSettingsEditor
          draft={draft}
          onChange={setDraft}
          errors={errors}
          themeErrors={themeErrors}
          groups={props.groups}
        />
        {props.groups === "display" ? (
          <div className="space-y-2 border-t border-ds-line pt-3">
            <h3 className="text-sm font-semibold">Add it to your theme</h3>
            {editor ? (
              <>
                {session.shopifyApiKey ? (
                  <p className="text-sm text-ds-muted">
                    Opens the Shopify theme editor with this block ready.
                  </p>
                ) : null}
                <ExternalLink href={editor}>Open theme editor</ExternalLink>
              </>
            ) : (
              <Button onClick={() => setTab("install")}>Add to your store</Button>
            )}
          </div>
        ) : null}
        <ProfileApplyFlow
          headerActions={
            <>
              {location.focus ? (
                <Button size="sm" onClick={() => setFocus(false)}>
                  Exit focus mode
                </Button>
              ) : null}
              {props.groups === "theme" ? (
                <Button
                  size="sm"
                  onClick={() => setDraft({ ...draft, theme: DEFAULT_WIDGET_THEME })}
                >
                  Use defaults
                </Button>
              ) : null}
            </>
          }
          exported={props.exported}
          section="widgets"
          onDiscard={() => setDraft(saved)}
          draft={draft}
          invalid={hasErrors(errors) || hasErrors(themeErrors)}
          dirty={dirty}
          subject="Widget settings"
        />
      </aside>
      <div className="min-w-0 space-y-3 lg:order-first lg:sticky lg:top-4 lg:self-start">
        {display ? (
          <>
            {controls}
            {preview}
            {surface === "reviews" && !emptyExample ? (
              <p className="text-[13px] leading-[18px] text-ds-muted">
                The newest reviews always come first, so every rating gets the same place.
              </p>
            ) : null}
          </>
        ) : (
          <SectionCard
            title="Preview"
            description={emptyExample ? undefined : "With sample reviews"}
            actions={controls}
          >
            {preview}
          </SectionCard>
        )}
      </div>
    </div>
  );
}

export function WidgetsView() {
  const { setup, location, setFocus } = useStudio();

  const exported = useProfileExport();
  const tab = activeTab(location) ?? "display";
  const pageSize = exported.status === "ready" ? exported.data.profile.widgets.pageSize : 10;
  return (
    <Page wide={tab !== "install"}>
      <PageHeader title="Widgets" />
      {location.focus ? (
        <p role="status" className="rounded-ds-md border border-ds-line p-3 text-sm">
          <TriangleAlert aria-hidden className="inline size-4 text-ds-warning" />{" "}
          <strong>Focus mode</strong> Return to your Shopify app when you finish.{" "}
          {exported.status !== "ready" || tab === "install" ? (
            <Button size="sm" onClick={() => setFocus(false)}>
              Exit focus mode
            </Button>
          ) : null}
        </p>
      ) : null}
      <RouteTabs
        panels={{
          display: (
            <ResourceView resource={exported} label="widget settings">
              {(data) => <DisplayTab key={data.version} exported={data} groups="display" />}
            </ResourceView>
          ),
          theme: (
            <ResourceView resource={exported} label="widget theme">
              {(data) => <DisplayTab key={data.version} exported={data} groups="theme" />}
            </ResourceView>
          ),
          install: <InstallTab setup={setup} pageSize={pageSize} />,
        }}
      />
    </Page>
  );
}
