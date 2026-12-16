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
  readonly reviews: readonly import("../../../src/domain/rich-snippets.ts").WidgetReviewItem[];
  readonly summary: import("../../../src/domain/rich-snippets.ts").WidgetRatingSummary;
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
