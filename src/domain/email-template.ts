/**
 * Branded review request emails. Pure and browser-safe, so Studio previews with the exact code the
 * mailer sends and validates copy with the exact rule the API enforces.
 *
 * FTC 16 CFR 465: every star links to the same hosted form. Nothing here branches on a rating.
 */
import {
  isCatalogIncentiveDisclosure,
  isRatingGatedCopy,
  joinDisclosureBlock,
  joinVisibleFieldPair,
  normalizeIncentiveDisclosureForReward,
  renderFallbackIncentiveDisclosure,
  renderStructuredIncentiveDisclosure,
  safeProductDisplayTitle,
  type IncentiveDisclosureFacts,
} from "./incentive-disclosure.ts";
export { isRatingGatedCopy } from "./incentive-disclosure.ts";
import {
  DEFAULT_LOCALE,
  EMAIL_STRINGS,
  formatMessage,
  localeDirection,
  type EmailStrings,
  type Locale,
  type TextDirection,
} from "./locales.ts";
import { REQUEST_STEPS, type RequestStep } from "./request.ts";

/** Preview selection never schedules a reminder or changes the saved delivery policy. */
export function previewEmailStep(value: unknown, issues: string[]): RequestStep {
  const step = REQUEST_STEPS.find((candidate) => candidate === (value ?? "first"));
  if (!step) issues.push(`step must be one of ${REQUEST_STEPS.join(", ")}`);
  return step ?? "first";
}

export type EmailAccentColor = `#${string}`;

export interface EmailTemplateConfig {
  readonly subjectTemplate: string;
  readonly reminderSubjectTemplate: string;
  readonly heading: string;
  readonly introBody: string;
  readonly ctaLabel: string;
  readonly logoUrl: string | null;
  readonly accentColor: EmailAccentColor;
  readonly showProductThumbnails: boolean;
  readonly showQuickStarLinks: boolean;
}

const LEGACY_REMINDER_SUBJECT = "Quick reminder: share your review with {{storeName}}";
const DEFAULT_REMINDER_SUBJECT = EMAIL_STRINGS[DEFAULT_LOCALE].reminderSubject;

export const DEFAULT_EMAIL_TEMPLATE: EmailTemplateConfig = {
  subjectTemplate: "How was your order from {{storeName}}?",
  reminderSubjectTemplate: DEFAULT_REMINDER_SUBJECT,
  heading: "How did we do?",
  introBody: "Share your honest feedback on your recent order.",
  ctaLabel: "Write a review",
  logoUrl: null,
  accentColor: "#111827",
  showProductThumbnails: true,
  showQuickStarLinks: true,
};

export type EmailTextField =
  "subjectTemplate" | "reminderSubjectTemplate" | "heading" | "introBody" | "ctaLabel";

/** Every copy field and its limits. `multiline` fields keep line breaks. */
export const EMAIL_TEXT_FIELDS: Readonly<
  Record<EmailTextField, { readonly max: number; readonly multiline: boolean }>
> = {
  subjectTemplate: { max: 150, multiline: false },
  reminderSubjectTemplate: { max: 150, multiline: false },
  heading: { max: 120, multiline: false },
  introBody: { max: 600, multiline: true },
  ctaLabel: { max: 40, multiline: false },
};

export const EMAIL_TEMPLATE_KEYS: readonly (keyof EmailTemplateConfig)[] = [
  "subjectTemplate",
  "reminderSubjectTemplate",
  "heading",
  "introBody",
  "ctaLabel",
  "logoUrl",
  "accentColor",
  "showProductThumbnails",
  "showQuickStarLinks",
];

export const EMAIL_PLACEHOLDERS = ["storeName", "productTitle"] as const;
type Placeholder = (typeof EMAIL_PLACEHOLDERS)[number];

const PLACEHOLDER = /\{\{\s*(\w+)\s*\}\}/g;
const HEX_COLOR = /^#[0-9A-Fa-f]{6}$/;
const MAX_LOGO_URL = 2048;

export type EmailCopyProblem = "length" | "control" | "markup" | "placeholder" | "rating_gated";

export function emailCopyProblem(field: EmailTextField, text: string): EmailCopyProblem | null {
  const { max, multiline } = EMAIL_TEXT_FIELDS[field];
  if (text.trim().length < 1 || text.length > max) return "length";
  const control = multiline ? text.replaceAll("\n", "") : text;
  if (/\p{Cc}/u.test(control)) return "control";
  if (/<\/?[a-z!]/i.test(text)) return "markup";
  for (const match of text.matchAll(PLACEHOLDER)) {
    if (!(EMAIL_PLACEHOLDERS as readonly string[]).includes(match[1]!)) return "placeholder";
  }
  if (isRatingGatedCopy(text)) return "rating_gated";
  return null;
}

export const EMAIL_COPY_PROBLEM_MESSAGES: Readonly<Record<EmailCopyProblem, string>> = {
  length: "is empty or too long",
  control: "contains control characters",
  markup: "must be plain text without HTML",
  placeholder: "may use only {{storeName}} and {{productTitle}}",
  rating_gated: "must invite honest reviews and never ask for or reward a particular rating",
};

/** A normalized `https:` URL, or null. Refuses other schemes, userinfo, fragments and controls. */
export function safeHttpsUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length > MAX_LOGO_URL || /[\p{Cc}\s]/u.test(value)) {
    return null;
  }
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.hash) {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

export function isEmailAccentColor(value: unknown): value is EmailAccentColor {
  return typeof value === "string" && HEX_COLOR.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Strict parse for the profile and config boundaries. `undefined` keeps `base`, `null` clears the
 * template (the mailer then uses the defaults), and a partial object merges onto `base`.
 */
export function parseEmailTemplate(
  raw: unknown,
  base: EmailTemplateConfig | undefined,
  label: string,
  issues: string[],
): EmailTemplateConfig | undefined {
  if (raw === undefined) return base;
  if (raw === null) return undefined;
  if (!isRecord(raw)) {
    issues.push(`${label} must be an object or null`);
    return base;
  }
  for (const key of Object.keys(raw)) {
    if (!(EMAIL_TEMPLATE_KEYS as readonly string[]).includes(key)) {
      issues.push(`${label}.unknown key: ${key}`);
    }
  }
  const from = base ?? DEFAULT_EMAIL_TEMPLATE;
  const pick = <K extends keyof EmailTemplateConfig>(key: K): unknown =>
    raw[key] === undefined ? from[key] : raw[key];

  const text = (field: EmailTextField): string => {
    const value = pick(field);
    if (typeof value !== "string") {
      issues.push(`${label}.${field} must be a string`);
      return from[field];
    }
    const problem = emailCopyProblem(field, value);
    if (problem) issues.push(`${label}.${field} ${EMAIL_COPY_PROBLEM_MESSAGES[problem]}`);
    return value.trim();
  };
  const flag = (field: "showProductThumbnails" | "showQuickStarLinks"): boolean => {
    const value = pick(field);
    if (typeof value === "boolean") return value;
    issues.push(`${label}.${field} must be boolean`);
    return from[field];
  };

  const rawLogo = pick("logoUrl");
  let logoUrl: string | null = null;
  if (rawLogo !== null) {
    logoUrl = safeHttpsUrl(rawLogo);
    if (logoUrl === null) {
      issues.push(
        `${label}.logoUrl must be null or an https:// URL without credentials or fragment`,
      );
    }
  }
  const rawAccent = pick("accentColor");
  let accentColor = from.accentColor;
  if (isEmailAccentColor(rawAccent)) accentColor = rawAccent.toUpperCase() as EmailAccentColor;
  else issues.push(`${label}.accentColor must be a #RRGGBB hex color`);

  const parsed: EmailTemplateConfig = {
    subjectTemplate: text("subjectTemplate"),
    reminderSubjectTemplate: text("reminderSubjectTemplate"),
    heading: text("heading"),
    introBody: text("introBody"),
    ctaLabel: text("ctaLabel"),
    logoUrl,
    accentColor,
    showProductThumbnails: flag("showProductThumbnails"),
    showQuickStarLinks: flag("showQuickStarLinks"),
  };
  if (assembledEmailCopyIsRatingGated(parsed)) {
    issues.push(`${label} combines across fields to ask for or reward a particular rating`);
  }
  return parsed;
}

export interface VisibleEmailFields {
  readonly storeName?: string | null;
  readonly subject: string;
  readonly reminderSubject?: string | null;
  readonly heading: string;
  readonly introBody: string;
  readonly ctaLabel: string;
  readonly itemTitles?: readonly string[];
  readonly incentiveDisclosure?: string | null;
  readonly postalAddress?: string | null;
}

function cleanVisibleField(value: string | null | undefined): string {
  return value ? value.replace(/[\p{Cc}\s]+/gu, " ").trim() : "";
}

/**
 * Canonical customer-visible reading sequences for a review request email after placeholder
 * substitution. Every surface (profile parse, Config v1 validation, stored normalization, Studio
 * editor, email preview/test-send, and final HTML/text rendering) checks these exact sequences
 * instead of maintaining separate hand-picked field pairs.
 */
export function visibleEmailCopySequences(fields: VisibleEmailFields): readonly string[] {
  const store = cleanVisibleField(fields.storeName);
  const subject = cleanVisibleField(fields.subject);
  const reminder = cleanVisibleField(fields.reminderSubject);
  const heading = cleanVisibleField(fields.heading);
  const intro = cleanVisibleField(fields.introBody);
  const cta = cleanVisibleField(fields.ctaLabel);
  const disclosure = cleanVisibleField(fields.incentiveDisclosure);
  const postal = cleanVisibleField(fields.postalAddress);
  const itemTitles = (fields.itemTitles ?? []).map(cleanVisibleField).filter(Boolean);

  // Reading tracks matching actual customer visibility:
  // 1. Inbox preview lines (From -> Subject -> Preheader, and Subject -> Preheader)
  // 2. Full header -> subject -> body transition (From -> Subject -> Heading -> Intro -> CTA -> Disclosure)
  // 3. Rendered email body top-to-bottom (Header -> Heading -> Intro -> [Items] -> CTA -> Disclosure)
  // 4. Direct sender-to-body/CTA/disclosure scan (when logo or short neutral heading separates them)
  // Postal address is checked individually (footer boilerplate sits between CTA/disclosure and postal).
  const subjectHasStore = Boolean(store && subject.includes(store));
  const reminderHasStore = Boolean(store && reminder.includes(store));
  const tracks: readonly (readonly string[])[] = [
    ...(subjectHasStore ? [] : [[store, subject, intro]]),
    [subject, intro],
    ...(subjectHasStore ? [] : [[store, subject, heading, intro, cta, disclosure]]),
    ...(reminder
      ? [
          ...(reminderHasStore ? [] : [[store, reminder, intro]]),
          [reminder, intro],
          ...(reminderHasStore ? [] : [[store, reminder, heading, intro, cta, disclosure]]),
        ]
      : []),
    [store, heading, intro, cta, disclosure],
    [subject, heading, intro, cta, disclosure],
    ...(reminder ? [[reminder, heading, intro, cta, disclosure]] : []),
    [store, intro],
    [store, cta],
    [store, disclosure],
    [subject, cta],
    ...(reminder ? [[reminder, cta]] : []),
    [heading, cta],
    // Direct authored-field + disclosure pairs (even when CTA sits between them in the layout)
    ...(disclosure
      ? [
          [subject, disclosure],
          ...(reminder ? [[reminder, disclosure]] : []),
          [heading, disclosure],
          [intro, disclosure],
        ]
      : []),
    // Catalog item titles are rendered in their own product list and sanitized individually;
    // keep them in separate tracks so ordinary product names ("Kettle", "Monday Mug") never fuse
    // into merchant-authored intro copy during cross-field assembly checks.
    ...itemTitles.map((title) => [title]),
    ...(postal ? [[postal]] : []),
  ];

  const out: string[] = [];
  const seen = new Set<string>();
  const add = (text: string) => {
    if (text && !seen.has(text)) {
      seen.add(text);
      out.push(text);
    }
  };
  // Merchant fields join with a space; the system disclosure always starts its own block.
  const join = (left: string, right: string) =>
    right === disclosure ? joinDisclosureBlock(left, right) : joinVisibleFieldPair(left, right);
  for (const track of tracks) {
    const nonEmpty = track.filter(Boolean);
    for (let start = 0; start < nonEmpty.length; start++) {
      let joined = nonEmpty[start]!;
      add(joined);
      for (let end = start + 1; end < nonEmpty.length; end++) {
        joined = join(joined, nonEmpty[end]!);
        add(joined);
      }
    }
  }
  return out;
}

/**
 * Checks whether the assembled merchant-authored email copy (every contiguous slice along each
 * customer-visible reading track, with actual `storeName`/`productTitle` substituted when supplied)
 * asks for or rewards a particular rating.
 */
export function assembledEmailCopyIsRatingGated(
  template: Pick<
    EmailTemplateConfig,
    "subjectTemplate" | "reminderSubjectTemplate" | "heading" | "introBody" | "ctaLabel"
  >,
  storeName?: string | null,
  productTitle?: string | null,
  incentiveDisclosure?: string | null,
  postalAddress?: string | null,
  itemTitles?: readonly string[],
): boolean {
  const cleanStore = storeName?.trim() || "";
  const vars = {
    storeName: cleanStore || "our store",
    productTitle: productTitle?.trim() || "the product",
  };
  const sequences = visibleEmailCopySequences({
    storeName: cleanStore || null,
    subject: fillPlaceholders(template.subjectTemplate, vars),
    reminderSubject: fillPlaceholders(template.reminderSubjectTemplate, vars),
    heading: fillPlaceholders(template.heading, vars),
    introBody: fillPlaceholders(template.introBody, vars),
    ctaLabel: fillPlaceholders(template.ctaLabel, vars),
    ...(itemTitles && itemTitles.length > 0 ? { itemTitles } : {}),
    incentiveDisclosure: incentiveDisclosure?.trim() || null,
    postalAddress: postalAddress?.trim() || null,
  });
  return sequences.some((candidate) => isRatingGatedCopy(candidate));
}

/**
 * Lenient read for stored JSON that skipped the strict parse: each invalid or missing field falls
 * back to its default, so rendering never fails and never trusts an unchecked value.
 */
export function resolveEmailTemplate(raw: unknown): EmailTemplateConfig {
  if (!isRecord(raw)) return DEFAULT_EMAIL_TEMPLATE;
  const text = (field: EmailTextField): string => {
    const value = raw[field];
    if (field === "reminderSubjectTemplate" && value === LEGACY_REMINDER_SUBJECT)
      return DEFAULT_REMINDER_SUBJECT;
    return typeof value === "string" && emailCopyProblem(field, value) === null
      ? value.trim()
      : DEFAULT_EMAIL_TEMPLATE[field];
  };
  const flag = (field: "showProductThumbnails" | "showQuickStarLinks"): boolean =>
    typeof raw[field] === "boolean" ? (raw[field] as boolean) : DEFAULT_EMAIL_TEMPLATE[field];
  const resolved: EmailTemplateConfig = {
    subjectTemplate: text("subjectTemplate"),
    reminderSubjectTemplate: text("reminderSubjectTemplate"),
    heading: text("heading"),
    introBody: text("introBody"),
    ctaLabel: text("ctaLabel"),
    logoUrl: safeHttpsUrl(raw.logoUrl),
    accentColor: isEmailAccentColor(raw.accentColor)
      ? (raw.accentColor.toUpperCase() as EmailAccentColor)
      : DEFAULT_EMAIL_TEMPLATE.accentColor,
    showProductThumbnails: flag("showProductThumbnails"),
    showQuickStarLinks: flag("showQuickStarLinks"),
  };
  if (assembledEmailCopyIsRatingGated(resolved)) {
    return {
      ...resolved,
      subjectTemplate: DEFAULT_EMAIL_TEMPLATE.subjectTemplate,
      reminderSubjectTemplate: DEFAULT_EMAIL_TEMPLATE.reminderSubjectTemplate,
      heading: DEFAULT_EMAIL_TEMPLATE.heading,
      introBody: DEFAULT_EMAIL_TEMPLATE.introBody,
      ctaLabel: DEFAULT_EMAIL_TEMPLATE.ctaLabel,
    };
  }
  return resolved;
}

const HTML_ESCAPES: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch] ?? ch);
}

/** Replaces known placeholders with plain values. Unknown ones stay as typed. Never evaluates. */
export function fillPlaceholders(
  template: string,
  values: Readonly<Record<Placeholder, string>>,
): string {
  return template.replace(PLACEHOLDER, (whole, name: string) =>
    Object.hasOwn(values, name) ? values[name as Placeholder] : whole,
  );
}

/** Black or white text, whichever reads better on `accent` (WCAG relative luminance). */
export function contrastText(accent: EmailAccentColor): "#FFFFFF" | "#111827" {
  const channel = (offset: number) => {
    const c = Number.parseInt(accent.slice(offset, offset + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  const luminance = 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
  return luminance > 0.4 ? "#111827" : "#FFFFFF";
}

/**
 * The hosted form address for one product, optionally with a rating pre-selected. Every rating
 * 1..5 builds the same address with a different `rating`, so no star is routed anywhere else.
 */
export function itemReviewUrl(collectUrl: string, productId: string, rating?: number): string {
  const sep = collectUrl.includes("?") ? "&" : "?";
  const base = `${collectUrl}${sep}productId=${encodeURIComponent(productId)}`;
  return rating === undefined ? base : `${base}&rating=${rating}`;
}

export const QUICK_RATINGS = [1, 2, 3, 4, 5] as const;

export interface EmailItem {
  readonly productId: string;
  readonly title: string;
  readonly imageUrl: string | null;
}

/** The token-free hosted form page that previews and test sends link to. Submissions are off. */
export const PREVIEW_COLLECT_PATH = "/v1/collect/preview";

/** The anonymous example page cannot look up a store default. Carry the rendered language. */
export function previewCollectPath(locale: Locale = DEFAULT_LOCALE): string {
  return `${PREVIEW_COLLECT_PATH}?lang=${locale}`;
}

/** The order shown in previews and test sends. No real order, token or customer is involved. */
export const SAMPLE_EMAIL_ITEMS: readonly EmailItem[] = [
  { productId: "sample-1", title: "Sample product", imageUrl: null },
  { productId: "sample-2", title: "Another sample product", imageUrl: null },
];

export interface ReviewRequestEmailInput {
  /** Absent means the defaults. Stored values are re-checked before use. */
  readonly template: EmailTemplateConfig | undefined;
  /** The second reminder says "Last reminder" unless the merchant set a custom reminder subject. */
  readonly step: RequestStep;
  readonly storeName: string;
  /** The hosted form for the order: `/v1/collect/:token`, or a preview address. */
  readonly collectUrl: string;
  readonly items: readonly EmailItem[];
  /**
   * The enabled incentive program's FTC disclosure, or null when no reward is offered. With a
   * reward, copy outside the vetted catalog is replaced (`authoritativeEmailTemplateForOffer`).
   */
  readonly incentiveDisclosure: string | null;
  /** Optional reward type so any fallback disclosure matches the offered reward accurately. */
  readonly incentiveRewardType?: string | null;
  /**
   * The offered program's reward facts. When present they normalize the disclosure and shape any
   * fallback, so the reward value and the photo or video requirement survive it.
   */
  readonly incentiveFacts?: IncentiveDisclosureFacts | null;
  readonly postalAddress: string | null;
  /** A page where the recipient can unsubscribe. Null renders an inert link (previews). */
  readonly unsubscribeUrl: string | null;
  /**
   * The email's language. Absent means English. Copy the merchant left at the English default is
   * shown in this language; copy the merchant wrote is sent as written.
   */
  readonly locale?: Locale;
}

export interface RenderedEmail {
  readonly subject: string;
  readonly html: string;
  readonly text: string;
}

const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const INK = "#1C1917";
const BODY_INK = "#44403C";
const MUTED = "#78716C";
const LINE = "#E7E5E4";
const CANVAS = "#F5F5F4";

function oneLine(text: string): string {
  return text.replace(/[\p{Cc}\s]+/gu, " ").trim();
}

/** Only http(s) links reach an `href`; anything else becomes an inert `#`. */
function safeHref(url: string | null): string {
  if (url === null) return "#";
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? url : "#";
  } catch {
    return "#";
  }
}

function paragraphsHtml(text: string): string {
  return text
    .split(/\n{2,}/)
    .map((block) => block.trim())
    .filter(Boolean)
    .map(
      (block) =>
        `<p style="margin:0 0 12px;">${block.split("\n").map(escapeHtml).join("<br>")}</p>`,
    )
    .join("");
}

function headerRow(t: EmailTemplateConfig, storeName: string): string {
  const inner = t.logoUrl
    ? `<img src="${escapeHtml(t.logoUrl)}" alt="${escapeHtml(storeName)}" height="40" style="display:block;height:40px;max-width:200px;border:0;outline:none;">`
    : `<span style="font-family:${FONT};font-size:18px;line-height:24px;font-weight:600;color:${INK};">${escapeHtml(storeName)}</span>`;
  return `<tr><td align="center" style="padding:28px 32px 0;">${inner}</td></tr>`;
}

function ctaRow(t: EmailTemplateConfig, href: string): string {
  const color = contrastText(t.accentColor);
  return `<tr><td align="center" style="padding:8px 32px 28px;">
<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td bgcolor="${t.accentColor}" style="border-radius:8px;background:${t.accentColor};">
<a href="${escapeHtml(href)}" style="display:inline-block;padding:14px 28px;font-family:${FONT};font-size:16px;line-height:20px;font-weight:600;color:${color};text-decoration:none;border-radius:8px;">${escapeHtml(t.ctaLabel)}</a>
</td></tr></table>
</td></tr>`;
}

/** Table cell padding with the "start" edge on the reading side: left in LTR, right in RTL. */
function px(n: number): string {
  return n === 0 ? "0" : `${n}px`;
}

function edgePadding(dir: TextDirection, vertical: number, start: number, end: number): string {
  return dir === "rtl"
    ? `${px(vertical)} ${px(start)} ${px(vertical)} ${px(end)}`
    : `${px(vertical)} ${px(end)} ${px(vertical)} ${px(start)}`;
}

function starsHtml(
  t: EmailTemplateConfig,
  s: EmailStrings,
  dir: TextDirection,
  collectUrl: string,
  productId: string,
): string {
  const gap = dir === "rtl" ? "0 0 0 2px" : "0 2px 0 0";
  const stars = QUICK_RATINGS.map((rating) => {
    const label = escapeHtml(formatMessage(s.starTitle, { rating }));
    return `<a href="${escapeHtml(safeHref(itemReviewUrl(collectUrl, productId, rating)))}" title="${label}" aria-label="${label}" style="display:inline-block;padding:${gap};font-size:22px;line-height:32px;color:${t.accentColor};text-decoration:none;">&#9734;</a>`;
  }).join("");
  return `<div style="margin:6px 0 0;white-space:nowrap;">${stars}</div>`;
}

function itemRow(
  t: EmailTemplateConfig,
  s: EmailStrings,
  dir: TextDirection,
  collectUrl: string,
  item: EmailItem,
): string {
  const image = t.showProductThumbnails ? safeHttpsUrl(item.imageUrl) : null;
  const thumb = image
    ? `<td width="44" valign="top" style="padding:${edgePadding(dir, 10, 12, 0)};width:44px;"><img src="${escapeHtml(image)}" alt="" width="44" height="44" style="display:block;width:44px;height:44px;border-radius:8px;border:0;object-fit:cover;"></td>`
    : "";
  const action = t.showQuickStarLinks
    ? starsHtml(t, s, dir, collectUrl, item.productId)
    : `<p style="margin:6px 0 0;font-size:14px;line-height:20px;"><a href="${escapeHtml(safeHref(itemReviewUrl(collectUrl, item.productId)))}" style="color:${t.accentColor};font-weight:600;">${escapeHtml(s.reviewItem)}</a></p>`;
  return `<tr><td style="padding:0 20px 12px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border:1px solid ${LINE};border-radius:10px;border-collapse:separate;">
<tr>${thumb}<td valign="top" style="padding:10px 12px;font-family:${FONT};">
<p style="margin:0;font-size:15px;line-height:20px;font-weight:600;color:${INK};">${escapeHtml(item.title)}</p>${action}
</td></tr></table>
</td></tr>`;
}

function disclosureRow(title: string, disclosure: string): string {
  return `<tr><td style="padding:12px 32px 4px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#FAFAF9;border:1px solid ${LINE};border-radius:8px;border-collapse:separate;">
<tr><td style="padding:12px 16px;font-family:${FONT};font-size:13px;line-height:18px;color:${BODY_INK};">
<strong style="color:${INK};">${escapeHtml(title)}</strong><br>${escapeHtml(disclosure)}
</td></tr></table>
</td></tr>`;
}

function footerRow(
  s: EmailStrings,
  storeName: string,
  unsubscribeHref: string,
  postal: string,
): string {
  return `<tr><td style="padding:20px 32px 28px;border-top:1px solid ${LINE};font-family:${FONT};font-size:12px;line-height:18px;color:${MUTED};">
${escapeHtml(formatMessage(s.receivingBecause, { store: storeName }))} <a href="${escapeHtml(unsubscribeHref)}" style="color:${MUTED};text-decoration:underline;">${escapeHtml(s.unsubscribe)}</a><br>${escapeHtml(postal)}
</td></tr>`;
}

/** The localized default while the merchant's copy is still the English default. */
function copy(value: string, english: string, localized: string): string {
  return value === english ? localized : value;
}

export function renderReviewRequestEmail(input: ReviewRequestEmailInput): RenderedEmail {
  const locale = input.locale ?? DEFAULT_LOCALE;
  const facts = input.incentiveFacts ?? null;
  const rawDisclosure = input.incentiveDisclosure?.trim() || null;
  const t = authoritativeEmailTemplateForOffer(
    resolveEmailTemplate(input.template),
    locale,
    rawDisclosure !== null || facts !== null,
  );
  const dir = localeDirection(locale);
  const s = EMAIL_STRINGS[locale];
  const rawStoreName = oneLine(input.storeName);
  let storeName = rawStoreName && !isRatingGatedCopy(rawStoreName) ? rawStoreName : s.fallbackStore;
  let safeItems: readonly EmailItem[] = input.items.map((item) => ({
    ...item,
    title: safeProductDisplayTitle(item.title, s.fallbackProduct),
  }));
  const values = {
    storeName,
    productTitle: safeItems[0]?.title || s.fallbackProduct,
  };
  const safeValues = {
    storeName: s.fallbackStore,
    productTitle: s.fallbackProduct,
  };
  const safeRendered = (rendered: string, fallbackTemplate: string): string => {
    if (!isRatingGatedCopy(rendered)) return rendered;
    const withValues = fillPlaceholders(fallbackTemplate, values);
    return isRatingGatedCopy(withValues)
      ? fillPlaceholders(fallbackTemplate, safeValues)
      : withValues;
  };
  // The second reminder says "Last reminder" while the merchant keeps the default reminder subject.
  const defaultSubjectTemplate =
    input.step === "first"
      ? s.subject
      : input.step === "reminder_2"
        ? s.lastReminderSubject
        : s.reminderSubject;
  const subjectTemplate =
    input.step === "first"
      ? copy(t.subjectTemplate, DEFAULT_EMAIL_TEMPLATE.subjectTemplate, s.subject)
      : copy(t.reminderSubjectTemplate, DEFAULT_REMINDER_SUBJECT, defaultSubjectTemplate);
  let subject = oneLine(
    safeRendered(fillPlaceholders(subjectTemplate, values), defaultSubjectTemplate),
  ).slice(0, 200);
  let heading = safeRendered(
    fillPlaceholders(copy(t.heading, DEFAULT_EMAIL_TEMPLATE.heading, s.heading), values),
    s.heading,
  );
  let intro = safeRendered(
    fillPlaceholders(copy(t.introBody, DEFAULT_EMAIL_TEMPLATE.introBody, s.intro), values),
    s.intro,
  );
  let cta = safeRendered(
    fillPlaceholders(copy(t.ctaLabel, DEFAULT_EMAIL_TEMPLATE.ctaLabel, s.cta), values),
    s.cta,
  );
  let disclosure = rawDisclosure
    ? normalizeIncentiveDisclosureForReward(rawDisclosure, facts ?? input.incentiveRewardType)
    : null;
  const rawPostal = input.postalAddress?.trim() || "";
  const postal = rawPostal && !isRatingGatedCopy(rawPostal) ? rawPostal : s.postalMissing;
  const checkVisible = () =>
    visibleEmailCopySequences({
      storeName,
      subject,
      heading,
      introBody: intro,
      ctaLabel: cta,
      itemTitles: safeItems.map((item) => item.title),
      incentiveDisclosure: disclosure,
      postalAddress: postal,
    }).some((part) => isRatingGatedCopy(part));
  if (checkVisible()) {
    const fallbackWith = (tpl: string) => {
      const rendered = fillPlaceholders(tpl, values);
      return isRatingGatedCopy(rendered) ? fillPlaceholders(tpl, safeValues) : rendered;
    };
    const replaceTemplates = () => {
      subject = oneLine(fallbackWith(defaultSubjectTemplate)).slice(0, 200);
      heading = fallbackWith(s.heading);
      intro = fallbackWith(s.intro);
      cta = fallbackWith(s.cta);
    };
    const replaceItems = () => {
      safeItems = safeItems.map((item) => ({ ...item, title: s.fallbackProduct }));
    };
    const replaceStore = () => {
      storeName = s.fallbackStore;
      subject = oneLine(fillPlaceholders(defaultSubjectTemplate, safeValues)).slice(0, 200);
      heading = fillPlaceholders(s.heading, safeValues);
      intro = fillPlaceholders(s.intro, safeValues);
      cta = fillPlaceholders(s.cta, safeValues);
    };
    const replaceDisclosure = () => {
      if (disclosure)
        disclosure = renderFallbackIncentiveDisclosure(facts, input.incentiveRewardType);
    };
    // A catalog disclosure states the reward and any media requirement, so a store or product name
    // that collides with it is replaced first; only legacy prose is replaced before them.
    const steps =
      disclosure && isCatalogIncentiveDisclosure(disclosure)
        ? [replaceTemplates, replaceItems, replaceStore, replaceDisclosure]
        : [replaceTemplates, replaceDisclosure, replaceItems, replaceStore];
    for (const step of steps) {
      if (!checkVisible()) break;
      step();
    }
  }
  const filled: EmailTemplateConfig = { ...t, ctaLabel: cta };
  const collectHref = safeHref(input.collectUrl);
  const unsubscribeHref = safeHref(input.unsubscribeUrl);

  const html = `<!doctype html>
<html lang="${locale}" dir="${dir}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="x-apple-disable-message-reformatting">
<title>${escapeHtml(subject)}</title>
</head>
<body style="margin:0;padding:0;background:${CANVAS};">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;">${escapeHtml(oneLine(intro))}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${CANVAS};">
<tr><td align="center" style="padding:24px 12px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:600px;background:#FFFFFF;border:1px solid ${LINE};border-radius:12px;border-collapse:separate;">
${headerRow(t, storeName)}
<tr><td align="center" style="padding:20px 32px 8px;font-family:${FONT};"><h1 style="margin:0;font-size:24px;line-height:32px;font-weight:700;color:${INK};">${escapeHtml(heading)}</h1></td></tr>
<tr><td align="center" style="padding:0 32px 8px;font-family:${FONT};font-size:16px;line-height:24px;color:${BODY_INK};">${paragraphsHtml(intro)}</td></tr>
${safeItems.map((item) => itemRow(t, s, dir, input.collectUrl, item)).join("\n")}
${ctaRow(filled, collectHref)}
${disclosure ? disclosureRow(s.rewardTitle, disclosure) : ""}
<tr><td style="padding:16px 0 0;"></td></tr>
${footerRow(s, storeName, unsubscribeHref, postal)}
</table>
</td></tr>
</table>
</body>
</html>`;

  const lines = [
    heading.trim(),
    "",
    intro.trim(),
    "",
    ...safeItems.flatMap((item) => [
      "",
      `${oneLine(item.title)}: ${safeHref(itemReviewUrl(input.collectUrl, item.productId))}`,
    ]),
    "",
    `${cta.trim()}: ${collectHref}`,
    ...(disclosure ? ["", `${s.rewardTitle}: ${disclosure}`] : []),
    "",
    "--",
    formatMessage(s.receivingBecause, { store: storeName }),
    `${s.unsubscribe}: ${unsubscribeHref}`,
    postal,
  ];
  return { subject, html, text: `${lines.join("\n")}\n` };
}

/**
 * The languages the solicitation guard reads natively (`isRatingGatedCopy`), so every vetted
 * template is checked in the language it is written in.
 */
export const VETTED_SOLICITATION_LOCALES = [
  "en",
  "es",
  "fr",
  "de",
  "pt",
  "it",
  "nl",
] as const satisfies readonly Locale[];
export type VettedSolicitationLocale = (typeof VETTED_SOLICITATION_LOCALES)[number];

export const VETTED_SOLICITATION_PRESET_IDS = [
  "honest_feedback",
  "thank_you",
  "quick_check_in",
] as const;
export type VettedSolicitationPresetId = (typeof VETTED_SOLICITATION_PRESET_IDS)[number];

/** Review-request copy for one locale and preset: every email text field and the SMS body. */
export interface VettedSolicitationCopy extends Pick<EmailTemplateConfig, EmailTextField> {
  /** SMS body; uses only `{{storeName}}` and the required `{{link}}`. */
  readonly smsTemplate: string;
}

/**
 * The closed catalog of rating-neutral review requests (FTC 16 CFR 465): each asks for an honest
 * review of the order and names no rating, sentiment, reward condition or referral, so a merchant
 * or agent composes request copy in any supported language by choosing a locale and a preset
 * instead of writing free-form text. Incentive disclosures come only from structured reward facts
 * (`renderStructuredIncentiveDisclosure`). Translations need native review before launch.
 */
export const VETTED_SOLICITATION_TEMPLATES: Readonly<
  Record<
    VettedSolicitationLocale,
    Readonly<Record<VettedSolicitationPresetId, VettedSolicitationCopy>>
  >
> = {
  en: {
    honest_feedback: {
      subjectTemplate: "How was your order from {{storeName}}?",
      reminderSubjectTemplate: "A quick reminder to review your order from {{storeName}}",
      heading: "How did we do?",
      introBody:
        "Thanks for shopping with {{storeName}}. Your honest opinion of your recent order helps other shoppers choose.",
      ctaLabel: "Write a review",
      smsTemplate: "{{storeName}}: How was your order? Share your honest review: {{link}}",
    },
    thank_you: {
      subjectTemplate: "Thank you for your order from {{storeName}}",
      reminderSubjectTemplate: "Reminder: share your experience with {{storeName}}",
      heading: "Thank you for your order",
      introBody:
        "We hope you are enjoying {{productTitle}}. Whenever you are ready, share your honest experience, whatever it is.",
      ctaLabel: "Share your experience",
      smsTemplate: "Thanks for shopping with {{storeName}}. Share your honest experience: {{link}}",
    },
    quick_check_in: {
      subjectTemplate: "{{storeName}}: a quick question about your order",
      reminderSubjectTemplate: "Got a minute? Your opinion of {{storeName}}",
      heading: "A quick question",
      introBody:
        "How is your order working out so far? A few honest words help other shoppers choose.",
      ctaLabel: "Leave a review",
      smsTemplate: "{{storeName}}: How is your order going? Leave your honest review: {{link}}",
    },
  },
  es: {
    honest_feedback: {
      subjectTemplate: "¿Qué tal tu pedido de {{storeName}}?",
      reminderSubjectTemplate:
        "Un recordatorio: cuéntanos qué te pareció tu pedido de {{storeName}}",
      heading: "¿Qué te pareció?",
      introBody:
        "Gracias por comprar en {{storeName}}. Tu opinión sincera sobre tu pedido reciente ayuda a otros compradores a decidir.",
      ctaLabel: "Escribir una reseña",
      smsTemplate: "{{storeName}}: ¿Qué tal tu pedido? Comparte tu opinión sincera: {{link}}",
    },
    thank_you: {
      subjectTemplate: "Gracias por tu pedido de {{storeName}}",
      reminderSubjectTemplate: "Recordatorio: comparte tu experiencia con {{storeName}}",
      heading: "Gracias por tu pedido",
      introBody:
        "Esperamos que disfrutes de {{productTitle}}. Cuando quieras, comparte tu experiencia sincera, sea cual sea.",
      ctaLabel: "Compartir mi experiencia",
      smsTemplate:
        "Gracias por comprar en {{storeName}}. Cuando quieras, comparte tu experiencia sincera: {{link}}",
    },
    quick_check_in: {
      subjectTemplate: "{{storeName}}: una pregunta rápida sobre tu pedido",
      reminderSubjectTemplate: "¿Tienes un minuto? Tu opinión sobre {{storeName}}",
      heading: "Una pregunta rápida",
      introBody:
        "¿Qué tal va tu pedido hasta ahora? Unas palabras sinceras ayudan a otros compradores a elegir.",
      ctaLabel: "Dejar una reseña",
      smsTemplate: "{{storeName}}: ¿Qué tal va tu pedido? Deja tu reseña sincera: {{link}}",
    },
  },
  fr: {
    honest_feedback: {
      subjectTemplate: "Comment s'est passée votre commande chez {{storeName}} ?",
      reminderSubjectTemplate:
        "Petit rappel : donnez votre avis sur votre commande chez {{storeName}}",
      heading: "Qu'en avez-vous pensé ?",
      introBody:
        "Merci d'avoir commandé chez {{storeName}}. Votre avis sincère sur votre commande aide d'autres clients à choisir.",
      ctaLabel: "Écrire un avis",
      smsTemplate:
        "{{storeName}} : Comment s'est passée votre commande ? Donnez votre avis sincère : {{link}}",
    },
    thank_you: {
      subjectTemplate: "Merci pour votre commande chez {{storeName}}",
      reminderSubjectTemplate: "Rappel : partagez votre expérience avec {{storeName}}",
      heading: "Merci pour votre commande",
      introBody:
        "Nous espérons que {{productTitle}} vous plaît. Quand vous le souhaitez, partagez votre expérience sincère, quelle qu'elle soit.",
      ctaLabel: "Partager mon expérience",
      smsTemplate:
        "Merci pour votre commande chez {{storeName}}. Partagez votre expérience sincère : {{link}}",
    },
    quick_check_in: {
      subjectTemplate: "{{storeName}} : une petite question sur votre commande",
      reminderSubjectTemplate: "Une minute ? Votre avis sur {{storeName}}",
      heading: "Une petite question",
      introBody:
        "Comment se passe votre commande jusqu'ici ? Quelques mots sincères aident d'autres clients à choisir.",
      ctaLabel: "Laisser un avis",
      smsTemplate:
        "{{storeName}} : Comment se passe votre commande ? Laissez votre avis sincère : {{link}}",
    },
  },
  de: {
    honest_feedback: {
      subjectTemplate: "Wie war deine Bestellung bei {{storeName}}?",
      reminderSubjectTemplate: "Kurze Erinnerung: Bewerte deine Bestellung bei {{storeName}}",
      heading: "Wie war es?",
      introBody:
        "Danke für deinen Einkauf bei {{storeName}}. Deine ehrliche Meinung zu deiner Bestellung hilft anderen bei der Wahl.",
      ctaLabel: "Bewertung schreiben",
      smsTemplate:
        "{{storeName}}: Wie war deine Bestellung? Teile deine ehrliche Bewertung: {{link}}",
    },
    thank_you: {
      subjectTemplate: "Danke für deine Bestellung bei {{storeName}}",
      reminderSubjectTemplate: "Erinnerung: Teile deine Erfahrung mit {{storeName}}",
      heading: "Danke für deine Bestellung",
      introBody:
        "Wir hoffen, {{productTitle}} gefällt dir. Wann immer du möchtest, teile deine ehrliche Erfahrung, wie auch immer sie ausfällt.",
      ctaLabel: "Erfahrung teilen",
      smsTemplate:
        "Danke für deinen Einkauf bei {{storeName}}. Teile deine ehrliche Erfahrung: {{link}}",
    },
    quick_check_in: {
      subjectTemplate: "{{storeName}}: eine kurze Frage zu deiner Bestellung",
      reminderSubjectTemplate: "Hast du eine Minute? Deine Meinung zu {{storeName}}",
      heading: "Eine kurze Frage",
      introBody:
        "Wie gefällt dir deine Bestellung bisher? Ein paar ehrliche Worte helfen anderen bei der Wahl.",
      ctaLabel: "Bewertung abgeben",
      smsTemplate:
        "{{storeName}}: Wie gefällt dir deine Bestellung? Gib deine ehrliche Bewertung ab: {{link}}",
    },
  },
  pt: {
    honest_feedback: {
      subjectTemplate: "Como foi o seu pedido na {{storeName}}?",
      reminderSubjectTemplate: "Um lembrete rápido: avalie o seu pedido na {{storeName}}",
      heading: "O que você achou?",
      introBody:
        "Obrigado por comprar na {{storeName}}. A sua opinião sincera sobre o seu pedido recente ajuda outros clientes a escolher.",
      ctaLabel: "Escrever uma avaliação",
      smsTemplate:
        "{{storeName}}: Como foi o seu pedido? Compartilhe a sua avaliação sincera: {{link}}",
    },
    thank_you: {
      subjectTemplate: "Obrigado pelo seu pedido na {{storeName}}",
      reminderSubjectTemplate: "Lembrete: compartilhe a sua experiência com a {{storeName}}",
      heading: "Obrigado pelo seu pedido",
      introBody:
        "Esperamos que você esteja gostando de {{productTitle}}. Quando quiser, compartilhe a sua experiência sincera, seja ela qual for.",
      ctaLabel: "Compartilhar experiência",
      smsTemplate:
        "Obrigado por comprar na {{storeName}}. Compartilhe a sua experiência sincera: {{link}}",
    },
    quick_check_in: {
      subjectTemplate: "{{storeName}}: uma pergunta rápida sobre o seu pedido",
      reminderSubjectTemplate: "Tem um minuto? A sua opinião sobre a {{storeName}}",
      heading: "Uma pergunta rápida",
      introBody:
        "Como está o seu pedido até agora? Algumas palavras sinceras ajudam outros clientes a escolher.",
      ctaLabel: "Deixar uma avaliação",
      smsTemplate: "{{storeName}}: Como está o seu pedido? Deixe a sua avaliação sincera: {{link}}",
    },
  },
  it: {
    honest_feedback: {
      subjectTemplate: "Com'è andato il tuo ordine su {{storeName}}?",
      reminderSubjectTemplate: "Un breve promemoria: recensisci il tuo ordine su {{storeName}}",
      heading: "Cosa ne pensi?",
      introBody:
        "Grazie per aver acquistato su {{storeName}}. La tua opinione sincera sul tuo ordine recente aiuta altri clienti a scegliere.",
      ctaLabel: "Scrivi una recensione",
      smsTemplate:
        "{{storeName}}: Com'è andato il tuo ordine? Condividi la tua recensione sincera: {{link}}",
    },
    thank_you: {
      subjectTemplate: "Grazie per il tuo ordine su {{storeName}}",
      reminderSubjectTemplate: "Promemoria: condividi la tua esperienza con {{storeName}}",
      heading: "Grazie per il tuo ordine",
      introBody:
        "Speriamo che {{productTitle}} ti piaccia. Quando vuoi, condividi la tua esperienza sincera, qualunque essa sia.",
      ctaLabel: "Condividi la tua esperienza",
      smsTemplate:
        "Grazie per aver acquistato su {{storeName}}. Condividi la tua esperienza sincera: {{link}}",
    },
    quick_check_in: {
      subjectTemplate: "{{storeName}}: una domanda veloce sul tuo ordine",
      reminderSubjectTemplate: "Hai un minuto? La tua opinione su {{storeName}}",
      heading: "Una domanda veloce",
      introBody:
        "Come va il tuo ordine finora? Poche parole sincere aiutano altri clienti a scegliere.",
      ctaLabel: "Lascia una recensione",
      smsTemplate:
        "{{storeName}}: Come va il tuo ordine? Lascia la tua recensione sincera: {{link}}",
    },
  },
  nl: {
    honest_feedback: {
      subjectTemplate: "Hoe was je bestelling bij {{storeName}}?",
      reminderSubjectTemplate: "Even een herinnering: beoordeel je bestelling bij {{storeName}}",
      heading: "Wat vond je ervan?",
      introBody:
        "Bedankt voor je aankoop bij {{storeName}}. Je eerlijke mening over je recente bestelling helpt andere klanten kiezen.",
      ctaLabel: "Schrijf een review",
      smsTemplate: "{{storeName}}: Hoe was je bestelling? Deel je eerlijke review: {{link}}",
    },
    thank_you: {
      subjectTemplate: "Bedankt voor je bestelling bij {{storeName}}",
      reminderSubjectTemplate: "Herinnering: deel je ervaring met {{storeName}}",
      heading: "Bedankt voor je bestelling",
      introBody:
        "We hopen dat je blij bent met {{productTitle}}. Deel wanneer je wilt je eerlijke ervaring, hoe die ook is.",
      ctaLabel: "Deel je ervaring",
      smsTemplate: "Bedankt voor je aankoop bij {{storeName}}. Deel je eerlijke ervaring: {{link}}",
    },
    quick_check_in: {
      subjectTemplate: "{{storeName}}: een korte vraag over je bestelling",
      reminderSubjectTemplate: "Heb je even een minuut? Je mening over {{storeName}}",
      heading: "Een korte vraag",
      introBody:
        "Hoe bevalt je bestelling tot nu toe? Een paar eerlijke woorden helpen andere klanten kiezen.",
      ctaLabel: "Laat een review achter",
      smsTemplate:
        "{{storeName}}: Hoe bevalt je bestelling? Laat je eerlijke review achter: {{link}}",
    },
  },
};

export function isVettedSolicitationLocale(value: unknown): value is VettedSolicitationLocale {
  return (
    typeof value === "string" && (VETTED_SOLICITATION_LOCALES as readonly string[]).includes(value)
  );
}

export function isVettedSolicitationPresetId(value: unknown): value is VettedSolicitationPresetId {
  return (
    typeof value === "string" &&
    (VETTED_SOLICITATION_PRESET_IDS as readonly string[]).includes(value)
  );
}

export interface RenderedVettedSolicitation {
  readonly locale: VettedSolicitationLocale;
  readonly presetId: VettedSolicitationPresetId;
  /** Email text fields, placeholders intact, ready to merge into an `EmailTemplateConfig`. */
  readonly email: Pick<EmailTemplateConfig, EmailTextField>;
  readonly smsTemplate: string;
  /** The catalog disclosure for the reward facts, or null when no incentive is offered. */
  readonly incentiveDisclosure: string | null;
}

/**
 * Composes review-request copy from the vetted catalog and, when an incentive is offered, the
 * catalog disclosure for its structured reward facts. Nothing here takes free-form text, so the
 * result is rating-neutral by construction in every supported language, with or without a reward.
 */
export function renderVettedSolicitationTemplate(
  locale: VettedSolicitationLocale,
  presetId: VettedSolicitationPresetId,
  facts?: IncentiveDisclosureFacts | null,
): RenderedVettedSolicitation {
  const { smsTemplate, ...email } = VETTED_SOLICITATION_TEMPLATES[locale][presetId];
  return {
    locale,
    presetId,
    email,
    smsTemplate,
    incentiveDisclosure: facts ? renderStructuredIncentiveDisclosure(facts) : null,
  };
}

/** The preset a reward-bearing request falls back to when its copy is not vetted. */
export const STANDARD_VETTED_SOLICITATION_PRESET: VettedSolicitationPresetId = "honest_feedback";

type EmailProse = Pick<EmailTemplateConfig, EmailTextField>;

function emailProseKey(prose: EmailProse): string {
  const reminder = prose.reminderSubjectTemplate.trim();
  return [
    prose.subjectTemplate.trim(),
    reminder === LEGACY_REMINDER_SUBJECT ? DEFAULT_REMINDER_SUBJECT : reminder,
    prose.heading.trim(),
    prose.introBody.trim(),
    prose.ctaLabel.trim(),
  ].join("\u0000");
}

let vettedEmailProseKeys: ReadonlySet<string> | undefined;

/**
 * Every email copy set the product wrote: the default, its translation in each locale (which the
 * renderer substitutes for the default) and each vetted catalog preset.
 */
function vettedEmailProse(): ReadonlySet<string> {
  return (vettedEmailProseKeys ??= new Set([
    emailProseKey(DEFAULT_EMAIL_TEMPLATE),
    ...Object.values(EMAIL_STRINGS).map((s) =>
      emailProseKey({
        subjectTemplate: s.subject,
        reminderSubjectTemplate: s.reminderSubject,
        heading: s.heading,
        introBody: s.intro,
        ctaLabel: s.cta,
      }),
    ),
    ...VETTED_SOLICITATION_LOCALES.flatMap((locale) =>
      VETTED_SOLICITATION_PRESET_IDS.map((presetId) =>
        emailProseKey(renderVettedSolicitationTemplate(locale, presetId).email),
      ),
    ),
  ]));
}

/**
 * Whether every copy field of `template` is one product-written set: the default, a localized
 * default, or a vetted catalog preset. Fields from different sets, or any edited field, are not.
 */
export function isVettedEmailTemplate(template: EmailTemplateConfig): boolean {
  return vettedEmailProse().has(emailProseKey(template));
}

/**
 * The template a review request renders with. Without a reward the merchant's copy stands (the
 * solicitation guard still screens it). With a reward, only vetted copy may sit beside the offer:
 * a vetted template is kept, and any other has its copy fields replaced with the standard preset
 * for `locale` (the default for English and for locales outside the catalog, which the renderer
 * translates), so no merchant prose reaches a buyer next to a reward in any language. Logo,
 * accent color and layout switches are kept.
 */
export function authoritativeEmailTemplateForOffer(
  template: EmailTemplateConfig | undefined,
  locale: string | null | undefined,
  hasIncentive: boolean,
): EmailTemplateConfig {
  const base = template ?? DEFAULT_EMAIL_TEMPLATE;
  if (!hasIncentive || isVettedEmailTemplate(base)) return base;
  const prose: EmailProse =
    isVettedSolicitationLocale(locale) && locale !== DEFAULT_LOCALE
      ? renderVettedSolicitationTemplate(locale, STANDARD_VETTED_SOLICITATION_PRESET).email
      : DEFAULT_EMAIL_TEMPLATE;
  return {
    ...base,
    subjectTemplate: prose.subjectTemplate,
    reminderSubjectTemplate: prose.reminderSubjectTemplate,
    heading: prose.heading,
    introBody: prose.introBody,
    ctaLabel: prose.ctaLabel,
  };
}
