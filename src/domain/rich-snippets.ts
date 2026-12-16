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
    ...(params.summary.count > 0 && params.summary.average !== null
      ? {
          aggregateRating: {
            "@type": "AggregateRating",
            ratingValue: params.summary.average.toFixed(1),
            ratingCount: params.summary.count,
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
            reviewBody: r.body,
            reviewRating: {
              "@type": "Rating" as const,
              ratingValue: r.rating,
              bestRating: 5 as const,
              worstRating: 1 as const,
            },
          })),
        }
      : {}),
  };
}

export function renderStarBadgeHtml(summary: {
  readonly average: number | null;
  readonly count: number;
}): string {
  if (summary.count <= 0 || summary.average === null) {
    return `<div class="archway-reviews-badge" data-count="0"><span>No reviews yet</span></div>`;
  }
  const avg = summary.average.toFixed(1);
  const full = Math.round(summary.average);
  const stars = `${"★".repeat(Math.min(5, Math.max(0, full)))}${"☆".repeat(Math.max(0, 5 - full))}`;
  return `<div class="archway-reviews-badge" data-rating="${escapeHtml(avg)}" data-count="${summary.count}"><span aria-label="${escapeHtml(avg)} out of 5 stars">${stars}</span> <strong>${escapeHtml(avg)}</strong> <span>(${summary.count.toLocaleString("en-US")} reviews)</span></div>`;
}

/**
 * Shared SSR HTML renderer for published reviews. Every user field is strictly HTML-escaped;
 * every review carries `#review-{id}` for Google Product Reviews `review_url` anchors (§8).
 */
export function renderReviewListHtml(reviews: readonly WidgetReviewItem[]): string {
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
      if (r.verifiedBuyer)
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
      const stars = `${"★".repeat(r.rating)}${"☆".repeat(5 - r.rating)}`;
      return `<article id="review-${safeId}" class="archway-review-item" data-rating="${r.rating}"><header><span aria-label="${r.rating} out of 5 stars">${stars}</span> <strong>${author}</strong> ${badges.join(" ")} <time datetime="${escapeHtml(r.submittedAt)}">${escapeHtml(r.submittedAt.slice(0, 10))}</time></header>${title}${body}${replies}</article>`;
    })
    .join("");
  return `<section class="archway-reviews-list">${items}</section>`;
}
