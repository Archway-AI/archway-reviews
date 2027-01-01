// In-memory stand-in for the Archway Reviews public API. Tests and the static showcase use it; it
// is not part of the storefront bundle. It serves every route `api.ts` calls with the request and
// response shapes of the real handlers (src/api, src/domain), refuses what they refuse with the
// same status, and records each request.

export interface MockReview {
  readonly id: string;
  readonly subjectKind: "product" | "store";
  readonly productId: string | null;
  readonly variantId?: string;
  readonly productTitle?: string | null;
  readonly productUrl?: string | null;
  readonly rating: number;
  readonly title: string | null;
  readonly body: string;
  readonly authorName: string | null;
  readonly verifiedBuyer: boolean;
  readonly insiderLabel: string | null;
  readonly incentiveDisclosed: boolean;
  readonly submittedAt: string;
  readonly replies: readonly { readonly body: string; readonly postedAt: string }[];
  readonly media: readonly {
    readonly id: string;
    readonly kind: "image" | "video";
    readonly url: string | null;
    readonly playbackUrl?: string | null;
    readonly posterUrl?: string | null;
    readonly width: number | null;
    readonly height: number | null;
  }[];
  /** Buyer attribute answers, as `PublicReview.attributes`. The attribute filter matches these. */
  readonly attributes?: readonly MockAttribute[];
  readonly helpfulYesCount?: number;
  readonly helpfulNoCount?: number;
  /** W2-D: the specific FTC label, for example the free-product disclosure. */
  readonly incentiveDisclosure?: string;
  /**
   * W2-A: a cached machine translation. `title` and `body` hold it; without `translateTo` the mock
   * serves the original, as the real API does.
   */
  readonly isTranslated?: boolean;
  readonly translatedFrom?: string;
  readonly originalTitle?: string | null;
  readonly originalBody?: string;
  /** W2-B: topic slugs this review mentions. The `topic` filter matches these. */
  readonly topics?: readonly string[];
}

export interface MockAttribute {
  readonly key: string;
  readonly label: string;
  readonly valueText: string;
  readonly numericScale: number | null;
}

export interface MockFixtures {
  readonly publicKey: string;
  readonly reviews: readonly MockReview[];
  readonly questions?: Readonly<Record<string, readonly unknown[]>>;
  /** W1-C `AttributeRollup` lists for `/attribute-summary`, by product id. */
  readonly attributeRollups?: Readonly<Record<string, readonly unknown[]>>;
  /** Legacy `/attributes` lists, by product id. */
  readonly attributes?: Readonly<Record<string, readonly unknown[]>>;
  readonly aiSummaries?: Readonly<Record<string, unknown>>;
  readonly groupRollups?: Readonly<Record<string, unknown>>;
  /** W1-C `PublicQuestion` lists, by product id. */
  readonly customQuestions?: Readonly<Record<string, readonly unknown[]>>;
  /**
   * `/group-reviews` rows by product id, served as given: the real handler's
   * `SharedProductReviewItem` shape (`publishedAt`, `authorDisplayName`, `sourceProductId`).
   */
  readonly groupReviews?: Readonly<Record<string, readonly unknown[]>>;
  /** W2-B topic chips for `/topics`, by product id. A product without an entry is a 404. */
  readonly topics?: Readonly<Record<string, readonly unknown[]>>;
  /** Product ratings served by ratings-batch for products with no fixture reviews. */
  readonly extraRatings?: Readonly<
    Record<string, { readonly count: number; readonly average: number | null }>
  >;
  readonly config?: Readonly<Record<string, unknown>>;
  /** Milliseconds to wait before each response. */
  readonly latencyMs?: number;
}

export interface MockCall {
  readonly method: string;
  readonly path: string;
  readonly search: URLSearchParams;
  readonly body: unknown;
}

export interface MockApi {
  readonly fetch: typeof fetch;
  readonly calls: MockCall[];
  readonly reviews: MockReview[];
  readonly submittedReviews: unknown[];
  readonly submittedQuestions: unknown[];
  readonly reports: unknown[];
  readonly uploads: MockUpload[];
  /** Every engagement event posted to `/v1/:pk/telemetry`. */
  readonly telemetry: unknown[];
}

export interface MockUpload {
  readonly reviewId: string | undefined;
  readonly contentType: string | null;
  readonly uploadToken: string | null;
  readonly size: number;
}

const SORTS = ["most_recent", "most_helpful", "highest_rating", "lowest_rating", "with_media"];
const ABUSE_REASONS = ["spam", "abusive", "personal_info", "fake", "unrelated"];
const FLAGS = ["withMedia", "verifiedOnly"];

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

const bad = (field: string) => json(400, { error: "invalid_query", field });
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function summarize(reviews: readonly MockReview[]) {
  const histogram = { "1": 0, "2": 0, "3": 0, "4": 0, "5": 0 };
  let total = 0;
  for (const r of reviews) {
    histogram[String(Math.min(5, Math.max(1, Math.round(r.rating)))) as keyof typeof histogram] +=
      1;
    total += r.rating;
  }
  return {
    count: reviews.length,
    average: reviews.length ? Math.round((total / reviews.length) * 100) / 100 : null,
    histogram,
  };
}

function sortReviews(reviews: readonly MockReview[], sort: string): MockReview[] {
  const byDate = (a: MockReview, b: MockReview) => b.submittedAt.localeCompare(a.submittedAt);
  switch (sort) {
    case "most_helpful":
      return reviews.toSorted(
        (a, b) => (b.helpfulYesCount ?? 0) - (a.helpfulYesCount ?? 0) || byDate(a, b),
      );
    case "highest_rating":
      return reviews.toSorted((a, b) => b.rating - a.rating || byDate(a, b));
    case "lowest_rating":
      return reviews.toSorted((a, b) => a.rating - b.rating || byDate(a, b));
    case "with_media":
      return reviews.toSorted(
        (a, b) => Number(b.media.length > 0) - Number(a.media.length > 0) || byDate(a, b),
      );
    default:
      return reviews.toSorted(byDate);
  }
}

/**
 * Reads the query the way `parseReviewQuery` does: unknown sorts, bad ratings, half an attribute
 * pair, flags other than true/false and a search the server cannot run are 400s, never ignored.
 */
function readQuery(search: URLSearchParams, allowSearch: boolean) {
  const get = (name: string) => search.get(name) || null;
  const topic = get("topic");
  if (topic !== null && (!allowSearch || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(topic))) {
    return bad("topic");
  }
  const translateTo = get("translateTo");
  if (translateTo !== null && !/^[A-Za-z]{2}(?:[-_][A-Za-z0-9]{1,8})*$/.test(translateTo)) {
    return bad("translateTo");
  }
  const sort = get("sort") ?? "most_recent";
  if (!SORTS.includes(sort)) return bad("sort");
  const rating = get("rating");
  if (rating !== null && !/^[1-5]$/.test(rating)) return bad("rating");
  const key = get("attributeKey");
  const value = get("attributeValue");
  if ((key === null) !== (value === null))
    return bad(key === null ? "attributeKey" : "attributeValue");
  const attributes = new Map<string, string>();
  if (key && value) attributes.set(key, value);
  for (const [name, answer] of search) {
    if (!name.startsWith("attribute.")) continue;
    const field = name.slice(10);
    if (!field || !answer || attributes.has(field) || attributes.size >= 6) return bad("attribute");
    attributes.set(field, answer);
  }
  const pairs = Array.from(attributes);
  const variant = get("variantId");
  for (const flag of FLAGS) {
    const v = get(flag);
    if (v !== null && v !== "true" && v !== "false") return bad(flag);
  }
  const q = get("q");
  if (q !== null) {
    const t = q.trim();
    if (!allowSearch || t.length < 2 || t.length > 100 || !/[\p{L}\p{N}]/u.test(t)) return bad("q");
  }
  const terms = q?.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const matches = (r: MockReview) =>
    (!rating || Math.round(r.rating) === Number(rating)) &&
    (get("withMedia") !== "true" || r.media.length > 0) &&
    (get("verifiedOnly") !== "true" || r.verifiedBuyer) &&
    terms.every((term) => `${r.title ?? ""} ${r.body}`.toLowerCase().includes(term)) &&
    (!variant || r.variantId === variant) &&
    pairs.every(([field, answer]) =>
      r.attributes?.some((a) => a.key === field && a.valueText === answer),
    ) &&
    (!topic || (r.topics ?? []).includes(topic));
  return { sort, matches, translate: translateTo !== null };
}

/** The review as written, without the translation fields. */
function original(r: MockReview): MockReview {
  const { isTranslated: _t, translatedFrom: _f, originalTitle, originalBody, ...rest } = r;
  return { ...rest, title: originalTitle ?? null, body: originalBody ?? r.body };
}

function page(all: readonly MockReview[], search: URLSearchParams, config: unknown, feed: boolean) {
  const query = readQuery(search, !feed);
  if (query instanceof Response) return query;
  const filtered = sortReviews(all.filter(query.matches), query.sort);
  const limit = Math.min(50, Math.max(1, Number(search.get("limit")) || 10));
  const offset = Math.max(0, Number(search.get("cursor")) || 0);
  return json(200, {
    reviews: filtered.slice(offset, offset + limit).map(({ topics: _topics, ...r }) => ({
      ...(r.isTranslated && !query.translate ? original(r) : r),
      attributes: r.attributes ?? [],
      helpfulYesCount: r.helpfulYesCount ?? 0,
      helpfulNoCount: r.helpfulNoCount ?? 0,
    })),
    // The summary always covers every published review, never the filtered list.
    summary: summarize(all),
    ...(feed ? {} : { filteredCount: filtered.length }),
    nextCursor: offset + limit < filtered.length ? String(offset + limit) : null,
    config,
  });
}

/** `/attribute-summary` rollups, with the legacy `/attributes` list behind them. */
function attributeView(fixtures: MockFixtures, view: string, productId: string): Response {
  if (view === "attribute-summary") {
    const questions = fixtures.attributeRollups?.[productId];
    return questions ? json(200, { productId, questions }) : json(404, { error: "not_found" });
  }
  return json(200, fixtures.attributes?.[productId] ?? []);
}

export function createMockApi(fixtures: MockFixtures): MockApi {
  const reviews = fixtures.reviews.map((r) => ({ ...r }));
  const calls: MockCall[] = [];
  const submittedReviews: unknown[] = [];
  const submittedQuestions: unknown[] = [];
  const reports: unknown[] = [];
  const uploads: MockUpload[] = [];
  const telemetry: unknown[] = [];
  const uploadTokens = new Map<string, string>();
  const config = fixtures.config ?? {
    showVerifiedBadge: true,
    showPhotos: true,
    pageSize: 5,
    richSnippetsProductJsonLd: true,
  };
  const pk = encodeURIComponent(fixtures.publicKey);

  async function handle(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
    );
    const method = (init?.method ?? "GET").toUpperCase();
    let body: unknown = null;
    if (typeof init?.body === "string") body = JSON.parse(init.body);
    calls.push({ method, path: url.pathname, search: url.searchParams, body });
    if (fixtures.latencyMs) await new Promise((resolve) => setTimeout(resolve, fixtures.latencyMs));

    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    const isPublic = parts[1] === "public";
    const key = isPublic ? parts[2] : parts[1];
    if (parts[0] !== "v1" || encodeURIComponent(key ?? "") !== pk)
      return json(404, { error: "not_found" });
    const rest = parts.slice(isPublic ? 3 : 2);
    const form = isRecord(body) ? body : {};

    // /v1/:pk/telemetry (a text/plain JSON batch, as `createReviewsTelemetry` sends it)
    if (!isPublic && method === "POST" && rest[0] === "telemetry" && rest.length === 1) {
      const events = form.events;
      if (typeof form.sessionToken !== "string" || !Array.isArray(events)) {
        return json(400, { error: "invalid_content" });
      }
      telemetry.push(...events);
      return json(202, { accepted: events.length });
    }
    // /v1/:pk/products/ratings-batch
    if (!isPublic && method === "POST" && rest[0] === "products" && rest[1] === "ratings-batch") {
      const ids = form.productIds;
      if (!Array.isArray(ids)) return json(400, { error: "invalid_command" });
      // Like `productRatings` in src/service/public-reads.ts: keyed by id, average 0 when empty.
      return json(200, {
        ratings: Object.fromEntries(
          ids.map((id) => {
            const own = reviews.filter((r) => r.subjectKind === "product" && r.productId === id);
            const extra = fixtures.extraRatings?.[String(id)];
            const s = own.length ? summarize(own) : (extra ?? { count: 0, average: null });
            const verifiedCount = own.filter((r) => r.verifiedBuyer).length;
            return [String(id), { average: s.average ?? 0, count: s.count, verifiedCount }];
          }),
        ),
      });
    }
    // /v1/:pk/products/:id/reviews
    if (
      !isPublic &&
      method === "GET" &&
      rest[0] === "products" &&
      rest[2] === "reviews" &&
      rest.length === 3
    ) {
      const own = reviews.filter((r) => r.subjectKind === "product" && r.productId === rest[1]);
      return page(own, url.searchParams, config, false);
    }
    // /v1/:pk/reviews?scope=all|store|product (the feed has no search)
    if (!isPublic && method === "GET" && rest[0] === "reviews" && rest.length === 1) {
      const scope = url.searchParams.get("scope") || "all";
      if (!["all", "store", "product"].includes(scope)) return bad("scope");
      const scoped = scope === "all" ? reviews : reviews.filter((r) => r.subjectKind === scope);
      return page(scoped, url.searchParams, config, true);
    }
    // /v1/:pk/reviews/:id (one published review, as `reads.review` in src/api/public-read.ts)
    if (!isPublic && method === "GET" && rest[0] === "reviews" && rest.length === 2) {
      const found = reviews.find((r) => r.id === rest[1]);
      if (!found) return json(404, { error: "not_found" });
      const { topics: _topics, ...review } = found;
      const translate = url.searchParams.has("translateTo");
      return json(200, { review: review.isTranslated && !translate ? original(review) : review });
    }
    // /v1/:pk/reviews (submit)
    if (!isPublic && method === "POST" && rest[0] === "reviews" && rest.length === 1) {
      if (typeof form.website === "string" && form.website) return json(202, { accepted: true });
      if (typeof form.rating !== "number" || typeof form.body !== "string") {
        return json(400, { error: "invalid_content" });
      }
      if (form.customAnswers !== undefined && !isRecord(form.customAnswers)) {
        return json(400, { error: "invalid_content", field: "customAnswers" });
      }
      submittedReviews.push(form);
      const reviewId = `submitted-${submittedReviews.length}`;
      const uploadToken = `upload-${reviewId}`;
      uploadTokens.set(reviewId, uploadToken);
      return json(201, { reviewId, state: "pending", uploadToken });
    }
    // /v1/:pk/reviews/:id/media (one raw photo or video for a just-submitted review)
    if (!isPublic && method === "POST" && rest[0] === "reviews" && rest[2] === "media") {
      const headers = new Headers(init?.headers);
      const token = headers.get("x-upload-token");
      if (!token || uploadTokens.get(rest[1] ?? "") !== token) {
        return json(401, { error: "invalid_token" });
      }
      uploads.push({
        reviewId: rest[1],
        contentType: headers.get("content-type"),
        uploadToken: token,
        size: init?.body instanceof Blob ? init.body.size : 0,
      });
      return json(201, { mediaId: `media-${uploads.length}`, status: "pending" });
    }
    // /v1/:pk/reviews/:id/vote | report
    if (!isPublic && method === "POST" && rest[0] === "reviews" && rest.length === 3) {
      const index = reviews.findIndex((r) => r.id === rest[1]);
      const review = reviews[index];
      if (!review) return json(404, { error: "not_found" });
      if (rest[2] === "vote") {
        const vote = form.vote;
        if (vote !== "yes" && vote !== "no") {
          return json(400, { error: "invalid_content", field: "vote" });
        }
        const next = {
          ...review,
          helpfulYesCount: (review.helpfulYesCount ?? 0) + (vote === "yes" ? 1 : 0),
          helpfulNoCount: (review.helpfulNoCount ?? 0) + (vote === "no" ? 1 : 0),
        };
        reviews[index] = next;
        return json(200, {
          reviewId: review.id,
          helpfulYesCount: next.helpfulYesCount,
          helpfulNoCount: next.helpfulNoCount,
          yourVote: vote,
        });
      }
      if (rest[2] === "report") {
        const { reason, note } = form;
        if (typeof reason !== "string" || !ABUSE_REASONS.includes(reason)) {
          return json(400, { error: "invalid_content", field: "reason" });
        }
        if (note !== undefined && note !== null && typeof note !== "string") {
          return json(400, { error: "invalid_content", field: "reason" });
        }
        reports.push({ reviewId: review.id, ...form });
        return json(202, { reviewId: review.id, reported: true });
      }
    }
    // /v1/public/:pk/products/:id/<view>
    if (isPublic && rest[0] === "products" && rest.length === 3) {
      const productId = rest[1] ?? "";
      const view = rest[2] ?? "";
      if (method === "POST" && view === "questions") {
        const { body: text, authorDisplayName, email } = form;
        // The real handler refuses a short question and validates any name or email it is sent.
        if (typeof text !== "string" || text.trim().length < 8) {
          return json(400, { error: "invalid_content", field: "body" });
        }
        if (authorDisplayName === "" || email === "") {
          return json(400, {
            error: "invalid_content",
            field: authorDisplayName === "" ? "authorDisplayName" : "email",
          });
        }
        submittedQuestions.push({ productId, ...form });
        return json(201, { id: `question-${submittedQuestions.length}`, state: "pending" });
      }
      if (method === "GET") {
        if (view === "qa") return json(200, fixtures.questions?.[productId] ?? []);
        if (view === "attribute-summary" || view === "attributes") {
          return attributeView(fixtures, view, productId);
        }
        if (view === "custom-questions") {
          return json(200, { productId, questions: fixtures.customQuestions?.[productId] ?? [] });
        }
        if (view === "group-reviews") {
          const rows = fixtures.groupReviews?.[productId];
          if (!rows) return json(404, { error: "not_found" });
          const limit = Number(url.searchParams.get("limit") ?? 20);
          return json(200, { productId, limit, offset: 0, reviews: rows.slice(0, limit) });
        }
        if (view === "topics") {
          const topics = fixtures.topics?.[productId];
          return topics ? json(200, { productId, topics }) : json(404, { error: "not_found" });
        }
        const table =
          view === "summary-ai"
            ? fixtures.aiSummaries
            : view === "group-rollup"
              ? fixtures.groupRollups
              : undefined;
        const found = table?.[productId];
        return found ? json(200, found) : json(404, { error: "not_found" });
      }
    }
    return json(404, { error: "not_found" });
  }

  return {
    fetch: handle as typeof fetch,
    calls,
    reviews,
    submittedReviews,
    submittedQuestions,
    reports,
    uploads,
    telemetry,
  };
}
