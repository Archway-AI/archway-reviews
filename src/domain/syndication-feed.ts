// Pluggable retail syndication feed exporters. Google v2.4 stays the reference renderer; other
// channels are registered beside it. Every exporter keeps low-star reviews: a feed may drop a
// review only for moderation (spam), never for its rating (16 CFR 465).
import {
  escapeXml,
  reviewUrl,
  renderGoogleProductReviewsFeedV24,
  type GoogleFeedReviewItem,
} from "./google-feed.ts";

import { specificIncentiveDisclosure } from "./incentive-disclosure.ts";

export const SYNDICATION_CHANNELS = [
  "google_v2_4",
  "meta_commerce",
  "tiktok_shop",
  "retail_syndication",
] as const;
export type SyndicationChannel = (typeof SYNDICATION_CHANNELS)[number];

export function isSyndicationChannel(value: string): value is SyndicationChannel {
  return (SYNDICATION_CHANNELS as readonly string[]).includes(value);
}

/**
 * How a channel's reviews reach it, so no surface can present a relay as a certified partner:
 * - `first_party_feed`: a feed Archway hosts at a tokenized URL that the consumer pulls.
 * - `partner_certified`: Archway calls the partner's own certified API. No channel is today.
 * - `custom_webhook`: Archway pushes to an endpoint or SFTP host the merchant supplies.
 */
export const SYNDICATION_DELIVERY_MODELS = [
  "first_party_feed",
  "partner_certified",
  "custom_webhook",
] as const;
export type SyndicationDeliveryModel = (typeof SYNDICATION_DELIVERY_MODELS)[number];

export interface SyndicationChannelDescriptor {
  readonly deliveryModel: SyndicationDeliveryModel;
}

/**
 * Every channel is a hosted feed. `meta_commerce` and `tiktok_shop` render an Archway-defined
 * JSON shape, so they are feeds the merchant points the platform at, not certified integrations.
 */
export const SYNDICATION_CHANNEL_DESCRIPTORS: {
  readonly [C in SyndicationChannel]: SyndicationChannelDescriptor;
} = {
  google_v2_4: { deliveryModel: "first_party_feed" },
  meta_commerce: { deliveryModel: "first_party_feed" },
  tiktok_shop: { deliveryModel: "first_party_feed" },
  retail_syndication: { deliveryModel: "first_party_feed" },
};

export interface SyndicationReviewRecord extends GoogleFeedReviewItem {
  readonly upc?: string | null;
  /** FTC material-connection disclosure (employee, affiliated), shown with the review. */
  readonly insiderLabel?: string | null;
  readonly merchantReply?: { readonly body: string; readonly atIso: string } | null;
}

/** Streaming seam: a chunked exporter (or an out-of-process worker) can consume this lazily. */
export type SyndicationReviewStream =
  Iterable<SyndicationReviewRecord> | AsyncIterable<SyndicationReviewRecord>;

export interface SyndicationFeedExporter {
  readonly channel: SyndicationChannel;
  readonly contentType: string;
  render(input: {
    readonly publisherName: string;
    readonly reviews: readonly SyndicationReviewRecord[];
  }): string;
}

const XML_CONTENT_TYPE = "application/xml; charset=utf-8";
const JSON_CONTENT_TYPE = "application/json; charset=utf-8";

function xmlTag(name: string, content: string): string {
  return `<${name}>${escapeXml(content)}</${name}>`;
}

/** JSON that stays inert if a consumer ever inlines it into HTML. */
export function safeJson(value: unknown): string {
  return JSON.stringify(value, null, 2).replace(
    /[<>&\u2028\u2029]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

export function insiderLabel(affiliation: "none" | "employee" | "affiliated"): string | null {
  if (affiliation === "employee") return "Reviewer is an employee of the brand";
  if (affiliation === "affiliated") return "Reviewer has a material connection to the brand";
  return null;
}

/** The visible incentive disclosure as one JSON key, or nothing when the review has none. */
function incentiveField(key: string, r: SyndicationReviewRecord): Record<string, string> {
  const text = specificIncentiveDisclosure(r.incentiveDisclosure);
  return text ? { [key]: text } : {};
}

function reviewerName(r: SyndicationReviewRecord): string {
  return r.reviewerName?.trim() || "Anonymous";
}

/** Channels without a spam flag simply leave Machine 3 `sent_as_spam` entries out. */
function exportable(reviews: readonly SyndicationReviewRecord[]): SyndicationReviewRecord[] {
  return reviews.filter((r) => !r.isSpam);
}

export const googleV24Exporter: SyndicationFeedExporter = {
  channel: "google_v2_4",
  contentType: XML_CONTENT_TYPE,
  render: (input) => renderGoogleProductReviewsFeedV24(input),
};

export const metaCommerceExporter: SyndicationFeedExporter = {
  channel: "meta_commerce",
  contentType: JSON_CONTENT_TYPE,
  render(input) {
    return safeJson({
      version: "1.0",
      store: { name: input.publisherName },
      reviews: exportable(input.reviews).map((r) => ({
        review_id: r.reviewId,
        rating: r.rating,
        title: r.title,
        content: r.content,
        created_at: r.timestampIso,
        review_url: reviewUrl(r),
        reviewer: { name: reviewerName(r), is_anonymous: !r.reviewerName?.trim() },
        has_verified_purchase: r.isVerifiedPurchase,
        incentivized: r.isIncentivized,
        ...incentiveField("incentive_disclosure", r),
        material_connection: r.insiderLabel ?? null,
        merchant_response: r.merchantReply
          ? { content: r.merchantReply.body, created_at: r.merchantReply.atIso }
          : null,
        product: {
          name: r.productName,
          url: r.productUrl,
          product_identifiers: {
            skus: r.sku ? [r.sku] : [],
            gtins: [r.gtin, r.upc].filter((v): v is string => Boolean(v)),
            mpns: r.mpn ? [r.mpn] : [],
            brand: r.brand ?? null,
          },
        },
      })),
    });
  },
};

export const tiktokShopExporter: SyndicationFeedExporter = {
  channel: "tiktok_shop",
  contentType: JSON_CONTENT_TYPE,
  render(input) {
    return safeJson({
      seller_name: input.publisherName,
      reviews: exportable(input.reviews).map((r) => ({
        review_id: r.reviewId,
        rating: r.rating,
        review_title: r.title,
        review_text: r.content,
        create_time: Math.floor(new Date(r.timestampIso).getTime() / 1000),
        reviewer_nickname: reviewerName(r),
        is_verified_purchase: r.isVerifiedPurchase,
        is_incentivized: r.isIncentivized,
        ...incentiveField("incentive_disclosure", r),
        disclosure: r.insiderLabel ?? null,
        seller_reply: r.merchantReply
          ? {
              content: r.merchantReply.body,
              create_time: Math.floor(new Date(r.merchantReply.atIso).getTime() / 1000),
            }
          : null,
        product: {
          product_name: r.productName,
          product_url: r.productUrl,
          seller_sku: r.sku ?? null,
          gtin: r.gtin ?? r.upc ?? null,
          brand: r.brand ?? null,
        },
      })),
    });
  },
};

/** PowerReviews/Bazaarvoice-style retail network syndication XML, version 1.0. */
export const retailSyndicationExporter: SyndicationFeedExporter = {
  channel: "retail_syndication",
  contentType: XML_CONTENT_TYPE,
  render(input) {
    const nodes = exportable(input.reviews).map((r) => {
      const ids: string[] = [];
      if (r.gtin) ids.push(xmlTag("gtin", r.gtin));
      if (r.upc) ids.push(xmlTag("upc", r.upc));
      if (r.mpn) ids.push(xmlTag("mpn", r.mpn));
      if (r.sku) ids.push(xmlTag("sku", r.sku));
      if (r.brand) ids.push(xmlTag("brand", r.brand));
      return [
        `    <review id="${escapeXml(r.reviewId)}">`,
        "      <product>",
        `        ${xmlTag("name", r.productName)}`,
        `        ${xmlTag("url", r.productUrl)}`,
        ...(ids.length > 0 ? [`        <identifiers>${ids.join("")}</identifiers>`] : []),
        "      </product>",
        `      <rating min="1" max="5">${r.rating}</rating>`,
        ...(r.title ? [`      ${xmlTag("headline", r.title)}`] : []),
        `      ${xmlTag("comments", r.content)}`,
        `      ${xmlTag("nickname", reviewerName(r))}`,
        `      ${xmlTag("created_date", r.timestampIso)}`,
        `      ${xmlTag("review_url", reviewUrl(r))}`,
        `      ${xmlTag("collection_method", r.collectionMethod)}`,
        "      <badges>",
        `        <verified_purchase>${r.isVerifiedPurchase ? "true" : "false"}</verified_purchase>`,
        `        <incentivized>${r.isIncentivized ? "true" : "false"}</incentivized>`,
        "      </badges>",
        ...(specificIncentiveDisclosure(r.incentiveDisclosure)
          ? [
              `      <disclosure type="incentive">${escapeXml(specificIncentiveDisclosure(r.incentiveDisclosure)!)}</disclosure>`,
            ]
          : []),
        ...(r.insiderLabel
          ? [`      <disclosure type="insider">${escapeXml(r.insiderLabel)}</disclosure>`]
          : []),
        ...(r.merchantReply
          ? [
              `      <merchant_response date="${escapeXml(r.merchantReply.atIso)}">${escapeXml(r.merchantReply.body)}</merchant_response>`,
            ]
          : []),
        "    </review>",
      ].join("\n");
    });
    return [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<syndication_feed version="1.0">',
      `  <publisher>${xmlTag("name", input.publisherName)}</publisher>`,
      "  <reviews>",
      ...nodes,
      "  </reviews>",
      "</syndication_feed>",
    ].join("\n");
  },
};

export const DEFAULT_SYNDICATION_EXPORTERS: readonly SyndicationFeedExporter[] = [
  googleV24Exporter,
  metaCommerceExporter,
  tiktokShopExporter,
  retailSyndicationExporter,
];
