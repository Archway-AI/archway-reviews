// Product and FAQPage JSON-LD for `<archway-reviews jsonld>`. Ships in the on-demand chunk with the
// forms, because the storefront embed prints the same structured data server-side and only
// headless pages opt in.

import {
  buildProductQaJsonLd,
  buildProductReviewsJsonLd,
  serializeSafeJsonLd,
  type WidgetReviewItem,
} from "../index.ts";
import { safeUrl } from "./dom.ts";
import {
  toQaItem,
  type DisplayConfig,
  type Question,
  type RatingSummary,
  type Review,
} from "./types.ts";

export interface ReviewsJsonLdInput {
  readonly productId: string;
  /** The `<archway-reviews>` host: `product-name`, `product-url`, `product-schema-id`, `product-sku`, `product-image`. */
  readonly host: Element;
  readonly summary: RatingSummary;
  readonly reviews: readonly Review[];
  readonly config: DisplayConfig;
  readonly questions: readonly Question[];
}

/**
 * The `@id` of the theme's own Product node, so search engines merge this one into it instead of
 * reading a second product. Shopify OS 2.0 themes use the product URL plus `#product`.
 */
function productSchemaId(host: Element, url: string): string | undefined {
  const explicit = host.getAttribute("product-schema-id")?.trim();
  if (explicit) return explicit;
  try {
    const ref = new URL(url, location.href);
    ref.hash = "product";
    return ref.href;
  } catch {
    return undefined;
  }
}

/** Script texts to append, already serialized safely for an inline `<script>`. */
export function reviewsJsonLd(input: ReviewsJsonLdInput): string[] {
  const { host, summary, reviews, config, questions } = input;
  const out: string[] = [];
  const name = host.getAttribute("product-name")?.trim();
  const url = host.getAttribute("product-url")?.trim();
  if (name && url && config.richSnippetsProductJsonLd && summary.count > 0) {
    // Structured data carries the reviewer's own words, never a machine translation.
    const items: WidgetReviewItem[] = reviews.map(({ translation, ...r }) => ({
      ...r,
      ...(translation ? { title: translation.title, body: translation.body } : {}),
      language: translation?.from ?? null,
    }));
    const sku = host.getAttribute("product-sku")?.trim();
    const image = safeUrl(host.getAttribute("product-image"), "image");
    const id = productSchemaId(host, url);
    out.push(
      serializeSafeJsonLd(
        buildProductReviewsJsonLd({
          productName: name,
          productUrl: url,
          productId: input.productId,
          ...(sku ? { sku } : {}),
          ...(image?.startsWith("https:") ? { image } : {}),
          ...(id ? { existingProductIdRef: id } : {}),
          summary,
          reviews: items,
        }),
      ),
    );
  }
  const faq = buildProductQaJsonLd(questions.map(toQaItem));
  if (faq) out.push(faq);
  return out;
}
