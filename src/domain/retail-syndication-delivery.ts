// Retail syndication delivery (Wave 9b): partner targets, partner payload envelopes, the Google
// Seller Ratings eligibility check, retry backoff and payload signing. Pure: no I/O.
//
// FTC 16 CFR Part 465: a payload drops a review only for moderation (spam), never for its rating,
// and every incentive and material-connection disclosure travels with the review it belongs to.
import { createHmac } from "node:crypto";
import { escapeXml } from "./google-feed.ts";
import { err, ok, type Result } from "./result.ts";
import { validateHttpsMediaUrl } from "./ssrf.ts";
import {
  isSyndicationChannel,
  retailSyndicationExporter,
  type SyndicationChannel,
  type SyndicationReviewRecord,
} from "./syndication-feed.ts";

export const RETAIL_SYNDICATION_PARTNERS = [
  "walmart",
  "target",
  "bazaarvoice",
  "powerreviews",
  "google_seller_ratings",
  "shop_app",
] as const;
export type RetailSyndicationPartner = (typeof RETAIL_SYNDICATION_PARTNERS)[number];

export const SYNDICATION_TRANSPORTS = ["https_push", "signed_put", "sftp_manifest"] as const;
export type SyndicationTransport = (typeof SYNDICATION_TRANSPORTS)[number];

/** A delivery is attempted at most this many times before it becomes `dead_letter`. */
export const DELIVERY_MAX_ATTEMPTS = 6;
/** Wait after failed attempt n (1-based) is `SYNDICATION_RETRY_DELAYS_MS[n - 1]`. */
export const SYNDICATION_RETRY_DELAYS_MS: readonly number[] = [
  60_000, 300_000, 900_000, 3_600_000, 21_600_000,
];

export const GOOGLE_SELLER_RATINGS_MIN_REVIEWS = 100;
export const GOOGLE_SELLER_RATINGS_MIN_AVERAGE = 3.5;
export const GOOGLE_SELLER_RATINGS_WINDOW_MS = 365 * 86_400_000;

const MAX_BATCH_KEY_LENGTH = 200;
const MAX_PARTNER_ACCOUNT_ID_LENGTH = 200;
const MAX_ENDPOINT_URL_LENGTH = 2048;
const MAX_CREDENTIAL_LENGTH = 4096;
const AUTH_HEADER_NAME = /^[a-z0-9-]{1,64}$/;
/** Headers the dispatcher sets itself; a target may not override them with its credential. */
const RESERVED_HEADERS = new Set([
  "host",
  "content-length",
  "content-type",
  "transfer-encoding",
  "connection",
  "user-agent",
  "x-archway-syndication-timestamp",
  "x-archway-payload-sha256",
  "x-archway-batch-key",
  "x-archway-signature",
]);

export function isRetailSyndicationPartner(value: unknown): value is RetailSyndicationPartner {
  return (
    typeof value === "string" && (RETAIL_SYNDICATION_PARTNERS as readonly string[]).includes(value)
  );
}

export function isSyndicationTransport(value: unknown): value is SyndicationTransport {
  return typeof value === "string" && (SYNDICATION_TRANSPORTS as readonly string[]).includes(value);
}

export interface SyndicationTargetInput {
  readonly partner: RetailSyndicationPartner;
  readonly channel: SyndicationChannel;
  readonly transport: SyndicationTransport;
  /** HTTPS only. For `sftp_manifest` this is the HTTPS manifest handoff endpoint. */
  readonly endpointUrl: string;
  readonly authHeaderName: string;
  readonly partnerAccountId: string | null;
  /** Plaintext partner credential; `undefined` keeps the stored one, `null` removes it. */
  readonly credential: string | null | undefined;
  readonly enabled: boolean;
}

export type SyndicationTargetInputError =
  | "invalid_input"
  | "invalid_partner"
  | "invalid_channel"
  | "invalid_transport"
  | "invalid_endpoint_url"
  | `endpoint_${string}`
  | "invalid_auth_header_name"
  | "invalid_partner_account_id"
  | "invalid_credential"
  | "invalid_enabled";

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return true;
  }
  return false;
}

/**
 * True when the value can travel as an HTTP header field value: printable US-ASCII only, with no
 * leading or trailing space. Node's client throws ERR_INVALID_CHAR on anything else.
 */
function isHeaderValueSafe(value: string): boolean {
  if (value.length === 0 || value.trim() !== value) return false;
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c < 0x20 || c > 0x7e) return false;
  }
  return true;
}

/** Parses an untrusted target definition. The endpoint passes the shared SSRF guard. */
export function validateSyndicationTargetInput(
  raw: unknown,
): Result<SyndicationTargetInput, SyndicationTargetInputError> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return err("invalid_input");
  const r = raw as Record<string, unknown>;
  if (!isRetailSyndicationPartner(r.partner)) return err("invalid_partner");
  if (typeof r.channel !== "string" || !isSyndicationChannel(r.channel)) {
    return err("invalid_channel");
  }
  if (!isSyndicationTransport(r.transport)) return err("invalid_transport");
  if (
    typeof r.endpointUrl !== "string" ||
    r.endpointUrl.length === 0 ||
    r.endpointUrl.length > MAX_ENDPOINT_URL_LENGTH
  ) {
    return err("invalid_endpoint_url");
  }
  const checked = validateHttpsMediaUrl(r.endpointUrl);
  if (!checked.ok) return err(`endpoint_${checked.reason}` as const);
  if (checked.url.hash) return err("endpoint_fragment_not_allowed");

  let authHeaderName = "authorization";
  if (r.authHeaderName !== undefined) {
    if (typeof r.authHeaderName !== "string") return err("invalid_auth_header_name");
    authHeaderName = r.authHeaderName.toLowerCase();
    if (!AUTH_HEADER_NAME.test(authHeaderName) || RESERVED_HEADERS.has(authHeaderName)) {
      return err("invalid_auth_header_name");
    }
  }

  let partnerAccountId: string | null = null;
  if (r.partnerAccountId !== undefined && r.partnerAccountId !== null) {
    if (
      typeof r.partnerAccountId !== "string" ||
      r.partnerAccountId.trim().length === 0 ||
      r.partnerAccountId.length > MAX_PARTNER_ACCOUNT_ID_LENGTH ||
      hasControlChars(r.partnerAccountId)
    ) {
      return err("invalid_partner_account_id");
    }
    partnerAccountId = r.partnerAccountId.trim();
  }

  let credential: string | null | undefined;
  if (r.credential === null) credential = null;
  else if (r.credential !== undefined) {
    if (
      typeof r.credential !== "string" ||
      r.credential.length > MAX_CREDENTIAL_LENGTH ||
      !isHeaderValueSafe(r.credential)
    ) {
      return err("invalid_credential");
    }
    credential = r.credential;
  }

  if (r.enabled !== undefined && typeof r.enabled !== "boolean") return err("invalid_enabled");

  return ok({
    partner: r.partner,
    channel: r.channel,
    transport: r.transport,
    endpointUrl: checked.url.href,
    authHeaderName,
    partnerAccountId,
    credential,
    enabled: r.enabled ?? true,
  });
}

/** Batch keys travel in an HTTP header, so they are printable ASCII without spaces. */
const BATCH_KEY = /^[A-Za-z0-9._:@/-]+$/;

export function isValidBatchKey(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= MAX_BATCH_KEY_LENGTH &&
    BATCH_KEY.test(value)
  );
}

// ---------------------------------------------------------------------------------------------
// Partner payloads
// ---------------------------------------------------------------------------------------------

export interface PartnerPayloadInput {
  readonly partner: RetailSyndicationPartner;
  readonly publisherName: string;
  readonly merchantDomain?: string | null;
  readonly partnerAccountId?: string | null;
  readonly reviews: readonly SyndicationReviewRecord[];
}

export interface PartnerPayload {
  readonly contentType: string;
  readonly body: string;
  /** Reviews in the payload: every non-spam review, whatever its rating. */
  readonly reviewCount: number;
}

const XML_CONTENT_TYPE = "application/xml; charset=utf-8";
const JSON_CONTENT_TYPE = "application/json; charset=utf-8";

/** JSON that stays inert if a consumer ever inlines it into HTML. */
function safeJson(value: unknown): string {
  return JSON.stringify(value, null, 2).replace(
    /[<>&\u2028\u2029]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

function xmlTag(name: string, content: string): string {
  return `<${name}>${escapeXml(content)}</${name}>`;
}

function reviewerName(r: SyndicationReviewRecord): string {
  return r.reviewerName?.trim() || "Anonymous";
}

function disclosures(r: SyndicationReviewRecord) {
  return {
    incentivized: r.isIncentivized,
    incentiveDisclosed: r.isIncentivized,
    insiderLabel: r.insiderLabel ?? null,
  };
}

/** The one exclusion the FTC rule allows: moderation (spam). Never a rating filter. */
function exportable(reviews: readonly SyndicationReviewRecord[]): SyndicationReviewRecord[] {
  return reviews.filter((r) => !r.isSpam);
}

function retailJsonEnvelope(
  schema: string,
  input: PartnerPayloadInput,
  reviews: readonly SyndicationReviewRecord[],
): string {
  return safeJson({
    schema,
    version: "1.0",
    seller: {
      name: input.publisherName,
      accountId: input.partnerAccountId ?? null,
    },
    reviews: reviews.map((r) => ({
      reviewId: r.reviewId,
      rating: r.rating,
      ratingRange: { min: 1, max: 5 },
      title: r.title,
      text: r.content,
      submittedAt: r.timestampIso,
      reviewer: { nickname: reviewerName(r) },
      verifiedPurchase: r.isVerifiedPurchase,
      collectionMethod: r.collectionMethod,
      disclosures: disclosures(r),
      merchantResponse: r.merchantReply
        ? { text: r.merchantReply.body, respondedAt: r.merchantReply.atIso }
        : null,
      product: {
        name: r.productName,
        url: r.productUrl,
        sku: r.sku ?? null,
        gtin: r.gtin ?? null,
        upc: r.upc ?? null,
        mpn: r.mpn ?? null,
        brand: r.brand ?? null,
      },
    })),
  });
}

function bazaarvoiceXml(
  input: PartnerPayloadInput,
  reviews: readonly SyndicationReviewRecord[],
): string {
  const nodes = reviews.map((r) => {
    const ids: string[] = [];
    if (r.gtin) ids.push(`<EANs>${xmlTag("EAN", r.gtin)}</EANs>`);
    if (r.upc) ids.push(`<UPCs>${xmlTag("UPC", r.upc)}</UPCs>`);
    if (r.mpn)
      ids.push(
        `<ManufacturerPartNumbers>${xmlTag("ManufacturerPartNumber", r.mpn)}</ManufacturerPartNumbers>`,
      );
    const d = disclosures(r);
    return [
      `    <Review id="${escapeXml(r.reviewId)}" removed="false">`,
      `      <Product id="${escapeXml(r.sku ?? r.productUrl)}">`,
      `        ${xmlTag("Name", r.productName)}`,
      `        ${xmlTag("ProductPageUrl", r.productUrl)}`,
      ...(r.brand ? [`        ${xmlTag("Brand", r.brand)}`] : []),
      ...(ids.length > 0 ? [`        ${ids.join("")}`] : []),
      "      </Product>",
      `      ${xmlTag("UserNickname", reviewerName(r))}`,
      ...(r.title ? [`      ${xmlTag("Title", r.title)}`] : []),
      `      ${xmlTag("ReviewText", r.content)}`,
      `      <Rating>${r.rating}</Rating>`,
      `      <RatingRange>5</RatingRange>`,
      `      ${xmlTag("SubmissionTime", r.timestampIso)}`,
      `      <VerifiedPurchaser>${r.isVerifiedPurchase ? "true" : "false"}</VerifiedPurchaser>`,
      `      <IncentivizedReview>${d.incentivized ? "true" : "false"}</IncentivizedReview>`,
      `      <IncentiveDisclosed>${d.incentiveDisclosed ? "true" : "false"}</IncentiveDisclosed>`,
      ...(d.insiderLabel ? [`      ${xmlTag("InsiderLabel", d.insiderLabel)}`] : []),
      ...(r.merchantReply
        ? [
            `      <ClientResponse date="${escapeXml(r.merchantReply.atIso)}">${escapeXml(r.merchantReply.body)}</ClientResponse>`,
          ]
        : []),
      "    </Review>",
    ].join("\n");
  });
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<Feed name="${escapeXml(input.publisherName)}"${input.partnerAccountId ? ` clientId="${escapeXml(input.partnerAccountId)}"` : ""}>`,
    "  <Reviews>",
    ...nodes,
    "  </Reviews>",
    "</Feed>",
  ].join("\n");
}

function googleSellerRatingsJson(
  input: PartnerPayloadInput,
  reviews: readonly SyndicationReviewRecord[],
): string {
  const histogram: Record<"1" | "2" | "3" | "4" | "5", number> = {
    "1": 0,
    "2": 0,
    "3": 0,
    "4": 0,
    "5": 0,
  };
  let sum = 0;
  for (const r of reviews) {
    const bucket = String(Math.min(5, Math.max(1, Math.round(r.rating)))) as keyof typeof histogram;
    histogram[bucket] += 1;
    sum += r.rating;
  }
  return safeJson({
    schema: "google_seller_ratings.store_reviews",
    version: "1.0",
    merchant: {
      name: input.publisherName,
      domain: input.merchantDomain ?? null,
      accountId: input.partnerAccountId ?? null,
    },
    summary: {
      reviewCount: reviews.length,
      averageRating: reviews.length === 0 ? null : Math.round((sum / reviews.length) * 100) / 100,
      ratingHistogram: histogram,
    },
    reviews: reviews.map((r) => ({
      reviewId: r.reviewId,
      rating: r.rating,
      ratingRange: { min: 1, max: 5 },
      title: r.title,
      content: r.content,
      createdAt: r.timestampIso,
      reviewer: { name: reviewerName(r) },
      verifiedPurchase: r.isVerifiedPurchase,
      collectionMethod: r.collectionMethod,
      disclosures: disclosures(r),
    })),
  });
}

/** Renders one partner's envelope. Spam is the only exclusion; 1–3★ always ship beside 4–5★. */
export function renderPartnerSyndicationPayload(input: PartnerPayloadInput): PartnerPayload {
  const reviews = exportable(input.reviews);
  switch (input.partner) {
    case "walmart":
      return {
        contentType: JSON_CONTENT_TYPE,
        body: retailJsonEnvelope("walmart.reviews.v1", input, reviews),
        reviewCount: reviews.length,
      };
    case "target":
      return {
        contentType: JSON_CONTENT_TYPE,
        body: retailJsonEnvelope("target.reviews.v1", input, reviews),
        reviewCount: reviews.length,
      };
    case "shop_app":
      return {
        contentType: JSON_CONTENT_TYPE,
        body: retailJsonEnvelope("shop_app.reviews.v1", input, reviews),
        reviewCount: reviews.length,
      };
    case "bazaarvoice":
      return {
        contentType: XML_CONTENT_TYPE,
        body: bazaarvoiceXml(input, reviews),
        reviewCount: reviews.length,
      };
    case "powerreviews":
      return {
        contentType: retailSyndicationExporter.contentType,
        body: retailSyndicationExporter.render({ publisherName: input.publisherName, reviews }),
        reviewCount: reviews.length,
      };
    case "google_seller_ratings":
      return {
        contentType: JSON_CONTENT_TYPE,
        body: googleSellerRatingsJson(input, reviews),
        reviewCount: reviews.length,
      };
  }
}

// ---------------------------------------------------------------------------------------------
// Google Seller Ratings eligibility
// ---------------------------------------------------------------------------------------------

export interface StoreReviewForEligibility {
  readonly reviewId: string;
  readonly rating: number | null;
  readonly timestampIso: string;
}

export interface GoogleSellerRatingsEligibility {
  readonly eligible: boolean;
  readonly reviewCount12m: number;
  readonly averageRating: number | null;
  readonly issues: readonly string[];
}

/**
 * Checks the Google Seller Ratings minimums over the trailing 365 days: at least 100 unique
 * published store reviews, an average of at least 3.5 (reported as it is, low ratings included),
 * valid timestamps, a merchant domain, and no review without a rating.
 */
export function evaluateGoogleSellerRatingsEligibility(input: {
  readonly merchantDomain: string | null;
  readonly now: Date;
  readonly reviews: readonly StoreReviewForEligibility[];
}): GoogleSellerRatingsEligibility {
  const issues: string[] = [];
  const nowMs = input.now.getTime();
  const windowStart = nowMs - GOOGLE_SELLER_RATINGS_WINDOW_MS;
  const seen = new Set<string>();
  let invalidTimestamps = 0;
  let missingRatings = 0;
  let sum = 0;
  let rated = 0;

  for (const r of input.reviews) {
    const atMs = Date.parse(r.timestampIso);
    if (!Number.isFinite(atMs) || new Date(atMs).toISOString() !== r.timestampIso) {
      invalidTimestamps += 1;
      continue;
    }
    if (atMs < windowStart || atMs > nowMs) continue;
    if (seen.has(r.reviewId)) continue;
    seen.add(r.reviewId);
    if (r.rating === null || !Number.isFinite(r.rating) || r.rating < 1 || r.rating > 5) {
      missingRatings += 1;
      continue;
    }
    sum += r.rating;
    rated += 1;
  }

  const reviewCount12m = seen.size;
  // Google applies the minimum to the true average; rounding first would let 3.499 pass as 3.50.
  const rawAverage = rated === 0 ? null : sum / rated;
  const averageRating = rawAverage === null ? null : Math.round(rawAverage * 100) / 100;
  if (!input.merchantDomain?.trim()) issues.push("missing_merchant_domain");
  if (invalidTimestamps > 0) issues.push(`invalid_timestamps:${invalidTimestamps}`);
  if (missingRatings > 0) issues.push(`missing_ratings:${missingRatings}`);
  if (reviewCount12m < GOOGLE_SELLER_RATINGS_MIN_REVIEWS) {
    issues.push(`insufficient_reviews:${reviewCount12m}<${GOOGLE_SELLER_RATINGS_MIN_REVIEWS}`);
  }
  if (rawAverage === null || rawAverage < GOOGLE_SELLER_RATINGS_MIN_AVERAGE) {
    // Truncated, not rounded, so the reported value never reads as meeting the minimum.
    const shown = rawAverage === null ? "none" : Math.floor(rawAverage * 1000) / 1000;
    issues.push(`average_rating_below_minimum:${shown}<${GOOGLE_SELLER_RATINGS_MIN_AVERAGE}`);
  }
  return { eligible: issues.length === 0, reviewCount12m, averageRating, issues };
}

// ---------------------------------------------------------------------------------------------
// Retry backoff and signing
// ---------------------------------------------------------------------------------------------

/**
 * When to try again after `attempts` failed attempts, or `null` when the delivery has used all
 * `DELIVERY_MAX_ATTEMPTS` and moves to `dead_letter`.
 */
export function computeDeliveryNextAttempt(attempts: number, now: Date): Date | null {
  if (!Number.isSafeInteger(attempts) || attempts < 1) {
    throw new RangeError("attempts must be a positive integer");
  }
  if (attempts >= DELIVERY_MAX_ATTEMPTS) return null;
  const delays = SYNDICATION_RETRY_DELAYS_MS;
  const delay = delays[Math.min(attempts, delays.length) - 1]!;
  return new Date(now.getTime() + delay);
}

/** `v1=<hex>`: HMAC-SHA256 over `<timestampSec>.<body>`. */
export function signSyndicationPayload(secret: string, timestampSec: number, body: string): string {
  const mac = createHmac("sha256", secret).update(`${timestampSec}.${body}`, "utf8").digest("hex");
  return `v1=${mac}`;
}
