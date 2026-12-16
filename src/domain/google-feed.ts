// Google Product Reviews XML Feed v2.4 renderer (DESIGN-reviews.md §8).
// First-party merchant feed (no <aggregator> element, D11). Includes low-star reviews
// and marks Machine 3 `sent_as_spam` entries with <is_spam>true</is_spam>.

export interface GoogleFeedReviewItem {
  readonly reviewId: string;
  readonly reviewerName: string | null;
  readonly timestampIso: string;
  readonly title: string | null;
  readonly content: string;
  readonly productUrl: string;
  readonly productName: string;
  readonly rating: number;
  readonly gtin?: string | null;
  readonly mpn?: string | null;
  readonly sku?: string | null;
  readonly brand?: string | null;
  readonly isVerifiedPurchase: boolean;
  readonly collectionMethod: "post_fulfillment" | "unsolicited";
  readonly transactionId?: string | null;
  readonly isIncentivized: boolean;
  readonly isSpam: boolean;
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function tag(name: string, content: string): string {
  return `<${name}>${escapeXml(content)}</${name}>`;
}

export function renderGoogleProductReviewsFeedV24(input: {
  readonly publisherName: string;
  readonly reviews: readonly GoogleFeedReviewItem[];
}): string {
  const reviewNodes = input.reviews
    .map((r) => {
      const reviewUrl = `${r.productUrl}#review-${encodeURIComponent(r.reviewId)}`;
      const idParts: string[] = [];
      if (r.gtin) idParts.push(`<gtins>${tag("gtin", r.gtin)}</gtins>`);
      if (r.mpn) idParts.push(`<mpns>${tag("mpn", r.mpn)}</mpns>`);
      if (r.sku) idParts.push(`<skus>${tag("sku", r.sku)}</skus>`);
      if (r.brand) idParts.push(`<brands>${tag("brand", r.brand)}</brands>`);

      return [
        "    <review>",
        `      ${tag("review_id", r.reviewId)}`,
        `      <reviewer>${tag("name", r.reviewerName?.trim() || "Anonymous")}</reviewer>`,
        `      ${tag("review_timestamp", r.timestampIso)}`,
        ...(r.title ? [`      ${tag("title", r.title)}`] : []),
        `      ${tag("content", r.content)}`,
        `      <review_url type="singleton">${escapeXml(reviewUrl)}</review_url>`,
        `      <ratings><overall min="1" max="5">${r.rating}</overall></ratings>`,
        "      <products>",
        "        <product>",
        ...(idParts.length > 0 ? [`          <product_ids>${idParts.join("")}</product_ids>`] : []),
        `          ${tag("product_name", r.productName)}`,
        `          ${tag("product_url", r.productUrl)}`,
        "        </product>",
        "      </products>",
        `      <is_spam>${r.isSpam ? "true" : "false"}</is_spam>`,
        `      <collection_method>${r.collectionMethod}</collection_method>`,
        ...(r.transactionId ? [`      ${tag("transaction_id", r.transactionId)}`] : []),
        `      <is_verified_purchase>${r.isVerifiedPurchase ? "true" : "false"}</is_verified_purchase>`,
        `      <is_incentivized_review>${r.isIncentivized ? "true" : "false"}</is_incentivized_review>`,
        "    </review>",
      ].join("\n");
    })
    .join("\n");

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<feed xmlns:vc="http://www.w3.org/2007/XMLSchema-versioning"',
    '      xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"',
    '      xsi:noNamespaceSchemaLocation="http://www.google.com/shopping/reviews/schema/product/2.4/product_reviews.xsd">',
    "  <version>2.4</version>",
    "  <publisher>",
    `    ${tag("name", input.publisherName)}`,
    "  </publisher>",
    "  <reviews>",
    reviewNodes,
    "  </reviews>",
    "</feed>",
  ].join("\n");
}
