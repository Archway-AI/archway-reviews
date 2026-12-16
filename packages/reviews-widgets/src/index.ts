import {
  buildProductReviewsJsonLd as buildJsonLd,
  escapeHtml as escapeHtmlCore,
  renderReviewListHtml as renderListCore,
  renderStarBadgeHtml as renderStarBadgeCore,
  serializeSafeJsonLd as serializeJsonLdCore,
  type WidgetRatingSummary as RatingSummary,
  type WidgetReviewItem as ReviewItem,
} from "../../../src/domain/rich-snippets.ts";

export {
  buildProductReviewsJsonLd,
  escapeHtml,
  renderReviewListHtml,
  renderStarBadgeHtml,
  serializeSafeJsonLd,
  type ProductJsonLdDocument,
  type WidgetRatingSummary,
  type WidgetReviewItem,
} from "../../../src/domain/rich-snippets.ts";

export interface FetchProductReviewsOptions {
  readonly apiOrigin: string;
  readonly publicKey: string;
  readonly productId: string;
  readonly limit?: number;
  readonly cursor?: string;
  readonly fetchImpl?: typeof fetch;
}

/** Fetches a published product review page from Archway Reviews' public read API. */
export async function fetchProductReviews(options: FetchProductReviewsOptions): Promise<{
  readonly reviews: readonly ReviewItem[];
  readonly summary: RatingSummary;
  readonly nextCursor: string | null;
}> {
  const origin = options.apiOrigin.replace(/\/+$/, "");
  const params = new URLSearchParams();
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
  return (await res.json()) as {
    readonly reviews: readonly import("../../../src/domain/rich-snippets.ts").WidgetReviewItem[];
    readonly summary: import("../../../src/domain/rich-snippets.ts").WidgetRatingSummary;
    readonly nextCursor: string | null;
  };
}

// ---------------------------------------------------------------------------------------------
// Wave 2: SKU-family badges, Checkout CRO preview badge, full widget section, SSR + hydration.
// Every helper below is pure, dependency-free and escapes every interpolated value.
// ---------------------------------------------------------------------------------------------

/** HTML-escapes text and attribute values (`& < > " '`). */
export function escapeWidgetHtml(value: string): string {
  return escapeHtmlCore(value);
}

/** Star summary badge. Same output as `renderStarBadgeHtml`. */
export function renderStarSummaryHtml(summary: {
  readonly average: number | null;
  readonly count: number;
}): string {
  return renderStarBadgeCore(summary);
}

function formatRating(value: number): string {
  return Math.min(5, Math.max(0, value)).toFixed(1);
}

function safeCount(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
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
export function renderProductJsonLdScript(params: Parameters<typeof buildJsonLd>[0]): string {
  return `<script type="application/ld+json">${serializeJsonLdCore(buildJsonLd(params))}</script>`;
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
  readonly summary: RatingSummary;
  readonly reviews: readonly ReviewItem[];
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
}

/**
 * Full SSR widget section: star summary, optional SKU-family badge, paginated list, verified-buyer
 * and FTC material-connection disclosures, and at most one XSS-safe Product JSON-LD block.
 */
export function renderReviewsWidgetSectionHtml(input: ReviewsWidgetSectionInput): string {
  const configAttr = input.config
    ? ` data-archway-reviews-config="${serializeWidgetConfigAttr(input.config)}"`
    : "";
  return `<section class="archway-reviews-widget" data-archway-reviews-widget data-subject="${input.subjectKind}"${configAttr}>${renderWidgetBodyHtml(input)}</section>`;
}

function renderWidgetBodyHtml(input: ReviewsWidgetSectionInput): string {
  const pageSize = input.page ? safeCount(input.page.pageSize) : 0;
  const shown = pageSize > 0 ? input.reviews.slice(0, pageSize) : input.reviews;
  const parts: string[] = [renderStarSummaryHtml(input.summary)];
  if (input.group) parts.push(renderProductGroupBadgeHtml(input.group));
  parts.push(renderListCore(shown));

  const notes: string[] = [];
  if (shown.some((r) => r.verifiedBuyer)) {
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

  if (input.subjectKind === "product" && input.jsonLd) {
    const productReviews = input.reviews.filter((r) => r.subjectKind === "product");
    parts.push(
      renderProductJsonLdScript({
        ...input.jsonLd,
        summary: input.summary,
        reviews: productReviews,
      }),
    );
  }

  return parts.join("");
}

/** Structural element type so this module needs no DOM lib; `Element` satisfies it. */
export interface HydratableWidgetElement {
  getAttribute(name: string): string | null;
  innerHTML: string;
}

export interface HydrationRoot {
  querySelectorAll(selector: string): ArrayLike<HydratableWidgetElement>;
}

/**
 * Zero-dependency browser hydrator. Finds `[data-archway-reviews-widget]` hosts, reads their public
 * config (`publicKey`, `productId`, optional `limit`), fetches the page and replaces the host's
 * content with escaped SSR markup. Returns the number of hydrated hosts.
 */
export async function hydrateReviewsWidgets(options: {
  readonly root: HydrationRoot;
  readonly apiOrigin: string;
  readonly fetchImpl?: typeof fetch;
}): Promise<number> {
  const hosts = options.root.querySelectorAll("[data-archway-reviews-widget]");
  let hydrated = 0;
  for (let i = 0; i < hosts.length; i += 1) {
    const host = hosts[i];
    if (!host) continue;
    const config = parseWidgetConfigAttr(host.getAttribute("data-archway-reviews-config"));
    const publicKey = config?.publicKey;
    const productId = config?.productId;
    if (typeof publicKey !== "string" || typeof productId !== "string") continue;
    const limit = typeof config?.limit === "number" ? config.limit : undefined;
    const page = await fetchProductReviews({
      apiOrigin: options.apiOrigin,
      publicKey,
      productId,
      ...(limit !== undefined ? { limit } : {}),
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    });
    // The host keeps its own attributes; only its children are replaced with escaped markup.
    host.innerHTML = renderWidgetBodyHtml({
      subjectKind: "product",
      summary: page.summary,
      reviews: page.reviews,
      page: { pageSize: limit ?? page.reviews.length, nextCursor: page.nextCursor },
    });
    hydrated += 1;
  }
  return hydrated;
}
