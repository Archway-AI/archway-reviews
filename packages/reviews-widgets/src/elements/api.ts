// Browser client for the Archway Reviews public API. Every response is parsed here, at the
// network boundary, into the types in `types.ts`. Optional features (AI summary, group rollup,
// custom questions) resolve to an empty value on 404 so a widget can hide the section.
//
// Routes (query and body shapes match the server parsers in src/domain and src/api):
//   GET  /v1/:pk/products/:id/reviews?sort&rating&withMedia&verifiedOnly&q&attributeKey
//        &attributeValue&attribute.<key>&variantId&topic&translateTo&limit&cursor
//        { reviews, summary, filteredCount, nextCursor, config }
//   GET  /v1/:pk/reviews?scope=all|store|product&...  same filters but no `q`
//        { reviews, nextCursor, summary, config }
//   GET  /v1/:pk/reviews/:id?translateTo                       { review }
//   POST /v1/:pk/products/ratings-batch                         { productIds }
//   POST /v1/:pk/reviews/:id/vote                               { vote: "yes" | "no" }
//   POST /v1/:pk/reviews/:id/report                             { reason, note? }
//   POST /v1/:pk/reviews          { ..., customAnswers? }  ->  { reviewId, state, uploadToken }
//   POST /v1/:pk/reviews/:id/media                              (raw file body, x-upload-token)
//   GET  /v1/public/:pk/products/:id/qa | summary-ai | group-rollup | custom-questions | topics
//   GET  /v1/public/:pk/products/:id/group-reviews?limit        { reviews: SharedProductReviewItem[] }
//   GET  /v1/public/:pk/products/:id/attribute-summary          (falls back to /attributes)
//   POST /v1/public/:pk/products/:id/questions

import {
  DEFAULT_DISPLAY,
  scaleTexts,
  type AiSummary,
  type AttributeSummary,
  type CustomQuestion,
  type DisplayConfig,
  type GroupRollup,
  type HelpfulVote,
  type Question,
  type QuestionSubmission,
  type RatingBadge,
  type RatingSummary,
  type Review,
  type ReviewMedia,
  type ReviewPage,
  type ReviewQuery,
  type ReviewSubmission,
  type Scope,
  type Star,
  type StudioTheme,
  type Topic,
  type VoteCounts,
} from "./types.ts";

export interface ApiConfig {
  readonly apiOrigin: string;
  readonly publicKey: string;
  readonly fetchImpl?: typeof fetch;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string | null;
  constructor(status: number, code: string | null) {
    super(`Archway Reviews API responded ${status}${code ? ` (${code})` : ""}`);
    this.status = status;
    this.code = code;
  }
}

export interface ListOptions {
  readonly query: ReviewQuery;
  readonly limit: number;
  readonly cursor?: string | null;
  /** A UI locale tag. The API returns machine translations into it, each one disclosed. */
  readonly translateTo?: string | null;
}

export interface SubmitReviewResult {
  /** `published` when the merchant auto-publishes, otherwise the review waits for moderation. */
  readonly state: "published" | "pending";
  /** Needed to attach photos and videos. Null when the API accepted without an id (honeypot). */
  readonly reviewId: string | null;
  /** Short-lived token the media upload must carry, when the API issues one. */
  readonly uploadToken: string | null;
}

/** Abuse report reasons, exactly as the API accepts them. */
export const REPORT_REASONS = [
  ["spam", "Spam or advertising"],
  ["abusive", "Abusive or offensive"],
  ["personal_info", "Shares personal information"],
  ["fake", "Fake or misleading"],
  ["unrelated", "Not about this product or store"],
] as const;

/**
 * True when the API will run this search: 2 to 100 characters after trimming, with at least one
 * letter or digit (MIN/MAX_SEARCH_LENGTH and `searchTerms` in src/domain/review-query.ts).
 */
export function searchable(text: string): boolean {
  const t = text.trim();
  return t.length >= 2 && t.length <= 100 && /[\p{L}\p{N}]/u.test(t);
}

/** What the storefront elements use. The forms add the requests in `ReviewsApi`. */
export interface StorefrontApi {
  readonly config: ApiConfig;
  productReviews(productId: string, options: ListOptions): Promise<ReviewPage>;
  scopedReviews(scope: Exclude<Scope, "product">, options: ListOptions): Promise<ReviewPage>;
  ratingsBatch(productIds: readonly string[]): Promise<Map<string, RatingBadge>>;
  questions(productId: string): Promise<Question[]>;
  attributes(productId: string): Promise<AttributeSummary[]>;
  aiSummary(productId: string): Promise<AiSummary | null>;
  groupRollup(productId: string): Promise<GroupRollup | null>;
  /** Published reviews shared across the product's group (other colorways, sister stores). */
  groupReviews(productId: string): Promise<Review[]>;
  /** One published review by id, or null when there is none (a `#review-<id>` deep link). */
  review(reviewId: string, translateTo?: string | null): Promise<Review | null>;
  topics(productId: string): Promise<Topic[]>;
  vote(reviewId: string, vote: HelpfulVote): Promise<VoteCounts | null>;
  report(reviewId: string, reason: string): Promise<void>;
  /**
   * A JSON request to the API: GET, or POST with `payload`. Throws `ApiError` on a non-2xx status.
   * The shopper form requests below call the API through this.
   */
  request(path: string, payload?: object, signal?: AbortSignal): Promise<unknown>;
}

/** The full client: `StorefrontApi` plus the shopper form requests. */
export interface ReviewsApi extends StorefrontApi {
  customQuestions(productId: string): Promise<CustomQuestion[]>;
  submitReview(input: ReviewSubmission): Promise<SubmitReviewResult>;
  askQuestion(productId: string, input: QuestionSubmission): Promise<void>;
  uploadReviewMedia(reviewId: string, file: Blob, uploadToken: string | null): Promise<void>;
}

// ---------------------------------------------------------------------------------------------
// Parsers. Each returns null for a value that does not match, and list parsers drop bad items.
// ---------------------------------------------------------------------------------------------

type Rec = Record<string, unknown>;

export function isRec(value: unknown): value is Rec {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function str(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function count(value: unknown): number {
  const n = num(value);
  return n !== null && n > 0 ? Math.floor(n) : 0;
}

export function list<T>(value: unknown, parse: (item: unknown) => T | null): T[] {
  if (!Array.isArray(value)) return [];
  const out: T[] = [];
  for (const item of value) {
    const parsed = parse(item);
    if (parsed !== null) out.push(parsed);
  }
  return out;
}

export function toStar(value: number): Star {
  return Math.min(5, Math.max(1, Math.round(value) || 1)) as Star;
}

function parseAverage(value: unknown): number | null {
  const n = num(value);
  return n !== null && n >= 1 && n <= 5 ? n : null;
}

function parseMedia(value: unknown): ReviewMedia | null {
  if (!isRec(value)) return null;
  const id = str(value.id);
  const kind = value.kind === "image" || value.kind === "video" ? value.kind : null;
  if (!id || !kind) return null;
  return {
    id,
    kind,
    url: str(value.url),
    playbackUrl: str(value.playbackUrl),
    mp4Url: str(value.mp4Url),
    posterUrl: str(value.posterUrl),
    width: num(value.width),
    height: num(value.height),
  };
}

/**
 * A review's `attributes` item: `{ key, label, valueText, numericScale }`. A multi-choice answer is
 * stored as a JSON list of options, shown here as "a, b".
 */
function parsePair(value: unknown): { label: string; value: string } | null {
  if (!isRec(value)) return null;
  const label = str(value.label);
  let text = str(value.valueText);
  if (text?.startsWith("[")) {
    try {
      text = list(JSON.parse(text), str).join(", ") || text;
    } catch {
      // Not a list after all: show it as written.
    }
  }
  return label && text ? { label, value: text } : null;
}

export function parseReview(value: unknown): Review | null {
  if (!isRec(value)) return null;
  const id = str(value.id);
  const body = str(value.body);
  const submittedAt = str(value.submittedAt);
  const rating = num(value.rating);
  const subjectKind = value.subjectKind === "store" ? "store" : "product";
  if (!id || body === null || !submittedAt || rating === null) return null;
  if (typeof value.verifiedBuyer !== "boolean" || typeof value.incentiveDisclosed !== "boolean") {
    return null;
  }
  const incentiveText = str(value.incentiveDisclosure);
  const from = str(value.translatedFrom);
  const original = str(value.originalBody);
  // FTC 16 CFR 465: machine text without its disclosure and original is never shown.
  if (value.isTranslated === true && (!from || original === null)) return null;
  return {
    id,
    subjectKind,
    productId: str(value.productId),
    productTitle: str(value.productTitle),
    productUrl: str(value.productUrl),
    rating: toStar(rating),
    title: str(value.title),
    body,
    authorName: str(value.authorName),
    verifiedBuyer: value.verifiedBuyer,
    insiderLabel: str(value.insiderLabel),
    incentiveDisclosed: value.incentiveDisclosed || !!incentiveText,
    ...(incentiveText && !/^incentivized review$/i.test(incentiveText) ? { incentiveText } : {}),
    ...(value.isTranslated === true && from && original !== null
      ? { translation: { from, title: str(value.originalTitle), body: original } }
      : {}),
    submittedAt,
    replies: list(value.replies, (reply) => {
      if (!isRec(reply)) return null;
      const replyBody = str(reply.body);
      return replyBody === null ? null : { body: replyBody, postedAt: str(reply.postedAt) ?? "" };
    }),
    media: list(value.media, parseMedia),
    reviewerAttributes: list(value.attributes, parsePair),
    helpfulYesCount: count(value.helpfulYesCount),
    helpfulNoCount: count(value.helpfulNoCount),
  };
}

/**
 * A `/group-reviews` row (`SharedProductReviewItem` in src/domain/product-groups.ts). It names the
 * date `publishedAt`, the author `authorDisplayName` and the product `sourceProductId`; the rest
 * (disclosures, rating, media, attributes, product title) reads as on a direct product review.
 */
export function parseSharedReview(value: unknown): Review | null {
  return isRec(value)
    ? parseReview({
        ...value,
        submittedAt: value.submittedAt ?? value.publishedAt,
        authorName: value.authorName ?? value.authorDisplayName,
        productId: value.productId ?? value.sourceProductId,
      })
    : null;
}

export function parseSummary(value: unknown): RatingSummary {
  const rec = isRec(value) ? value : {};
  const hist = isRec(rec.histogram) ? rec.histogram : {};
  const verified = num(rec.verifiedCount);
  return {
    count: count(rec.count),
    average: parseAverage(rec.average),
    histogram: {
      "1": count(hist["1"]),
      "2": count(hist["2"]),
      "3": count(hist["3"]),
      "4": count(hist["4"]),
      "5": count(hist["5"]),
    },
    ...(verified !== null ? { verifiedCount: count(verified) } : {}),
  };
}

/** `--ar-*` declarations whose names and values cannot break out of a declaration. */
const declarations = (vars: Rec): string =>
  Object.entries(vars)
    .filter(([k, v]) => /^--ar-[a-z-]+$/.test(k) && /^[\w #,.'-]{1,120}$/.test(String(v)))
    .map(([k, v]) => `${k}:${v}`)
    .join(";");

/** Named Studio colors, used when `cssVars` does not carry the same var. */
const THEME_COLORS =
  "accentColor:accent starColor:star backgroundColor:bg textColor:fg mutedColor:muted borderColor:border";

/** The Studio theme (`config.theme`), validated value by value. Null when absent. */
export function parseTheme(value: unknown): StudioTheme | null {
  if (!isRec(value)) return null;
  const vars: Rec = {};
  for (const pair of THEME_COLORS.split(" ")) {
    const [key = "", name] = pair.split(":");
    if (/^#[0-9a-f]{6}$/i.test(String(value[key]))) vars[`--ar-${name}`] = value[key];
  }
  const radius = num(value.radius ?? value.borderRadiusPx);
  if (radius !== null && radius >= 0 && radius <= 48) vars["--ar-radius"] = `${radius}px`;
  const { colorScheme, layout, starStyle } = value;
  return {
    vars: declarations({ ...vars, ...(isRec(value.cssVars) ? value.cssVars : {}) }),
    darkVars: isRec(value.autoDarkCssVars) ? declarations(value.autoDarkCssVars) : "",
    colorScheme: colorScheme === "dark" || colorScheme === "auto" ? colorScheme : "light",
    layout: layout === "grid" || layout === "cards" ? layout : "list",
    starStyle: starStyle === "rounded" ? "circle" : "star",
  };
}

function parseDisplay(value: unknown): DisplayConfig {
  if (!isRec(value)) return DEFAULT_DISPLAY;
  const pageSize = num(value.pageSize);
  return {
    showVerifiedBadge: value.showVerifiedBadge !== false,
    showPhotos: value.showPhotos !== false,
    pageSize: pageSize !== null && pageSize >= 1 && pageSize <= 50 ? Math.floor(pageSize) : 10,
    richSnippetsProductJsonLd: value.richSnippetsProductJsonLd !== false,
    theme: parseTheme(value.theme),
  };
}

export function parsePage(value: unknown): ReviewPage {
  if (!isRec(value) || !Array.isArray(value.reviews)) throw new ApiError(502, "invalid_response");
  return {
    reviews: list(value.reviews, parseReview),
    summary: parseSummary(value.summary),
    filteredCount: num(value.filteredCount) === null ? null : count(value.filteredCount),
    nextCursor: str(value.nextCursor) || null,
    config: parseDisplay(value.config),
  };
}

/** `{ ratings: { [productId]: { average, count } } }`. A product with no reviews has average 0. */
export function parseRatingsBatch(value: unknown): Map<string, RatingBadge> {
  const out = new Map<string, RatingBadge>();
  const ratings = isRec(value) && isRec(value.ratings) ? value.ratings : {};
  for (const [id, item] of Object.entries(ratings)) {
    if (isRec(item)) out.set(id, { count: count(item.count), average: parseAverage(item.average) });
  }
  return out;
}

function parseQuestion(value: unknown): Question | null {
  if (!isRec(value)) return null;
  const id = str(value.id);
  const body = str(value.body);
  if (!id || body === null || (value.state !== undefined && value.state !== "published")) {
    return null;
  }
  return {
    id,
    body,
    authorDisplayName: str(value.authorDisplayName),
    submittedAt: str(value.submittedAt) ?? str(value.publishedAt),
    answers: list(value.answers, (answer) => {
      if (!isRec(answer)) return null;
      const answerBody = str(answer.body);
      if (answerBody === null) return null;
      return {
        authorKind:
          answer.authorKind === "merchant" || answer.authorKind === "verified_buyer"
            ? answer.authorKind
            : "shopper",
        authorDisplayName: str(answer.authorDisplayName),
        body: answerBody,
      };
    }),
  };
}

/** `[text, count]` pairs as value counts, dropping any without text. */
function valueCounts(pairs: readonly (readonly [unknown, unknown])[]) {
  return pairs.flatMap(([text, n]) => {
    const value = str(text);
    return value ? [{ value, count: count(n) }] : [];
  });
}

/**
 * One buyer attribute, from either source. A W1-C rollup (`/attribute-summary`) carries `kind`:
 * a scale has `scaleHistogram` and `scaleLabels`, a choice has `optionCounts`. A legacy
 * `/attributes` item has `valueCounts`. A question nobody answered yet is dropped.
 */
function parseAttribute(value: unknown): AttributeSummary | null {
  if (!isRec(value)) return null;
  const attributeKey = str(value.attributeKey);
  const label = str(value.label);
  const totalResponses = count(value.totalResponses);
  if (!attributeKey || !label || !totalResponses) return null;
  const items = (field: unknown) => list(field, (item) => (isRec(item) ? item : null));
  let pairs: (readonly [unknown, unknown])[];
  if (value.kind === "scale_1_5") {
    const l = isRec(value.scaleLabels) ? value.scaleLabels : {};
    const histogram = Array.isArray(value.scaleHistogram) ? value.scaleHistogram : [];
    pairs = scaleTexts(str(l.low) ?? "", str(l.mid) ?? "", str(l.high) ?? "").map((text, i) => [
      text,
      histogram[i],
    ]);
  } else if (value.optionCounts) {
    pairs = items(value.optionCounts).map((o) => [o.option, o.count]);
  } else {
    pairs = items(value.valueCounts).map((v) => [v.value, v.count]);
  }
  return {
    attributeKey,
    label,
    totalResponses,
    averageScale: parseAverage(value.averageScale),
    valueCounts: valueCounts(pairs),
    filterable: value.kind !== "multi_choice",
  };
}

const parseAttributes = (field: string) => (value: unknown) =>
  list(isRec(value) ? value[field] : value, parseAttribute);

function parseAiSummary(value: unknown): AiSummary | null {
  if (!isRec(value)) return null;
  const summaryText = str(value.summaryText);
  if (!summaryText) return null;
  const strings = (items: unknown) => list(items, str);
  return {
    summaryText,
    sourceReviewCount: count(value.sourceReviewCount),
    minRatingSeen: toStar(num(value.minRatingSeen) ?? 1),
    maxRatingSeen: toStar(num(value.maxRatingSeen) ?? 5),
    positiveThemes: strings(value.positiveThemes),
    criticalThemes: strings(value.criticalThemes),
  };
}

const TOPIC_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function parseTopic(value: unknown): Topic | null {
  if (!isRec(value)) return null;
  const slug = str(value.slug);
  const label = str(value.label)?.trim();
  const { sentiment } = value;
  return slug &&
    TOPIC_SLUG.test(slug) &&
    slug.length <= 48 &&
    label &&
    (sentiment === "positive" || sentiment === "mixed" || sentiment === "negative")
    ? { slug, label, sentiment, mentionCount: count(value.mentionCount) }
    : null;
}

function parseRollup(value: unknown): GroupRollup | null {
  if (!isRec(value)) return null;
  return {
    publishedCount: count(value.publishedCount),
    verifiedCount: count(value.verifiedCount),
    averageRating: parseAverage(value.averageRating),
    groupKeys: list(value.groupKeys, str),
    includesCrossStoreShares: value.includesCrossStoreShares === true,
  };
}

function parseVote(value: unknown): VoteCounts | null {
  if (!isRec(value)) return null;
  const yes = num(value.helpfulYesCount);
  const no = num(value.helpfulNoCount);
  return yes === null || no === null
    ? null
    : { helpfulYesCount: count(yes), helpfulNoCount: count(no) };
}

// ---------------------------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------------------------

function querySearch(options: ListOptions): URLSearchParams {
  const { query, limit, cursor, translateTo } = options;
  const params = new URLSearchParams();
  params.set("limit", String(limit));
  if (cursor) params.set("cursor", cursor);
  // The sort is always explicit (FTC 16 CFR 465): the default order never rests on a server default.
  params.set("sort", query.sort);
  // Other filters only go on the wire when set, under the names `parseReviewQuery` reads.
  if (query.rating !== null) params.set("rating", String(query.rating));
  if (query.withMedia) params.set("withMedia", "true");
  if (query.verifiedOnly) params.set("verifiedOnly", "true");
  // The API answers 400 to a search it cannot run, so such a search is never sent.
  if (searchable(query.search)) params.set("q", query.search.trim());
  if (query.variantId) params.set("variantId", query.variantId);
  if (query.attribute) {
    params.set("attributeKey", query.attribute.key);
    params.set("attributeValue", query.attribute.value);
  }
  for (const { key, value } of query.attributes ?? []) params.append("attribute." + key, value);
  if (query.topic) params.set("topic", query.topic);
  if (translateTo) params.set("translateTo", translateTo);
  return params;
}

/** A read that takes longer than this is aborted, so a hung optional section never stalls a widget. */
export const READ_TIMEOUT_MS = 8000;

/**
 * The storefront client without the form requests, so the storefront script stays small. The
 * forms call `customQuestions`, `submitReview`, `askQuestion` and `uploadReviewMedia` with it.
 */
export function createStorefrontApi(config: ApiConfig): StorefrontApi {
  const origin = config.apiOrigin.replace(/\/+$/, "");
  const pk = encodeURIComponent(config.publicKey);
  const doFetch = config.fetchImpl ?? ((input, init) => fetch(input, init));

  async function request(path: string, payload?: object, signal?: AbortSignal) {
    const res = await doFetch(`${origin}${path}`, {
      method: payload ? "POST" : "GET",
      headers: payload
        ? { accept: "application/json", "content-type": "application/json" }
        : { accept: "application/json" },
      ...(payload ? { body: JSON.stringify(payload) } : {}),
      // Posts keep no default timeout: aborting a slow submit could make the shopper send it twice.
      signal:
        signal ?? (payload ? null : (globalThis.AbortSignal?.timeout?.(READ_TIMEOUT_MS) ?? null)),
    });
    const text = await res.text();
    let body: unknown = null;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = null;
      }
    }
    if (!res.ok) throw new ApiError(res.status, isRec(body) ? str(body.error) : null);
    return body;
  }

  /** Optional endpoints: 404 means "not enabled for this shop", not a failure. */
  async function optional<T>(path: string, parse: (value: unknown) => T, empty: T): Promise<T> {
    try {
      return parse(await request(path));
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) return empty;
      throw error;
    }
  }

  const product = (id: string) => `/v1/public/${pk}/products/${encodeURIComponent(id)}`;

  return {
    config,
    request,
    async productReviews(productId, options) {
      const qs = querySearch(options).toString();
      return parsePage(
        await request(`/v1/${pk}/products/${encodeURIComponent(productId)}/reviews?${qs}`),
      );
    },
    async scopedReviews(scope, options) {
      const params = querySearch(options);
      // The feed has no search or topics and rejects `q`.
      params.delete("q");
      params.delete("topic");
      params.set("scope", scope);
      return parsePage(await request(`/v1/${pk}/reviews?${params.toString()}`));
    },
    async ratingsBatch(productIds) {
      if (productIds.length === 0) return new Map();
      return parseRatingsBatch(await request(`/v1/${pk}/products/ratings-batch`, { productIds }));
    },
    questions: (productId) =>
      optional(
        `${product(productId)}/qa`,
        (v) => list(isRec(v) ? v.questions : v, parseQuestion),
        [],
      ),
    async attributes(productId) {
      const rollups = await optional(
        `${product(productId)}/attribute-summary`,
        parseAttributes("questions"),
        [],
      );
      return rollups.length
        ? rollups
        : optional(`${product(productId)}/attributes`, parseAttributes("attributes"), []);
    },
    aiSummary: (productId) => optional(`${product(productId)}/summary-ai`, parseAiSummary, null),
    groupRollup: (productId) => optional(`${product(productId)}/group-rollup`, parseRollup, null),
    groupReviews: (productId) =>
      optional(
        `${product(productId)}/group-reviews?limit=20`,
        (v) => list(isRec(v) ? v.reviews : null, parseSharedReview),
        [],
      ),
    review: (reviewId, translateTo) =>
      optional(
        `/v1/${pk}/reviews/${encodeURIComponent(reviewId)}${translateTo ? `?translateTo=${encodeURIComponent(translateTo)}` : ""}`,
        (v) => parseReview(isRec(v) ? v.review : null),
        null,
      ),
    topics: (productId) =>
      optional(
        `${product(productId)}/topics`,
        (v) => list(isRec(v) ? v.topics : null, parseTopic).slice(0, 12),
        [],
      ),
    async vote(reviewId, vote) {
      return parseVote(
        await request(`/v1/${pk}/reviews/${encodeURIComponent(reviewId)}/vote`, { vote }),
      );
    },
    async report(reviewId, reason) {
      await request(`/v1/${pk}/reviews/${encodeURIComponent(reviewId)}/report`, { reason });
    },
  };
}

/** The full client for apps and headless storefronts: `createStorefrontApi` plus the form requests. */
export function createApi(config: ApiConfig): ReviewsApi {
  const api = createStorefrontApi(config);
  return {
    ...api,
    customQuestions: (productId) => customQuestions(api, productId),
    submitReview: (input) => submitReview(api, input),
    askQuestion: (productId, input) => askQuestion(api, productId, input),
    uploadReviewMedia: (reviewId, file, token) => uploadReviewMedia(api, reviewId, file, token),
  };
}

// ---------------------------------------------------------------------------------------------
// Shopper form requests. Only the forms (in the on-demand forms chunk) and `createApi` use them.
// ---------------------------------------------------------------------------------------------

const pkOf = (api: StorefrontApi) => encodeURIComponent(api.config.publicKey);
const productPath = (api: StorefrontApi, id: string) =>
  `/v1/public/${pkOf(api)}/products/${encodeURIComponent(id)}`;

/** A W1-C `PublicQuestion`. An unknown kind, or a choice with no options, is dropped. */
export function parseCustomQuestion(value: unknown): CustomQuestion | null {
  if (!isRec(value)) return null;
  const attributeKey = str(value.attributeKey);
  const label = str(value.label);
  if (!attributeKey || !label) return null;
  const base = {
    attributeKey,
    label,
    helpText: str(value.helpText) || null,
    required: value.required === true,
  };
  const { kind } = value;
  if (kind === "scale_1_5") {
    const lowLabel = str(value.lowLabel);
    const midLabel = str(value.midLabel);
    const highLabel = str(value.highLabel);
    return lowLabel && midLabel && highLabel
      ? { ...base, kind, lowLabel, midLabel, highLabel }
      : null;
  }
  const options = list(value.options, str);
  if (options.length === 0) return null;
  if (kind === "multi_choice") {
    return { ...base, kind, options, maxSelections: count(value.maxSelections) || options.length };
  }
  return kind === "single_choice" || kind === "profile_attribute"
    ? { ...base, kind, options }
    : null;
}

/** The shop's custom review questions. 404 means it asks none. */
export async function customQuestions(
  api: StorefrontApi,
  productId: string,
): Promise<CustomQuestion[]> {
  try {
    const value = await api.request(`${productPath(api, productId)}/custom-questions`);
    return list(isRec(value) ? value.questions : value, parseCustomQuestion);
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return [];
    throw error;
  }
}

export async function submitReview(
  api: StorefrontApi,
  { customAnswers, ...input }: ReviewSubmission,
): Promise<SubmitReviewResult> {
  const body = await api.request(
    `/v1/${pkOf(api)}/reviews`,
    Object.keys(customAnswers).length ? { ...input, customAnswers } : input,
  );
  const rec = isRec(body) ? body : {};
  return {
    state: rec.state === "published" ? "published" : "pending",
    reviewId: str(rec.reviewId),
    uploadToken: str(rec.uploadToken),
  };
}

export async function askQuestion(
  api: StorefrontApi,
  productId: string,
  { body, authorDisplayName, email, website, submissionId }: QuestionSubmission,
): Promise<void> {
  const result = await api.request(
    `${productPath(api, productId)}/questions`,
    // JSON omits absent keys and blank optional fields.
    {
      body,
      submissionId,
      authorDisplayName: authorDisplayName || undefined,
      email: email || undefined,
      website,
    },
    // Retrying a timed-out post reuses the same receipt.
    globalThis.AbortSignal?.timeout?.(30_000),
  );
  if (
    !website.trim() &&
    (!isRec(result) || !str(result.id)?.trim() || result.state !== "pending")
  ) {
    throw new ApiError(502, null);
  }
}

/** Sends one photo or video as the raw request body. */
export async function uploadReviewMedia(
  api: StorefrontApi,
  reviewId: string,
  file: Blob,
  uploadToken: string | null,
): Promise<void> {
  const { apiOrigin, fetchImpl } = api.config;
  const doFetch = fetchImpl ?? ((input, init) => fetch(input, init));
  const res = await doFetch(
    `${apiOrigin.replace(/\/+$/, "")}/v1/${pkOf(api)}/reviews/${encodeURIComponent(reviewId)}/media`,
    {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": file.type || "application/octet-stream",
        ...(uploadToken ? { "x-upload-token": uploadToken } : {}),
      },
      body: file,
    },
  );
  if (!res.ok) throw new ApiError(res.status, null);
}
