// Wave 1 end to end: the real W1-A storefront client (`createApi`) against the real server, so the
// W1-B read/vote/report handlers, the W1-C custom questions and the M10 submit and upload routes
// are driven exactly as a shopper's browser drives them. Nothing between the two is stubbed.
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ApiError,
  createApi,
  REPORT_REASONS,
  type ReviewsApi,
} from "../../packages/reviews-widgets/src/elements/api.ts";
import {
  DEFAULT_QUERY,
  type ReviewQuery,
  type ReviewSubmission,
} from "../../packages/reviews-widgets/src/elements/types.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp, createNodeReviewsServer } from "../../src/runtime/server.ts";
import { createWorld, lead, type World } from "../support/world.ts";

const secret = () => randomBytes(32).toString("base64");
const env = {
  DATABASE_URL: "postgresql://localhost/reviews",
  APP_BASE_URL: "https://reviews.example.org",
  KEYRING_JSON: JSON.stringify({ primary: secret() }),
  KEYRING_PRIMARY_KEY_ID: "primary",
  CHECKOUT_SIGNING_SECRET: secret(),
  SENDER_HMAC_SECRET: secret(),
};

const PRODUCT = "prod-shoe";

const QUESTIONS = [
  {
    kind: "single_choice",
    attributeKey: "fit",
    label: "How does it fit?",
    required: true,
    options: ["Small", "True to size", "Large"],
  },
  {
    kind: "scale_1_5",
    attributeKey: "comfort",
    label: "Comfort",
    lowLabel: "Stiff",
    midLabel: "Fine",
    highLabel: "Cloud-like",
  },
  {
    kind: "multi_choice",
    attributeKey: "best-for",
    label: "What do you use it for?",
    options: ["Running", "Walking", "Gym"],
    maxSelections: 2,
  },
] as const;

function minimalJpeg(): Uint8Array {
  return new Uint8Array([
    0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x0a, 0x00, 0x0a, 0x01, 0x01, 0x11, 0x00, 0xff,
    0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0xab, 0xff, 0xd9,
  ]);
}

const query = (over: Partial<ReviewQuery> = {}): ReviewQuery => ({ ...DEFAULT_QUERY, ...over });

const submission = (over: Partial<ReviewSubmission> = {}): ReviewSubmission => ({
  productId: PRODUCT,
  rating: 5,
  title: null,
  body: "Light and comfortable on long walks.",
  authorDisplayName: "Pat",
  email: "",
  customAnswers: {},
  website: "",
  ...over,
});

describe("W1-A client against the real W1-B and W1-C server", () => {
  let w: World;
  let deps: ReturnType<typeof composeReviewsApp>;
  let http: ReturnType<typeof createNodeReviewsServer>;
  let api: ReviewsApi;
  let tenantId: string;
  const published: string[] = [];
  /** Every request the client made, as `METHOD path?query`, to pin what goes on the wire. */
  const wire: string[] = [];

  beforeAll(async () => {
    w = await createWorld();
    deps = composeReviewsApp(w.pool, parseRuntimeConfig(env), w.clock);
    http = createNodeReviewsServer({ ...deps, port: 0, host: "127.0.0.1" });
    const base = `http://127.0.0.1:${(await http.start()).port}`;
    const row = await deps.core.createTenant({ host: "shopify", shopKey: "w1-e2e.myshopify.com" });
    tenantId = row.id;
    await deps.billing.recordSubscriptionUpdate(row.id, { planTier: "growth", status: "ACTIVE" });
    for (const question of QUESTIONS) await deps.customQuestions.create(row.id, question, lead);
    api = createApi({
      apiOrigin: base,
      publicKey: row.publicKey,
      fetchImpl: (input, init) => {
        const url = new URL(String(input));
        wire.push(`${init?.method ?? "GET"} ${url.pathname}${url.search}`);
        return fetch(input, init);
      },
    });
  });
  afterAll(async () => {
    await http?.close();
    await w?.close();
  });

  it("parses every custom question the W1-C route serves (M8)", async () => {
    const questions = await api.customQuestions(PRODUCT);
    const byKey = new Map(questions.map((q) => [q.attributeKey, q]));
    expect([...byKey.keys()].toSorted()).toEqual(["best-for", "comfort", "fit"]);
    expect(byKey.get("fit")).toMatchObject({ kind: "single_choice", required: true });
    expect(byKey.get("comfort")).toMatchObject({ kind: "scale_1_5", highLabel: "Cloud-like" });
    expect(byKey.get("best-for")).toMatchObject({ kind: "multi_choice", maxSelections: 2 });
  });

  it("submits a review with custom answers, then uploads a photo with its token (M10)", async () => {
    const result = await api.submitReview(
      submission({
        customAnswers: { fit: "True to size", comfort: 4, "best-for": ["Gym", "Running"] },
      }),
    );
    expect(result.state).toBe("pending");
    expect(result.reviewId).toMatch(/^[0-9a-f-]{36}$/);
    expect(result.uploadToken).toEqual(expect.any(String));
    const reviewId = result.reviewId!;

    const answers = await w.pool.query<{ key: string; value: string }>(
      `select attribute_key as key, value_text as value from review_attribute
       where tenant_id = $1 and review_id = $2 order by attribute_key`,
      [tenantId, reviewId],
    );
    expect(answers.rows).toEqual([
      { key: "best-for", value: JSON.stringify(["Running", "Gym"]) },
      { key: "comfort", value: "Fine – Cloud-like" },
      { key: "fit", value: "True to size" },
    ]);

    const photo = new Blob([minimalJpeg()], { type: "image/jpeg" });
    await api.uploadReviewMedia(reviewId, photo, result.uploadToken);
    const media = await w.pool.query<{ status: string }>(
      "select status from review_media where tenant_id = $1 and review_id = $2",
      [tenantId, reviewId],
    );
    expect(media.rows).toEqual([{ status: "pending" }]);

    // Without the token, or with it on another review, the upload is refused.
    await expect(api.uploadReviewMedia(reviewId, photo, null)).rejects.toMatchObject({
      status: 401,
    });
    const other = await api.submitReview(submission({ rating: 3, body: "Runs a little small." }));
    await expect(
      api.uploadReviewMedia(other.reviewId!, photo, result.uploadToken),
    ).rejects.toMatchObject({ status: 401 });

    published.push(reviewId, other.reviewId!);
  });

  it("gets a 400 the client can read for answers W1-C refuses, and writes no review", async () => {
    const before = await w.pool.query<{ n: number }>(
      "select count(*)::int as n from review where tenant_id = $1",
      [tenantId],
    );
    const refused = api.submitReview(
      submission({ customAnswers: { fit: "Enormous", "best-for": ["Running", "Walking", "Gym"] } }),
    );
    await expect(refused).rejects.toBeInstanceOf(ApiError);
    await expect(refused).rejects.toMatchObject({ status: 400, code: "invalid_custom_answers" });
    const after = await w.pool.query<{ n: number }>(
      "select count(*)::int as n from review where tenant_id = $1",
      [tenantId],
    );
    expect(after.rows[0]!.n).toBe(before.rows[0]!.n);
  });

  it("reads the product page with summary, filteredCount and config (M6, M7)", async () => {
    for (const [i, id] of published.entries()) {
      await w.decide(tenantId, id, { action: "publish" }, lead, `w1-e2e-pub-${i}`);
    }
    const page = await api.productReviews(PRODUCT, { query: query(), limit: 10 });
    expect(page.reviews.map((r) => r.id).toSorted()).toEqual(published.toSorted());
    expect(page.summary.count).toBe(2);
    expect(page.summary.average).toBe(4);
    expect(page.summary.histogram).toMatchObject({ "5": 1, "3": 1 });
    expect(page.filteredCount).toBe(2);
    expect(page.nextCursor).toBeNull();
    expect(page.config).toEqual(expect.any(Object));
    expect(page.reviews.every((r) => r.helpfulYesCount === 0 && r.helpfulNoCount === 0)).toBe(true);
  });

  it("pages with the server's cursor", async () => {
    const first = await api.productReviews(PRODUCT, { query: query(), limit: 1 });
    expect(first.reviews).toHaveLength(1);
    expect(first.nextCursor).toEqual(expect.any(String));
    const second = await api.productReviews(PRODUCT, {
      query: query(),
      limit: 1,
      cursor: first.nextCursor,
    });
    expect(second.reviews).toHaveLength(1);
    expect(second.reviews[0]!.id).not.toBe(first.reviews[0]!.id);
  });

  it("sends each filter under the name W1-B reads, and the summary never moves (M1)", async () => {
    const filtered = async (over: Partial<ReviewQuery>) => {
      const page = await api.productReviews(PRODUCT, { query: query(over), limit: 10 });
      expect(page.summary.count).toBe(2);
      return page.filteredCount;
    };
    expect(await filtered({ rating: 5 })).toBe(1);
    expect(await filtered({ rating: 4 })).toBe(0);
    // Publishing the review published its photo; the filter keeps exactly the cards that show one.
    const all = await api.productReviews(PRODUCT, { query: query(), limit: 10 });
    const withPhotos = all.reviews.filter((r) => r.media.length > 0).map((r) => r.id);
    expect(withPhotos).toEqual([published[0]]);
    expect(await filtered({ withMedia: true })).toBe(withPhotos.length);
    expect(await filtered({ verifiedOnly: true })).toBe(0);
    expect(await filtered({ sort: "lowest_rating" })).toBe(2);
    expect(await filtered({ attribute: { key: "fit", value: "True to size" } })).toBe(1);

    const sent = wire.filter((line) => line.includes(`/products/${PRODUCT}/reviews?`));
    expect(sent.some((l) => /[?&]rating=5(&|$)/.test(l))).toBe(true);
    expect(sent.some((l) => /[?&]withMedia=true(&|$)/.test(l))).toBe(true);
    expect(sent.some((l) => /[?&]verifiedOnly=true(&|$)/.test(l))).toBe(true);
    expect(sent.some((l) => /attributeKey=fit&attributeValue=True\+to\+size/.test(l))).toBe(true);
  });

  it("searches only with a term the API can run, and never sends q to the feed (M2)", async () => {
    const hit = await api.productReviews(PRODUCT, {
      query: query({ search: "  comfortable " }),
      limit: 10,
    });
    expect(hit.filteredCount).toBe(1);

    wire.length = 0;
    for (const search of ["a", " ", "!!", "x".repeat(101)]) {
      const page = await api.productReviews(PRODUCT, { query: query({ search }), limit: 10 });
      expect(page.filteredCount).toBe(2);
    }
    expect(wire.some((line) => /[?&]q=/.test(line))).toBe(false);

    const feed = await api.scopedReviews("all", {
      query: query({ search: "comfortable" }),
      limit: 10,
    });
    expect(wire.at(-1)).toMatch(/^GET \/v1\/[^/]+\/reviews\?/);
    expect(wire.at(-1)).not.toMatch(/[?&]q=/);
    expect(feed.reviews).toHaveLength(2);
    expect(feed.summary.count).toBe(2);
    expect(feed.config).toEqual(expect.any(Object));
  });

  it("reads the W1-C attribute rollups and filters by a filterable value (M9)", async () => {
    const rollups = await api.attributes(PRODUCT);
    const byKey = new Map(rollups.map((r) => [r.attributeKey, r]));
    expect(byKey.get("fit")).toMatchObject({ filterable: true, totalResponses: 1 });
    expect(byKey.get("fit")?.valueCounts).toContainEqual({ value: "True to size", count: 1 });
    expect(byKey.get("best-for")?.filterable).toBe(false);
    expect(byKey.get("comfort")?.averageScale).toBe(4);
    expect(wire.some((line) => line.includes(`/products/${PRODUCT}/attribute-summary`))).toBe(true);
  });

  it("reads the ratings batch the widgets badge with", async () => {
    const ratings = await api.ratingsBatch([PRODUCT, "prod-without-reviews"]);
    expect(ratings.get(PRODUCT)).toMatchObject({ count: 2, average: 4 });
    expect(ratings.get("prod-without-reviews")?.count ?? 0).toBe(0);
  });

  it("votes with { vote } and reads the counts back on the card (M3, M4)", async () => {
    const reviewId = published[0]!;
    expect(await api.vote(reviewId, "yes")).toEqual({ helpfulYesCount: 1, helpfulNoCount: 0 });
    const page = await api.productReviews(PRODUCT, { query: query(), limit: 10 });
    const card = page.reviews.find((r) => r.id === reviewId)!;
    expect([card.helpfulYesCount, card.helpfulNoCount]).toEqual([1, 0]);
  });

  it("reports with every reason the client offers, and the server takes each (M5)", async () => {
    const reviewId = published[1]!;
    for (const [reason] of REPORT_REASONS) {
      await expect(api.report(reviewId, reason)).resolves.toBeUndefined();
    }
    await expect(api.report(reviewId, "not-a-reason")).rejects.toMatchObject({ status: 400 });
  });
});
