// Google Product Reviews XML Feed v2.4 renderer (DESIGN-reviews.md §8).
// First-party merchant feed (no <aggregator> element, D11). Includes low-star reviews
// and marks Machine 3 `sent_as_spam` entries with <is_spam>true</is_spam>.

import { specificIncentiveDisclosure } from "./incentive-disclosure.ts";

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
  /** The visible incentive disclosure (for example the free-product text). Null or absent: none. */
  readonly incentiveDisclosure?: string | null;
  readonly isSpam: boolean;
  readonly insiderLabel?: string | null;
}

/**
 * Drops characters XML 1.0 forbids even when escaped: C0 controls other than TAB/LF/CR, DEL,
 * U+FFFE/U+FFFF and unpaired surrogates. A charCode loop keeps this free of control-char regexes.
 */
export function stripXmlInvalidChars(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) continue;
    if (code === 0x7f || code === 0xfffe || code === 0xffff) continue;
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += value[i]! + value[i + 1]!;
        i++;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) continue;
    out += value[i]!;
  }
  return out;
}

export function escapeXml(value: string): string {
  return stripXmlInvalidChars(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function tag(name: string, content: string): string {
  return `<${name}>${escapeXml(content)}</${name}>`;
}

export function reviewUrl(r: Pick<GoogleFeedReviewItem, "productUrl" | "reviewId">): string {
  return `${r.productUrl}#review-${encodeURIComponent(r.reviewId)}`;
}

export function renderGoogleProductReviewsFeedV24(input: {
  readonly publisherName: string;
  readonly reviews: readonly GoogleFeedReviewItem[];
}): string {
  const reviewNodes = input.reviews
    .map((r) => {
      const idParts: string[] = [];
      if (r.gtin) idParts.push(`<gtins>${tag("gtin", r.gtin)}</gtins>`);
      if (r.mpn) idParts.push(`<mpns>${tag("mpn", r.mpn)}</mpns>`);
      if (r.sku) idParts.push(`<skus>${tag("sku", r.sku)}</skus>`);
      if (r.brand) idParts.push(`<brands>${tag("brand", r.brand)}</brands>`);

      // The v2.4 schema has no disclosure element, so the visible text rides in the content, as the
      // insider disclosure does. A plain coupon review keeps its flag only.
      const incentiveText = specificIncentiveDisclosure(r.incentiveDisclosure);
      const content = [
        r.insiderLabel ? `[Disclosure: ${r.insiderLabel}] ` : "",
        incentiveText ? `[${incentiveText}] ` : "",
        r.content,
      ].join("");

      return [
        "    <review>",
        `      ${tag("review_id", r.reviewId)}`,
        `      <reviewer>${tag("name", r.reviewerName?.trim() || "Anonymous")}</reviewer>`,
        `      ${tag("review_timestamp", r.timestampIso)}`,
        ...(r.title ? [`      ${tag("title", r.title)}`] : []),
        `      ${tag("content", content)}`,
        `      <review_url type="group">${escapeXml(reviewUrl(r))}</review_url>`,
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
