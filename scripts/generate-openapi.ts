#!/usr/bin/env node
/**
 * Writes the OpenAPI 3.1 description of the HTTP API to `schemas/openapi.v1.json`.
 *
 *   node scripts/generate-openapi.ts           write the file
 *   node scripts/generate-openapi.ts --check   exit 1 when the file is stale
 *
 * Every operation is one row of `ROUTES`. Every storefront row is marked `alias` and also documents
 * the `/v1/public/{publicKey}/...` spelling: the server routes both spellings through one table,
 * `STOREFRONT_ROUTES` in `src/api/public-routes.ts`.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { APP_VERSION } from "../src/domain/app-version.ts";
import { MAX_TELEMETRY_EVENTS } from "../src/domain/attribution.ts";
import { ABUSE_REASONS, HELPFUL_VOTES, MAX_ABUSE_NOTE_LENGTH } from "../src/domain/helpfulness.ts";
import {
  INCENTIVE_DISCLOSURE_PRESET_IDS,
  INCENTIVE_REWARD_TYPES,
} from "../src/domain/incentive-disclosure.ts";
import {
  MAX_FIXED_AMOUNT_OFF_CENTS,
  MAX_LOYALTY_POINTS,
  MAX_PERCENTAGE_OFF,
} from "../src/domain/incentive-program.ts";
import { CONFIG_SCHEMA_RESOURCE_URI, REVIEWS_MCP_TOOLS } from "../src/domain/mcp-catalog.ts";
import {
  CAMPAIGN_ACTIONS,
  DEFAULT_INVITE_DELAY_DAYS,
  MAX_CAMPAIGN_NAME_CHARS,
  MAX_CAMPAIGN_PRODUCTS,
  MAX_INVITE_DELAY_DAYS,
  MAX_PRODUCT_ID_CHARS,
  MAX_RECIPIENTS_PER_BATCH,
  MAX_REFERENCE_CHARS,
  RECIPIENT_STATUSES,
  SAMPLING_DISCLOSURE_PRESET_IDS,
} from "../src/domain/sampling.ts";

export const OPENAPI_PATH = fileURLToPath(new URL("../schemas/openapi.v1.json", import.meta.url));

type Method = "get" | "put" | "post" | "patch" | "delete";
type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

type Tag =
  | "Storefront"
  | "Q&A"
  | "Collection"
  | "Checkout"
  | "Customer account"
  | "Moderation"
  | "Incentives"
  | "Sampling"
  | "Remoderation"
  | "Imports"
  | "Orders"
  | "Privacy"
  | "Config"
  | "MCP"
  | "Webhooks"
  | "Health"
  | "Meta";

const TAG_DESCRIPTIONS: Record<Tag, string> = {
  Storefront:
    "Public storefront reads and shopper signals. Canonical paths are `/v1/{publicKey}/...`; `/v1/public/{publicKey}/...` is an alias with the same behavior, rate limits and cache headers.",
  "Q&A": "Public product questions, buyer attributes, AI summaries, topics and fit evidence.",
  Collection: "Review submission: on-site, verified-buyer links, media uploads, unsubscribe.",
  Checkout: "Checkout conversion blocks for Shopify and Archway Commerce checkouts.",
  "Customer account": "Shopify Customer Accounts UI extension reads.",
  Moderation: "Admin moderation queue, decisions, replies, setup and requests.",
  Incentives:
    "Review incentive program: rating-blind rewards with a vetted FTC 16 CFR 465 disclosure, issuances and reservations.",
  Sampling:
    "Free-product sampling campaigns, their recipients, and the signed links reviewers submit through.",
  Remoderation: "Review conflicts that a re-import raised against a decided review.",
  Imports: "Admin imports from other review vendors.",
  Orders: "Historical order backfill and manual review requests.",
  Privacy: "Shopper data request exports.",
  Config: "Config-as-Code (`archway.reviews.config.v1`) export, validate, diff and apply.",
  MCP: "Model Context Protocol server over JSON-RPC 2.0.",
  Webhooks: "Inbound provider webhooks. Each route checks its provider's signature.",
  Health: "Liveness and readiness probes.",
  Meta: "This description and its explorer.",
};

/** Who may call a route. `signed` routes check a per-route signature named in the description. */
type Auth = "public" | "admin" | "shopifySession" | "uploadToken" | "checkoutHmac" | "signed";

const SECURITY: Record<Auth, Json[]> = {
  public: [],
  signed: [],
  admin: [{ bearerAuth: [] }, { adminHmac: [] }, { shopifySessionToken: [] }],
  shopifySession: [{ shopifySessionToken: [] }],
  uploadToken: [{ uploadToken: [] }],
  checkoutHmac: [{ checkoutSignature: [] }],
};

/** Path parameters by name. A `{name}` in a route path with no entry here fails the build. */
const PATH_PARAMS: Record<
  string,
  { readonly component: string; readonly description: string; readonly schema?: JsonObject }
> = {
  publicKey: {
    component: "PublicKey",
    description: "The store's public key, `pk_` then 8 to 64 of `[A-Za-z0-9_-]`.",
  },
  productId: { component: "ProductId", description: "The host platform's product id." },
  reviewId: { component: "ReviewId", description: "A review id (UUID)." },
  mediaId: { component: "MediaId", description: "A review media id." },
  token: {
    component: "CollectToken",
    description: "A signed link token. It is the credential; treat it as a secret.",
  },
  questionId: { component: "QuestionId", description: "A product question id (UUID)." },
  orderId: {
    component: "OrderId",
    description: "A Shopify order id, bare or `gid://shopify/Order/<id>`.",
  },
  itemId: { component: "ItemId", description: "A moderation item id." },
  replyId: { component: "ReplyId", description: "A reply id." },
  exportId: { component: "ExportId", description: "A data request export id." },
  conflictId: { component: "ConflictId", description: "A remoderation conflict id." },
  campaignId: { component: "CampaignId", description: "A sampling campaign id (UUID)." },
  recipientId: { component: "RecipientId", description: "A sampling recipient id (UUID)." },
  action: {
    component: "CampaignAction",
    description: "The campaign transition.",
    schema: { type: "string", enum: [...CAMPAIGN_ACTIONS] },
  },
};

const stringSchema: JsonObject = { type: "string" };
const booleanQuery: JsonObject = { type: "string", enum: ["true", "false"] };

/** Query and header parameters by component name. */
const OTHER_PARAMS: Record<string, JsonObject> = {
  Sort: {
    name: "sort",
    in: "query",
    description: "Review order. Default `most_recent`.",
    schema: {
      type: "string",
      enum: ["most_recent", "most_helpful", "highest_rating", "lowest_rating", "with_media"],
    },
  },
  Rating: {
    name: "rating",
    in: "query",
    description: "Only reviews with this star rating.",
    schema: { type: "string", enum: ["1", "2", "3", "4", "5"] },
  },
  VariantId: {
    name: "variantId",
    in: "query",
    description: "Only reviews of this variant.",
    schema: stringSchema,
  },
  AttributeKey: {
    name: "attributeKey",
    in: "query",
    description: "Buyer attribute filter key; needs `attributeValue`. At most 128 characters.",
    schema: { type: "string", maxLength: 128 },
  },
  AttributeValue: {
    name: "attributeValue",
    in: "query",
    description: "Buyer attribute filter value; needs `attributeKey`. At most 128 characters.",
    schema: { type: "string", maxLength: 128 },
  },
  Search: {
    name: "q",
    in: "query",
    description: "Text search, 2 to 100 characters, up to 8 prefix terms.",
    schema: { type: "string", minLength: 2, maxLength: 100 },
  },
  VerifiedOnly: {
    name: "verifiedOnly",
    in: "query",
    description: "Only verified-buyer reviews.",
    schema: booleanQuery,
  },
  WithMedia: {
    name: "withMedia",
    in: "query",
    description: "Only reviews with photos or video.",
    schema: booleanQuery,
  },
  Cursor: {
    name: "cursor",
    in: "query",
    description: "The `nextCursor` of the previous page. It belongs to one sort order.",
    schema: stringSchema,
  },
  PageLimit: {
    name: "limit",
    in: "query",
    description: "Page size, clamped to 1..50. Default 10.",
    schema: { type: "integer", minimum: 1, maximum: 50, default: 10 },
  },
  Language: {
    name: "language",
    in: "query",
    description: "Only reviews written in this BCP 47 language. A malformed tag is a 400.",
    schema: stringSchema,
  },
  TranslateTo: {
    name: "translateTo",
    in: "query",
    description: "Translate reviews into this UI locale when a translation exists.",
    schema: stringSchema,
  },
  FeedScope: {
    name: "scope",
    in: "query",
    description: "Which reviews the feed holds. Default `all`.",
    schema: { type: "string", enum: ["all", "product", "store"], default: "all" },
  },
  Topic: {
    name: "topic",
    in: "query",
    description: "Only reviews that mention this topic slug.",
    schema: stringSchema,
  },
  Offset: {
    name: "offset",
    in: "query",
    description: "Items to skip.",
    schema: { type: "integer", minimum: 0, default: 0 },
  },
  Limit: {
    name: "limit",
    in: "query",
    description: "Items to return.",
    schema: { type: "integer", minimum: 1 },
  },
  FitVariantId: {
    name: "variantId",
    in: "query",
    description: "Only evidence for this variant.",
    schema: stringSchema,
  },
  FitLanguage: {
    name: "language",
    in: "query",
    description: "Evidence language. Default `en`.",
    schema: { type: "string", enum: ["en", "es"], default: "en" },
  },
  IdempotencyKey: {
    name: "idempotency-key",
    in: "header",
    description: "A UUID that makes a retry return the first result.",
    schema: { type: "string", format: "uuid" },
  },
  ImportPreviewId: {
    name: "id",
    in: "query",
    required: true,
    description: "The preview id a `POST` returned.",
    schema: { type: "string", format: "uuid" },
  },
  ImportFileId: {
    name: "fileId",
    in: "query",
    description: "Only imports of this file.",
    schema: stringSchema,
  },
  ExportCursor: {
    name: "cursor",
    in: "query",
    description: "The cursor of the previous page.",
    schema: stringSchema,
  },
  RecipientStatus: {
    name: "status",
    in: "query",
    description: "Only recipients in this status.",
    schema: { type: "string", enum: [...RECIPIENT_STATUSES] },
  },
  ReservationAfter: {
    name: "after",
    in: "query",
    description: "The last reservation id of the previous page.",
    schema: { type: "string", format: "uuid" },
  },
  ReservationLimit: {
    name: "limit",
    in: "query",
    description: "Reservations to return, 1 to 200. Default 50.",
    schema: { type: "integer", minimum: 1, maximum: 200, default: 50 },
  },
  CollectProductId: {
    name: "productId",
    in: "query",
    description: "The product the form opens on.",
    schema: stringSchema,
  },
};

const STOREFRONT_REVIEW_QUERY = [
  "Sort",
  "Rating",
  "VariantId",
  "AttributeKey",
  "AttributeValue",
  "Search",
  "VerifiedOnly",
  "WithMedia",
  "Cursor",
  "PageLimit",
  "Language",
  "TranslateTo",
] as const;

type Status = "200" | "201" | "202" | "204" | "206";
type ErrorStatus =
  "400" | "401" | "402" | "403" | "404" | "409" | "410" | "413" | "415" | "429" | "503";

interface Body {
  readonly schema: string;
  readonly contentType?: string;
  readonly required?: boolean;
}

interface Route {
  readonly method: Method;
  readonly path: string;
  readonly id: string;
  readonly tag: Tag;
  readonly auth: Auth;
  readonly summary: string;
  readonly description?: string;
  /** Also document `/v1/public/{publicKey}/...`. */
  readonly alias?: boolean;
  readonly query?: readonly string[];
  readonly body?: Body;
  /** Success status to component schema name, or `null` for no body. */
  readonly ok: Partial<Record<Status, string | null>>;
  /** Content type of the success body. Default `application/json`. */
  readonly okType?: string;
  readonly errors?: readonly ErrorStatus[];
}

const PUBLIC_ERRORS: readonly ErrorStatus[] = ["400", "404", "429"];
const ADMIN_ERRORS: readonly ErrorStatus[] = ["400", "401", "403", "404", "429"];

const ROUTES: readonly Route[] = [
  // Storefront reads (src/api/public-read.ts)
  {
    method: "get",
    path: "/v1/{publicKey}/reviews",
    id: "listReviewFeed",
    tag: "Storefront",
    auth: "public",
    alias: true,
    summary: "List the store's published reviews",
    description:
      "A feed over products and the store. Cached for 60 seconds (`cache-control: public, max-age=60, s-maxage=60`), 10 seconds while translations are pending.",
    query: ["FeedScope", ...STOREFRONT_REVIEW_QUERY],
    ok: { "200": "ReviewFeed" },
    errors: PUBLIC_ERRORS,
  },
  {
    method: "get",
    path: "/v1/{publicKey}/products/{productId}/reviews",
    id: "listProductReviews",
    tag: "Storefront",
    auth: "public",
    alias: true,
    summary: "List a product's published reviews",
    description:
      "One page with the product's rating summary. `cache-control: public, max-age=60, s-maxage=300`; `surrogate-key` names the product and each review.",
    query: ["Topic", ...STOREFRONT_REVIEW_QUERY],
    ok: { "200": "ReviewPage" },
    errors: PUBLIC_ERRORS,
  },
  {
    method: "get",
    path: "/v1/{publicKey}/reviews/{reviewId}",
    id: "getReview",
    tag: "Storefront",
    auth: "public",
    alias: true,
    summary: "Get one published review",
    description:
      "A review that is not published answers the same 404 as a review that does not exist.",
    query: ["TranslateTo"],
    ok: { "200": "ReviewEnvelope" },
    errors: PUBLIC_ERRORS,
  },
  {
    method: "get",
    path: "/v1/{publicKey}/media/{mediaId}",
    id: "getReviewMedia",
    tag: "Storefront",
    auth: "public",
    alias: true,
    summary: "Get a published review photo or video",
    description:
      "The media bytes. Honors one `Range: bytes=` range (206, or 416 when unsatisfiable). Served with `content-security-policy: default-src 'none'; sandbox`.",
    ok: { "200": "Binary", "206": "Binary" },
    okType: "application/octet-stream",
    errors: ["404", "429"],
  },
  {
    method: "post",
    path: "/v1/{publicKey}/products/ratings-batch",
    id: "getProductRatingsBatch",
    tag: "Storefront",
    auth: "public",
    alias: true,
    summary: "Get ratings for up to 100 products",
    description: "Limited to 120 calls per client IP per minute by default. Not cached.",
    body: { schema: "RatingsBatchRequest" },
    ok: { "200": "RatingsBatchResponse" },
    errors: PUBLIC_ERRORS,
  },
  // Shopper signals (src/api/helpfulness.ts, src/api/telemetry.ts)
  {
    method: "post",
    path: "/v1/{publicKey}/reviews/{reviewId}/vote",
    id: "voteReviewHelpful",
    tag: "Storefront",
    auth: "public",
    alias: true,
    summary: "Vote whether a published review was helpful",
    description:
      "One vote per shopper and review; a second vote replaces the first. Limited to 60 per client IP per minute by default.",
    body: { schema: "HelpfulVoteRequest" },
    ok: { "200": "OpenObject" },
    errors: PUBLIC_ERRORS,
  },
  {
    method: "post",
    path: "/v1/{publicKey}/reviews/{reviewId}/report",
    id: "reportReview",
    tag: "Storefront",
    auth: "public",
    alias: true,
    summary: "Report a published review to the store's moderators",
    description: "Limited to 10 per client IP per minute by default.",
    body: { schema: "AbuseReportRequest" },
    ok: { "202": "AbuseReportResponse" },
    errors: PUBLIC_ERRORS,
  },
  {
    method: "post",
    path: "/v1/{publicKey}/telemetry",
    id: "recordWidgetTelemetry",
    tag: "Storefront",
    auth: "public",
    alias: true,
    summary: "Record storefront widget engagement",
    description:
      "The widget beacon. Takes `application/json` or `text/plain` (as `navigator.sendBeacon` sends). Over the store's budget, or on an internal error, the batch is dropped with the same 204.",
    body: { schema: "TelemetryBatch" },
    ok: { "204": null },
    errors: ["400", "404", "413", "415", "429"],
  },
  {
    method: "get",
    path: "/v1/{publicKey}/store-reviews",
    id: "listStoreReviews",
    tag: "Storefront",
    auth: "public",
    alias: true,
    summary: "List published store reviews",
    query: ["Cursor", "PageLimit", "Language", "TranslateTo"],
    ok: { "200": "OpenObject" },
    errors: PUBLIC_ERRORS,
  },
  {
    method: "get",
    path: "/v1/{publicKey}/products/{productId}/custom-questions",
    id: "listCustomQuestions",
    tag: "Storefront",
    auth: "public",
    alias: true,
    summary: "List the custom questions the review form asks",
    ok: { "200": "OpenObject" },
    errors: PUBLIC_ERRORS,
  },
  {
    method: "get",
    path: "/v1/{publicKey}/products/{productId}/attribute-summary",
    id: "getCustomAttributeSummary",
    tag: "Storefront",
    auth: "public",
    alias: true,
    summary: "Summarize buyers' answers to custom questions",
    ok: { "200": "OpenObject" },
    errors: PUBLIC_ERRORS,
  },
  {
    method: "get",
    path: "/v1/{publicKey}/products/{productId}/group-rollup",
    id: "getProductGroupRollup",
    tag: "Storefront",
    auth: "public",
    alias: true,
    summary: "Get the rating rollup of a product's group",
    ok: { "200": "OpenObject" },
    errors: PUBLIC_ERRORS,
  },
  {
    method: "get",
    path: "/v1/{publicKey}/products/{productId}/group-reviews",
    id: "listProductGroupReviews",
    tag: "Storefront",
    auth: "public",
    alias: true,
    summary: "List reviews across a product's group",
    query: ["Limit", "Offset"],
    ok: { "200": "OpenObject" },
    errors: PUBLIC_ERRORS,
  },
  // Q&A and AI (src/api/qa-and-ai.ts)
  {
    method: "get",
    path: "/v1/{publicKey}/products/{productId}/qa",
    id: "listProductQa",
    tag: "Q&A",
    auth: "public",
    alias: true,
    summary: "List a product's published questions and answers",
    query: ["Limit", "Offset"],
    ok: { "200": "OpenObject" },
    errors: PUBLIC_ERRORS,
  },
  {
    method: "post",
    path: "/v1/{publicKey}/products/{productId}/questions",
    id: "submitProductQuestion",
    tag: "Q&A",
    auth: "public",
    alias: true,
    summary: "Ask a question about a product",
    description:
      "Held for moderation. Limited per client IP (30 per minute by default) and per IP and store (10 per minute).",
    body: { schema: "QuestionSubmitRequest" },
    ok: { "201": "OpenObject", "202": "Accepted" },
    errors: ["400", "404", "429"],
  },
  {
    method: "get",
    path: "/v1/{publicKey}/products/{productId}/attributes",
    id: "getProductAttributeSummary",
    tag: "Q&A",
    auth: "public",
    alias: true,
    summary: "Summarize buyer attributes for a product",
    ok: { "200": "OpenObject" },
    errors: PUBLIC_ERRORS,
  },
  {
    method: "get",
    path: "/v1/{publicKey}/products/{productId}/summary-ai",
    id: "getProductAiSummary",
    tag: "Q&A",
    auth: "public",
    alias: true,
    summary: "Get the governed AI summary of a product's reviews",
    ok: { "200": "OpenObject" },
    errors: PUBLIC_ERRORS,
  },
  {
    method: "get",
    path: "/v1/{publicKey}/products/{productId}/topics",
    id: "listProductTopics",
    tag: "Q&A",
    auth: "public",
    alias: true,
    summary: "List the topics a product's reviews mention",
    ok: { "200": "TopicList" },
    errors: PUBLIC_ERRORS,
  },
  {
    method: "get",
    path: "/v1/{publicKey}/products/{productId}/fit-evidence",
    id: "getProductFitEvidence",
    tag: "Q&A",
    auth: "public",
    alias: true,
    summary: "Get fit evidence with citations to reviews",
    description: "Each citation links to its review at `/v1/{publicKey}/reviews/{reviewId}`.",
    query: ["FitVariantId", "FitLanguage"],
    ok: { "200": "OpenObject" },
    errors: PUBLIC_ERRORS,
  },
  // Collection (src/api/collection.ts)
  {
    method: "post",
    path: "/v1/{publicKey}/reviews",
    id: "submitReview",
    tag: "Collection",
    auth: "public",
    alias: true,
    summary: "Submit an on-site review",
    description:
      "Limited to 30 per client IP per minute by default. A filled `website` honeypot answers 202 and saves nothing.",
    body: { schema: "ReviewSubmitRequest" },
    ok: { "201": "ReviewSubmitResponse", "202": "Accepted" },
    errors: ["400", "402", "404", "409", "429"],
  },
  {
    method: "post",
    path: "/v1/{publicKey}/reviews/{reviewId}/media",
    id: "uploadReviewMedia",
    tag: "Collection",
    auth: "uploadToken",
    alias: true,
    summary: "Attach a photo or video to an on-site review",
    description: "Images up to 10 MiB, video up to 50 MiB.",
    body: { schema: "Binary", contentType: "application/octet-stream" },
    ok: { "201": "MediaUploadResponse" },
    errors: ["401", "402", "404", "413", "415", "429"],
  },
  {
    method: "post",
    path: "/v1/{publicKey}/store-reviews",
    id: "submitStoreReview",
    tag: "Collection",
    auth: "public",
    alias: true,
    summary: "Submit a review of the store",
    description: "Held for moderation. A store review has no product and no buyer verification.",
    body: { schema: "StoreReviewSubmitRequest" },
    ok: { "201": "OpenObject" },
    errors: ["400", "404", "429"],
  },
  {
    method: "get",
    path: "/v1/collect/{token}",
    id: "getCollectionForm",
    tag: "Collection",
    auth: "public",
    summary: "Open a verified-buyer review form",
    description: "`Accept: text/html` returns the hosted form; otherwise the form as JSON.",
    query: ["CollectProductId"],
    ok: { "200": "OpenObject" },
    errors: ["401", "404", "429"],
  },
  {
    method: "post",
    path: "/v1/collect/{token}/submit",
    id: "submitCollectedReview",
    tag: "Collection",
    auth: "public",
    summary: "Submit or revise a verified-buyer review",
    query: ["IdempotencyKey"],
    body: { schema: "CollectSubmitRequest" },
    ok: { "200": "CollectSubmitResponse", "201": "CollectSubmitResponse" },
    errors: ["400", "401", "402", "404", "409", "429"],
  },
  {
    method: "post",
    path: "/v1/collect/{token}/reviews/{reviewId}/media",
    id: "uploadCollectedReviewMedia",
    tag: "Collection",
    auth: "public",
    summary: "Attach a photo or video to a verified-buyer review",
    body: { schema: "Binary", contentType: "application/octet-stream" },
    ok: { "201": "OpenObject" },
    errors: ["400", "401", "402", "413", "415", "429"],
  },
  {
    method: "post",
    path: "/v1/collect/{token}/questions/{questionId}/answers",
    id: "answerQuestionAsBuyer",
    tag: "Collection",
    auth: "public",
    summary: "Answer a product question as a verified buyer",
    body: { schema: "AuthoredText" },
    ok: { "201": "OpenObject" },
    errors: ["400", "404", "429"],
  },
  {
    method: "post",
    path: "/v1/unsubscribe/{token}",
    id: "unsubscribe",
    tag: "Collection",
    auth: "public",
    summary: "Stop review request emails (RFC 8058 one-click)",
    ok: { "200": "OpenObject" },
    errors: ["400", "429"],
  },
  // Public sampling links (src/api/sampling.ts)
  {
    method: "get",
    path: "/v1/sample/{token}",
    id: "getSampleForm",
    tag: "Sampling",
    auth: "public",
    summary: "Open a sampling review form",
    description:
      "The free-product disclosure and the product. `Accept: text/html` returns the hosted form; otherwise JSON.",
    ok: { "200": "OpenObject" },
    errors: ["400", "401", "404", "409", "410", "429"],
  },
  {
    method: "post",
    path: "/v1/sample/{token}",
    id: "submitSampleReview",
    tag: "Sampling",
    auth: "public",
    summary: "Submit a review of a free sample",
    description:
      "Any rating from 1 to 5 is accepted the same way. Limited per client IP (30 per minute) and per link (10 per minute) by default.",
    body: { schema: "SampleSubmitRequest" },
    ok: { "200": "OpenObject", "201": "OpenObject" },
    errors: ["400", "401", "404", "409", "410", "413", "429"],
  },
  // Checkout (src/api/checkout-blocks.ts, src/api/shopify-checkout-blocks.ts)
  {
    method: "post",
    path: "/v1/checkout-blocks/render",
    id: "renderCheckoutBlocks",
    tag: "Checkout",
    auth: "checkoutHmac",
    summary: "Render checkout blocks for a cart",
    body: { schema: "CheckoutRenderRequest" },
    ok: { "200": "CheckoutRenderResponse" },
    errors: ["400", "401", "404", "413", "429"],
  },
  {
    method: "post",
    path: "/v1/checkout-blocks/shopify-render",
    id: "renderShopifyCheckoutBlocks",
    tag: "Checkout",
    auth: "shopifySession",
    summary: "Render checkout blocks for the Shopify Checkout UI extension",
    description:
      "The response adds `cartAttributes.checkout_experiments` when an experiment applies.",
    body: { schema: "CheckoutRenderRequest" },
    ok: { "200": "CheckoutRenderResponse" },
    errors: ["400", "401", "404", "413", "429"],
  },
  {
    method: "post",
    path: "/v1/checkout-blocks/commerce-render",
    id: "renderCommerceCheckoutBlock",
    tag: "Checkout",
    auth: "checkoutHmac",
    summary: "Render one checkout block for Archway Commerce",
    description:
      "Also needs `x-archway-client-id` and `x-archway-org-id`, equal to the body's `clientId` and `orgId`. 204 when no block applies.",
    body: { schema: "CheckoutRenderRequest" },
    ok: { "200": "OpenObject", "204": null },
    errors: ["400", "401", "404", "413", "429"],
  },
  // Customer account (src/api/customer-account.ts)
  {
    method: "get",
    path: "/v1/customer-account/orders/{orderId}/reviews",
    id: "listOrderReviewStatus",
    tag: "Customer account",
    auth: "shopifySession",
    summary: "List an order's products and whether each is reviewed",
    description:
      "The token's `sub` must be the customer who owns the order. `reviewUrl` is a signed link; treat it as a secret.",
    query: ["Limit", "Offset"],
    ok: { "200": "OrderReviewStatus" },
    errors: ["400", "401", "404", "429"],
  },
  // Moderation (src/api/admin-moderation.ts)
  {
    method: "get",
    path: "/v1/admin/moderation/queue",
    id: "listModerationQueue",
    tag: "Moderation",
    auth: "admin",
    summary: "List pending reviews and revisions",
    description: "Rating-blind. Agents get redacted items.",
    query: ["Limit"],
    ok: { "200": "OpenArray" },
    errors: ADMIN_ERRORS,
  },
  {
    method: "get",
    path: "/v1/admin/moderation/items/{itemId}",
    id: "getModerationItem",
    tag: "Moderation",
    auth: "admin",
    summary: "Get one pending moderation item",
    ok: { "200": "OpenObject" },
    errors: ADMIN_ERRORS,
  },
  {
    method: "post",
    path: "/v1/admin/moderation/items/{itemId}/decide",
    id: "decideModerationItem",
    tag: "Moderation",
    auth: "admin",
    summary: "Publish, reject or unpublish a review",
    description: "People only.",
    body: { schema: "ModerationDecisionRequest" },
    ok: { "200": "OpenObject" },
    errors: [...ADMIN_ERRORS, "409", "503"],
  },
  {
    method: "post",
    path: "/v1/admin/moderation/bulk-decide",
    id: "bulkDecideModerationItems",
    tag: "Moderation",
    auth: "admin",
    summary: "Decide many moderation items at once",
    description: "People only.",
    body: { schema: "OpenObject" },
    ok: { "200": "OpenObject" },
    errors: ADMIN_ERRORS,
  },
  {
    method: "get",
    path: "/v1/admin/reviews",
    id: "listDecidedReviews",
    tag: "Moderation",
    auth: "admin",
    summary: "List decided reviews",
    query: ["Rating", "Limit", "Offset"],
    ok: { "200": "OpenObject" },
    errors: ADMIN_ERRORS,
  },
  {
    method: "get",
    path: "/v1/admin/reviews/{reviewId}",
    id: "getDecidedReview",
    tag: "Moderation",
    auth: "admin",
    summary: "Get one decided review",
    ok: { "200": "OpenObject" },
    errors: ADMIN_ERRORS,
  },
  {
    method: "post",
    path: "/v1/admin/reviews/{reviewId}/replies",
    id: "createReviewReply",
    tag: "Moderation",
    auth: "admin",
    summary: "Reply to a review",
    description:
      "A buyer email is sent at most once across retries. Send the same `commandId` or `idempotency-key` to retry.",
    query: ["IdempotencyKey"],
    body: { schema: "ReplyCreateRequest" },
    ok: { "201": "OpenObject" },
    errors: [...ADMIN_ERRORS, "409"],
  },
  {
    method: "patch",
    path: "/v1/admin/reviews/{reviewId}/replies/{replyId}",
    id: "updateReviewReply",
    tag: "Moderation",
    auth: "admin",
    summary: "Show, hide or edit a reply",
    body: { schema: "ReplyUpdateRequest" },
    ok: { "200": "OpenObject" },
    errors: ADMIN_ERRORS,
  },
  {
    method: "get",
    path: "/v1/admin/setup",
    id: "getSetupStatus",
    tag: "Moderation",
    auth: "admin",
    summary: "Get the store's setup status",
    ok: { "200": "OpenObject" },
    errors: ADMIN_ERRORS,
  },
  {
    method: "get",
    path: "/v1/admin/requests/health",
    id: "getRequestHealth",
    tag: "Moderation",
    auth: "admin",
    summary: "Get review request delivery health",
    ok: { "200": "OpenObject" },
    errors: ADMIN_ERRORS,
  },
  // Incentives (src/api/incentives.ts)
  {
    method: "get",
    path: "/v1/admin/incentives/program",
    id: "getIncentiveProgram",
    tag: "Incentives",
    auth: "admin",
    summary: "Get the review incentive program",
    description: "A store with no saved program gets the disabled default.",
    ok: { "200": "IncentiveProgram" },
    errors: ADMIN_ERRORS,
  },
  {
    method: "put",
    path: "/v1/admin/incentives/program",
    id: "putIncentiveProgram",
    tag: "Incentives",
    auth: "admin",
    summary: "Save the review incentive program",
    description:
      "Leads only. The stored disclosure is always a vetted catalog text for the program's reward: `disclosurePresetId` renders one, or `disclosureText` must spell one. Any key naming a rating, star or sentiment is refused as `rating_gated_incentive_forbidden`.",
    body: { schema: "IncentiveProgramRequest" },
    ok: { "200": "IncentiveProgram" },
    errors: ADMIN_ERRORS,
  },
  {
    method: "get",
    path: "/v1/admin/incentives/reservations",
    id: "listIncentiveReservations",
    tag: "Incentives",
    auth: "admin",
    summary: "List pending reward reservations",
    description: "Leads only.",
    query: ["ReservationAfter", "ReservationLimit"],
    ok: { "200": "OpenObject" },
    errors: ADMIN_ERRORS,
  },
  {
    method: "get",
    path: "/v1/admin/incentives/issuances",
    id: "listIncentiveIssuances",
    tag: "Incentives",
    auth: "admin",
    summary: "List issued rewards",
    description: "People only.",
    query: ["Limit", "Offset"],
    ok: { "200": "IncentiveIssuanceList" },
    errors: ADMIN_ERRORS,
  },
  {
    method: "post",
    path: "/v1/admin/incentives/issue/{reviewId}",
    id: "issueIncentive",
    tag: "Incentives",
    auth: "admin",
    summary: "Issue the reward for a review",
    description:
      "People only. 201 when a reward is newly issued; 200 when it was already issued or the review does not qualify (`issued: false` with a `reason`).",
    ok: { "200": "IncentiveIssueResult", "201": "IncentiveIssueResult" },
    errors: ADMIN_ERRORS,
  },
  // Sampling (src/api/sampling.ts)
  {
    method: "get",
    path: "/v1/admin/sampling/campaigns",
    id: "listSamplingCampaigns",
    tag: "Sampling",
    auth: "admin",
    summary: "List sampling campaigns",
    query: ["Limit", "Offset"],
    ok: { "200": "SamplingCampaignList" },
    errors: ADMIN_ERRORS,
  },
  {
    method: "post",
    path: "/v1/admin/sampling/campaigns",
    id: "createSamplingCampaign",
    tag: "Sampling",
    auth: "admin",
    summary: "Create a sampling campaign",
    description:
      "Leads only. The stored disclosure is always a vetted free-product preset text: name it with `disclosurePreset`, spell it with `disclosureText`, or let `shippingPaidByReviewer` pick one. Any other key is refused as `unknown_field`.",
    body: { schema: "SamplingCampaignRequest" },
    ok: { "201": "OpenObject" },
    errors: ADMIN_ERRORS,
  },
  {
    method: "get",
    path: "/v1/admin/sampling/campaigns/{campaignId}",
    id: "getSamplingCampaign",
    tag: "Sampling",
    auth: "admin",
    summary: "Get one sampling campaign",
    ok: { "200": "OpenObject" },
    errors: ADMIN_ERRORS,
  },
  {
    method: "patch",
    path: "/v1/admin/sampling/campaigns/{campaignId}",
    id: "updateSamplingCampaign",
    tag: "Sampling",
    auth: "admin",
    summary: "Edit a sampling campaign",
    description: "Leads only. The same keys and rules as creating one, at least one key.",
    body: { schema: "SamplingCampaignPatch" },
    ok: { "200": "OpenObject" },
    errors: [...ADMIN_ERRORS, "409"],
  },
  {
    method: "post",
    path: "/v1/admin/sampling/campaigns/{campaignId}/{action}",
    id: "transitionSamplingCampaign",
    tag: "Sampling",
    auth: "admin",
    summary: "Activate, complete or cancel a sampling campaign",
    description: "Leads only.",
    ok: { "200": "OpenObject" },
    errors: [...ADMIN_ERRORS, "409"],
  },
  {
    method: "get",
    path: "/v1/admin/sampling/campaigns/{campaignId}/recipients",
    id: "listSamplingRecipients",
    tag: "Sampling",
    auth: "admin",
    summary: "List a campaign's recipients",
    description: "People only.",
    query: ["RecipientStatus", "Limit", "Offset"],
    ok: { "200": "SamplingRecipientList" },
    errors: ADMIN_ERRORS,
  },
  {
    method: "post",
    path: "/v1/admin/sampling/campaigns/{campaignId}/recipients",
    id: "enrollSamplingRecipients",
    tag: "Sampling",
    auth: "admin",
    summary: "Enroll recipients in a campaign",
    description: "Leads only.",
    body: { schema: "SamplingRecipientsRequest" },
    ok: { "201": "OpenObject" },
    errors: [...ADMIN_ERRORS, "409"],
  },
  {
    method: "post",
    path: "/v1/admin/sampling/campaigns/{campaignId}/recipients/ship",
    id: "markSamplingShipped",
    tag: "Sampling",
    auth: "admin",
    summary: "Mark recipients' samples as shipped",
    description: "Leads only. Each review invite goes out `inviteDelayDays` after shipping.",
    body: { schema: "SamplingShipRequest" },
    ok: { "200": "SamplingShipResponse" },
    errors: [...ADMIN_ERRORS, "409"],
  },
  {
    method: "post",
    path: "/v1/admin/sampling/campaigns/{campaignId}/recipients/{recipientId}/opt-out",
    id: "optOutSamplingRecipient",
    tag: "Sampling",
    auth: "admin",
    summary: "Opt a recipient out of a campaign",
    description: "Leads only.",
    ok: { "200": "OkResponse" },
    errors: ADMIN_ERRORS,
  },
  // Remoderation (src/api/admin-remoderation.ts)
  {
    method: "get",
    path: "/v1/admin/remoderation",
    id: "listRemoderationConflicts",
    tag: "Remoderation",
    auth: "admin",
    summary: "List open re-import conflicts",
    description: "Rating-blind: only `incomingRatingChanged` says whether a rating changed.",
    query: ["Limit", "Offset"],
    ok: { "200": "RemoderationList" },
    errors: ADMIN_ERRORS,
  },
  {
    method: "post",
    path: "/v1/admin/remoderation/{conflictId}/resolve",
    id: "resolveRemoderationConflict",
    tag: "Remoderation",
    auth: "admin",
    summary: "Resolve one conflict",
    body: { schema: "RemoderationResolveRequest" },
    ok: { "200": "OpenObject" },
    errors: [...ADMIN_ERRORS, "409"],
  },
  {
    method: "post",
    path: "/v1/admin/remoderation/bulk-resolve",
    id: "bulkResolveRemoderationConflicts",
    tag: "Remoderation",
    auth: "admin",
    summary: "Resolve up to 100 conflicts, all or none",
    body: { schema: "RemoderationBulkResolveRequest" },
    ok: { "200": "OpenObject" },
    errors: [...ADMIN_ERRORS, "409"],
  },
  // Imports (src/api/admin-moderation.ts, src/api/canonical-import.ts)
  {
    method: "post",
    path: "/v1/admin/imports/preview",
    id: "previewImport",
    tag: "Imports",
    auth: "admin",
    summary: "Preview a vendor export before importing it",
    description: "Leads only.",
    body: { schema: "ImportRequest" },
    ok: { "200": "OpenObject" },
    errors: ADMIN_ERRORS,
  },
  {
    method: "get",
    path: "/v1/admin/imports/preview",
    id: "getImportPreview",
    tag: "Imports",
    auth: "admin",
    summary: "Get a stored import preview",
    description: "Leads only.",
    query: ["ImportPreviewId"],
    ok: { "200": "OpenObject" },
    errors: ADMIN_ERRORS,
  },
  {
    method: "post",
    path: "/v1/admin/imports",
    id: "applyImport",
    tag: "Imports",
    auth: "admin",
    summary: "Import a vendor export",
    description:
      "Leads only. Held-back, unknown and deleted vendor statuses stay offline until a person publishes them.",
    body: { schema: "ImportRequest" },
    ok: { "200": "OpenObject" },
    errors: ADMIN_ERRORS,
  },
  {
    method: "get",
    path: "/v1/admin/imports",
    id: "listImports",
    tag: "Imports",
    auth: "admin",
    summary: "List imports",
    query: ["ImportFileId"],
    ok: { "200": "OpenObject" },
    errors: ADMIN_ERRORS,
  },
  {
    method: "post",
    path: "/v1/admin/imports/opt-outs",
    id: "importOptOuts",
    tag: "Imports",
    auth: "admin",
    summary: "Import email opt-outs",
    description: "Leads only. `content-type: application/json`, no query string.",
    body: { schema: "OpenObject" },
    ok: { "200": "OpenObject" },
    errors: [...ADMIN_ERRORS, "503"],
  },
  {
    method: "post",
    path: "/v1/admin/imports/pictures",
    id: "importPictures",
    tag: "Imports",
    auth: "admin",
    summary: "Copy review pictures from a vendor export",
    description: "Leads only.",
    body: { schema: "ImportPicturesRequest" },
    ok: { "200": "OpenObject" },
    errors: ADMIN_ERRORS,
  },
  {
    method: "post",
    path: "/v1/import/canonical-ndjson",
    id: "importCanonicalNdjson",
    tag: "Imports",
    auth: "admin",
    summary: "Backfill from an `archway.migration.v1` NDJSON stream",
    body: { schema: "Binary", contentType: "application/x-ndjson" },
    ok: { "200": "OpenObject" },
    errors: ADMIN_ERRORS,
  },
  // Orders (src/api/admin-moderation.ts)
  {
    method: "post",
    path: "/v1/admin/orders/backfill",
    id: "backfillOrders",
    tag: "Orders",
    auth: "admin",
    summary: "Backfill historical orders and schedule review requests",
    description: "Leads only.",
    body: { schema: "OpenObject" },
    ok: { "200": "OrdersBackfillResponse" },
    errors: ADMIN_ERRORS,
  },
  {
    method: "post",
    path: "/v1/admin/requests/manual",
    id: "sendManualReviewRequest",
    tag: "Orders",
    auth: "admin",
    summary: "Send one review request by hand",
    description: "Leads only.",
    body: { schema: "ManualRequestRequest" },
    ok: { "200": "OpenObject" },
    errors: ADMIN_ERRORS,
  },
  // Privacy (src/api/admin-moderation.ts)
  {
    method: "get",
    path: "/v1/admin/privacy/data-requests",
    id: "listDataRequests",
    tag: "Privacy",
    auth: "admin",
    summary: "List shopper data request exports",
    description: "Leads only.",
    query: ["ExportCursor"],
    ok: { "200": "OpenObject" },
    errors: ADMIN_ERRORS,
  },
  {
    method: "get",
    path: "/v1/admin/privacy/data-requests/{exportId}",
    id: "getDataRequest",
    tag: "Privacy",
    auth: "admin",
    summary: "Get one shopper data request export",
    description: "Leads only.",
    ok: { "200": "OpenObject" },
    errors: ADMIN_ERRORS,
  },
  // Config v1 (src/api/config-v1.ts)
  {
    method: "get",
    path: "/v1/config/schema.json",
    id: "getConfigSchema",
    tag: "Config",
    auth: "public",
    summary: "Get the JSON Schema of `archway.reviews.config.v1`",
    ok: { "200": "OpenObject" },
  },
  {
    method: "get",
    path: "/v1/config/export",
    id: "exportConfig",
    tag: "Config",
    auth: "admin",
    summary: "Export the store's config",
    description: "`ETag` is the revision; `x-archway-config-sha256` is the content hash.",
    ok: { "200": "OpenObject" },
    errors: ["401", "429", "503"],
  },
  {
    method: "post",
    path: "/v1/config/validate",
    id: "validateConfig",
    tag: "Config",
    auth: "admin",
    summary: "Validate a config document",
    body: { schema: "ConfigValidateRequest" },
    ok: { "200": "OpenObject" },
    errors: ["400", "401", "429", "503"],
  },
  {
    method: "post",
    path: "/v1/config/diff",
    id: "diffConfig",
    tag: "Config",
    auth: "admin",
    summary: "Plan the changes a config document would make",
    body: { schema: "ConfigDiffRequest" },
    ok: { "200": "OpenObject" },
    errors: ["400", "401", "429", "503"],
  },
  {
    method: "post",
    path: "/v1/config/apply",
    id: "applyConfig",
    tag: "Config",
    auth: "admin",
    summary: "Apply a config document",
    description:
      "A dry run unless `dry_run` is `false`. `If-Match` and `Idempotency-Key` headers may stand in for `expected_revision` and `idempotency_key`; a header and body that differ is a 400.",
    body: { schema: "ConfigApplyRequest" },
    ok: { "200": "OpenObject" },
    errors: ["400", "401", "402", "409", "429", "503"],
  },
  {
    method: "get",
    path: "/mcp/manifest",
    id: "getMcpManifest",
    tag: "MCP",
    auth: "public",
    summary: "Get the MCP manifest: endpoints, resources and tools",
    ok: { "200": "OpenObject" },
  },
  // MCP (src/api/mcp.ts)
  {
    method: "post",
    path: "/v1/mcp",
    id: "callMcp",
    tag: "MCP",
    auth: "admin",
    summary: "Send one JSON-RPC 2.0 message to the MCP server",
    description:
      "Methods: `initialize`, `ping`, `tools/list`, `tools/call`, `resources/list`, `resources/read`. Errors come back as HTTP 200 with a JSON-RPC `error`. A notification answers 202 with no body.",
    body: { schema: "JsonRpcRequest" },
    ok: { "200": "JsonRpcResponse", "202": null },
    errors: ["400", "401", "429"],
  },
  {
    method: "get",
    path: "/v1/mcp/tools",
    id: "listMcpTools",
    tag: "MCP",
    auth: "admin",
    summary: "List the MCP tools",
    ok: { "200": "McpToolList" },
    errors: ["401", "429"],
  },
  // Webhooks (src/api/webhooks.ts)
  {
    method: "post",
    path: "/v1/webhooks/shopify",
    id: "receiveShopifyWebhook",
    tag: "Webhooks",
    auth: "signed",
    summary: "Receive a Shopify webhook",
    description: "Checks `x-shopify-hmac-sha256`.",
    body: { schema: "OpenObject" },
    ok: { "200": "OpenObject" },
    errors: ["401", "404"],
  },
  {
    method: "post",
    path: "/v1/webhooks/commerce",
    id: "receiveCommerceWebhook",
    tag: "Webhooks",
    auth: "signed",
    summary: "Receive an Archway Commerce webhook",
    body: { schema: "OpenObject" },
    ok: { "200": "OpenObject" },
    errors: ["401", "404"],
  },
  {
    method: "post",
    path: "/v1/webhooks/mail/opt-out",
    id: "receiveEmailOptOut",
    tag: "Webhooks",
    auth: "signed",
    summary: "Receive an email opt-out",
    description:
      "`x-archway-signature-v2: t=<unix>,v1=<hex>`, an HMAC-SHA256 of `<t>.<raw body>`, within 300 seconds.",
    body: { schema: "EmailOptOutEvent" },
    ok: { "200": "OpenObject" },
    errors: ["400", "401", "404", "409"],
  },
  {
    method: "post",
    path: "/v1/webhooks/mail/resend",
    id: "receiveResendWebhook",
    tag: "Webhooks",
    auth: "signed",
    summary: "Receive a Resend delivery event",
    description: "Standard Webhooks signature.",
    body: { schema: "OpenObject" },
    ok: { "200": "OpenObject" },
    errors: ["401"],
  },
  {
    method: "post",
    path: "/v1/webhooks/mail/ses",
    id: "receiveSesFeedback",
    tag: "Webhooks",
    auth: "signed",
    summary: "Receive Amazon SES feedback",
    description:
      "`x-archway-ses-signature: v1=<hex>`, an HMAC-SHA256 of `<x-archway-ses-timestamp>.<raw body>`.",
    body: { schema: "OpenObject" },
    ok: { "200": "OpenObject" },
    errors: ["400", "401"],
  },
  {
    method: "post",
    path: "/v1/webhooks/sms/twilio",
    id: "receiveTwilioSms",
    tag: "Webhooks",
    auth: "signed",
    summary: "Receive an inbound Twilio SMS",
    description: "Checks `x-twilio-signature`. Answers TwiML.",
    body: { schema: "OpenObject", contentType: "application/x-www-form-urlencoded" },
    ok: { "200": "Binary" },
    okType: "text/xml",
    errors: ["403", "404"],
  },
  {
    method: "post",
    path: "/v1/webhooks/video/mux",
    id: "receiveMuxWebhook",
    tag: "Webhooks",
    auth: "signed",
    summary: "Receive a Mux video event",
    body: { schema: "OpenObject" },
    ok: { "200": "OpenObject" },
    errors: ["401", "404"],
  },
  {
    method: "post",
    path: "/v1/webhooks/video/cloudflare_stream",
    id: "receiveCloudflareStreamWebhook",
    tag: "Webhooks",
    auth: "signed",
    summary: "Receive a Cloudflare Stream video event",
    body: { schema: "OpenObject" },
    ok: { "200": "OpenObject" },
    errors: ["401", "404"],
  },
  // Health and meta (src/api/app.ts)
  {
    method: "get",
    path: "/healthz",
    id: "getHealth",
    tag: "Health",
    auth: "public",
    summary: "Liveness probe",
    ok: { "200": "Health" },
  },
  {
    method: "get",
    path: "/readyz",
    id: "getReadiness",
    tag: "Health",
    auth: "public",
    summary: "Readiness probe: the database answers",
    ok: { "200": "Readiness" },
    errors: ["503"],
  },
  {
    method: "get",
    path: "/v1/openapi.json",
    id: "getOpenApiDocument",
    tag: "Meta",
    auth: "public",
    summary: "Get this OpenAPI document",
    description: "404 `openapi_unavailable` when the server was deployed without it.",
    ok: { "200": "OpenObject" },
    errors: ["404", "429"],
  },
];

const ref = (name: string): JsonObject => ({ $ref: `#/components/schemas/${name}` });
const obj = (
  properties: Record<string, JsonObject>,
  required: readonly string[] = [],
  extra: JsonObject = {},
): JsonObject => ({
  type: "object",
  ...(required.length ? { required: [...required] } : {}),
  properties,
  ...extra,
});
const nullable = (type: string): JsonObject => ({ type: [type, "null"] });
const arrayOf = (items: JsonObject): JsonObject => ({ type: "array", items });

const EXAMPLE_REVIEW: JsonObject = {
  id: "7f1c9a52-2d4e-4f7b-9d0a-3b8e6f1a2c44",
  subjectKind: "product",
  productId: "8123456789",
  rating: 5,
  title: "Fits well",
  body: "Comfortable from the first day.",
  authorName: "Pat",
  verifiedBuyer: true,
  insiderLabel: null,
  incentiveDisclosed: false,
  language: "en",
  submittedAt: "2026-05-01T12:00:00.000Z",
  replies: [],
  media: [],
  helpfulYesCount: 3,
  helpfulNoCount: 0,
  attributes: [],
};
const EXAMPLE_SUMMARY: JsonObject = {
  count: 1,
  average: 5,
  histogram: { "1": 0, "2": 0, "3": 0, "4": 0, "5": 1 },
};
const EXAMPLE_CONFIG: JsonObject = {
  pageSize: 10,
  showVerifiedBadge: true,
  showPhotos: true,
  richSnippetsProductJsonLd: true,
  theme: {},
};

/** The smallest `archway.reviews.config.v1` document. */
const EXAMPLE_CONFIG_DOCUMENT: JsonObject = {
  schema: "archway.reviews.config.v1",
  schema_version: "1",
  resources: {},
};

function configRequest(operation: "validate" | "diff"): JsonObject {
  const diff = operation === "diff";
  return {
    description: "A bare `archway.reviews.config.v1` document, or a wrapper.",
    oneOf: [
      {
        type: "object",
        required: ["schema", "schema_version", "resources"],
        not: { required: ["config"] },
        additionalProperties: true,
        description: "The document; its JSON Schema is `GET /v1/config/schema.json`.",
        examples: [EXAMPLE_CONFIG_DOCUMENT],
      },
      obj(
        {
          config: { type: "object", additionalProperties: true },
          overlay: { type: ["object", "null"], additionalProperties: true },
          ...(diff ? { prune: { type: "boolean" } } : {}),
        },
        ["config"],
        {
          additionalProperties: false,
          examples: [{ config: EXAMPLE_CONFIG_DOCUMENT, ...(diff ? { prune: false } : {}) }],
        },
      ),
    ],
  };
}

function when(condition: Record<string, JsonObject>, constraints: JsonObject): JsonObject {
  // JSON Schema's "then" is a subschema and cannot be a callable Promise method.
  // oxlint-disable-next-line unicorn/no-thenable
  return { if: obj(condition), then: constraints };
}

const rpcFields = {
  jsonrpc: { const: "2.0" },
  id: { type: ["string", "number", "null"] },
};

const SCHEMAS: Record<string, JsonObject> = {
  Error: obj(
    { error: { type: "string", description: "A stable, machine-readable code." } },
    ["error"],
    { additionalProperties: true, examples: [{ error: "not_found" }] },
  ),
  ConfigError: obj(
    {
      error: obj({ code: stringSchema, message: stringSchema, details: {} }, ["code", "message"]),
    },
    ["error"],
  ),
  OpenObject: { type: "object", additionalProperties: true },
  OpenArray: arrayOf({ type: "object", additionalProperties: true }),
  Binary: { type: "string", contentMediaType: "application/octet-stream" },
  Accepted: obj({ accepted: { const: true } }, ["accepted"], { examples: [{ accepted: true }] }),
  Health: obj({ ok: { const: true }, service: { const: "archway-reviews" } }, ["ok", "service"], {
    examples: [{ ok: true, service: "archway-reviews" }],
  }),
  Readiness: obj({ ok: { type: "boolean" }, db: { enum: ["ok", "unavailable"] } }, ["ok"], {
    examples: [{ ok: true }],
  }),
  RatingSummary: obj(
    {
      count: { type: "integer", minimum: 0 },
      average: { type: ["number", "null"] },
      histogram: obj(
        Object.fromEntries(
          ["1", "2", "3", "4", "5"].map((star) => [star, { type: "integer", minimum: 0 }]),
        ),
        ["1", "2", "3", "4", "5"],
      ),
    },
    ["count", "average", "histogram"],
    { examples: [EXAMPLE_SUMMARY] },
  ),
  ReviewMedia: obj(
    {
      id: stringSchema,
      kind: { type: "string", description: "`image` or `video`." },
      width: nullable("integer"),
      height: nullable("integer"),
      url: { type: "string", format: "uri", description: "Canonical `/v1/{publicKey}/media/...`." },
      playbackUrl: { type: "string", format: "uri" },
      posterUrl: { type: "string", format: "uri" },
      durationMs: { type: "integer" },
      mp4Url: { type: "string", format: "uri" },
    },
    ["id", "kind", "width", "height"],
  ),
  Review: obj(
    {
      id: stringSchema,
      subjectKind: { enum: ["product", "store"] },
      productId: nullable("string"),
      productTitle: { type: ["string", "null"], description: "Feed only." },
      productUrl: { type: ["string", "null"], description: "Feed only." },
      rating: { type: "integer", minimum: 1, maximum: 5 },
      title: nullable("string"),
      body: stringSchema,
      authorName: nullable("string"),
      verifiedBuyer: { type: "boolean" },
      insiderLabel: nullable("string"),
      incentiveDisclosed: { type: "boolean" },
      incentiveDisclosure: stringSchema,
      language: nullable("string"),
      submittedAt: { type: "string", format: "date-time" },
      replies: arrayOf(
        obj({ body: stringSchema, postedAt: { type: "string", format: "date-time" } }, [
          "body",
          "postedAt",
        ]),
      ),
      media: arrayOf(ref("ReviewMedia")),
      helpfulYesCount: { type: "integer", minimum: 0 },
      helpfulNoCount: { type: "integer", minimum: 0 },
      attributes: arrayOf(
        obj(
          {
            key: stringSchema,
            label: stringSchema,
            valueText: stringSchema,
            numericScale: nullable("number"),
          },
          ["key", "label", "valueText", "numericScale"],
        ),
      ),
      isTranslated: { const: true },
      translatedFrom: stringSchema,
      translatedTo: stringSchema,
      originalTitle: nullable("string"),
      originalBody: stringSchema,
    },
    [
      "id",
      "subjectKind",
      "productId",
      "rating",
      "title",
      "body",
      "authorName",
      "verifiedBuyer",
      "insiderLabel",
      "incentiveDisclosed",
      "language",
      "submittedAt",
      "replies",
      "media",
      "helpfulYesCount",
      "helpfulNoCount",
      "attributes",
    ],
    { examples: [EXAMPLE_REVIEW] },
  ),
  ReviewEnvelope: obj({ review: ref("Review") }, ["review"], {
    examples: [{ review: EXAMPLE_REVIEW }],
  }),
  PageConfig: obj(
    {
      pageSize: { type: "integer" },
      showVerifiedBadge: { type: "boolean" },
      showPhotos: { type: "boolean" },
      richSnippetsProductJsonLd: { type: "boolean" },
      theme: { type: "object", additionalProperties: true },
      autoTranslate: { type: "boolean" },
      defaultLocale: stringSchema,
    },
    ["pageSize", "showVerifiedBadge", "showPhotos", "richSnippetsProductJsonLd", "theme"],
  ),
  ReviewPage: obj(
    {
      reviews: arrayOf(ref("Review")),
      topic: stringSchema,
      summary: ref("RatingSummary"),
      filteredCount: { type: "integer", minimum: 0 },
      nextCursor: nullable("string"),
      config: ref("PageConfig"),
      translationPending: { const: true },
    },
    ["reviews", "summary", "filteredCount", "nextCursor", "config"],
    {
      examples: [
        {
          reviews: [EXAMPLE_REVIEW],
          summary: EXAMPLE_SUMMARY,
          filteredCount: 1,
          nextCursor: null,
          config: EXAMPLE_CONFIG,
        },
      ],
    },
  ),
  ReviewFeed: obj(
    {
      reviews: arrayOf(ref("Review")),
      summary: ref("RatingSummary"),
      nextCursor: nullable("string"),
      config: ref("PageConfig"),
      translationPending: { const: true },
    },
    ["reviews", "summary", "nextCursor", "config"],
  ),
  RatingsBatchRequest: obj(
    {
      productIds: {
        type: "array",
        minItems: 1,
        maxItems: 100,
        items: stringSchema,
        description: "Repeats are dropped.",
      },
    },
    ["productIds"],
    { examples: [{ productIds: ["8123456789", "8123456790"] }] },
  ),
  ProductRating: obj(
    {
      average: { type: "number" },
      count: { type: "integer", minimum: 0 },
      verifiedCount: { type: "integer", minimum: 0 },
    },
    ["average", "count", "verifiedCount"],
  ),
  RatingsBatchResponse: obj(
    { ratings: { type: "object", additionalProperties: ref("ProductRating") } },
    ["ratings"],
    { examples: [{ ratings: { "8123456789": { average: 4.5, count: 12, verifiedCount: 9 } } }] },
  ),
  TopicList: obj({ topics: arrayOf({ type: "object", additionalProperties: true }) }, ["topics"]),
  AuthoredText: obj({ body: stringSchema, authorDisplayName: stringSchema }, ["body"]),
  QuestionSubmitRequest: obj(
    {
      body: stringSchema,
      authorDisplayName: stringSchema,
      email: { type: "string", format: "email" },
      submissionId: { type: "string", format: "uuid", description: "Makes a retry idempotent." },
      website: { type: "string", description: "Honeypot. Leave empty." },
    },
    ["body"],
  ),
  ReviewSubmitRequest: obj(
    {
      productId: stringSchema,
      rating: { type: "integer", minimum: 1, maximum: 5 },
      body: stringSchema,
      title: nullable("string"),
      authorDisplayName: stringSchema,
      email: { type: "string", format: "email" },
      customAnswers: { type: "object", additionalProperties: true },
      language: stringSchema,
      website: { type: "string", description: "Honeypot. Leave empty." },
    },
    ["productId", "rating", "body"],
  ),
  ReviewSubmitResponse: obj(
    {
      reviewId: stringSchema,
      state: { enum: ["pending", "published"] },
      uploadToken: { type: "string", description: "Send as `x-upload-token` for 30 minutes." },
    },
    ["reviewId", "state", "uploadToken"],
  ),
  MediaUploadResponse: obj({ mediaId: stringSchema, status: { const: "pending" } }, [
    "mediaId",
    "status",
  ]),
  CollectSubmitRequest: obj(
    {
      productId: stringSchema,
      rating: { type: "integer", minimum: 1, maximum: 5 },
      body: stringSchema,
      title: nullable("string"),
      authorDisplayName: stringSchema,
      customAnswers: { type: "object", additionalProperties: true },
      language: stringSchema,
    },
    ["productId", "rating", "body"],
  ),
  CollectSubmitResponse: obj(
    {
      reviewId: stringSchema,
      revision: { type: "integer" },
      created: { type: "boolean" },
      incentiveVersion: stringSchema,
      incentiveStatus: { enum: ["offered", "unavailable", "reviewed"] },
    },
    ["reviewId", "revision", "created"],
  ),
  CheckoutRenderRequest: obj(
    {
      slot: {
        enum: [
          "before_express_checkout",
          "after_order_summary",
          "before_pay_button",
          "thank_you_after_details",
          "order_status_after_details",
        ],
      },
      cartToken: { type: "string", minLength: 1, maxLength: 200 },
      currencyCode: { type: "string", pattern: "^[A-Z]{3}$" },
      subtotal: { type: "number", minimum: 0 },
      cartLines: {
        type: "array",
        maxItems: 100,
        items: obj(
          {
            productId: stringSchema,
            variantId: stringSchema,
            quantity: { type: "integer", minimum: 1, default: 1 },
          },
          ["productId"],
        ),
      },
      clientId: { type: "string", maxLength: 200 },
      countryCode: { type: "string", pattern: "^[A-Z]{2}$" },
      orgId: { type: "string", description: "Archway Commerce only." },
    },
    ["slot", "cartToken", "currencyCode", "subtotal"],
  ),
  CheckoutRenderResponse: obj(
    {
      blocks: arrayOf({ type: "object", additionalProperties: true }),
      meta: obj({ slot: stringSchema, renderMs: { type: "number" }, experiment: {} }, [
        "slot",
        "renderMs",
      ]),
      cartAttributes: obj({ checkout_experiments: stringSchema }),
    },
    ["blocks", "meta"],
  ),
  OrderReviewStatus: obj(
    {
      items: arrayOf(
        obj(
          {
            productId: stringSchema,
            title: stringSchema,
            status: { enum: ["published", "submitted", "not_reviewed"] },
            reviewUrl: { type: "string", format: "uri" },
          },
          ["productId", "title", "status"],
        ),
      ),
      totalLineItems: { type: "integer" },
      hasMore: { type: "boolean" },
      nextOffset: nullable("integer"),
      incentiveOffered: { type: "boolean" },
    },
    ["items", "totalLineItems", "hasMore", "nextOffset", "incentiveOffered"],
  ),
  ModerationDecisionRequest: obj(
    {
      decision: { type: "object", additionalProperties: true },
      commandId: { type: "string", description: "Makes a retry idempotent." },
    },
    ["decision", "commandId"],
  ),
  ReplyCreateRequest: obj(
    {
      body: stringSchema,
      shownOnSite: { type: "boolean" },
      emailed: { type: "boolean" },
      commandId: { type: "string", format: "uuid" },
      recipientEmail: { type: "string", format: "email" },
      leadOverride: { type: "boolean" },
      replyId: stringSchema,
    },
    ["body", "shownOnSite", "emailed"],
  ),
  ReplyUpdateRequest: {
    description: "Show or hide a reply, or edit its text. A body makes it an edit.",
    oneOf: [
      obj({ shownOnSite: { type: "boolean" } }, ["shownOnSite"], {
        not: { required: ["body"] },
        additionalProperties: false,
        examples: [{ shownOnSite: false }],
      }),
      obj({ body: stringSchema, leadOverride: { type: "boolean" } }, ["body"], {
        additionalProperties: false,
        examples: [{ body: "Thanks for the feedback.", leadOverride: true }],
      }),
    ],
  },
  RemoderationList: obj(
    {
      items: arrayOf({ type: "object", additionalProperties: true }),
      totalOpen: { type: "integer" },
    },
    ["items", "totalOpen"],
  ),
  RemoderationResolveRequest: obj(
    {
      resolution: ref("RemoderationResolution"),
      expectedReviewRevision: { type: ["integer", "null"], minimum: 1 },
    },
    ["resolution"],
  ),
  RemoderationBulkResolveRequest: obj(
    {
      ids: { type: "array", maxItems: 100, items: stringSchema },
      resolution: ref("RemoderationResolution"),
      expectedReviewRevisions: { type: "object", additionalProperties: { type: "integer" } },
    },
    ["ids", "resolution"],
  ),
  RemoderationResolution: { enum: ["keep_existing", "accept_incoming", "hold_offline"] },
  ImportFormat: {
    enum: [
      "judgeme",
      "okendo",
      "trustpilot",
      "powerreviews_csv",
      "powerreviews_xml",
      "yotpo",
      "loox",
      "junip",
      "klaviyo",
      "reviewsio",
    ],
    description: "`powerreviews_xml` is accepted by `POST /v1/admin/imports` only.",
  },
  ImportRequest: obj(
    {
      format: ref("ImportFormat"),
      payload: { type: "string", description: "The vendor export text." },
      part: obj(
        {
          offset: { type: "integer" },
          rows: { type: "integer" },
          of: { type: "integer" },
          fileId: stringSchema,
        },
        [],
        { additionalProperties: false },
      ),
      confirmPublicReplies: { type: "boolean" },
    },
    ["format", "payload"],
  ),
  ImportPicturesRequest: obj(
    {
      format: ref("ImportFormat"),
      payload: stringSchema,
      from: { type: "integer", minimum: 0, default: 0 },
      startIndex: { type: "integer", minimum: 0 },
      publishApprovedMedia: { type: "boolean" },
    },
    ["format", "payload"],
  ),
  OrdersBackfillResponse: obj(
    {
      ordersScanned: { type: "integer" },
      ordersStored: { type: "integer" },
      requestsScheduled: { type: "integer" },
      nextCursor: nullable("string"),
      windowTruncated: { type: "boolean" },
      truncatedOrders: { type: "integer" },
    },
    [
      "ordersScanned",
      "ordersStored",
      "requestsScheduled",
      "nextCursor",
      "windowTruncated",
      "truncatedOrders",
    ],
  ),
  ManualRequestRequest: obj({ to: stringSchema, productId: stringSchema, orderId: stringSchema }, [
    "to",
    "productId",
  ]),
  ConfigValidateRequest: configRequest("validate"),
  ConfigDiffRequest: configRequest("diff"),
  ConfigApplyRequest: obj(
    {
      config: { type: "object", additionalProperties: true },
      overlay: { type: "object", additionalProperties: true },
      dry_run: { type: "boolean", default: true },
      prune: { type: "boolean" },
      authorize_destructive: { type: "boolean" },
      expected_revision: stringSchema,
      plan_hash: stringSchema,
      idempotency_key: stringSchema,
    },
    ["config"],
  ),
  McpToolName: {
    description: "The tools in `src/domain/mcp-catalog.ts`.",
    enum: REVIEWS_MCP_TOOLS.map((tool) => tool.name),
  },
  JsonRpcRequest: {
    oneOf: [
      obj(
        {
          ...rpcFields,
          method: { const: "tools/call" },
          params: ref("McpToolCallParams"),
        },
        ["jsonrpc", "method", "params"],
        {
          examples: [
            {
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: { name: "reviews_moderation_queue", arguments: {} },
            },
          ],
        },
      ),
      obj(
        {
          ...rpcFields,
          method: { const: "resources/read" },
          params: ref("McpResourceReadParams"),
        },
        ["jsonrpc", "method", "params"],
        {
          examples: [
            {
              jsonrpc: "2.0",
              id: 2,
              method: "resources/read",
              params: { uri: CONFIG_SCHEMA_RESOURCE_URI },
            },
          ],
        },
      ),
      obj(
        {
          ...rpcFields,
          method: { enum: ["initialize", "ping", "tools/list", "resources/list"] },
          params: { type: "object", additionalProperties: true },
        },
        ["jsonrpc", "method"],
        { examples: [{ jsonrpc: "2.0", id: 3, method: "resources/list" }] },
      ),
    ],
  },
  McpResourceReadParams: obj(
    {
      uri: { type: "string", minLength: 1 },
      _meta: { type: "object", additionalProperties: true },
    },
    ["uri"],
    {
      additionalProperties: false,
      examples: [{ uri: CONFIG_SCHEMA_RESOURCE_URI }],
    },
  ),
  McpToolCallParams: obj(
    {
      name: ref("McpToolName"),
      arguments: { type: "object", additionalProperties: true },
      _meta: { type: "object", additionalProperties: true },
    },
    ["name"],
    {
      additionalProperties: false,
      examples: [{ name: "reviews_moderation_queue", arguments: {} }],
    },
  ),
  JsonRpcResponse: obj(
    {
      jsonrpc: { const: "2.0" },
      id: { type: ["string", "number", "null"] },
      result: {},
      error: obj(
        {
          code: {
            type: "integer",
            description:
              "-32600 invalid request, -32601 method not found, -32602 invalid params, -32603 internal, -32000 server error, -32001 forbidden.",
          },
          message: stringSchema,
          data: {},
        },
        ["code", "message"],
      ),
    },
    ["jsonrpc", "id"],
  ),
  McpToolList: obj(
    {
      tools: arrayOf(
        obj(
          {
            name: ref("McpToolName"),
            description: stringSchema,
            readOnly: { type: "boolean" },
            personOnly: { type: "boolean" },
          },
          ["name", "description"],
          { additionalProperties: true },
        ),
      ),
    },
    ["tools"],
  ),
  HelpfulVoteRequest: obj({ vote: { enum: [...HELPFUL_VOTES] } }, ["vote"]),
  AbuseReportRequest: obj(
    {
      reason: { enum: [...ABUSE_REASONS] },
      note: { type: ["string", "null"], maxLength: MAX_ABUSE_NOTE_LENGTH },
    },
    ["reason"],
  ),
  AbuseReportResponse: obj({ reviewId: stringSchema, reported: { const: true } }, [
    "reviewId",
    "reported",
  ]),
  TelemetryBatch: obj(
    {
      sessionToken: stringSchema,
      cartToken: nullable("string"),
      events: {
        type: "array",
        minItems: 1,
        maxItems: MAX_TELEMETRY_EVENTS,
        items: { type: "object", additionalProperties: true },
      },
    },
    ["sessionToken", "events"],
  ),
  StoreReviewSubmitRequest: obj(
    {
      rating: { type: "integer", minimum: 1, maximum: 5 },
      body: stringSchema,
      title: nullable("string"),
      authorDisplayName: stringSchema,
      email: { type: "string", format: "email" },
      language: { type: "string", description: "A BCP 47 tag." },
    },
    ["rating", "body"],
  ),
  IncentiveRewardType: { enum: [...INCENTIVE_REWARD_TYPES] },
  IncentiveDisclosurePresetId: {
    enum: [...INCENTIVE_DISCLOSURE_PRESET_IDS],
    description: "A vetted FTC 16 CFR 465 disclosure. `media_required` needs `requireMedia: true`.",
  },
  IncentiveProgram: obj(
    {
      tenantId: { type: "string", format: "uuid" },
      enabled: { type: "boolean" },
      rewardType: ref("IncentiveRewardType"),
      rewardValue: { type: "integer", minimum: 0 },
      currencyCode: nullable("string"),
      minOrderCents: { type: ["integer", "null"], minimum: 0 },
      codePrefix: stringSchema,
      expiresInDays: { type: "integer", minimum: 1, maximum: 365 },
      requireMedia: { type: "boolean" },
      disclosureText: stringSchema,
      amountUnitScale: {
        enum: ["legacy_hundredths", "iso4217_minor"],
        description:
          "Unit scale of rewardValue and minOrderCents. Pre-0077 non-2-decimal rows stay legacy_hundredths until re-saved.",
      },
      updatedAt: { type: "string", format: "date-time" },
    },
    [
      "tenantId",
      "enabled",
      "rewardType",
      "rewardValue",
      "currencyCode",
      "minOrderCents",
      "codePrefix",
      "expiresInDays",
      "requireMedia",
      "disclosureText",
    ],
  ),
  IncentiveProgramRequest: obj(
    {
      enabled: { type: "boolean" },
      rewardType: ref("IncentiveRewardType"),
      rewardValue: {
        type: "integer",
        minimum: 0,
        description:
          "Use percent for percentage_off (1-95), minor units of currencyCode for fixed_amount_off (1-100000; 100 per USD, 1 per JPY, 1000 per KWD), points for loyalty_points (1-1000000), 0 for free_shipping. When disabling an existing program, you can also send its stored percentage or fixed amount above these limits.",
      },
      currencyCode: {
        type: ["string", "null"],
        description: "ISO 4217; required for `fixed_amount_off`, null otherwise.",
      },
      minOrderCents: {
        type: ["integer", "null"],
        minimum: 0,
        maximum: 2_147_483_647,
        description:
          "Minimum order in minor units of currencyCode (or hundredths when currencyCode is null). Not allowed for loyalty_points.",
      },
      codePrefix: { type: "string", pattern: "^[A-Z0-9]{2,12}$" },
      expiresInDays: { type: "integer", minimum: 1, maximum: 365 },
      requireMedia: { type: "boolean" },
      disclosurePresetId: ref("IncentiveDisclosurePresetId"),
      disclosureText: {
        type: "string",
        description: "A vetted catalog text for this reward. Optional with `disclosurePresetId`.",
      },
    },
    ["enabled", "rewardType", "rewardValue", "codePrefix", "expiresInDays", "requireMedia"],
    {
      additionalProperties: false,
      anyOf: [{ required: ["disclosurePresetId"] }, { required: ["disclosureText"] }],
      allOf: [
        ...[true, false].flatMap((enabled) => [
          when(
            { rewardType: { const: "percentage_off" }, enabled: { const: enabled } },
            obj({
              rewardValue: enabled
                ? { minimum: 1, maximum: MAX_PERCENTAGE_OFF }
                : {
                    minimum: 1,
                    maximum: 100,
                    description:
                      "Values of 96–100 are accepted only when disabling an existing program with that stored percentage. The server saves 95.",
                  },
              currencyCode: { type: "null" },
            }),
          ),
          when(
            { rewardType: { const: "fixed_amount_off" }, enabled: { const: enabled } },
            obj(
              {
                rewardValue: enabled
                  ? { minimum: 1, maximum: MAX_FIXED_AMOUNT_OFF_CENTS }
                  : {
                      minimum: 1,
                      maximum: 10_000_000,
                      description:
                        "Values above 100000 are accepted only when disabling an existing program with that stored amount. The server saves 100000.",
                    },
                currencyCode: { type: "string", pattern: "^[A-Z]{3}$" },
              },
              ["currencyCode"],
            ),
          ),
        ]),
        when(
          { rewardType: { const: "loyalty_points" } },
          obj({
            rewardValue: { minimum: 1, maximum: MAX_LOYALTY_POINTS },
            currencyCode: { type: "null" },
            minOrderCents: { type: "null" },
          }),
        ),
        when(
          { rewardType: { const: "free_shipping" } },
          obj({ rewardValue: { const: 0 }, currencyCode: { type: "null" } }),
        ),
        when(
          { requireMedia: { const: true } },
          obj({ disclosurePresetId: { const: "media_required" } }),
        ),
        when(
          { requireMedia: { const: false } },
          obj({ disclosurePresetId: { enum: ["standard", "concise"] } }),
        ),
      ],
      examples: [
        {
          enabled: true,
          rewardType: "percentage_off",
          rewardValue: 10,
          currencyCode: null,
          minOrderCents: null,
          codePrefix: "THANKS",
          expiresInDays: 30,
          requireMedia: false,
          disclosurePresetId: "standard",
        },
      ],
    },
  ),
  IncentiveIssuanceList: obj(
    { issuances: arrayOf({ type: "object", additionalProperties: true }) },
    ["issuances"],
  ),
  IncentiveIssueResult: obj(
    {
      issued: { type: "boolean" },
      alreadyIssued: { type: "boolean" },
      issuance: { type: "object", additionalProperties: true },
      reason: stringSchema,
    },
    ["issued"],
  ),
  SamplingDisclosurePreset: { enum: [...SAMPLING_DISCLOSURE_PRESET_IDS] },
  SamplingCampaignRequest: obj(
    {
      name: { type: "string", minLength: 1, maxLength: MAX_CAMPAIGN_NAME_CHARS },
      productIds: {
        type: "array",
        minItems: 1,
        maxItems: MAX_CAMPAIGN_PRODUCTS,
        items: { type: "string", minLength: 1, maxLength: MAX_PRODUCT_ID_CHARS },
      },
      disclosurePreset: ref("SamplingDisclosurePreset"),
      disclosureText: { type: "string", description: "A vetted free-product preset text." },
      shippingPaidByReviewer: {
        type: "boolean",
        description: "Picks the preset that says whether the reviewer paid shipping.",
      },
      inviteDelayDays: {
        type: "integer",
        minimum: 0,
        maximum: MAX_INVITE_DELAY_DAYS,
        default: DEFAULT_INVITE_DELAY_DAYS,
      },
    },
    ["name", "productIds"],
    { additionalProperties: false },
  ),
  SamplingCampaignPatch: obj(
    {
      name: { type: "string", minLength: 1, maxLength: MAX_CAMPAIGN_NAME_CHARS },
      productIds: {
        type: "array",
        minItems: 1,
        maxItems: MAX_CAMPAIGN_PRODUCTS,
        items: { type: "string", minLength: 1, maxLength: MAX_PRODUCT_ID_CHARS },
      },
      disclosurePreset: ref("SamplingDisclosurePreset"),
      disclosureText: stringSchema,
      shippingPaidByReviewer: { type: "boolean" },
      inviteDelayDays: { type: "integer", minimum: 0, maximum: MAX_INVITE_DELAY_DAYS },
    },
    [],
    { additionalProperties: false, minProperties: 1 },
  ),
  SamplingCampaignList: obj(
    { campaigns: arrayOf({ type: "object", additionalProperties: true }) },
    ["campaigns"],
  ),
  SamplingRecipientList: obj(
    { recipients: arrayOf({ type: "object", additionalProperties: true }) },
    ["recipients"],
  ),
  SamplingRecipientsRequest: obj(
    {
      recipients: {
        type: "array",
        minItems: 1,
        maxItems: MAX_RECIPIENTS_PER_BATCH,
        items: obj(
          {
            email: { type: "string", format: "email" },
            productId: { type: "string", maxLength: MAX_PRODUCT_ID_CHARS },
            orderReference: { type: ["string", "null"], maxLength: MAX_REFERENCE_CHARS },
            shipmentReference: { type: ["string", "null"], maxLength: MAX_REFERENCE_CHARS },
          },
          ["email", "productId"],
          { additionalProperties: false },
        ),
      },
    },
    ["recipients"],
  ),
  SamplingShipRequest: obj(
    {
      recipientIds: {
        type: "array",
        minItems: 1,
        maxItems: MAX_RECIPIENTS_PER_BATCH,
        items: { type: "string", format: "uuid" },
      },
      shipmentReference: { type: ["string", "null"], maxLength: MAX_REFERENCE_CHARS },
    },
    ["recipientIds"],
  ),
  SamplingShipResponse: obj({ shipped: { type: "integer" }, skipped: { type: "integer" } }, [
    "shipped",
    "skipped",
  ]),
  SampleSubmitRequest: obj(
    {
      rating: { type: "integer", minimum: 1, maximum: 5 },
      body: stringSchema,
      title: nullable("string"),
      authorDisplayName: stringSchema,
    },
    ["rating", "body"],
  ),
  OkResponse: obj({ ok: { const: true } }, ["ok"]),
  EmailOptOutEvent: obj(
    {
      schema: { const: "archway.email.opt_out.v1" },
      workspaceId: { type: "string", format: "uuid" },
      eventId: { type: "string", format: "uuid" },
      customerId: { type: "string", format: "uuid" },
    },
    ["schema", "workspaceId", "eventId", "customerId"],
    { additionalProperties: false },
  ),
};

const ERROR_RESPONSES: Record<ErrorStatus, readonly [string, string, string]> = {
  "400": ["BadRequest", "The request is malformed.", "bad_request"],
  "401": ["Unauthorized", "Missing or invalid credentials.", "unauthorized"],
  "402": ["PlanUpgradeRequired", "The store's plan lacks this feature.", "plan_upgrade_required"],
  "403": ["Forbidden", "The caller may not do this.", "actor_not_allowed"],
  "404": ["NotFound", "No such resource, or it is not public.", "not_found"],
  "409": ["Conflict", "A stale revision or a conflicting command.", "command_conflict"],
  "410": ["Gone", "The signed link has expired.", "expired_token"],
  "413": ["PayloadTooLarge", "The body is too large.", "payload_too_large"],
  "415": ["UnsupportedMediaType", "The media type is not accepted.", "unsupported_media_type"],
  "429": ["RateLimited", "Too many requests from this client.", "rate_limited"],
  "503": ["Unavailable", "A dependency is busy or unavailable.", "service_unavailable"],
};

const SUCCESS_DESCRIPTIONS: Record<Status, string> = {
  "200": "OK",
  "201": "Created",
  "202": "Accepted",
  "204": "No content",
  "206": "Partial content",
};

const METHOD_ORDER: readonly Method[] = ["get", "put", "post", "patch", "delete"];

function sortedObject<T>(entries: Iterable<readonly [string, T]>): Record<string, T> {
  return Object.fromEntries([...entries].toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

const ALIAS_PREFIX = "/v1/{publicKey}/";

function operations(route: Route): { path: string; operation: JsonObject }[] {
  const pathParams = [...route.path.matchAll(/\{([^}]+)\}/g)].map(([, name]) => {
    const param = PATH_PARAMS[name!];
    if (!param) throw new Error(`${route.id}: undeclared path parameter {${name}}`);
    return { $ref: `#/components/parameters/${param.component}` };
  });
  const queryParams = (route.query ?? []).map((name) => {
    if (!OTHER_PARAMS[name]) throw new Error(`${route.id}: unknown parameter ${name}`);
    return { $ref: `#/components/parameters/${name}` };
  });
  const okType = route.okType ?? "application/json";
  const responses: JsonObject = {};
  for (const status of Object.keys(SUCCESS_DESCRIPTIONS) as Status[]) {
    const schema = route.ok[status];
    if (schema === undefined) continue;
    const example = schema === null ? undefined : SCHEMAS[schema]?.examples;
    responses[status] = {
      description: SUCCESS_DESCRIPTIONS[status],
      ...(schema === null
        ? {}
        : {
            content: {
              [okType]: {
                schema: ref(schema),
                ...(Array.isArray(example) && example[0] !== undefined
                  ? { example: example[0] }
                  : {}),
              },
            },
          }),
    };
  }
  for (const status of route.errors ?? []) {
    responses[status] = { $ref: `#/components/responses/${ERROR_RESPONSES[status][0]}` };
  }
  const operation = (id: string, description: string | undefined): JsonObject => ({
    operationId: id,
    tags: [route.tag],
    summary: route.summary,
    ...(description ? { description } : {}),
    security: SECURITY[route.auth],
    ...(pathParams.length || queryParams.length
      ? { parameters: [...pathParams, ...queryParams] }
      : {}),
    ...(route.body
      ? {
          requestBody: {
            required: route.body.required ?? true,
            content: {
              [route.body.contentType ?? "application/json"]: { schema: ref(route.body.schema) },
            },
          },
        }
      : {}),
    responses,
  });
  const canonical = { path: route.path, operation: operation(route.id, route.description) };
  if (!route.alias) return [canonical];
  if (!route.path.startsWith(ALIAS_PREFIX)) throw new Error(`${route.id}: alias needs a key path`);
  const aliasNote = `Alias of \`${route.method.toUpperCase()} ${route.path}\`, with the same behavior, rate limits and cache headers.`;
  return [
    canonical,
    {
      path: `/v1/public/{publicKey}/${route.path.slice(ALIAS_PREFIX.length)}`,
      operation: operation(
        `${route.id}PublicAlias`,
        route.description ? `${aliasNote} ${route.description}` : aliasNote,
      ),
    },
  ];
}

const ADMIN_HMAC_DESCRIPTION = [
  "Server-to-server admin signature. Send no `Authorization` header with it.",
  "",
  "Headers: `x-archway-admin-signature` (`v1=` then 64 lowercase hex), `x-archway-timestamp` (unix seconds, at most 300 s old and 60 s ahead), `x-archway-tenant` (UUID), `x-archway-actor` (1 to 255 of `[A-Za-z0-9_|:@.+/-]`), `x-archway-actor-kind` (`person` or `agent`), `x-archway-role` (`moderator` or `lead` for a person, empty or `agent` for an agent), and optionally `x-archway-nonce` (16 to 128 of `[A-Za-z0-9_-]`, refused when replayed).",
  "",
  "The signature is HMAC-SHA256 with the admin secret over these lines joined by `\\n`: timestamp, uppercase method, path plus query exactly as sent, tenant, actor, actor kind, role (or empty), lowercase hex SHA-256 of the raw body, and the nonce when sent.",
].join("\n");

/** The OpenAPI 3.1 document, built the same way every time. */
export function buildOpenApiDocument(): JsonObject {
  const paths = new Map<string, Map<Method, JsonObject>>();
  for (const route of ROUTES) {
    for (const { path, operation } of operations(route)) {
      const item = paths.get(path) ?? new Map<Method, JsonObject>();
      if (item.has(route.method)) throw new Error(`duplicate route ${route.method} ${path}`);
      item.set(route.method, operation);
      paths.set(path, item);
    }
  }
  const parameters = sortedObject<Json>([
    ...Object.entries(PATH_PARAMS).map(
      ([name, { component, description, schema }]) =>
        [
          component,
          { name, in: "path", required: true, description, schema: schema ?? stringSchema },
        ] as const,
    ),
    ...Object.entries(OTHER_PARAMS),
  ]);
  const responses = sortedObject<Json>(
    Object.values(ERROR_RESPONSES).map(([name, description, code]) => [
      name,
      {
        description,
        content: {
          "application/json": { schema: ref("Error"), example: { error: code } },
        },
        ...(name === "RateLimited"
          ? {
              headers: {
                "Retry-After": {
                  description: "Seconds to wait before retrying.",
                  schema: { type: "integer" },
                },
              },
            }
          : {}),
      },
    ]),
  );
  const tags = [...new Set(ROUTES.map((route) => route.tag))];
  return {
    openapi: "3.1.0",
    info: {
      title: "Archway Reviews API",
      version: APP_VERSION,
      description:
        "Self-hostable product reviews and Q&A. Storefront routes use `/v1/{publicKey}/...`; `/v1/public/{publicKey}/...` is an alias of every one of them, with the same methods, CORS, rate limits and cache headers. Generated by `node scripts/generate-openapi.ts`.",
      license: { name: "Apache-2.0", identifier: "Apache-2.0" },
    },
    tags: tags.map((name) => ({ name, description: TAG_DESCRIPTIONS[name] })),
    paths: sortedObject(
      [...paths].map(([path, item]) => [
        path,
        Object.fromEntries(
          METHOD_ORDER.filter((method) => item.has(method)).map((method) => [
            method,
            item.get(method)!,
          ]),
        ),
      ]),
    ),
    components: {
      securitySchemes: {
        bearerAuth: {
          type: "http",
          scheme: "bearer",
          bearerFormat: "JWT",
          description:
            "An RS256 or EdDSA access token from the configured issuer. Claims: `iss`, `aud`, `exp`, `tenant_id` (UUID), `sub`, `actor_kind` (`person` or `agent`), `role`, and `scope` or `scp`.",
        },
        adminHmac: {
          type: "apiKey",
          in: "header",
          name: "x-archway-admin-signature",
          description: ADMIN_HMAC_DESCRIPTION,
        },
        shopifySessionToken: {
          type: "http",
          scheme: "bearer",
          bearerFormat: "JWT",
          description:
            "A Shopify App Bridge session token (HS256, signed with the app's client secret). Admin routes need an admin issuer; checkout and customer-account routes refuse one.",
        },
        uploadToken: {
          type: "apiKey",
          in: "header",
          name: "x-upload-token",
          description:
            "The `uploadToken` that submitting the review returned, valid for 30 minutes.",
        },
        checkoutSignature: {
          type: "apiKey",
          in: "header",
          name: "x-archway-signature",
          description:
            "`v1=` then the hex HMAC-SHA256 of `<x-archway-timestamp>.<raw body>` with the store's checkout signing secret, within 300 seconds.",
        },
      },
      parameters,
      responses,
      schemas: sortedObject(Object.entries(SCHEMAS)),
    },
  };
}

/** The file's exact text: prettier's JSON layout, so `prettier --check` passes. */
export async function renderOpenApiDocument(): Promise<string> {
  const prettier = await import("prettier");
  const options = (await prettier.resolveConfig(OPENAPI_PATH)) ?? {};
  return prettier.format(JSON.stringify(buildOpenApiDocument(), null, 2), {
    ...options,
    parser: "json",
  });
}

async function main(argv: readonly string[]): Promise<number> {
  const text = await renderOpenApiDocument();
  if (argv.includes("--check")) {
    let current: string | null = null;
    try {
      current = readFileSync(OPENAPI_PATH, "utf8");
    } catch {}
    if (current === text) return 0;
    console.error(
      `${OPENAPI_PATH} is ${current === null ? "missing" : "stale"}. Run: node scripts/generate-openapi.ts`,
    );
    return 1;
  }
  writeFileSync(OPENAPI_PATH, text);
  console.log(`wrote ${OPENAPI_PATH}`);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await main(process.argv.slice(2));
}
