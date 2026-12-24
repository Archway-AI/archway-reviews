// Browser client for the Archway Reviews public API. Every response is parsed here, at the
// network boundary, into the types in `types.ts`. Optional features (AI summary, group rollup,
// custom questions) resolve to an empty value on 404 so a widget can hide the section.
//
// Routes already served by this repo:
//   GET  /v1/:pk/products/:id/reviews?limit&cursor            (product page, summary, config)
//   GET  /v1/public/:pk/products/:id/qa | attributes | summary-ai | group-rollup
//   POST /v1/public/:pk/products/:id/questions
//   POST /v1/:pk/reviews
// Routes owned by the W1-B / W1-C lanes (paths from the Wave 1 brief):
//   GET  /v1/:pk/products/:id/reviews?sort&rating&media&verified&q&attribute_key&attribute_value
//   GET  /v1/:pk/reviews?scope=store|all                       (store and combined lists)
//   POST /v1/:pk/products/ratings-batch                         { productIds }
//   POST /v1/:pk/reviews/:id/vote                               { direction }
//   POST /v1/:pk/reviews/:id/report                             { reason }
//   GET  /v1/public/:pk/products/:id/custom-questions
//   GET  /v1/public/:pk/products/:id/attribute-summary          (falls back to /attributes)
//   POST /v1/:pk/reviews/:id/media                              (raw file body, x-upload-token)

import {
  DEFAULT_DISPLAY,
  type AiSummary,
  type AttributeSummary,
  type CustomQuestion,
  type CustomQuestionType,
  type DisplayConfig,
  type GroupRollup,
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
  type VoteCounts,
  type VoteDirection,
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
}

export interface SubmitReviewResult {
  /** `published` when the merchant auto-publishes, otherwise the review waits for moderation. */
  readonly state: "published" | "pending";
  /** Needed to attach photos and videos. Null when the API accepted without an id (honeypot). */
  readonly reviewId: string | null;
  /** Short-lived token the media upload must carry, when the API issues one. */
  readonly uploadToken: string | null;
}

/** Upload limits the form enforces before sending. The API enforces its own. */
export const MEDIA_LIMITS = {
  maxFiles: 5,
  maxImageBytes: 10_000_000,
  maxVideoBytes: 100_000_000,
} as const;

export interface ReviewsApi {
  readonly config: ApiConfig;
  productReviews(productId: string, options: ListOptions): Promise<ReviewPage>;
  scopedReviews(scope: Exclude<Scope, "product">, options: ListOptions): Promise<ReviewPage>;
  ratingsBatch(productIds: readonly string[]): Promise<Map<string, RatingBadge>>;
  questions(productId: string): Promise<Question[]>;
  attributes(productId: string): Promise<AttributeSummary[]>;
  aiSummary(productId: string): Promise<AiSummary | null>;
  groupRollup(productId: string): Promise<GroupRollup | null>;
  customQuestions(productId: string): Promise<CustomQuestion[]>;
  submitReview(input: ReviewSubmission): Promise<SubmitReviewResult>;
  askQuestion(productId: string, input: QuestionSubmission): Promise<void>;
  vote(reviewId: string, direction: VoteDirection): Promise<VoteCounts | null>;
  report(reviewId: string, reason: string): Promise<void>;
  uploadReviewMedia(reviewId: string, file: Blob, uploadToken: string | null): Promise<void>;
}

// ---------------------------------------------------------------------------------------------
// Parsers. Each returns null for a value that does not match, and list parsers drop bad items.
// ---------------------------------------------------------------------------------------------

type Rec = Record<string, unknown>;

function isRec(value: unknown): value is Rec {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function count(value: unknown): number {
  const n = num(value);
  return n !== null && n > 0 ? Math.floor(n) : 0;
}

function list<T>(value: unknown, parse: (item: unknown) => T | null): T[] {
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
    posterUrl: str(value.posterUrl),
    width: num(value.width),
    height: num(value.height),
  };
}

function parsePair(value: unknown): { label: string; value: string } | null {
  if (!isRec(value)) return null;
  const label = str(value.label) ?? str(value.key);
  const text = str(value.value) ?? str(value.valueText);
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
    incentiveDisclosed: value.incentiveDisclosed,
    submittedAt,
    replies: list(value.replies, (reply) => {
      if (!isRec(reply)) return null;
      const replyBody = str(reply.body);
      return replyBody === null ? null : { body: replyBody, postedAt: str(reply.postedAt) ?? "" };
    }),
    media: list(value.media, parseMedia),
    reviewerAttributes: list(value.reviewerAttributes ?? value.attributes, parsePair),
    helpfulCount: count(value.helpfulCount),
    unhelpfulCount: count(value.unhelpfulCount),
  };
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

function parseDisplay(value: unknown): DisplayConfig {
  if (!isRec(value)) return DEFAULT_DISPLAY;
  const pageSize = num(value.pageSize);
  return {
    showVerifiedBadge: value.showVerifiedBadge !== false,
    showPhotos: value.showPhotos !== false,
    pageSize: pageSize !== null && pageSize >= 1 && pageSize <= 50 ? Math.floor(pageSize) : 10,
    richSnippetsProductJsonLd: value.richSnippetsProductJsonLd !== false,
  };
}

export function parsePage(value: unknown): ReviewPage {
  if (!isRec(value) || !Array.isArray(value.reviews)) throw new ApiError(502, "invalid_response");
  return {
    reviews: list(value.reviews, parseReview),
    summary: parseSummary(value.summary),
    nextCursor: str(value.nextCursor) || null,
    config: parseDisplay(value.config),
  };
}

function parseBadge(value: unknown): RatingBadge | null {
  if (!isRec(value)) return null;
  return {
    count: count(value.count ?? value.reviewCount ?? value.publishedCount),
    average: parseAverage(value.average ?? value.averageRating),
  };
}

/** Accepts `{ ratings: [{ productId, ... }] }` or `{ ratings: { [productId]: { ... } } }`. */
export function parseRatingsBatch(value: unknown): Map<string, RatingBadge> {
  const out = new Map<string, RatingBadge>();
  const ratings = isRec(value) ? value.ratings : undefined;
  if (Array.isArray(ratings)) {
    for (const item of ratings) {
      const id = isRec(item) ? str(item.productId) : null;
      const badge = parseBadge(item);
      if (id && badge) out.set(id, badge);
    }
  } else if (isRec(ratings)) {
    for (const [id, item] of Object.entries(ratings)) {
      const badge = parseBadge(item);
      if (badge) out.set(id, badge);
    }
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
    createdAt: str(value.createdAt),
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

function parseAttribute(value: unknown): AttributeSummary | null {
  if (!isRec(value)) return null;
  const attributeKey = str(value.attributeKey);
  const label = str(value.label);
  if (!attributeKey || !label) return null;
  const scale = num(value.averageScale);
  return {
    attributeKey,
    label,
    totalResponses: count(value.totalResponses),
    averageScale: scale !== null && scale >= 1 && scale <= 5 ? scale : null,
    valueCounts: list(value.valueCounts, (item) => {
      if (!isRec(item)) return null;
      const text = str(item.value);
      return text === null ? null : { value: text, count: count(item.count) };
    }),
  };
}

function parseAttributes(value: unknown): AttributeSummary[] {
  return list(isRec(value) ? value.attributes : value, parseAttribute);
}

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

const QUESTION_TYPES = new Set<CustomQuestionType>([
  "text",
  "textarea",
  "select",
  "radio",
  "scale",
]);

function parseCustomQuestion(value: unknown): CustomQuestion | null {
  if (!isRec(value)) return null;
  const id = str(value.id);
  const label = str(value.label) ?? str(value.prompt);
  const type = str(value.type) as CustomQuestionType | null;
  if (!id || !label || !type || !QUESTION_TYPES.has(type)) return null;
  const options = list(value.options, (option) =>
    isRec(option) ? (str(option.label) ?? str(option.value)) : str(option),
  );
  if ((type === "select" || type === "radio") && options.length === 0) return null;
  return { id, label, type, required: value.required === true, options };
}

function parseVote(value: unknown): VoteCounts | null {
  if (!isRec(value)) return null;
  const helpful = num(value.helpfulCount);
  const unhelpful = num(value.unhelpfulCount);
  return helpful === null || unhelpful === null
    ? null
    : { helpfulCount: count(helpful), unhelpfulCount: count(unhelpful) };
}

// ---------------------------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------------------------

function querySearch(options: ListOptions): URLSearchParams {
  const { query, limit, cursor } = options;
  const params = new URLSearchParams();
  params.set("limit", String(limit));
  if (cursor) params.set("cursor", cursor);
  // The sort is always explicit (FTC 16 CFR 465): the default order never rests on a server default.
  params.set("sort", query.sort);
  // Other filters only go on the wire when set.
  if (query.rating !== null) params.set("rating", String(query.rating));
  if (query.withMedia) params.set("media", "true");
  if (query.verifiedOnly) params.set("verified", "true");
  const search = query.search.trim();
  if (search) params.set("q", search);
  if (query.attribute) {
    params.set("attribute_key", query.attribute.key);
    params.set("attribute_value", query.attribute.value);
  }
  return params;
}

export function createApi(config: ApiConfig): ReviewsApi {
  const origin = config.apiOrigin.replace(/\/+$/, "");
  const pk = encodeURIComponent(config.publicKey);
  const doFetch = config.fetchImpl ?? ((input, init) => fetch(input, init));

  async function request(path: string, init?: { method: string; body: unknown }) {
    const res = await doFetch(`${origin}${path}`, {
      method: init?.method ?? "GET",
      headers: init
        ? { accept: "application/json", "content-type": "application/json" }
        : { accept: "application/json" },
      ...(init ? { body: JSON.stringify(init.body) } : {}),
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
    async productReviews(productId, options) {
      const qs = querySearch(options).toString();
      return parsePage(
        await request(`/v1/${pk}/products/${encodeURIComponent(productId)}/reviews?${qs}`),
      );
    },
    async scopedReviews(scope, options) {
      const params = querySearch(options);
      params.set("scope", scope);
      return parsePage(await request(`/v1/${pk}/reviews?${params.toString()}`));
    },
    async ratingsBatch(productIds) {
      if (productIds.length === 0) return new Map();
      return parseRatingsBatch(
        await request(`/v1/${pk}/products/ratings-batch`, {
          method: "POST",
          body: { productIds },
        }),
      );
    },
    questions: (productId) =>
      optional(
        `${product(productId)}/qa`,
        (v) => list(isRec(v) ? v.questions : v, parseQuestion),
        [],
      ),
    async attributes(productId) {
      const summary = await optional(
        `${product(productId)}/attribute-summary`,
        parseAttributes,
        null,
      );
      return summary ?? optional(`${product(productId)}/attributes`, parseAttributes, []);
    },
    aiSummary: (productId) => optional(`${product(productId)}/summary-ai`, parseAiSummary, null),
    groupRollup: (productId) => optional(`${product(productId)}/group-rollup`, parseRollup, null),
    customQuestions: (productId) =>
      optional(
        `${product(productId)}/custom-questions`,
        (v) => list(isRec(v) ? v.questions : v, parseCustomQuestion),
        [],
      ),
    async submitReview(input) {
      const body = await request(`/v1/${pk}/reviews`, {
        method: "POST",
        body: {
          productId: input.productId,
          rating: input.rating,
          title: input.title,
          body: input.body,
          authorDisplayName: input.authorDisplayName,
          email: input.email,
          ...(input.answers.length ? { customAnswers: input.answers } : {}),
          website: input.website,
        },
      });
      const rec = isRec(body) ? (isRec(body.review) ? { ...body, ...body.review } : body) : {};
      return {
        state: rec.state === "published" ? "published" : "pending",
        reviewId: str(rec.id) ?? str(rec.reviewId),
        uploadToken: str(rec.uploadToken),
      };
    },
    async askQuestion(productId, input) {
      await request(`${product(productId)}/questions`, {
        method: "POST",
        body: {
          body: input.body,
          authorDisplayName: input.authorDisplayName,
          email: input.email,
          website: input.website,
        },
      });
    },
    async vote(reviewId, direction) {
      return parseVote(
        await request(`/v1/${pk}/reviews/${encodeURIComponent(reviewId)}/vote`, {
          method: "POST",
          body: { direction },
        }),
      );
    },
    async report(reviewId, reason) {
      await request(`/v1/${pk}/reviews/${encodeURIComponent(reviewId)}/report`, {
        method: "POST",
        body: { reason },
      });
    },
    async uploadReviewMedia(reviewId, file, uploadToken) {
      const res = await doFetch(
        `${origin}/v1/${pk}/reviews/${encodeURIComponent(reviewId)}/media`,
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
    },
  };
}
