// Self-contained: this package is packed and installed on its own (archway-shop, Hydrogen
// storefronts), so it must not import anything outside its own directory. The rich-snippet and
// SSR helpers below mirror the core rich-snippets module exactly; a parity test keeps them in step.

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
  readonly language: string | null;
  readonly submittedAt: string;
  readonly replies: readonly { readonly body: string; readonly postedAt: string }[];
  readonly media: readonly {
    readonly id: string;
    readonly kind: string;
    readonly url?: string | null;
    readonly playbackUrl?: string | null;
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

function disclosedReviewBody(review: WidgetReviewItem): string {
  const insider = review.insiderLabel ? `[Disclosure: ${review.insiderLabel}] ` : "";
  const incentive = review.incentiveDisclosed ? "[Incentivized review] " : "";
  return insider + incentive + review.body;
}

/**
 * Builds schema.org `Product` JSON-LD with `aggregateRating` and up to 10 `review` nodes.
 * Strictly filters to `subjectKind === "product"` reviews — store reviews NEVER emit star markup (§3.4).
 */
export function buildProductReviewsJsonLd(params: {
  readonly productName: string;
  readonly productUrl: string;
  readonly productId: string;
  readonly sku?: string;
  readonly existingProductIdRef?: string;
  readonly summary: WidgetRatingSummary;
  readonly reviews: readonly WidgetReviewItem[];
}): ProductJsonLdDocument {
  const summary = ratingSummary(params.summary);
  const productReviews = params.reviews
    .filter((r) => r.subjectKind === "product" && r.productId === params.productId)
    .slice(0, 10);

  return {
    "@context": "https://schema.org",
    "@type": "Product",
    ...(params.existingProductIdRef ? { "@id": params.existingProductIdRef } : {}),
    name: params.productName,
    url: params.productUrl,
    ...(params.sku ? { sku: params.sku } : {}),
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
          review: productReviews.map((r) => ({
            "@type": "Review" as const,
            author: { "@type": "Person" as const, name: r.authorName?.trim() || "Anonymous" },
            datePublished: r.submittedAt.slice(0, 10),
            ...(r.title ? { name: r.title } : {}),
            reviewBody: disclosedReviewBody(r),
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

export function renderStarBadgeHtml(input: Pick<WidgetRatingSummary, "count" | "average">): string {
  const summary = ratingSummary(input);
  if (!summary) {
    return `<div class="archway-reviews-badge" data-count="0"><span>No reviews yet</span></div>`;
  }
  const avg = summary.average.toFixed(1);
  const full = Math.round(summary.average);
  const stars = `${"★".repeat(full)}${"☆".repeat(5 - full)}`;
  return `<div class="archway-reviews-badge" data-rating="${escapeHtml(avg)}" data-count="${summary.count}"><span aria-label="${escapeHtml(avg)} out of 5 stars">${stars}</span> <strong>${escapeHtml(avg)}</strong> <span>(${summary.count.toLocaleString("en-US")} ${summary.count === 1 ? "review" : "reviews"})</span></div>`;
}

function safeMediaUrl(url: string | null | undefined): string {
  if (!url || /[\\\p{Cc}]/u.test(url)) return "";
  if (url.startsWith("/") && !url.startsWith("//")) return escapeHtml(url);
  if (!/^https:\/\/[^/\s]/i.test(url) || !URL.canParse(url)) return "";
  return escapeHtml(url);
}

function renderMedia(item: WidgetReviewItem["media"][number]): string {
  const src = safeMediaUrl(item.url);
  if (item.kind === "image" && src)
    return `<img loading="lazy" src="${src}" alt="Customer review photo">`;
  if (item.kind !== "video") return "";
  const playback = safeMediaUrl(item.playbackUrl);
  if (!playback && !src) return "";
  const sources =
    (playback ? `<source src="${playback}" type="application/vnd.apple.mpegurl">` : "") +
    (src && src !== playback ? `<source src="${src}">` : "");
  const poster = safeMediaUrl(item.posterUrl);
  return `<video controls preload="metadata" playsinline${poster ? ` poster="${poster}"` : ""}>${sources}</video>`;
}

export interface ReviewListOptions {
  /** Default true. Hides only the "Verified Buyer" badge. */
  readonly showVerifiedBadge?: boolean;
  /** Default true. Hides review images and videos. */
  readonly showPhotos?: boolean;
}

/**
 * Shared SSR HTML renderer for published reviews. Every user field is strictly HTML-escaped;
 * every review carries `#review-{id}` for Google Product Reviews `review_url` anchors (§8).
 * Insider and incentive labels are FTC 16 CFR 465 disclosures and render regardless of options.
 */
export function renderReviewListHtml(
  reviews: readonly WidgetReviewItem[],
  options: ReviewListOptions = {},
): string {
  const showVerifiedBadge = options.showVerifiedBadge !== false;
  const showPhotos = options.showPhotos !== false;
  if (reviews.length === 0) {
    return `<section class="archway-reviews-list"><p>No published reviews yet.</p></section>`;
  }
  const items = reviews
    .map((r) => {
      const safeId = escapeHtml(r.id);
      const author = escapeHtml(r.authorName?.trim() || "Anonymous");
      const title = r.title ? `<h3>${escapeHtml(r.title)}</h3>` : "";
      const body = `<p>${escapeHtml(r.body)}</p>`;
      const badges: string[] = [];
      if (r.verifiedBuyer && showVerifiedBadge)
        badges.push(`<span class="archway-badge-verified">Verified Buyer</span>`);
      if (r.insiderLabel) {
        badges.push(`<span class="archway-badge-insider">${escapeHtml(r.insiderLabel)}</span>`);
      }
      if (r.incentiveDisclosed) {
        badges.push(`<span class="archway-badge-incentive">Incentivized Review</span>`);
      }
      const replies = r.replies
        .map(
          (rep) =>
            `<div class="archway-review-reply"><p>${escapeHtml(rep.body)}</p><time datetime="${escapeHtml(rep.postedAt)}">${escapeHtml(rep.postedAt.slice(0, 10))}</time></div>`,
        )
        .join("");
      const rating = starRating(r.rating);
      const stars = `${"★".repeat(rating)}${"☆".repeat(5 - rating)}`;
      return `<article id="review-${safeId}" class="archway-review-item" data-rating="${rating}"><header><span aria-label="${rating} out of 5 stars">${stars}</span> <strong>${author}</strong> ${badges.join(" ")} <time datetime="${escapeHtml(r.submittedAt)}">${escapeHtml(r.submittedAt.slice(0, 10))}</time></header>${title}${body}${showPhotos ? r.media.map(renderMedia).join("") : ""}${replies}</article>`;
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

function themePills(themes: readonly string[]): string {
  return (
    themes.map((theme) => `<span class="archway-theme">${escapeHtml(theme)}</span>`).join(" ") ||
    "—"
  );
}

export function renderAiSummaryHtml(summary: WidgetAiSummary): string {
  const span = `${summary.minRatingSeen}–${summary.maxRatingSeen}★`;
  return `<section class="archway-ai-summary">
    <h3>AI review summary</h3>
    <p class="tabular-nums">${safeCount(summary.sourceReviewCount)} reviews · ${escapeHtml(span)}</p>
    <p>${escapeHtml(summary.summaryText)}</p>
    <h4>Positive themes</h4>${themePills(summary.positiveThemes)}
    <h4>Critical themes</h4>${themePills(summary.criticalThemes)}
  </section>`;
}

export interface WidgetAttributeSummary {
  readonly attributeKey: string;
  readonly label: string;
  readonly totalResponses: number;
  readonly averageScale: number | null;
  readonly valueCounts: readonly { readonly value: string; readonly count: number }[];
}

export function renderAttributeRollupsHtml(attributes: readonly WidgetAttributeSummary[]): string {
  if (!attributes.length) return "";
  const rows = attributes.map(
    ({ attributeKey, label, totalResponses, averageScale, valueCounts }) => {
      const scale =
        averageScale !== null && averageScale >= 1 && averageScale <= 5
          ? `<meter min="1" max="5" value="${averageScale}" aria-label="${escapeHtml(label)}"></meter> ${averageScale.toFixed(1)} / 5`
          : "";
      const values = valueCounts
        .map(({ value, count }) => `<li>${escapeHtml(value)} · ${safeCount(count)}</li>`)
        .join("");
      return `<div data-attribute="${escapeHtml(attributeKey)}"><h4>${escapeHtml(label)} (${safeCount(totalResponses)})</h4>${scale}<ul>${values}</ul></div>`;
    },
  );
  return `<section class="archway-attributes tabular-nums"><h3>Buyer attributes</h3>${rows.join("")}</section>`;
}

export type WidgetTopicSentiment = "positive" | "mixed" | "negative";

/** One smart topic filter chip: what shoppers mention in this product's reviews. */
export interface WidgetTopic {
  readonly slug: string;
  readonly label: string;
  readonly sentiment: WidgetTopicSentiment;
  readonly mentionCount: number;
}

const TOPIC_SENTIMENTS: Readonly<
  Record<WidgetTopicSentiment, { readonly glyph: string; readonly meaning: string }>
> = {
  positive: { glyph: "✓", meaning: "Mostly positive" },
  mixed: { glyph: "~", meaning: "Mixed" },
  negative: { glyph: "✗", meaning: "Mostly negative" },
};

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
): string {
  if (topics.length === 0) return "";
  const chips = topics.map((topic) => {
    const { glyph, meaning } = TOPIC_SENTIMENTS[topic.sentiment] ?? TOPIC_SENTIMENTS.mixed;
    const count = safeCount(topic.mentionCount);
    const label = escapeHtml(topic.label);
    const name = `${meaning}: ${topic.label}, ${count.toLocaleString("en-US")} ${count === 1 ? "mention" : "mentions"}`;
    return `<button type="button" class="archway-topic-chip" data-topic-slug="${escapeHtml(topic.slug)}" data-sentiment="${escapeHtml(topic.sentiment)}" aria-pressed="${topic.slug === activeSlug ? "true" : "false"}" aria-label="${escapeHtml(name)}">${glyph} ${label} (${count.toLocaleString("en-US")})</button>`;
  });
  const all =
    activeSlug !== null
      ? [
          `<button type="button" class="archway-topic-chip archway-topic-chip-all" data-topic-slug="" aria-pressed="false">All reviews</button>`,
        ]
      : [];
  return `<nav class="archway-topic-chips" aria-label="Filter reviews by topic">${[...all, ...chips].join("")}</nav>`;
}

export interface WidgetQaItem {
  readonly id: string;
  readonly state: "published" | "pending" | "hidden" | "erased";
  readonly body: string;
  readonly authorDisplayName: string | null;
  readonly answers: readonly {
    readonly authorKind: "merchant" | "verified_buyer";
    readonly authorDisplayName: string | null;
    readonly body: string;
  }[];
}

export function renderProductQaHtml(questions: readonly WidgetQaItem[]): string {
  const published = questions.filter((q) => q.state === "published");
  if (!published.length) return "";
  const items = published.map((q) => {
    const answers = q.answers
      .map((a) => {
        const badge = a.authorKind === "merchant" ? "Merchant" : "Verified Buyer";
        return `<div class="archway-answer"><strong>${escapeHtml(a.authorDisplayName || "Anonymous")}</strong> <span class="archway-badge">${badge}</span><p>${escapeHtml(a.body)}</p></div>`;
      })
      .join("");
    return `<article id="question-${escapeHtml(q.id)}"><h4>${escapeHtml(q.body)}</h4><p>${escapeHtml(q.authorDisplayName || "Anonymous")}</p>${answers}</article>`;
  });
  return `<section class="archway-qa"><h3>Questions and answers</h3>${items.join("")}</section>`;
}

/** Script-safe FAQPage JSON text. Omit the script when there are no published answers. */
export function buildProductQaJsonLd(questions: readonly WidgetQaItem[]): string {
  const mainEntity = questions
    .filter((q) => q.state === "published" && q.answers.length > 0)
    .map((q) => ({
      "@type": "Question",
      name: q.body,
      acceptedAnswer: q.answers.map((a) => ({ "@type": "Answer", text: a.body })),
    }));
  return mainEntity.length
    ? serializeSafeJsonLd({ "@context": "https://schema.org", "@type": "FAQPage", mainEntity })
    : "";
}

export interface FetchProductReviewsOptions {
  readonly apiOrigin: string;
  readonly publicKey: string;
  readonly productId: string;
  readonly limit?: number;
  readonly cursor?: string;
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
    [value.title, value.authorName, value.insiderLabel, value.language].every(
      (field) => field === null || typeof field === "string",
    ) &&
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
        [item.url, item.playbackUrl, item.posterUrl].every(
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
  if (typeof showVerifiedBadge !== "boolean" || typeof showPhotos !== "boolean") return null;
  if (pageSize !== undefined && !(typeof pageSize === "number" && Number.isSafeInteger(pageSize))) {
    return null;
  }
  if (richSnippetsProductJsonLd !== undefined && typeof richSnippetsProductJsonLd !== "boolean") {
    return null;
  }
  return {
    showVerifiedBadge,
    showPhotos,
    ...(pageSize !== undefined ? { pageSize } : {}),
    ...(richSnippetsProductJsonLd !== undefined ? { richSnippetsProductJsonLd } : {}),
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
}

/**
 * SKU-family / variant rollup badge, e.g. `4.9 ★ · 142 reviews across 4 variants`.
 * Cross-store shares are disclosed so shoppers know some reviews came from a sister storefront.
 */
export function renderProductGroupBadgeHtml(input: ProductGroupBadgeInput): string {
  const count = safeCount(input.reviewCount);
  const variants = safeCount(input.variantCount);
  const scope = input.scopeLabel ? ` data-scope="${escapeWidgetHtml(input.scopeLabel)}"` : "";
  if (count === 0 || input.averageRating === null || !Number.isFinite(input.averageRating)) {
    return `<div class="archway-reviews-group-badge" data-count="0"${scope}><span>No reviews yet</span></div>`;
  }
  const avg = formatRating(input.averageRating);
  const reviewsWord = count === 1 ? "review" : "reviews";
  const variantsText = variants > 1 ? ` across ${variants.toLocaleString("en-US")} variants` : "";
  const verified =
    input.verifiedReviewCount !== undefined
      ? ` · ${safeCount(input.verifiedReviewCount).toLocaleString("en-US")} verified`
      : "";
  const text = `${count.toLocaleString("en-US")} ${reviewsWord}${variantsText}${verified}`;
  const scopeText = input.scopeLabel
    ? ` <span class="archway-group-scope">${escapeWidgetHtml(input.scopeLabel)}</span>`
    : "";
  const shared = input.includesCrossStoreShares
    ? ` <span class="archway-badge-shared">Includes reviews shared from our other stores</span>`
    : "";
  return `<div class="archway-reviews-group-badge" data-rating="${avg}" data-count="${count}" data-variants="${variants}" data-cross-store="${input.includesCrossStoreShares ? "true" : "false"}"${scope}><span aria-label="${avg} out of 5 stars">${avg} ★</span> · <span>${text}</span>${scopeText}${shared}</div>`;
}

/** Compact badge used to preview a Checkout CRO rating banner variant in the storefront. */
export function renderCheckoutCroPreviewBadgeHtml(input: {
  readonly averageRating: number | null;
  readonly reviewCount: number;
  readonly variantKey?: string;
}): string {
  const count = safeCount(input.reviewCount);
  const variant = input.variantKey
    ? ` data-experiment-variant="${escapeWidgetHtml(input.variantKey)}"`
    : "";
  if (count === 0 || input.averageRating === null || !Number.isFinite(input.averageRating)) {
    return `<div class="archway-cro-preview-badge" data-count="0"${variant}></div>`;
  }
  const avg = formatRating(input.averageRating);
  return `<div class="archway-cro-preview-badge" data-rating="${avg}" data-count="${count}"${variant}><span aria-label="${avg} out of 5 stars">${avg} ★</span> <span>${count.toLocaleString("en-US")} ${count === 1 ? "review" : "reviews"}</span></div>`;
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
}

/**
 * Full SSR widget section: star summary, optional SKU-family badge, paginated list, verified-buyer
 * and FTC material-connection disclosures, and at most one XSS-safe Product JSON-LD block.
 */
export function renderReviewsWidgetSectionHtml(input: ReviewsWidgetSectionInput): string {
  if (input.subjectKind !== "product" && input.subjectKind !== "store") return "";
  const configAttr = input.config
    ? ` data-archway-reviews-config="${serializeWidgetConfigAttr(input.config)}"`
    : "";
  return `<section class="archway-reviews-widget" data-archway-reviews-widget data-subject="${input.subjectKind}"${configAttr}>${renderWidgetBodyHtml(input)}</section>`;
}

/** Already-rendered rich sections. `top` sits above the list and `qa` below it. */
interface WidgetRichSections {
  readonly top: string;
  readonly qa: string;
  /** Script tags to keep as-is (the hydrator preserves SSR JSON-LD). */
  readonly scripts?: string;
}

function renderRichSections(input: ReviewsWidgetSectionInput): WidgetRichSections {
  return {
    top:
      (input.aiSummary ? renderAiSummaryHtml(input.aiSummary) : "") +
      renderAttributeRollupsHtml(input.attributes ?? []),
    qa: renderProductQaHtml(input.qa ?? []),
  };
}

function renderWidgetBodyHtml(input: ReviewsWidgetSectionInput, rich?: WidgetRichSections): string {
  const sections = rich ?? renderRichSections(input);
  const showVerifiedBadge = input.display?.showVerifiedBadge !== false;
  const pageSize = input.page ? safeCount(input.page.pageSize) : 0;
  const shown = pageSize > 0 ? input.reviews.slice(0, pageSize) : input.reviews;
  const parts: string[] = [renderStarSummaryHtml(input.summary)];
  if (input.group) parts.push(renderProductGroupBadgeHtml(input.group));
  parts.push(sections.top);
  parts.push(renderTopicChipsHtml(input.topics ?? [], input.activeTopic ?? null));
  parts.push(
    input.activeTopic && shown.length === 0
      ? `<section class="archway-reviews-list"><p>No reviews mention this topic yet.</p></section>`
      : renderReviewListHtml(shown, input.display ?? {}),
  );
  parts.push(sections.qa);

  const notes: string[] = [];
  if (showVerifiedBadge && shown.some((r) => r.verifiedBuyer)) {
    notes.push(
      `<li class="archway-disclosure-verified"><strong>Verified Buyer</strong>: the reviewer bought this item from this store.</li>`,
    );
  }
  if (shown.some((r) => r.insiderLabel)) {
    notes.push(
      `<li class="archway-disclosure-insider"><strong>Material connection</strong>: labelled reviews come from employees or others connected to the brand (FTC 16 CFR 465).</li>`,
    );
  }
  if (shown.some((r) => r.incentiveDisclosed)) {
    notes.push(
      `<li class="archway-disclosure-incentive"><strong>Incentivized Review</strong>: the reviewer received an incentive that did not depend on their rating.</li>`,
    );
  }
  if (notes.length > 0)
    parts.push(`<ul class="archway-reviews-disclosures">${notes.join("")}</ul>`);

  const nextCursor = input.page?.nextCursor;
  if (nextCursor) {
    parts.push(
      `<button type="button" class="archway-reviews-more" data-next-cursor="${escapeWidgetHtml(nextCursor)}">Load more reviews</button>`,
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
  innerHTML: string;
  querySelector?(selector: string): { outerHTML: string; focus?(): void } | null;
  addEventListener?(type: string, listener: (event: { target?: unknown }) => void): void;
}

export interface HydrationRoot {
  querySelectorAll(selector: string): ArrayLike<HydratableWidgetElement>;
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
 * config (`publicKey`, `productId`, optional `limit`), fetches the page and the product's topic
 * chips in parallel, and replaces the list while preserving any SSR SKU-family group badge,
 * `<script type="application/ld+json">` nodes, AI summary, attributes and Q&A.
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
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      });

    const paint = (page: Awaited<ReturnType<typeof loadPage>>) => {
      const rendered = renderWidgetBodyHtml(
        {
          subjectKind: "product",
          summary: page.summary,
          reviews: page.reviews,
          page: { pageSize: limit ?? page.reviews.length, nextCursor: page.nextCursor },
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
        { top: preservedTop, qa: preservedQa, scripts: preservedJsonLd },
      );
      host.innerHTML = `${preservedGroup}${rendered}`;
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
