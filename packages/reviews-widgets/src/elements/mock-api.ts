// In-memory stand-in for the Archway Reviews public API. Tests and the static showcase use it; it
// is not part of the storefront bundle. It implements every route `api.ts` calls, with the same
// sort, filter, search and cursor semantics the widgets expect, and records each request.

export interface MockReview {
  readonly id: string;
  readonly subjectKind: "product" | "store";
  readonly productId: string | null;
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
  readonly reviewerAttributes?: readonly { readonly label: string; readonly value: string }[];
  /** Attribute answers used by the attribute filter, keyed by attribute key. */
  readonly attributeValues?: Readonly<Record<string, string>>;
  readonly helpfulCount?: number;
  readonly unhelpfulCount?: number;
}

export interface MockFixtures {
  readonly publicKey: string;
  readonly reviews: readonly MockReview[];
  readonly questions?: Readonly<Record<string, readonly unknown[]>>;
  readonly attributes?: Readonly<Record<string, readonly unknown[]>>;
  readonly aiSummaries?: Readonly<Record<string, unknown>>;
  readonly groupRollups?: Readonly<Record<string, unknown>>;
  readonly customQuestions?: Readonly<Record<string, readonly unknown[]>>;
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
}

export interface MockUpload {
  readonly reviewId: string | undefined;
  readonly contentType: string | null;
  readonly uploadToken: string | null;
  readonly size: number;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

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
    verifiedCount: reviews.filter((r) => r.verifiedBuyer).length,
  };
}

function sortReviews(reviews: readonly MockReview[], sort: string | null): MockReview[] {
  const byDate = (a: MockReview, b: MockReview) => b.submittedAt.localeCompare(a.submittedAt);
  switch (sort) {
    case "most_helpful":
      return reviews.toSorted(
        (a, b) => (b.helpfulCount ?? 0) - (a.helpfulCount ?? 0) || byDate(a, b),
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

function filterReviews(reviews: readonly MockReview[], search: URLSearchParams): MockReview[] {
  const rating = search.get("rating");
  const q = search.get("q")?.trim().toLowerCase();
  const key = search.get("attribute_key");
  const value = search.get("attribute_value");
  return reviews.filter(
    (r) =>
      (!rating || Math.round(r.rating) === Number(rating)) &&
      (search.get("media") !== "true" || r.media.length > 0) &&
      (search.get("verified") !== "true" || r.verifiedBuyer) &&
      (!q || `${r.title ?? ""} ${r.body}`.toLowerCase().includes(q)) &&
      (!key || r.attributeValues?.[key] === value),
  );
}

function page(all: readonly MockReview[], search: URLSearchParams, config: unknown) {
  const filtered = sortReviews(filterReviews(all, search), search.get("sort"));
  const limit = Math.min(50, Math.max(1, Number(search.get("limit")) || 10));
  const offset = Math.max(0, Number(search.get("cursor")) || 0);
  const slice = filtered.slice(offset, offset + limit);
  return {
    reviews: slice.map((r) => ({
      ...r,
      helpfulCount: r.helpfulCount ?? 0,
      unhelpfulCount: r.unhelpfulCount ?? 0,
    })),
    // The summary always covers every published review, not the filtered list.
    summary: summarize(all),
    nextCursor: offset + limit < filtered.length ? String(offset + limit) : null,
    config,
  };
}

export function createMockApi(fixtures: MockFixtures): MockApi {
  const reviews = fixtures.reviews.map((r) => ({ ...r }));
  const calls: MockCall[] = [];
  const submittedReviews: unknown[] = [];
  const submittedQuestions: unknown[] = [];
  const reports: unknown[] = [];
  const uploads: MockUpload[] = [];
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

    // /v1/:pk/products/ratings-batch
    if (!isPublic && method === "POST" && rest[0] === "products" && rest[1] === "ratings-batch") {
      const ids = (body as { productIds?: unknown })?.productIds;
      if (!Array.isArray(ids)) return json(400, { error: "invalid_command" });
      return json(200, {
        ratings: ids.map((id) => {
          const own = reviews.filter((r) => r.subjectKind === "product" && r.productId === id);
          const extra = fixtures.extraRatings?.[String(id)];
          const s = own.length ? summarize(own) : (extra ?? { count: 0, average: null });
          return { productId: id, count: s.count, average: s.average };
        }),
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
      return json(200, page(own, url.searchParams, config));
    }
    // /v1/:pk/reviews?scope=store|all
    if (!isPublic && method === "GET" && rest[0] === "reviews" && rest.length === 1) {
      const scope = url.searchParams.get("scope");
      const scoped = scope === "store" ? reviews.filter((r) => r.subjectKind === "store") : reviews;
      return json(200, page(scoped, url.searchParams, config));
    }
    // /v1/:pk/reviews (submit)
    if (!isPublic && method === "POST" && rest[0] === "reviews" && rest.length === 1) {
      const form = body as Record<string, unknown>;
      if (typeof form?.website === "string" && form.website) return json(202, { accepted: true });
      if (typeof form?.rating !== "number" || typeof form.body !== "string") {
        return json(400, { error: "invalid_content" });
      }
      submittedReviews.push(form);
      const id = `submitted-${submittedReviews.length}`;
      return json(201, { id, state: "pending", uploadToken: `upload-${id}` });
    }
    // /v1/:pk/reviews/:id/media (photos and videos for a just-submitted review)
    if (!isPublic && method === "POST" && rest[0] === "reviews" && rest[2] === "media") {
      const headers = new Headers(init?.headers);
      uploads.push({
        reviewId: rest[1],
        contentType: headers.get("content-type"),
        uploadToken: headers.get("x-upload-token"),
        size: init?.body instanceof Blob ? init.body.size : 0,
      });
      return json(201, { accepted: true });
    }
    // /v1/:pk/reviews/:id/vote | report
    if (!isPublic && method === "POST" && rest[0] === "reviews" && rest.length === 3) {
      const index = reviews.findIndex((r) => r.id === rest[1]);
      const review = reviews[index];
      if (!review) return json(404, { error: "not_found" });
      if (rest[2] === "vote") {
        const direction = (body as { direction?: unknown })?.direction;
        if (direction !== "up" && direction !== "down")
          return json(400, { error: "invalid_command" });
        const next = {
          ...review,
          helpfulCount: (review.helpfulCount ?? 0) + (direction === "up" ? 1 : 0),
          unhelpfulCount: (review.unhelpfulCount ?? 0) + (direction === "down" ? 1 : 0),
        };
        reviews[index] = next;
        return json(200, { helpfulCount: next.helpfulCount, unhelpfulCount: next.unhelpfulCount });
      }
      if (rest[2] === "report") {
        reports.push({ reviewId: review.id, ...(body as object) });
        return json(202, { accepted: true });
      }
    }
    // /v1/public/:pk/products/:id/<view>
    if (isPublic && rest[0] === "products" && rest.length === 3) {
      const productId = rest[1] ?? "";
      const view = rest[2];
      if (method === "POST" && view === "questions") {
        submittedQuestions.push({ productId, ...(body as object) });
        return json(201, { id: `question-${submittedQuestions.length}`, state: "pending" });
      }
      if (method === "GET") {
        const lookup = (table: Readonly<Record<string, unknown>> | undefined) => table?.[productId];
        if (view === "qa") return json(200, lookup(fixtures.questions) ?? []);
        if (view === "attribute-summary" || view === "attributes") {
          return json(200, lookup(fixtures.attributes) ?? []);
        }
        if (view === "custom-questions")
          return json(200, { questions: lookup(fixtures.customQuestions) ?? [] });
        const found = lookup(
          view === "summary-ai"
            ? fixtures.aiSummaries
            : view === "group-rollup"
              ? fixtures.groupRollups
              : undefined,
        );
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
  };
}
