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
  /** Every variant's identifiers. They merge with the single fields above, dedupe and sort. */
  readonly gtins?: readonly (string | null | undefined)[];
  readonly mpns?: readonly (string | null | undefined)[];
  readonly skus?: readonly (string | null | undefined)[];
  /** Published review photos. Only absolute https URLs are written. */
  readonly reviewerImageUrls?: readonly string[];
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

const GTIN_LENGTHS = new Set([8, 12, 13, 14]);

/** Digits of a GTIN-8/12/13/14 with a correct GS1 check digit, or null. Spaces and hyphens are ignored. */
export function normalizeGtin(raw: string | null | undefined): string | null {
  const digits = raw?.replace(/[\s-]/g, "") ?? "";
  if (!/^\d+$/.test(digits) || !GTIN_LENGTHS.has(digits.length)) return null;
  let sum = 0;
  for (let i = digits.length - 2, weight = 3; i >= 0; i--, weight = 4 - weight) {
    sum += Number(digits[i]) * weight;
  }
  return (10 - (sum % 10)) % 10 === Number(digits.at(-1)) ? digits : null;
}

function uniqueSorted(
  values: readonly (string | null | undefined)[],
  normalize: (value: string | null | undefined) => string | null = (v) => v?.trim() || null,
): string[] {
  const seen = new Set<string>();
  for (const value of values) {
    const normalized = normalize(value);
    if (normalized) seen.add(normalized);
  }
  return [...seen].toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** The URL as written to the feed, or null unless it is an absolute https URL with a host. */
export function reviewerImageHref(raw: string): string | null {
  try {
    const url = new URL(raw.trim());
    return url.protocol === "https:" && url.hostname && !url.username && !url.password
      ? url.href
      : null;
  } catch {
    return null;
  }
}

function container(name: string, itemTag: string, values: readonly string[]): string[] {
  return values.length > 0
    ? [`<${name}>${values.map((v) => tag(itemTag, v)).join("")}</${name}>`]
    : [];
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
      const idParts = [
        ...container("gtins", "gtin", uniqueSorted([r.gtin, ...(r.gtins ?? [])], normalizeGtin)),
        ...container("mpns", "mpn", uniqueSorted([r.mpn, ...(r.mpns ?? [])])),
        ...container("skus", "sku", uniqueSorted([r.sku, ...(r.skus ?? [])])),
        ...container("brands", "brand", uniqueSorted([r.brand])),
      ];
      const imageUrls = [
        ...new Set((r.reviewerImageUrls ?? []).map(reviewerImageHref).filter((u) => u !== null)),
      ];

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
        ...(imageUrls.length > 0
          ? [
              "      <reviewer_images>",
              ...imageUrls.map(
                (url) => `        <reviewer_image>${tag("url", url)}</reviewer_image>`,
              ),
              "      </reviewer_images>",
            ]
          : []),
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
