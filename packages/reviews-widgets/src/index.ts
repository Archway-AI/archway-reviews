// Self-contained: this package is packed and installed on its own (archway-shop, Hydrogen
// storefronts), so it must not import anything outside its own directory. The rich-snippet and
// SSR helpers below mirror the core rich-snippets module exactly; a parity test keeps them in step.

import {
  CAROUSEL_LABELS,
  RATING_LABELS,
  TRADITIONAL_CHINESE,
  WIDGET_STRINGS,
  fillWidgetTemplate,
  formatWidgetDecimal,
  formatWidgetNumber,
  isWidgetLocale,
  pluralizeWidget,
  resolveWidgetLocale,
  widgetDirection,
  widgetDisplayLocale,
  widgetLanguageName,
  type PluralForms,
  type WidgetDisplayLocale,
  type WidgetLocale,
  type WidgetStrings,
} from "./locales.ts";

export {
  WIDGET_LOCALES,
  WIDGET_STRINGS,
  isWidgetLocale,
  resolveWidgetLocale,
  widgetDirection,
  type PluralForms,
  type WidgetDirection,
  type WidgetLocale,
  type WidgetStrings,
} from "./locales.ts";

export interface WidgetReviewItem {
  readonly id: string;
  readonly subjectKind: "product" | "store";
  readonly productId: string | null;
  readonly rating: number;
  readonly title: string | null;
  readonly body: string;
  readonly authorName: string | null;
  readonly verifiedBuyer: boolean;
  readonly insiderLabel: string | null;
  readonly incentiveDisclosed: boolean;
  /** The visible incentive disclosure, for example the free-product text. Wins over the flag. */
  readonly incentiveDisclosure?: string | null;
  readonly language: string | null;
  readonly submittedAt: string;
  /**
   * Present only when the review was machine-translated. `title` and `body` then hold the
   * translated text and the `original*` fields hold what the reviewer wrote.
   */
  readonly isTranslated?: boolean;
  /** 2-letter source language. */
  readonly translatedFrom?: string;
  /** 2-letter target language. */
  readonly translatedTo?: string;
  readonly originalTitle?: string | null;
  readonly originalBody?: string;
  readonly replies: readonly { readonly body: string; readonly postedAt: string }[];
  readonly media: readonly {
    readonly id: string;
    readonly kind: string;
    readonly url?: string | null;
    readonly playbackUrl?: string | null;
    /** Progressive MP4 rendition of a video, for browsers without native HLS. */
    readonly mp4Url?: string | null;
    readonly posterUrl?: string | null;
    readonly width: number | null;
    readonly height: number | null;
  }[];
}

export interface WidgetRatingSummary {
  readonly count: number;
  readonly average: number | null;
  readonly histogram: Record<"1" | "2" | "3" | "4" | "5", number>;
}

export interface ProductJsonLdDocument {
  readonly "@context": "https://schema.org";
  readonly "@type": "Product";
  readonly "@id"?: string;
  readonly name: string;
  readonly url: string;
  readonly sku?: string;
  readonly image?: string;
  readonly aggregateRating?: {
    readonly "@type": "AggregateRating";
    readonly ratingValue: string;
    readonly ratingCount: number;
    readonly bestRating: 5;
    readonly worstRating: 1;
  };
  readonly review?: readonly {
    readonly "@type": "Review";
    readonly author: { readonly "@type": "Person"; readonly name: string };
    readonly datePublished: string;
    readonly name?: string;
    readonly reviewBody: string;
    readonly reviewRating: {
      readonly "@type": "Rating";
      readonly ratingValue: number;
      readonly bestRating: 5;
      readonly worstRating: 1;
    };
  }[];
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * Escapes `<`, `>`, `&`, U+2028 and U+2029 so untrusted review text inside `<script type="application/ld+json">`
 * can never break out of the script element (DESIGN-reviews.md §3.4, §5.6).
 */
export function serializeSafeJsonLd(doc: unknown): string {
  return JSON.stringify(doc)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

function safeCount(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function ratingSummary(summary: Pick<WidgetRatingSummary, "count" | "average">) {
  const count = safeCount(Number(summary.count));
  const average = summary.average;
  if (!count || average === null || !Number.isFinite(average) || average < 1 || average > 5)
    return null;
  return { count, average };
}

function starRating(value: number): number {
  return Math.min(5, Math.max(1, Math.round(value) || 1));
}

/**
 * What the reviewer actually wrote. A machine-translated review yields its original text; one
 * without an original yields null, so machine text is never published as the reviewer's words.
 */
function reviewerWords(review: WidgetReviewItem): { title: string | null; body: string } | null {
  if (review.isTranslated !== true) return { title: review.title, body: review.body };
  if (typeof review.originalBody !== "string") return null;
  return { title: review.originalTitle ?? null, body: review.originalBody };
}

// The "[Disclosure: …]" prefixes stay English on purpose: JSON-LD is machine-read.
function disclosedReviewBody(review: WidgetReviewItem, body: string): string {
  const insider = review.insiderLabel ? `[Disclosure: ${review.insiderLabel}] ` : "";
  const label =
    review.incentiveDisclosure ?? (review.incentiveDisclosed ? "Incentivized review" : null);
  const incentive = label ? `[${label}] ` : "";
  return insider + incentive + body;
}

/** Strings for a caller-supplied locale tag; English when absent or unsupported. */
function uiFor(tag: string | undefined) {
  const locale = widgetDisplayLocale(tag);
  return { locale, s: locale === "zh-Hant" ? TRADITIONAL_CHINESE : WIDGET_STRINGS[locale] };
}

/** Merge these entries into the headless host's data-archway-i18n dictionary. */
export function widgetTrustLabels(tag?: string) {
  const { locale, s } = uiFor(tag);
  return {
    show_more: s.loadMoreReviews,
    no_reviews: s.noReviewsYet,
    verified_buyer: s.verifiedBuyer,
    free_product: s.incentivizedReview,
    employee: s.employee,
    affiliate: s.affiliate,
    sample: s.sample,
    note_verified: s.noteVerifiedBuyer,
    recent_reviews: s.recentReviews,
    recent_media: s.recentMedia,
    ...CAROUSEL_LABELS[locale],
    ...RATING_LABELS[locale],
    ...(locale === "pt" && /^pt[-_]pt(?:[-_]|$)/i.test(tag?.trim() ?? "")
      ? {
          with_media: "Com fotografias e vídeo",
          sort_highest_rating: "Classificação mais alta",
          sort_lowest_rating: "Classificação mais baixa",
          no_reviews: "Ainda não existem avaliações",
        }
      : {}),
    stars_label: s.starsLabel,
    note_insider: s.noteInsider,
    note_incentive: s.noteIncentivized,
  };
}

/** Escapes a localized string for HTML text. Language names and tags are untrusted input. */
const esc = escapeHtml;

/**
 * Builds schema.org `Product` JSON-LD with `aggregateRating` and up to 10 `review` nodes.
 * Strictly filters to `subjectKind === "product"` reviews — store reviews NEVER emit star markup (§3.4).
 */
export function buildProductReviewsJsonLd(params: {
  readonly productName: string;
  readonly productUrl: string;
  readonly productId: string;
  readonly sku?: string;
  /** Absolute https image URL for the product. */
  readonly image?: string;
  readonly existingProductIdRef?: string;
  readonly summary: WidgetRatingSummary;
  readonly reviews: readonly WidgetReviewItem[];
}): ProductJsonLdDocument {
  const summary = ratingSummary(params.summary);
  const productReviews = params.reviews
    .filter((r) => r.subjectKind === "product" && r.productId === params.productId)
    .flatMap((review) => {
      const words = reviewerWords(review);
      return words ? [{ review, words }] : [];
    })
    .slice(0, 10);

  return {
    "@context": "https://schema.org",
    "@type": "Product",
    ...(params.existingProductIdRef ? { "@id": params.existingProductIdRef } : {}),
    name: params.productName,
    url: params.productUrl,
    ...(params.sku ? { sku: params.sku } : {}),
    ...(params.image ? { image: params.image } : {}),
    ...(summary
      ? {
          aggregateRating: {
            "@type": "AggregateRating",
            ratingValue: summary.average.toFixed(1),
            ratingCount: summary.count,
            bestRating: 5,
            worstRating: 1,
          },
        }
      : {}),
    ...(productReviews.length > 0
      ? {
          review: productReviews.map(({ review: r, words }) => ({
            "@type": "Review" as const,
            author: { "@type": "Person" as const, name: r.authorName?.trim() || "Anonymous" },
            datePublished: r.submittedAt.slice(0, 10),
            ...(words.title ? { name: words.title } : {}),
            reviewBody: disclosedReviewBody(r, words.body),
            reviewRating: {
              "@type": "Rating" as const,
              ratingValue: starRating(r.rating),
              bestRating: 5 as const,
              worstRating: 1 as const,
            },
          })),
        }
      : {}),
  };
}

export function renderStarBadgeHtml(
  input: Pick<WidgetRatingSummary, "count" | "average"> & { readonly locale?: string | undefined },
): string {
  const { locale, s } = uiFor(input.locale);
  const summary = ratingSummary(input);
  if (!summary) {
    return `<div class="archway-reviews-badge" data-count="0"><span>${esc(s.noReviewsYet)}</span></div>`;
  }
  const avg = summary.average.toFixed(1);
  const shown = formatWidgetDecimal(summary.average, locale);
  const full = Math.round(summary.average);
  const stars = `${"★".repeat(full)}${"☆".repeat(5 - full)}`;
  const label = esc(fillWidgetTemplate(s.starsLabel, { rating: shown }));
  const count = pluralizeWidget(
    s.reviewCount,
    summary.count,
    locale,
    formatWidgetNumber(summary.count, locale),
  );
  return `<div class="archway-reviews-badge" data-rating="${escapeHtml(avg)}" data-count="${summary.count}"><span aria-label="${label}">${stars}</span> <strong>${escapeHtml(shown)}</strong> <span>(${esc(count)})</span></div>`;
}

function safeMediaUrl(url: string | null | undefined): string {
  if (!url || /[\\\p{Cc}]/u.test(url)) return "";
  if (url.startsWith("/") && !url.startsWith("//")) return escapeHtml(url);
  if (!/^https:\/\/[^/\s]/i.test(url)) return "";
  // `URL.canParse` needs Safari 17 / Chrome 120, so ask the constructor instead.
  try {
    return new URL(url).protocol === "https:" ? escapeHtml(url) : "";
  } catch {
    return "";
  }
}

function renderMedia(item: WidgetReviewItem["media"][number], s: WidgetStrings): string {
  const src = safeMediaUrl(item.url);
  if (item.kind === "image" && src)
    return `<img loading="lazy" src="${src}" alt="${esc(s.customerReviewPhoto)}">`;
  if (item.kind !== "video") return "";
  // HLS first for Safari; desktop Chrome, Edge and Firefox skip it by type and play the MP4.
  const m3u8 = /\.m3u8($|[?#])/i;
  const hls = safeMediaUrl(item.playbackUrl) || (m3u8.test(src) ? src : "");
  const mp4 = safeMediaUrl(item.mp4Url) || (src && !m3u8.test(src) ? src : "");
  if (!hls && !mp4) return "";
  const sources =
    (hls ? `<source src="${hls}" type="application/vnd.apple.mpegurl">` : "") +
    (mp4 ? `<source src="${mp4}" type="video/mp4">` : "");
  const poster = safeMediaUrl(item.posterUrl);
  return `<video controls preload="metadata" playsinline${poster ? ` poster="${poster}"` : ""}>${sources}</video>`;
}

export interface ReviewListOptions {
  /** Default true. Hides only the "Verified Buyer" badge. */
  readonly showVerifiedBadge?: boolean;
  /** Default true. Hides review images and videos. */
  readonly showPhotos?: boolean;
  /** A BCP-47 tag. Unset or unsupported renders English. */
  readonly locale?: string | undefined;
}

/** ` lang="xx"` (plus `dir="rtl"` for Arabic and Hebrew) for a language tag, or "" if malformed. */
function langAttrs(tag: string | undefined, locale: WidgetDisplayLocale): string {
  if (tag === undefined || !/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{1,8})*$/.test(tag)) return "";
  // The primary subtag, so a 3-letter tag such as "ara" never reads as "ar".
  const primary = tag.split("-")[0]!.toLowerCase();
  const direction = widgetDirection(primary);
  const explicit =
    direction === "rtl" || (isWidgetLocale(primary) && widgetDirection(locale) === "rtl");
  return ` lang="${escapeHtml(tag)}"${explicit ? ` dir="${direction}"` : ""}`;
}

/**
 * The machine-translation notice (FTC 16 CFR 465) and a no-JavaScript `<details>` toggle that
 * reveals what the reviewer wrote. The notice renders even when the original is missing.
 */
function renderTranslationNotice(
  r: WidgetReviewItem,
  locale: WidgetDisplayLocale,
  s: WidgetStrings,
): string {
  const from = typeof r.translatedFrom === "string" ? r.translatedFrom : undefined;
  const parts: string[] = [];
  if (from) {
    const language = widgetLanguageName(from, locale);
    parts.push(esc(fillWidgetTemplate(s.translatedFrom, { language })));
  }
  parts.push(esc(s.machineTranslated));
  const fromAttr = from ? ` data-translated-from="${escapeHtml(from)}"` : "";
  const notice = `<p class="archway-review-translation"${fromAttr}>${parts.join(" · ")}</p>`;
  if (typeof r.originalBody !== "string") return notice;
  // A review may be written in a language the storefront does not translate into.
  // Let title and body resolve independently when its direction is unknown.
  const direction = isWidgetLocale(from?.split("-")[0]?.toLowerCase()) ? "" : ' dir="auto"';
  const originalTitle = r.originalTitle
    ? `<h3${direction}>${escapeHtml(r.originalTitle)}</h3>`
    : "";
  return `${notice}<details class="archway-review-original"><summary>${esc(s.viewOriginal)}</summary><div${langAttrs(from, locale)}>${originalTitle}<p${direction}>${escapeHtml(r.originalBody)}</p></div></details>`;
}

/**
 * Shared SSR HTML renderer for published reviews. Every user field is strictly HTML-escaped;
 * every review carries `#review-{id}` for Google Product Reviews `review_url` anchors (§8).
 * Insider and incentive labels are FTC 16 CFR 465 disclosures and render regardless of options.
 * A machine-translated review shows the translation, a disclosure line, and the original text.
 */
export function renderReviewListHtml(
  reviews: readonly WidgetReviewItem[],
  options: ReviewListOptions = {},
): string {
  return renderReviewList(reviews, null, options);
}

/** Five star elements. `stars` draws empty stars as ☆; the tile styles draw every star as ★. */
function renderStarGlyphs(rating: number, style: WidgetStarStyle, label: string): string {
  let glyphs = "";
  for (let star = 1; star <= 5; star += 1) {
    const filled = star <= rating;
    glyphs += `<span class="archway-star${filled ? " is-filled" : ""}" aria-hidden="true">${filled || style !== "stars" ? "★" : "☆"}</span>`;
  }
  return `<span class="archway-stars" role="img" aria-label="${label}">${glyphs}</span>`;
}

/** `starStyle` null keeps the plain text stars that the core renderer also draws. */
function renderReviewList(
  reviews: readonly WidgetReviewItem[],
  starStyle: WidgetStarStyle | null,
  options: ReviewListOptions,
): string {
  const showVerifiedBadge = options.showVerifiedBadge !== false;
  const showPhotos = options.showPhotos !== false;
  const { locale, s } = uiFor(options.locale);
  if (reviews.length === 0) {
    return `<section class="archway-reviews-list"><p>${esc(s.noPublishedReviews)}</p></section>`;
  }
  const buyerDirection = widgetDirection(locale) === "rtl" ? ' dir="auto"' : "";
  const items = reviews
    .map((r) => {
      const safeId = escapeHtml(r.id);
      const author = escapeHtml(r.authorName?.trim() || s.anonymous);
      const translated = r.isTranslated === true;
      const textLang = translated ? langAttrs(r.translatedTo, locale) : buyerDirection;
      const title = r.title ? `<h3${textLang}>${escapeHtml(r.title)}</h3>` : "";
      const body = `<p${textLang}>${escapeHtml(r.body)}</p>`;
      const notice = translated ? renderTranslationNotice(r, locale, s) : "";
      const badges: string[] = [];
      const notes: string[] = [];
      if (r.verifiedBuyer && showVerifiedBadge) {
        badges.push(`<span class="archway-badge-verified">${esc(s.verifiedBuyer)}</span>`);
        notes.push(s.noteVerifiedBuyer);
      }
      if (r.insiderLabel) {
        const label =
          r.insiderLabel === WIDGET_STRINGS.en.employee
            ? s.employee
            : r.insiderLabel === WIDGET_STRINGS.en.affiliate
              ? s.affiliate
              : r.insiderLabel;
        badges.push(`<span class="archway-badge-insider">${escapeHtml(label)}</span>`);
        notes.push(s.noteInsider);
      }
      if (r.incentiveDisclosed || r.incentiveDisclosure) {
        const disclosure = r.incentiveDisclosure;
        const label =
          disclosure === WIDGET_STRINGS.en.sample
            ? s.sample
            : !disclosure || disclosure === "Incentivized review"
              ? s.incentivizedReview
              : disclosure;
        badges.push(`<span class="archway-badge-incentive">${escapeHtml(label)}</span>`);
        notes.push(s.noteIncentivized);
      }
      const disclosures = badges.length
        ? `<details class="archway-review-trust"><summary>${badges.join(" ")}</summary>${notes.map((note) => `<p>${esc(note)}</p>`).join("")}</details>`
        : "";
      const replies = r.replies
        .map(
          (rep) =>
            `<div class="archway-review-reply"><p${buyerDirection}>${escapeHtml(rep.body)}</p><time datetime="${escapeHtml(rep.postedAt)}">${escapeHtml(rep.postedAt.slice(0, 10))}</time></div>`,
        )
        .join("");
      const rating = starRating(r.rating);
      const ratingLabel = esc(fillWidgetTemplate(s.starsLabel, { rating: String(rating) }));
      const stars = starStyle
        ? renderStarGlyphs(rating, starStyle, ratingLabel)
        : `<span aria-label="${ratingLabel}">${"★".repeat(rating)}${"☆".repeat(5 - rating)}</span>`;
      const media = showPhotos ? r.media.map((item) => renderMedia(item, s)).join("") : "";
      return `<article id="review-${safeId}" class="archway-review-item" data-rating="${rating}"><header>${stars} <strong>${author}</strong> ${disclosures} <time datetime="${escapeHtml(r.submittedAt)}">${escapeHtml(r.submittedAt.slice(0, 10))}</time></header>${title}${body}${notice}${media}${replies}</article>`;
    })
    .join("");
  return `<section class="archway-reviews-list">${items}</section>`;
}

export { renderReviewListHtml as renderReviewsListHtml };

export interface WidgetAiSummary {
  readonly summaryText: string;
  readonly sourceReviewCount: number;
  readonly minRatingSeen: number;
  readonly maxRatingSeen: number;
  readonly positiveThemes: readonly string[];
  readonly criticalThemes: readonly string[];
}

/**
 * In an RTL widget, isolates buyer-, merchant- and AI-written text: `<bdi>` keeps "18–24" and "55+"
 * in order and `dir="auto"` keeps an English sentence's period at its end. Other locales stay as is.
 */
function bidi(locale: string) {
  const rtl = widgetDirection(locale) === "rtl";
  return {
    dir: rtl ? ' dir="auto"' : "",
    isolate: (html: string) => (rtl ? `<bdi>${html}</bdi>` : html),
  };
}

function themePills(themes: readonly string[], dir = ""): string {
  return (
    themes
      .map((theme) => `<span class="archway-theme"${dir}>${escapeHtml(theme)}</span>`)
      .join(" ") || "—"
  );
}

export function renderAiSummaryHtml(summary: WidgetAiSummary, localeTag?: string): string {
  const { locale, s } = uiFor(localeTag);
  const span = `${summary.minRatingSeen}–${summary.maxRatingSeen}★`;
  const count = safeCount(summary.sourceReviewCount);
  // English keeps its legacy ungrouped count ("1234 reviews"); other locales group their numbers.
  const shownCount = locale === "en" ? String(count) : formatWidgetNumber(count, locale);
  const basis = pluralizeWidget(s.aiSummaryReviews ?? s.reviewCount, count, locale, shownCount);
  const { dir } = bidi(locale);
  return `<section class="archway-ai-summary">
    <h3>${esc(s.aiSummaryHeading)}</h3>
    <p class="tabular-nums">${esc(basis)} · ${escapeHtml(span)}</p>
    <p${dir}>${escapeHtml(summary.summaryText)}</p>
    <h4>${esc(s.positiveThemes)}</h4>${themePills(summary.positiveThemes, dir)}
    <h4>${esc(s.criticalThemes)}</h4>${themePills(summary.criticalThemes, dir)}
  </section>`;
}

export interface WidgetAttributeSummary {
  readonly attributeKey: string;
  readonly label: string;
  readonly totalResponses: number;
  readonly averageScale: number | null;
  readonly valueCounts: readonly { readonly value: string; readonly count: number }[];
}

export function renderAttributeRollupsHtml(
  attributes: readonly WidgetAttributeSummary[],
  localeTag?: string,
): string {
  if (!attributes.length) return "";
  const { locale, s } = uiFor(localeTag);
  const { isolate } = bidi(locale);
  const rows = attributes.map(
    ({ attributeKey, label, totalResponses, averageScale, valueCounts }) => {
      const scale =
        averageScale !== null && averageScale >= 1 && averageScale <= 5
          ? `<meter min="1" max="5" value="${averageScale}" aria-label="${escapeHtml(label)}"></meter> ${escapeHtml(formatWidgetDecimal(averageScale, locale))} / 5`
          : "";
      const values = valueCounts
        .map(({ value, count }) => `<li>${isolate(escapeHtml(value))} · ${safeCount(count)}</li>`)
        .join("");
      return `<div data-attribute="${escapeHtml(attributeKey)}"><h4>${isolate(escapeHtml(label))} (${safeCount(totalResponses)})</h4>${scale}<ul>${values}</ul></div>`;
    },
  );
  return `<section class="archway-attributes tabular-nums"><h3>${esc(s.buyerAttributes)}</h3>${rows.join("")}</section>`;
}

export type WidgetTopicSentiment = "positive" | "mixed" | "negative";

/** One smart topic filter chip: what shoppers mention in this product's reviews. */
export interface WidgetTopic {
  readonly slug: string;
  readonly label: string;
  readonly sentiment: WidgetTopicSentiment;
  readonly mentionCount: number;
}

const TOPIC_GLYPHS = { positive: "✓", mixed: "~", negative: "✗" };
const TOPIC_LABELS = {
  en: {
    filter: "Filter reviews by topic",
    all: "All reviews",
    empty: "No reviews mention this topic yet.",
    positive: "Mostly positive",
    mixed: "Mixed",
    negative: "Mostly negative",
  },
  zh: {
    filter: "按话题筛选评价",
    all: "全部评价",
    empty: "暂无评价提及此话题。",
    positive: "多数为好评",
    mixed: "意见不一",
    negative: "多数为差评",
  },
  "zh-Hant": {
    filter: "依主題篩選評價",
    all: "全部評價",
    empty: "尚無評價提及此主題。",
    positive: "多數為好評",
    mixed: "意見不一",
    negative: "多數為負評",
  },
};

function topicLocale(tag?: string) {
  const locale = widgetDisplayLocale(tag);
  return locale === "zh" || locale === "zh-Hant" ? locale : "en";
}

const TOPIC_SLUG_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/**
 * Topic filter chips for the product page. Every topic given is rendered, in the order given:
 * negative topics are never dropped, reordered or hidden (FTC 16 CFR 465), so an adverse theme is
 * as easy to find as a favourable one. The glyph is not the only cue, since each chip's accessible
 * name spells out the sentiment. While a topic is active an "All reviews" chip clears the filter.
 * Returns "" for an empty list.
 */
export function renderTopicChipsHtml(
  topics: readonly WidgetTopic[],
  activeSlug: string | null,
  localeTag?: string,
  hasEmptyResult = false,
): string {
  if (topics.length === 0) return "";
  const locale = topicLocale(localeTag);
  const words = TOPIC_LABELS[locale];
  const chips = topics.map((topic) => {
    const sentiment =
      topic.sentiment === "positive" || topic.sentiment === "negative" ? topic.sentiment : "mixed";
    const glyph = TOPIC_GLYPHS[sentiment];
    const meaning = words[sentiment];
    const count = safeCount(topic.mentionCount);
    const display = formatWidgetNumber(count, locale);
    const label = escapeHtml(topic.label);
    // Hydration moves focus back to this chip after rebuilding the list.
    const description =
      hasEmptyResult && topic.slug === activeSlug ? ` aria-description="${esc(words.empty)}"` : "";
    const name =
      locale === "en"
        ? `${meaning}: ${topic.label}, ${display} ${count === 1 ? "mention" : "mentions"}`
        : `${meaning}：${topic.label}，提及 ${display} 次`;
    return `<button type="button" class="archway-topic-chip" data-topic-slug="${escapeHtml(topic.slug)}" data-sentiment="${escapeHtml(topic.sentiment)}" aria-pressed="${topic.slug === activeSlug ? "true" : "false"}" aria-label="${escapeHtml(name)}"${description}>${glyph} ${label} (${display})</button>`;
  });
  const all =
    activeSlug !== null
      ? [
          `<button type="button" class="archway-topic-chip archway-topic-chip-all" data-topic-slug="" aria-pressed="false">${esc(words.all)}</button>`,
        ]
      : [];
  return `<nav class="archway-topic-chips" aria-label="${esc(words.filter)}">${[...all, ...chips].join("")}</nav>`;
}

export interface WidgetQaItem {
  readonly id: string;
  readonly state: "published" | "pending" | "hidden" | "erased";
  readonly body: string;
  readonly authorDisplayName: string | null;
  readonly answers: readonly {
    readonly authorKind: "merchant" | "verified_buyer" | "community";
    readonly authorDisplayName: string | null;
    readonly body: string;
  }[];
}

export function renderProductQaHtml(
  questions: readonly WidgetQaItem[],
  localeTag?: string,
): string {
  const { s } = uiFor(localeTag);
  const published = questions.filter((q) => q.state === "published");
  if (!published.length) return "";
  const items = published.map((q) => {
    const answers = q.answers
      .map((a) => {
        const badge =
          a.authorKind === "merchant"
            ? s.merchant
            : a.authorKind === "verified_buyer"
              ? s.verifiedBuyer
              : null;
        const shown = badge === null ? "" : ` <span class="archway-badge">${esc(badge)}</span>`;
        return `<div class="archway-answer"><strong>${escapeHtml(a.authorDisplayName || s.anonymous)}</strong>${shown}<p>${escapeHtml(a.body)}</p></div>`;
      })
      .join("");
    return `<article id="question-${escapeHtml(q.id)}"><h4>${escapeHtml(q.body)}</h4><p>${escapeHtml(q.authorDisplayName || s.anonymous)}</p>${answers}</article>`;
  });
  return `<section class="archway-qa"><h3>${esc(s.questionsAndAnswers)}</h3>${items.join("")}</section>`;
}

/** The fields an FAQPage reads. A `WidgetQaItem` fits; so does a parsed storefront question. */
export type WidgetFaqItem = Pick<WidgetQaItem, "state" | "body"> & {
  readonly answers: readonly { readonly body: string; readonly authorKind?: string }[];
};

/**
 * Script-safe FAQPage JSON text. Omit the script when there are no published answers. Google reads
 * one `acceptedAnswer` object per question, never a list: the store's answer when there is one,
 * else the first. `answerCount` still counts them all.
 */
export function buildProductQaJsonLd(questions: readonly WidgetFaqItem[]): string {
  const mainEntity = questions
    .filter((q) => q.state === "published" && q.answers.length > 0)
    .map((q) => ({
      "@type": "Question",
      name: q.body,
      answerCount: q.answers.length,
      acceptedAnswer: {
        "@type": "Answer",
        text: (q.answers.find((a) => a.authorKind === "merchant") ?? q.answers[0])!.body,
      },
    }));
  return mainEntity.length
    ? serializeSafeJsonLd({ "@context": "https://schema.org", "@type": "FAQPage", mainEntity })
    : "";
}

// ---------------------------------------------------------------------------------------------
// Widget theme: the merchant's Studio styling, sent as `theme` on the public product page.
// Mirrors the core `PublicWidgetTheme`. Every value is re-checked here before it reaches CSS.
// ---------------------------------------------------------------------------------------------

const STAR_STYLES = ["stars", "rounded", "trustpilot"] as const;
const LAYOUTS = ["list", "grid", "cards"] as const;
const COLOR_SCHEMES = ["light", "dark", "auto"] as const;
export type WidgetStarStyle = (typeof STAR_STYLES)[number];
export type WidgetLayout = (typeof LAYOUTS)[number];
export type WidgetColorScheme = (typeof COLOR_SCHEMES)[number];

export interface WidgetTheme {
  readonly starStyle: WidgetStarStyle;
  readonly layout: WidgetLayout;
  readonly colorScheme: WidgetColorScheme;
  readonly showHistogram: boolean;
  readonly showAiSummary: boolean;
  readonly showAttributes: boolean;
  readonly showQa: boolean;
  readonly showMediaStrip: boolean;
  /** `--ar-*` CSS custom properties, set inline on the widget. */
  readonly cssVars: Readonly<Record<string, string>>;
  /** Dark palette vars for the `auto` scheme, applied under `prefers-color-scheme: dark`. */
  readonly autoDarkCssVars: Readonly<Record<string, string>> | null;
}

const CSS_VAR_NAME = /^--ar-[a-z]+$/;
const HEX_COLOR = /^#[0-9A-Fa-f]{6}$/;
const PIXELS = /^\d{1,2}px$/;
/** The only font values the server sends. Anything else is dropped, never passed through. */
const FONT_STACKS: ReadonlySet<string> = new Set([
  "inherit",
  "system-ui, -apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif",
  "Georgia, 'Times New Roman', Times, serif",
]);

function oneOf<T extends string>(allowed: readonly T[], value: unknown, fallback: T): T {
  return (allowed as readonly unknown[]).includes(value) ? (value as T) : fallback;
}

function cssVars(raw: unknown, allow: (value: string) => boolean): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isRecord(raw)) return out;
  for (const [name, value] of Object.entries(raw)) {
    if (CSS_VAR_NAME.test(name) && typeof value === "string" && allow(value)) out[name] = value;
  }
  return out;
}

const safeVarValue = (value: string) =>
  HEX_COLOR.test(value) || PIXELS.test(value) || FONT_STACKS.has(value);

/**
 * Validates a theme from the public API. Unknown enums fall back to the defaults and any CSS var
 * whose name or value is outside the allowlist is dropped. Null when `raw` is not an object.
 */
export function parseWidgetTheme(raw: unknown): WidgetTheme | null {
  if (!isRecord(raw)) return null;
  const colorScheme = oneOf(COLOR_SCHEMES, raw.colorScheme, "light");
  const dark = cssVars(raw.autoDarkCssVars, (value) => HEX_COLOR.test(value));
  return {
    starStyle: oneOf(STAR_STYLES, raw.starStyle, "stars"),
    layout: oneOf(LAYOUTS, raw.layout, "list"),
    colorScheme,
    showHistogram: raw.showHistogram !== false,
    showAiSummary: raw.showAiSummary !== false,
    showAttributes: raw.showAttributes !== false,
    showQa: raw.showQa !== false,
    showMediaStrip: raw.showMediaStrip === true,
    cssVars: cssVars(raw.cssVars, safeVarValue),
    autoDarkCssVars: colorScheme === "auto" && Object.keys(dark).length > 0 ? dark : null,
  };
}

function cssDeclarations(vars: Readonly<Record<string, string>>, suffix = ""): string {
  return Object.entries(vars)
    .map(([name, value]) => `${name}:${value}${suffix};`)
    .join("");
}

/** Attributes for the widget root: data-layout, data-star-style, data-color-scheme and style. */
function themeAttrs(theme: WidgetTheme): string {
  const style = cssDeclarations(theme.cssVars);
  return ` data-layout="${theme.layout}" data-star-style="${theme.starStyle}" data-color-scheme="${theme.colorScheme}"${style ? ` style="${escapeHtml(style)}"` : ""}`;
}

/**
 * Stylesheet for widgets rendered by this package. It reads only the `--ar-*` vars.
 * `@__PURE__` lets the storefront bundle, which never renders SSR markup, drop it.
 */
export const REVIEWS_WIDGET_THEME_CSS = /* @__PURE__ */ [
  ".archway-reviews-widget{display:grid;gap:1rem;padding:1rem;font-family:var(--ar-font,inherit);color:var(--ar-fg,#111827);background:var(--ar-bg,#FFFFFF);border-radius:var(--ar-radius,8px)}",
  ".archway-reviews-widget .archway-reviews-list{display:grid;gap:1rem}",
  '.archway-reviews-widget[data-layout="grid"] .archway-reviews-list,.archway-reviews-widget[data-layout="cards"] .archway-reviews-list{grid-template-columns:repeat(auto-fill,minmax(16rem,1fr))}',
  ".archway-reviews-widget .archway-review-item{border-top:1px solid var(--ar-border,#E5E7EB);padding-top:1rem}",
  '.archway-reviews-widget[data-layout="grid"] .archway-review-item,.archway-reviews-widget[data-layout="cards"] .archway-review-item{border:1px solid var(--ar-border,#E5E7EB);border-radius:var(--ar-radius,8px);padding:1rem}',
  '.archway-reviews-widget[data-layout="cards"] .archway-review-item{box-shadow:0 1px 3px rgba(0,0,0,.12)}',
  ".archway-reviews-widget .archway-badge-verified,.archway-reviews-widget .archway-reviews-more{color:var(--ar-accent,#111827)}",
  ".archway-reviews-widget .archway-stars{display:inline-flex;gap:.15rem;vertical-align:middle}",
  ".archway-reviews-widget .archway-star{color:var(--ar-border,#E5E7EB);line-height:1}",
  ".archway-reviews-widget .archway-star.is-filled{color:var(--ar-star,#F59E0B)}",
  '.archway-reviews-widget[data-star-style="rounded"] .archway-star,.archway-reviews-widget[data-star-style="trustpilot"] .archway-star{display:inline-flex;align-items:center;justify-content:center;width:1.25em;height:1.25em;font-size:.85em;color:var(--ar-bg,#FFFFFF);background:var(--ar-border,#E5E7EB)}',
  '.archway-reviews-widget[data-star-style="rounded"] .archway-star{border-radius:999px}',
  '.archway-reviews-widget[data-star-style="trustpilot"] .archway-star{border-radius:2px}',
  '.archway-reviews-widget[data-star-style="rounded"] .archway-star.is-filled,.archway-reviews-widget[data-star-style="trustpilot"] .archway-star.is-filled{background:var(--ar-star,#F59E0B)}',
  ".archway-reviews-widget .archway-histogram{display:grid;gap:.25rem;max-width:24rem}",
  ".archway-reviews-widget .archway-histogram-row{display:grid;grid-template-columns:2.5rem 1fr 2.5rem;align-items:center;gap:.5rem}",
  ".archway-reviews-widget .archway-histogram-bar{height:.5rem;overflow:hidden;background:var(--ar-border,#E5E7EB);border-radius:var(--ar-radius,8px)}",
  ".archway-reviews-widget .archway-histogram-bar>span{display:block;height:100%;background:var(--ar-star,#F59E0B)}",
  ".archway-reviews-widget .archway-media-strip{display:flex;gap:.5rem;overflow-x:auto}",
  ".archway-reviews-widget .archway-media-strip img{width:4.5rem;height:4.5rem;object-fit:cover;flex:none;border-radius:var(--ar-radius,8px)}",
].join("");

function themeStyleElement(theme: WidgetTheme): string {
  const dark = theme.autoDarkCssVars
    ? `@media (prefers-color-scheme: dark){[data-archway-reviews-widget][data-color-scheme="auto"]{${cssDeclarations(theme.autoDarkCssVars, " !important")}}}`
    : "";
  return `<style data-archway-reviews-theme>${REVIEWS_WIDGET_THEME_CSS}${dark}</style>`;
}

/** Star breakdown from 5 down to 1, as share bars of the published count. */
export function renderRatingHistogramHtml(summary: WidgetRatingSummary, locale?: string): string {
  const total = safeCount(Number(summary.count));
  if (!total) return "";
  const rows = (["5", "4", "3", "2", "1"] as const).map((star) => {
    const count = safeCount(Number(summary.histogram[star]));
    const share = Math.min(100, Math.round((count * 100) / total));
    return `<div class="archway-histogram-row"><span>${star} ★</span><span class="archway-histogram-bar"><span style="width:${share}%"></span></span><span>${count}</span></div>`;
  });
  return `<div class="archway-histogram tabular-nums" aria-label="${esc(RATING_LABELS[widgetDisplayLocale(locale)].rating_breakdown)}">${rows.join("")}</div>`;
}

const MEDIA_STRIP_MAX = 8;

function renderMediaStripHtml(reviews: readonly WidgetReviewItem[]): string {
  const items: string[] = [];
  for (const review of reviews) {
    for (const item of review.media) {
      const src = item.kind === "image" ? safeMediaUrl(item.url) : "";
      if (src && items.length < MEDIA_STRIP_MAX) {
        items.push(
          `<a href="#review-${escapeHtml(review.id)}"><img loading="lazy" src="${src}" alt="Customer review photo"></a>`,
        );
      }
    }
  }
  return items.length ? `<div class="archway-media-strip">${items.join("")}</div>` : "";
}

export interface FetchProductReviewsOptions {
  readonly apiOrigin: string;
  readonly publicKey: string;
  readonly productId: string;
  readonly limit?: number;
  readonly cursor?: string;
  /** Only reviews written in this 2-letter language (`language` query parameter). */
  readonly language?: string;
  /** Ask for translations into this locale (`translateTo` query parameter). */
  readonly translateTo?: string;
  /** Only reviews that mention this topic (a slug from `fetchProductTopics`). */
  readonly topic?: string;
  readonly fetchImpl?: typeof fetch;
}

/** Merchant display toggles the public page response may carry. */
export interface WidgetPublicConfig {
  readonly showVerifiedBadge: boolean;
  readonly showPhotos: boolean;
  readonly pageSize?: number;
  readonly richSnippetsProductJsonLd?: boolean;
  /** The Studio theme. Hostile values are already dropped; an invalid theme is left out. */
  readonly theme?: WidgetTheme;
  /** The merchant machine-translates reviews into the shopper's language. */
  readonly autoTranslate?: boolean;
  readonly defaultLocale?: WidgetLocale;
}

interface ProductReviewPage {
  readonly reviews: readonly WidgetReviewItem[];
  readonly summary: WidgetRatingSummary;
  readonly nextCursor: string | null;
  readonly config?: WidgetPublicConfig;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The optional machine-translation fields. A review that claims `isTranslated: true` must carry
 * `translatedFrom` and `originalBody`; without them the page could show machine text with no
 * disclosure and no way to see the original, so the whole response is rejected (fail closed).
 */
function hasValidTranslation(review: Record<string, unknown>): boolean {
  const { isTranslated, translatedFrom, translatedTo, originalTitle, originalBody } = review;
  if (isTranslated !== undefined && typeof isTranslated !== "boolean") return false;
  if (translatedFrom !== undefined && typeof translatedFrom !== "string") return false;
  if (translatedTo !== undefined && typeof translatedTo !== "string") return false;
  if (originalTitle != null && typeof originalTitle !== "string") return false;
  if (originalBody !== undefined && typeof originalBody !== "string") return false;
  if (isTranslated === true) {
    return typeof translatedFrom === "string" && typeof originalBody === "string";
  }
  return true;
}

function isReview(value: unknown): value is WidgetReviewItem {
  if (!isRecord(value)) return false;
  return (
    typeof value.id === "string" &&
    value.subjectKind === "product" &&
    typeof value.productId === "string" &&
    Number.isFinite(value.rating) &&
    typeof value.body === "string" &&
    typeof value.submittedAt === "string" &&
    typeof value.verifiedBuyer === "boolean" &&
    typeof value.incentiveDisclosed === "boolean" &&
    (value.incentiveDisclosure == null || typeof value.incentiveDisclosure === "string") &&
    [value.title, value.authorName, value.insiderLabel, value.language].every(
      (field) => field === null || typeof field === "string",
    ) &&
    hasValidTranslation(value) &&
    Array.isArray(value.replies) &&
    value.replies.every(
      (reply: unknown) =>
        isRecord(reply) && typeof reply.body === "string" && typeof reply.postedAt === "string",
    ) &&
    Array.isArray(value.media) &&
    value.media.every(
      (item: unknown) =>
        isRecord(item) &&
        typeof item.id === "string" &&
        typeof item.kind === "string" &&
        [item.url, item.playbackUrl, item.mp4Url, item.posterUrl].every(
          (url) => url == null || typeof url === "string",
        ) &&
        [item.width, item.height].every((size) => size === null || Number.isFinite(size)),
    )
  );
}

function isRatingSummary(value: unknown): value is WidgetRatingSummary {
  if (!isRecord(value)) return false;
  const { count, average, histogram } = value;
  return (
    typeof count === "number" &&
    Number.isSafeInteger(count) &&
    count >= 0 &&
    (average === null || Number.isFinite(average)) &&
    isRecord(histogram) &&
    [1, 2, 3, 4, 5].every((key) => Number.isSafeInteger(histogram[key]))
  );
}

function parsePublicConfig(value: unknown): WidgetPublicConfig | null {
  if (!isRecord(value)) return null;
  const { showVerifiedBadge, showPhotos, pageSize, richSnippetsProductJsonLd } = value;
  const { autoTranslate, defaultLocale } = value;
  if (typeof showVerifiedBadge !== "boolean" || typeof showPhotos !== "boolean") return null;
  if (autoTranslate !== undefined && typeof autoTranslate !== "boolean") return null;
  // A locale newer than this package is dropped, not fatal: it only picks a display language.
  if (defaultLocale !== undefined && typeof defaultLocale !== "string") return null;
  if (pageSize !== undefined && !(typeof pageSize === "number" && Number.isSafeInteger(pageSize))) {
    return null;
  }
  if (richSnippetsProductJsonLd !== undefined && typeof richSnippetsProductJsonLd !== "boolean") {
    return null;
  }
  const theme = parseWidgetTheme(value.theme);
  return {
    showVerifiedBadge,
    showPhotos,
    ...(pageSize !== undefined ? { pageSize } : {}),
    ...(richSnippetsProductJsonLd !== undefined ? { richSnippetsProductJsonLd } : {}),
    ...(theme ? { theme } : {}),
    ...(autoTranslate !== undefined ? { autoTranslate } : {}),
    ...(isWidgetLocale(defaultLocale) ? { defaultLocale } : {}),
  };
}

/**
 * Fetches a published product review page from Archway Reviews' public read API. A response
 * `config` is optional; when present it must be valid or the whole response is rejected, so a
 * malformed toggle can never silently show what the merchant turned off.
 */
export async function fetchProductReviews(
  options: FetchProductReviewsOptions,
): Promise<ProductReviewPage> {
  for (const key of [options.publicKey, options.productId]) {
    if (!key || key.split("/").some((part) => part === "." || part === "..")) {
      throw new Error("Invalid Archway Reviews path");
    }
  }
  const origin = options.apiOrigin.replace(/\/+$/, "");
  const params = new URLSearchParams();
  if (options.topic !== undefined) params.set("topic", options.topic);
  if (options.limit !== undefined) params.set("limit", String(options.limit));
  if (options.cursor !== undefined) params.set("cursor", options.cursor);
  if (options.language !== undefined) params.set("language", options.language);
  if (options.translateTo !== undefined) params.set("translateTo", options.translateTo);
  const qs = params.toString();
  const url = `${origin}/v1/${encodeURIComponent(options.publicKey)}/products/${encodeURIComponent(options.productId)}/reviews${qs ? `?${qs}` : ""}`;
  const res = await (options.fetchImpl ?? fetch)(url, {
    headers: { accept: "application/json" },
  });
  if (!res.ok) {
    throw new Error(`Archway Reviews public API responded ${res.status}`);
  }
  const page: unknown = await res.json();
  if (
    !isRecord(page) ||
    !Array.isArray(page.reviews) ||
    !page.reviews.every(isReview) ||
    !isRatingSummary(page.summary) ||
    !(page.nextCursor === null || typeof page.nextCursor === "string")
  ) {
    throw new Error("Invalid Archway Reviews response");
  }
  const config = page.config == null ? undefined : parsePublicConfig(page.config);
  if (config === null) throw new Error("Invalid Archway Reviews response");
  return {
    reviews: page.reviews,
    summary: page.summary,
    nextCursor: page.nextCursor,
    ...(config ? { config } : {}),
  };
}

export interface FetchProductTopicsOptions {
  readonly apiOrigin: string;
  readonly publicKey: string;
  readonly productId: string;
  readonly fetchImpl?: typeof fetch;
}

const MAX_TOPICS = 12;

function isWidgetTopic(value: unknown): value is WidgetTopic {
  if (!isRecord(value)) return false;
  const { slug, label, sentiment, mentionCount } = value;
  return (
    typeof slug === "string" &&
    TOPIC_SLUG_PATTERN.test(slug) &&
    typeof label === "string" &&
    label.trim() !== "" &&
    (sentiment === "positive" || sentiment === "mixed" || sentiment === "negative") &&
    typeof mentionCount === "number" &&
    Number.isSafeInteger(mentionCount) &&
    mentionCount >= 0
  );
}

/**
 * Fetches the smart topic chips for a product (`GET /v1/public/{publicKey}/products/{id}/topics`).
 * Fails open: a 404 (the plan has no AI), any network error and any response that is not exactly
 * the documented shape all return `[]`, so topics can never stop the reviews from showing. A
 * response that is partly wrong is dropped whole, never trimmed, so a topic is never silently
 * missing from an otherwise valid list.
 */
export async function fetchProductTopics(
  options: FetchProductTopicsOptions,
): Promise<WidgetTopic[]> {
  try {
    for (const key of [options.publicKey, options.productId]) {
      if (!key || key.split("/").some((part) => part === "." || part === "..")) return [];
    }
    const origin = options.apiOrigin.replace(/\/+$/, "");
    const url = `${origin}/v1/public/${encodeURIComponent(options.publicKey)}/products/${encodeURIComponent(options.productId)}/topics`;
    const res = await (options.fetchImpl ?? fetch)(url, {
      headers: { accept: "application/json" },
    });
    if (!res.ok) return [];
    const body: unknown = await res.json();
    if (!isRecord(body) || !Array.isArray(body.topics) || body.topics.length > MAX_TOPICS) {
      return [];
    }
    const topics: unknown[] = body.topics;
    if (!topics.every(isWidgetTopic)) return [];
    return topics.map(({ slug, label, sentiment, mentionCount }) => ({
      slug,
      label,
      sentiment,
      mentionCount,
    }));
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------------------------
// Wave 2: SKU-family badges, Checkout CRO preview badge, full widget section, SSR + hydration.
// Every helper below is pure, dependency-free and escapes every interpolated value.
// ---------------------------------------------------------------------------------------------

/** HTML-escapes text and attribute values (`& < > " '`). */
export function escapeWidgetHtml(value: string): string {
  return escapeHtml(value);
}

/** Star summary badge. Same output as `renderStarBadgeHtml`. */
export function renderStarSummaryHtml(summary: {
  readonly average: number | null;
  readonly count: number;
  readonly locale?: string | undefined;
}): string {
  return renderStarBadgeHtml(summary);
}

function formatRating(value: number): string {
  return Math.min(5, Math.max(0, value)).toFixed(1);
}

export interface ProductGroupBadgeInput {
  readonly averageRating: number | null;
  readonly reviewCount: number;
  readonly variantCount: number;
  readonly includesCrossStoreShares: boolean;
  /** Counted only when supplied; reviews are never labelled verified without a count. */
  readonly verifiedReviewCount?: number;
  readonly scopeLabel?: string;
  /** A BCP-47 tag. Unset or unsupported renders English. */
  readonly locale?: string | undefined;
}

/**
 * SKU-family / variant rollup badge, e.g. `4.9 ★ · 142 reviews across 4 variants`.
 * Cross-store shares are disclosed so shoppers know some reviews came from a sister storefront.
 */
export function renderProductGroupBadgeHtml(input: ProductGroupBadgeInput): string {
  const { locale, s } = uiFor(input.locale);
  const count = safeCount(input.reviewCount);
  const variants = safeCount(input.variantCount);
  const scope = input.scopeLabel ? ` data-scope="${escapeWidgetHtml(input.scopeLabel)}"` : "";
  if (count === 0 || input.averageRating === null || !Number.isFinite(input.averageRating)) {
    return `<div class="archway-reviews-group-badge" data-count="0"${scope}><span>${esc(s.noReviewsYet)}</span></div>`;
  }
  const avg = formatRating(input.averageRating);
  const shown = formatWidgetDecimal(Math.min(5, Math.max(0, input.averageRating)), locale);
  const plural = (forms: PluralForms, n: number) =>
    pluralizeWidget(forms, n, locale, formatWidgetNumber(n, locale));
  const variantsText = variants > 1 ? ` ${plural(s.acrossVariants, variants)}` : "";
  const verified =
    input.verifiedReviewCount !== undefined
      ? ` · ${plural(s.verifiedCount, safeCount(input.verifiedReviewCount))}`
      : "";
  const text = esc(`${plural(s.reviewCount, count)}${variantsText}${verified}`);
  const scopeText = input.scopeLabel
    ? ` <span class="archway-group-scope">${escapeWidgetHtml(input.scopeLabel)}</span>`
    : "";
  const shared = input.includesCrossStoreShares
    ? ` <span class="archway-badge-shared">${esc(s.sharedFromOtherStores)}</span>`
    : "";
  const label = esc(fillWidgetTemplate(s.starsLabel, { rating: shown }));
  return `<div class="archway-reviews-group-badge" data-rating="${avg}" data-count="${count}" data-variants="${variants}" data-cross-store="${input.includesCrossStoreShares ? "true" : "false"}"${scope}><span aria-label="${label}">${esc(shown)} ★</span> · <span>${text}</span>${scopeText}${shared}</div>`;
}

/** Compact badge used to preview a Checkout CRO rating banner variant in the storefront. */
export function renderCheckoutCroPreviewBadgeHtml(input: {
  readonly averageRating: number | null;
  readonly reviewCount: number;
  readonly variantKey?: string;
  readonly locale?: string | undefined;
}): string {
  const { locale, s } = uiFor(input.locale);
  const count = safeCount(input.reviewCount);
  const variant = input.variantKey
    ? ` data-experiment-variant="${escapeWidgetHtml(input.variantKey)}"`
    : "";
  if (count === 0 || input.averageRating === null || !Number.isFinite(input.averageRating)) {
    return `<div class="archway-cro-preview-badge" data-count="0"${variant}></div>`;
  }
  const avg = formatRating(input.averageRating);
  const shown = formatWidgetDecimal(Math.min(5, Math.max(0, input.averageRating)), locale);
  const label = esc(fillWidgetTemplate(s.starsLabel, { rating: shown }));
  const reviews = pluralizeWidget(s.reviewCount, count, locale, formatWidgetNumber(count, locale));
  return `<div class="archway-cro-preview-badge" data-rating="${avg}" data-count="${count}"${variant}><span aria-label="${label}">${esc(shown)} ★</span> <span>${esc(reviews)}</span></div>`;
}

/** Wraps product JSON-LD in an XSS-safe `<script type="application/ld+json">` element. */
export function renderProductJsonLdScript(
  params: Parameters<typeof buildProductReviewsJsonLd>[0],
): string {
  return `<script type="application/ld+json">${serializeSafeJsonLd(buildProductReviewsJsonLd(params))}</script>`;
}

export type WidgetConfigValue = string | number | boolean | null;
export type WidgetConfig = Readonly<Record<string, WidgetConfigValue>>;

/**
 * Serializes widget config for a `data-archway-reviews-config="…"` attribute. Values are primitives
 * only, and the result is HTML-attribute escaped. Never put secrets here: it ships to the browser.
 */
export function serializeWidgetConfigAttr(config: WidgetConfig): string {
  const clean: Record<string, WidgetConfigValue> = {};
  for (const [key, value] of Object.entries(config)) {
    if (
      value === null ||
      typeof value === "string" ||
      typeof value === "boolean" ||
      (typeof value === "number" && Number.isFinite(value))
    ) {
      clean[key] = value;
    }
  }
  return escapeWidgetHtml(JSON.stringify(clean));
}

/** Parses a config attribute value (already HTML-unescaped by the browser). Returns null if invalid. */
export function parseWidgetConfigAttr(raw: string | null): WidgetConfig | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const out: Record<string, WidgetConfigValue> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (
      value === null ||
      typeof value === "string" ||
      typeof value === "boolean" ||
      (typeof value === "number" && Number.isFinite(value))
    ) {
      out[key] = value;
    }
  }
  return out;
}

export interface ReviewsWidgetSectionInput {
  /** `store` sections never emit Product JSON-LD or star rich-result markup (J11). */
  readonly subjectKind: "product" | "store";
  readonly summary: WidgetRatingSummary;
  readonly reviews: readonly WidgetReviewItem[];
  readonly group?: ProductGroupBadgeInput;
  readonly page?: { readonly pageSize: number; readonly nextCursor: string | null };
  readonly jsonLd?: {
    readonly productName: string;
    readonly productUrl: string;
    readonly productId: string;
    readonly sku?: string;
    readonly existingProductIdRef?: string;
  };
  /** Public hydration config (for example `publicKey`, `productId`). */
  readonly config?: WidgetConfig;
  readonly aiSummary?: WidgetAiSummary | null;
  readonly attributes?: readonly WidgetAttributeSummary[];
  readonly qa?: readonly WidgetQaItem[];
  /**
   * A BCP-47 tag ("es", "pt-BR", "ar"). Unset or "en" renders today's English output. Any other
   * supported locale localizes every string and puts `lang` (and `dir="rtl"` for ar/he) on the root.
   */
  readonly locale?: string | undefined;
  /** Smart topic filter chips, rendered just above the review list. Absent means no chips. */
  readonly topics?: readonly WidgetTopic[];
  /** The slug of the topic the list is filtered to, or null for all reviews. */
  readonly activeTopic?: string | null;
  /** Merchant toggles. Each defaults to on. Insider and incentive disclosures ignore them. */
  readonly display?: {
    readonly showVerifiedBadge?: boolean;
    readonly showPhotos?: boolean;
    readonly richSnippetsProductJsonLd?: boolean;
  };
  /** The theme from the public API. It is validated again here, so a raw response is safe. */
  readonly theme?: WidgetTheme | null;
}

/**
 * Full SSR widget section: star summary, optional SKU-family badge, paginated list, verified-buyer
 * and FTC material-connection disclosures, and at most one XSS-safe Product JSON-LD block. With a
 * theme it also carries the `--ar-*` vars, the layout and star style, the histogram and the
 * media strip.
 */
export function renderReviewsWidgetSectionHtml(input: ReviewsWidgetSectionInput): string {
  if (input.subjectKind !== "product" && input.subjectKind !== "store") return "";
  const configAttr = input.config
    ? ` data-archway-reviews-config="${serializeWidgetConfigAttr(input.config)}"`
    : "";
  const theme = parseWidgetTheme(input.theme);
  const locale = widgetDisplayLocale(input.locale);
  const rtl = widgetDirection(locale) === "rtl" ? ` dir="rtl"` : "";
  const lang = locale === "en" ? "" : ` lang="${locale}"${rtl}`;
  return `<section class="archway-reviews-widget" data-archway-reviews-widget data-subject="${input.subjectKind}"${lang}${configAttr}${theme ? themeAttrs(theme) : ""}>${renderWidgetBodyHtml(input, theme)}</section>`;
}

/** Already-rendered rich sections. `top` sits above the list and `qa` below it. */
interface WidgetRichSections {
  readonly top: string;
  readonly qa: string;
  /** Script tags to keep as-is (the hydrator preserves SSR JSON-LD). */
  readonly scripts?: string;
}

/** The Studio theme can turn each section off. With no theme every section shows. */
function renderRichSections(
  input: ReviewsWidgetSectionInput,
  theme: WidgetTheme | null,
): WidgetRichSections {
  return {
    top:
      (input.aiSummary && theme?.showAiSummary !== false
        ? renderAiSummaryHtml(input.aiSummary, input.locale)
        : "") +
      (theme?.showAttributes !== false
        ? renderAttributeRollupsHtml(input.attributes ?? [], input.locale)
        : ""),
    qa: theme?.showQa !== false ? renderProductQaHtml(input.qa ?? [], input.locale) : "",
  };
}

function renderWidgetBodyHtml(
  input: ReviewsWidgetSectionInput,
  theme: WidgetTheme | null,
  rich?: WidgetRichSections,
): string {
  const sections = rich ?? renderRichSections(input, theme);
  const { s } = uiFor(input.locale);
  const showVerifiedBadge = input.display?.showVerifiedBadge !== false;
  const pageSize = input.page ? safeCount(input.page.pageSize) : 0;
  const shown = pageSize > 0 ? input.reviews.slice(0, pageSize) : input.reviews;
  const localeOption = input.locale !== undefined ? { locale: input.locale } : {};
  const parts: string[] = [];
  if (theme) parts.push(themeStyleElement(theme));
  parts.push(renderStarSummaryHtml({ ...input.summary, ...localeOption }));
  if (theme?.showHistogram) parts.push(renderRatingHistogramHtml(input.summary, input.locale));
  if (input.group) {
    parts.push(
      renderProductGroupBadgeHtml(
        input.group.locale === undefined ? { ...input.group, ...localeOption } : input.group,
      ),
    );
  }
  parts.push(sections.top);
  if (theme?.showMediaStrip && input.display?.showPhotos !== false) {
    parts.push(renderMediaStripHtml(shown));
  }
  const emptyTopic = Boolean(input.activeTopic) && shown.length === 0;
  parts.push(
    renderTopicChipsHtml(input.topics ?? [], input.activeTopic ?? null, input.locale, emptyTopic),
  );
  parts.push(
    emptyTopic
      ? `<section class="archway-reviews-list"><p role="status">${esc(TOPIC_LABELS[topicLocale(input.locale)].empty)}</p></section>`
      : renderReviewList(shown, theme?.starStyle ?? null, { ...input.display, ...localeOption }),
  );
  parts.push(sections.qa);

  const notes: string[] = [];
  if (showVerifiedBadge && shown.some((r) => r.verifiedBuyer)) {
    notes.push(
      `<li class="archway-disclosure-verified"><strong>${esc(s.verifiedBuyer)}</strong>${esc(s.labelSeparator)}${esc(s.noteVerifiedBuyer)}</li>`,
    );
  }
  if (shown.some((r) => r.insiderLabel)) {
    notes.push(
      `<li class="archway-disclosure-insider"><strong>${esc(s.materialConnection)}</strong>${esc(s.labelSeparator)}${esc(s.noteMaterialConnection)}</li>`,
    );
  }
  if (shown.some((r) => r.incentiveDisclosed || r.incentiveDisclosure)) {
    notes.push(
      `<li class="archway-disclosure-incentive"><strong>${esc(s.incentivizedReview)}</strong>${esc(s.labelSeparator)}${esc(s.noteIncentivized)}</li>`,
    );
  }
  if (notes.length > 0)
    parts.push(`<ul class="archway-reviews-disclosures">${notes.join("")}</ul>`);

  const nextCursor = input.page?.nextCursor;
  if (nextCursor) {
    parts.push(
      `<button type="button" class="archway-reviews-more" data-next-cursor="${escapeWidgetHtml(nextCursor)}">${esc(s.loadMoreReviews)}</button>`,
    );
  }

  if (input.subjectKind === "product") {
    if (input.jsonLd && input.display?.richSnippetsProductJsonLd !== false) {
      const productReviews = input.reviews.filter((r) => r.subjectKind === "product");
      parts.push(
        renderProductJsonLdScript({
          ...input.jsonLd,
          summary: input.summary,
          reviews: productReviews,
        }),
      );
    }
    const faq = buildProductQaJsonLd(input.qa ?? []);
    if (faq) parts.push(`<script type="application/ld+json">${faq}</script>`);
  }
  if (sections.scripts) parts.push(sections.scripts);

  return parts.join("");
}

// ---------------------------------------------------------------------------------------------
// Engagement beacons. Privacy-safe by construction: the only identifier is a random token made
// in the browser, and an event carries only ids and a topic slug. No name, email, IP, user agent
// or page URL is ever read. Every call is fail-open and never throws or blocks rendering.
// ---------------------------------------------------------------------------------------------

export type ReviewsTelemetryEventType =
  "widget_viewed" | "filter_used" | "media_opened" | "qa_viewed" | "review_clicked";

const TELEMETRY_EVENT_TYPES: ReadonlySet<string> = new Set<ReviewsTelemetryEventType>([
  "widget_viewed",
  "filter_used",
  "media_opened",
  "qa_viewed",
  "review_clicked",
]);

/** The storage key the session token lives under. */
export const REVIEWS_SESSION_KEY = "archway_rev_session";
/** The cart attribute key the token is copied to. Shopify hides `_`-prefixed attributes from the shopper. */
export const REVIEWS_CART_ATTRIBUTE_KEY = "_archway_rev_session";
const CART_FLAG_PREFIX = "archway_rev_cart:";

const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Storage is rewritten at most this often when events keep arriving. */
const SESSION_TOUCH_MS = 60 * 60 * 1000;
const TELEMETRY_BATCH_SIZE = 20;
const TELEMETRY_FLUSH_DELAY_MS = 500;
const SESSION_TOKEN_LENGTH = 32;
const SESSION_TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;
const URL_SAFE = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_PRODUCT_ID_LENGTH = 512;

/** The slice of `localStorage` the session token needs. */
export interface ReviewsTelemetryStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface ReviewsTelemetryOptions {
  readonly apiOrigin: string;
  readonly publicKey: string;
  /** Defaults to `localStorage`. Pass `null` or `undefined` (the key present) for none: the token then lasts one page. */
  readonly storage?: ReviewsTelemetryStorage | null | undefined;
  /** Defaults to `navigator.sendBeacon`. Pass `undefined` (the key present) to force the `fetch` path. */
  readonly sendBeacon?: ((url: string, data: Blob) => boolean) | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  /** Milliseconds since the epoch. */
  readonly now?: (() => number) | undefined;
  /** Defaults to `crypto.getRandomValues`. */
  readonly randomBytes?: ((length: number) => Uint8Array) | undefined;
}

export interface ReviewsTelemetry {
  /** 32 random url-safe characters, or "" when no random source exists (then nothing is sent). */
  readonly sessionToken: string;
  track(
    type: ReviewsTelemetryEventType,
    productId: string,
    extra?: { readonly reviewId?: string; readonly topic?: string },
  ): void;
  /** Sends everything queued now. Also runs on a short timer and when the page is hidden. */
  flush(): void;
}

interface TelemetryEvent {
  readonly type: ReviewsTelemetryEventType;
  readonly productId: string;
  readonly reviewId?: string;
  readonly topic?: string;
}

/** Browser globals read structurally, since this package builds without a DOM lib. */
interface BrowserGlobals {
  readonly crypto?: { getRandomValues?(array: Uint8Array): Uint8Array };
  readonly localStorage?: ReviewsTelemetryStorage;
  readonly navigator?: { sendBeacon?(url: string, data: Blob): boolean };
  readonly document?: {
    readonly visibilityState?: string;
    addEventListener?(type: string, listener: () => void): void;
  };
  addEventListener?(type: string, listener: () => void): void;
}

const browser = globalThis as unknown as BrowserGlobals;

function browserRandomBytes(length: number): Uint8Array {
  const source = browser.crypto;
  if (typeof source?.getRandomValues !== "function") throw new Error("No random source");
  return source.getRandomValues(new Uint8Array(length));
}

function newSessionToken(randomBytes: (length: number) => Uint8Array): string {
  try {
    const bytes = randomBytes(SESSION_TOKEN_LENGTH);
    if (bytes.length < SESSION_TOKEN_LENGTH) return "";
    // 64 symbols divide 256 evenly, so masking the low six bits adds no bias.
    let token = "";
    for (let i = 0; i < SESSION_TOKEN_LENGTH; i += 1)
      token += URL_SAFE.charAt((bytes[i] ?? 0) & 63);
    return token;
  } catch {
    return "";
  }
}

/**
 * Creates the engagement tracker. The session token lives in storage under `archway_rev_session`
 * as `{ token, expiresAt }` with a 7-day sliding expiry, so a shopper's later order can be tied
 * back to the session without any personal data. Events batch (20 per request, or after a short
 * delay) and go out with `sendBeacon` when it exists, else `fetch` with `keepalive`. Both send
 * `text/plain` so the browser needs no CORS preflight.
 */
export function createReviewsTelemetry(options: ReviewsTelemetryOptions): ReviewsTelemetry {
  const now = options.now ?? Date.now;
  const randomBytes = options.randomBytes ?? browserRandomBytes;
  const origin = options.apiOrigin.replace(/\/+$/, "");
  const pathSafe =
    options.publicKey !== "" &&
    options.publicKey.split("/").every((part) => part !== "." && part !== "..");
  const url = `${origin}/v1/${encodeURIComponent(options.publicKey)}/telemetry`;

  let storage: ReviewsTelemetryStorage | null = null;
  try {
    storage = "storage" in options ? (options.storage ?? null) : (browser.localStorage ?? null);
  } catch {
    storage = null;
  }
  let beacon: ((url: string, data: Blob) => boolean) | undefined;
  try {
    beacon =
      "sendBeacon" in options
        ? options.sendBeacon
        : browser.navigator?.sendBeacon?.bind(browser.navigator);
  } catch {
    beacon = undefined;
  }

  const persist = (token: string): void => {
    try {
      storage?.setItem(
        REVIEWS_SESSION_KEY,
        JSON.stringify({ token, expiresAt: now() + SESSION_TTL_MS }),
      );
    } catch {
      // Private mode or a full quota: the token then lasts for this page only.
    }
  };
  const restore = (): string => {
    try {
      const raw = storage?.getItem(REVIEWS_SESSION_KEY);
      if (!raw) return "";
      const saved: unknown = JSON.parse(raw);
      if (
        isRecord(saved) &&
        typeof saved.token === "string" &&
        SESSION_TOKEN_PATTERN.test(saved.token) &&
        typeof saved.expiresAt === "number" &&
        saved.expiresAt > now()
      ) {
        return saved.token;
      }
    } catch {
      // A corrupt entry is replaced below.
    }
    return "";
  };

  const sessionToken = restore() || newSessionToken(randomBytes);
  let touchedAt: number | null = null;
  const touch = (): void => {
    if (sessionToken === "") return;
    const at = now();
    if (touchedAt !== null && at - touchedAt < SESSION_TOUCH_MS) return;
    touchedAt = at;
    persist(sessionToken);
  };
  touch();

  const viewed = new Set<string>();
  let queue: TelemetryEvent[] = [];
  let timer: unknown = null;

  const send = (events: readonly TelemetryEvent[]): void => {
    const json = JSON.stringify({ sessionToken, events });
    try {
      if (beacon?.(url, new Blob([json], { type: "text/plain" }))) return;
    } catch {
      // Fall through to fetch.
    }
    try {
      const result: unknown = (options.fetchImpl ?? fetch)(url, {
        method: "POST",
        body: json,
        keepalive: true,
        headers: { "content-type": "text/plain" },
      });
      Promise.resolve(result).catch(() => undefined);
    } catch {
      // Telemetry is best effort.
    }
  };

  const flush = (): void => {
    try {
      if (timer !== null) {
        clearTimeout(timer as Parameters<typeof clearTimeout>[0]);
        timer = null;
      }
      const events = queue;
      queue = [];
      if (sessionToken === "" || !pathSafe) return;
      for (let i = 0; i < events.length; i += TELEMETRY_BATCH_SIZE) {
        send(events.slice(i, i + TELEMETRY_BATCH_SIZE));
      }
    } catch {
      queue = [];
    }
  };

  const schedule = (): void => {
    if (timer !== null) return;
    timer = setTimeout(() => {
      timer = null;
      flush();
    }, TELEMETRY_FLUSH_DELAY_MS);
    // Never keep a Node process alive for a beacon.
    (timer as { unref?: () => void }).unref?.();
  };

  const track: ReviewsTelemetry["track"] = (type, productId, extra) => {
    try {
      if (sessionToken === "" || !pathSafe) return;
      if (!TELEMETRY_EVENT_TYPES.has(type)) return;
      if (typeof productId !== "string" || productId === "") return;
      if (productId.length > MAX_PRODUCT_ID_LENGTH) return;
      if (type === "widget_viewed") {
        if (viewed.has(productId)) return;
        viewed.add(productId);
      }
      // A malformed optional id would make the whole batch invalid, so it is left out instead.
      const reviewId = extra?.reviewId;
      const topic = extra?.topic;
      queue.push({
        type,
        productId,
        ...(typeof reviewId === "string" && UUID_PATTERN.test(reviewId) ? { reviewId } : {}),
        ...(typeof topic === "string" && TOPIC_SLUG_PATTERN.test(topic) ? { topic } : {}),
      });
      touch();
      if (queue.length >= TELEMETRY_BATCH_SIZE) flush();
      else schedule();
    } catch {
      // Never surface a tracking failure to the page.
    }
  };

  try {
    // The last events of a visit are sent as the page goes away.
    browser.addEventListener?.("pagehide", flush);
    browser.document?.addEventListener?.("visibilitychange", () => {
      if (browser.document?.visibilityState === "hidden") flush();
    });
  } catch {
    // No page lifecycle here (a worker or a test): the timer still flushes.
  }

  return { sessionToken, track, flush };
}

/**
 * The cart attribute a storefront sets so the order carries the session back (as a note
 * attribute) for review-influenced revenue attribution. Skip it when `value` is "".
 */
export function sessionCartAttribute(telemetry: Pick<ReviewsTelemetry, "sessionToken">): {
  readonly key: typeof REVIEWS_CART_ATTRIBUTE_KEY;
  readonly value: string;
} {
  return { key: REVIEWS_CART_ATTRIBUTE_KEY, value: telemetry.sessionToken };
}

const cartWritesInFlight = new Set<string>();

/**
 * Copies the session token to the Shopify cart (`POST /cart/update.js` on the storefront origin,
 * never the API origin) so the `orders/create` webhook carries it. Writes at most once per token:
 * a storage flag is set only after a 2xx answer, so a failure retries on a later call. Never more
 * than one request is in flight. Never throws or rejects, and never reads the response body.
 * Resolves true when the cart carries the token (written now, or flagged already).
 */
export async function writeCartSessionAttribute(options: {
  readonly sessionToken: string;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly storage?: ReviewsTelemetryStorage | null | undefined;
}): Promise<boolean> {
  const token = options.sessionToken;
  if (token === "" || cartWritesInFlight.has(token)) return false;
  let storage: ReviewsTelemetryStorage | null = null;
  try {
    storage = "storage" in options ? (options.storage ?? null) : (browser.localStorage ?? null);
  } catch {
    storage = null;
  }
  const flag = `${CART_FLAG_PREFIX}${token}`;
  try {
    if (storage?.getItem(flag)) return true;
  } catch {
    // Unreadable storage: fall through and write.
  }
  const fetchImpl = options.fetchImpl ?? (typeof fetch === "function" ? fetch : undefined);
  if (!fetchImpl) return false;
  cartWritesInFlight.add(token);
  try {
    const response = await fetchImpl("/cart/update.js", {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({ attributes: { [REVIEWS_CART_ATTRIBUTE_KEY]: token } }),
    });
    if (!response.ok) return false;
    try {
      storage?.setItem(flag, "1");
    } catch {
      // Private mode or a full quota: the caller still knows the write worked.
    }
    return true;
  } catch {
    return false;
  } finally {
    cartWritesInFlight.delete(token);
  }
}

/** Structural element type so this module needs no DOM lib; `Element` satisfies it. */
export interface HydratableWidgetElement {
  getAttribute(name: string): string | null;
  /** With `style`, lets hydration apply the theme without replacing the host's own styles. */
  setAttribute?(name: string, value: string): void;
  readonly style?: { setProperty(name: string, value: string): void };
  innerHTML: string;
  querySelector?(selector: string): { outerHTML: string; focus?(): void } | null;
  addEventListener?(type: string, listener: (event: { target?: unknown }) => void): void;
  setAttribute?(name: string, value: string): void;
}

export interface HydrationRoot {
  querySelectorAll(selector: string): ArrayLike<HydratableWidgetElement>;
}

/** Sets the theme's data attributes and `--ar-*` vars on a host. `theme` is already validated. */
function applyThemeToHost(host: HydratableWidgetElement, theme: WidgetTheme): void {
  host.setAttribute?.("data-layout", theme.layout);
  host.setAttribute?.("data-star-style", theme.starStyle);
  host.setAttribute?.("data-color-scheme", theme.colorScheme);
  for (const [name, value] of Object.entries(theme.cssVars)) host.style?.setProperty(name, value);
}

/** What a click target must offer. A real `Element` does; a bare fake may offer only attributes. */
interface ClickTarget {
  getAttribute?(name: string): string | null;
  closest?(selector: string): ClickTarget | null;
  readonly tagName?: string;
}

/** The nearest element at or above `target` matching `selector`; `attr` is the fallback without `closest`. */
function ancestor(target: ClickTarget | null, selector: string, attr?: string): ClickTarget | null {
  if (!target) return null;
  if (typeof target.closest === "function") return target.closest(selector);
  return attr !== undefined && target.getAttribute?.(attr) != null ? target : null;
}

/** Review ids are anchored as `#review-{id}` by `renderReviewListHtml`. */
function reviewIdOf(item: ClickTarget | null): string | undefined {
  const anchor = item?.getAttribute?.("id");
  return anchor?.startsWith("review-") ? anchor.slice("review-".length) : undefined;
}

function isMediaTarget(target: ClickTarget): boolean {
  const tag = target.tagName?.toUpperCase();
  return (
    tag === "IMG" ||
    tag === "VIDEO" ||
    target.getAttribute?.("data-media-id") != null ||
    ancestor(target, "[data-media-id], img, video") !== null
  );
}

/**
 * Zero-dependency browser hydrator. Finds `[data-archway-reviews-widget]` hosts, reads their public
 * config (`publicKey`, `productId`, optional `limit`, `locale`, `translateTo`), fetches the page and
 * the product's topic chips in parallel, and replaces the list while preserving any SSR SKU-family
 * group badge, `<script type="application/ld+json">` nodes, AI summary, attributes and Q&A.
 * `translateTo` is sent to the API; the list renders in `locale`, or in `translateTo` when no
 * `locale` is set. When the response carries a theme, the host gets its data attributes and
 * `--ar-*` vars.
 *
 * With a `click` listener on the host it also wires pagination (`.archway-reviews-more`), topic
 * chips (a chip filters the list, the active chip or "All reviews" clears it, and "Load more"
 * keeps the filter) and engagement beacons. `telemetry` defaults to a tracker made per public key
 * when the page has `crypto.getRandomValues`; pass `false` to turn beacons off. Topics and
 * telemetry fail open: neither can stop the reviews from rendering.
 */
export async function hydrateReviewsWidgets(options: {
  readonly root: HydrationRoot;
  readonly apiOrigin: string;
  readonly fetchImpl?: typeof fetch;
  readonly telemetry?: ReviewsTelemetry | false;
  /** Copy the session token to the Shopify cart on the first interaction. Defaults to true. */
  readonly cartAttribution?: boolean | undefined;
}): Promise<number> {
  const hosts = options.root.querySelectorAll("[data-archway-reviews-widget]");
  const autoTelemetry = new Map<string, ReviewsTelemetry | null>();
  const telemetryFor = (publicKey: string): ReviewsTelemetry | null => {
    if (options.telemetry === false) return null;
    if (options.telemetry) return options.telemetry;
    if (typeof browser.crypto?.getRandomValues !== "function") return null;
    if (!autoTelemetry.has(publicKey)) {
      let made: ReviewsTelemetry | null = null;
      try {
        made = createReviewsTelemetry({
          apiOrigin: options.apiOrigin,
          publicKey,
          ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        });
      } catch {
        made = null;
      }
      autoTelemetry.set(publicKey, made);
    }
    return autoTelemetry.get(publicKey) ?? null;
  };

  let hydrated = 0;
  for (let i = 0; i < hosts.length; i += 1) {
    const host = hosts[i];
    if (!host) continue;
    const config = parseWidgetConfigAttr(host.getAttribute("data-archway-reviews-config"));
    const publicKey = config?.publicKey;
    const productId = config?.productId;
    if (typeof publicKey !== "string" || typeof productId !== "string") continue;
    const limit = typeof config?.limit === "number" ? config.limit : undefined;
    const translateTo = typeof config?.translateTo === "string" ? config.translateTo : undefined;
    const renderLocale = typeof config?.locale === "string" ? config.locale : translateTo;
    const preservedGroup =
      host.querySelector?.(".archway-reviews-group-badge")?.outerHTML ??
      /<div class="archway-reviews-group-badge"[^>]*>[\s\S]*?<\/div>/.exec(host.innerHTML)?.[0] ??
      "";
    // Product and FAQPage JSON-LD can both be present; keep every SSR script node.
    const preservedJsonLd =
      Array.from(
        host.innerHTML.matchAll(/<script type="application\/ld\+json">[\s\S]*?<\/script>/g),
        (m) => m[0],
      ).join("") ||
      (host.querySelector?.('script[type="application/ld+json"]')?.outerHTML ?? "");
    // The public page response carries no AI summary, attributes or Q&A, so keep the SSR sections.
    const preservedTop = Array.from(
      host.innerHTML.matchAll(
        /<section class="archway-(?:ai-summary|attributes)\b[^"]*">[\s\S]*?<\/section>/g,
      ),
      (m) => m[0],
    ).join("");
    const preservedQa =
      /<section class="archway-qa">[\s\S]*?<\/section>/.exec(host.innerHTML)?.[0] ?? "";

    const telemetry = telemetryFor(publicKey);
    let cartDone = false;
    let cartPending = false;
    const writeCart = (): void => {
      try {
        const token = telemetry?.sessionToken;
        if (!token || cartDone || cartPending || options.cartAttribution === false) return;
        cartPending = true;
        writeCartSessionAttribute({
          sessionToken: token,
          ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        }).then(
          (ok) => {
            cartPending = false;
            if (ok) cartDone = true;
          },
          () => {
            cartPending = false;
          },
        );
      } catch {
        cartPending = false;
      }
    };
    const track = (
      type: ReviewsTelemetryEventType,
      extra?: { readonly reviewId?: string; readonly topic?: string },
    ): void => {
      try {
        telemetry?.track(type, productId, extra);
      } catch {
        // A tracking failure must never reach the shopper.
      }
      if (type !== "widget_viewed") writeCart();
    };

    let topics: readonly WidgetTopic[] = [];
    let activeTopic: string | null = null;
    // Each render takes a ticket, so a response that is no longer the latest is dropped.
    let latest = 0;

    const loadPage = (cursor?: string) =>
      fetchProductReviews({
        apiOrigin: options.apiOrigin,
        publicKey,
        productId,
        ...(activeTopic ? { topic: activeTopic } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(cursor ? { cursor } : {}),
        ...(translateTo !== undefined ? { translateTo } : {}),
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      });

    const paint = (page: Awaited<ReturnType<typeof loadPage>>) => {
      const theme = page.config?.theme ?? null;
      if (theme) applyThemeToHost(host, theme);
      const rendered = renderWidgetBodyHtml(
        {
          subjectKind: "product",
          summary: page.summary,
          reviews: page.reviews,
          page: { pageSize: limit ?? page.reviews.length, nextCursor: page.nextCursor },
          ...(renderLocale !== undefined ? { locale: renderLocale } : {}),
          topics,
          activeTopic,
          ...(page.config
            ? {
                display: {
                  showVerifiedBadge: page.config.showVerifiedBadge,
                  showPhotos: page.config.showPhotos,
                },
              }
            : {}),
        },
        theme,
        { top: preservedTop, qa: preservedQa, scripts: preservedJsonLd },
      );
      host.innerHTML = `${preservedGroup}${rendered}`;
      const locale = widgetDisplayLocale(renderLocale);
      if (renderLocale !== undefined && locale !== "en") {
        host.setAttribute?.("lang", locale);
        if (widgetDirection(locale) === "rtl") host.setAttribute?.("dir", "rtl");
      }
    };

    // Reviews are requested first and topics beside them, so topics add no round trip.
    const pageRequest = loadPage();
    const topicsRequest = fetchProductTopics({
      apiOrigin: options.apiOrigin,
      publicKey,
      productId,
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    });
    const firstPage = await pageRequest;
    topics = await topicsRequest;
    paint(firstPage);
    track("widget_viewed");

    /** Re-renders from the API. A failure keeps the page as it was and runs `revert`. */
    const rerender = (cursor: string | undefined, revert?: () => void, focusSlug?: string) => {
      const mine = ++latest;
      loadPage(cursor).then(
        (page) => {
          if (mine !== latest) return;
          paint(page);
          // Repainting replaces the chip that had focus, so hand focus to its replacement.
          if (focusSlug !== undefined) {
            host.querySelector?.(`[data-topic-slug="${focusSlug}"]`)?.focus?.();
          }
        },
        () => {
          if (mine === latest) revert?.();
        },
      );
    };

    const chooseTopic = (slug: string) => {
      const next = slug === "" || slug === activeTopic ? null : slug;
      if (next !== null && !TOPIC_SLUG_PATTERN.test(next)) return;
      const previous = activeTopic;
      activeTopic = next;
      track("filter_used", next === null ? undefined : { topic: next });
      rerender(
        undefined,
        () => {
          activeTopic = previous;
        },
        slug === "" ? (previous ?? undefined) : slug,
      );
    };

    let qaTracked = false;
    const onClick = (target: ClickTarget | null) => {
      const chip = ancestor(target, "[data-topic-slug]", "data-topic-slug");
      if (chip) {
        chooseTopic(chip.getAttribute?.("data-topic-slug") ?? "");
        return;
      }
      const more = ancestor(target, "[data-next-cursor]", "data-next-cursor");
      const nextCursor = more?.getAttribute?.("data-next-cursor");
      if (nextCursor) {
        rerender(nextCursor);
        return;
      }
      if (!target) return;
      // One event per click, the most specific one: media beats a plain review click.
      const reviewId = reviewIdOf(ancestor(target, "article.archway-review-item"));
      const extra = reviewId === undefined ? undefined : { reviewId };
      if (isMediaTarget(target)) track("media_opened", extra);
      else if (reviewId !== undefined) track("review_clicked", extra);
      else if (!qaTracked && ancestor(target, ".archway-qa") !== null) {
        qaTracked = true;
        track("qa_viewed");
      }
    };
    host.addEventListener?.("click", (event) => {
      try {
        onClick(event.target as ClickTarget | null);
      } catch {
        // A click handler must never throw into the page.
      }
    });
    hydrated += 1;
  }
  return hydrated;
}

// ---------------------------------------------------------------------------------------------
// <archway-reviews>: a Shadow DOM custom element. Typed structurally so this module needs no DOM lib.
// ---------------------------------------------------------------------------------------------

interface ElementShadowRoot {
  innerHTML: string;
  addEventListener?(type: string, listener: (event: { target?: unknown }) => void): void;
}

interface ElementHost {
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  attachShadow(init: { mode: "open" }): ElementShadowRoot;
}

interface ElementGlobals {
  customElements?: {
    get(name: string): unknown;
    define(name: string, constructor: unknown): void;
  };
  HTMLElement?: new () => ElementHost;
}

/** Minimal scoped styles: RTL, the translation notice and the `<details>` original toggle. */
const ELEMENT_STYLE = `<style>
:host { display: block; }
:host([dir="rtl"]) { direction: rtl; text-align: start; }
.archway-review-item { margin: 0 0 1rem; }
.archway-review-translation { margin: 0.25rem 0; font-size: 0.85em; opacity: 0.75; }
.archway-review-original { margin: 0.25rem 0 0.5rem; }
.archway-review-original summary { cursor: pointer; }
.archway-review-original > div { margin-top: 0.25rem; padding-inline-start: 0.75rem; border-inline-start: 3px solid currentColor; }
.archway-reviews-more { cursor: pointer; }
</style>`;

/**
 * Registers `<archway-reviews api-origin public-key product-id [locale] [limit]>`. On connect it
 * attaches an open shadow root, sets `lang` and `dir` on the host, fetches the first page (with
 * `translateTo=<locale>` when a locale is set) and renders the localized widget section.
 *
 * Returns true when it registered the element. Returns false, without throwing, when the browser
 * APIs are missing or the tag is already defined, so it is safe to call from SSR and more than once.
 */
export function defineArchwayReviewsElement(
  options: { readonly tagName?: string; readonly fetchImpl?: typeof fetch } = {},
): boolean {
  const g = globalThis as unknown as ElementGlobals;
  const tagName = options.tagName ?? "archway-reviews";
  const registry = g.customElements;
  const Base = g.HTMLElement;
  if (!registry || !Base || registry.get(tagName) !== undefined) return false;

  class ArchwayReviewsElement extends Base {
    static observedAttributes = ["api-origin", "public-key", "product-id", "locale", "limit"];
    private shadow: ElementShadowRoot | undefined;
    private connected = false;
    private renderToken = 0;

    private ensureShadow(): ElementShadowRoot {
      if (!this.shadow) {
        this.shadow = this.attachShadow({ mode: "open" });
        this.shadow.addEventListener?.("click", (event) => {
          const target = event.target as { getAttribute?: (name: string) => string | null } | null;
          const nextCursor = target?.getAttribute?.("data-next-cursor");
          if (nextCursor) void this.render(nextCursor);
        });
      }
      return this.shadow;
    }

    connectedCallback(): Promise<void> {
      this.connected = true;
      return this.render();
    }

    disconnectedCallback(): void {
      this.connected = false;
    }

    attributeChangedCallback(): void {
      if (this.connected) void this.render();
    }

    /** Fetches a page and renders it. A failed or stale fetch leaves the shadow root unchanged. */
    async render(cursor?: string): Promise<void> {
      const shadow = this.ensureShadow();
      const apiOrigin = this.getAttribute("api-origin");
      const publicKey = this.getAttribute("public-key");
      const productId = this.getAttribute("product-id");
      if (!apiOrigin || !publicKey || !productId) return;
      const localeAttr = this.getAttribute("locale");
      const locale = localeAttr ? widgetDisplayLocale(localeAttr) : undefined;
      if (locale !== undefined) {
        this.setAttribute("lang", locale);
        this.setAttribute("dir", widgetDirection(locale));
      }
      const limit = Number(this.getAttribute("limit"));
      const pageSize = Number.isSafeInteger(limit) && limit > 0 ? limit : undefined;
      const token = (this.renderToken += 1);
      try {
        const page = await fetchProductReviews({
          apiOrigin,
          publicKey,
          productId,
          ...(pageSize !== undefined ? { limit: pageSize } : {}),
          ...(cursor ? { cursor } : {}),
          ...(locale !== undefined ? { translateTo: resolveWidgetLocale(locale) } : {}),
          ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        });
        if (token !== this.renderToken) return;
        shadow.innerHTML =
          ELEMENT_STYLE +
          renderReviewsWidgetSectionHtml({
            subjectKind: "product",
            summary: page.summary,
            reviews: page.reviews,
            page: { pageSize: pageSize ?? page.reviews.length, nextCursor: page.nextCursor },
            ...(locale !== undefined ? { locale } : {}),
            ...(page.config
              ? {
                  display: {
                    showVerifiedBadge: page.config.showVerifiedBadge,
                    showPhotos: page.config.showPhotos,
                  },
                }
              : {}),
          });
      } catch {
        // Fail closed: an invalid or failed response renders nothing new.
      }
    }
  }

  registry.define(tagName, ArchwayReviewsElement);
  return true;
}
