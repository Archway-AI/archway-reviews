// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildProductQaJsonLd } from "../src/index.ts";
import { createApi, REPORT_REASONS } from "../src/elements/api.ts";
import { requestRating } from "../src/elements/batch.ts";
import { reviewCard, resetVotes } from "../src/elements/card.ts";
import { h, safeUrl, stars } from "../src/elements/dom.ts";
import { openLightbox, type ArchwayMediaLightbox } from "../src/elements/lightbox.ts";
import { createMockApi, type MockReview } from "../src/elements/mock-api.ts";
import { DEFAULT_QUERY, mediaItems, toQaItem, type Review } from "../src/elements/types.ts";

const XSS = `<img src=x onerror="alert(1)"><script>alert(2)</script>`;

function mockReview(overrides: Partial<MockReview> = {}): MockReview {
  return {
    id: "r1",
    subjectKind: "product",
    productId: "p1",
    rating: 4,
    title: "Good",
    body: "Nice.",
    authorName: "Sam",
    verifiedBuyer: true,
    insiderLabel: null,
    incentiveDisclosed: false,
    submittedAt: "2026-12-01T10:00:00.000Z",
    replies: [],
    media: [],
    ...overrides,
  };
}

async function parsedReview(overrides: Partial<MockReview> = {}): Promise<Review> {
  const mock = createMockApi({ publicKey: "pk_test", reviews: [mockReview(overrides)] });
  const api = createApi({
    apiOrigin: "https://api.test",
    publicKey: "pk_test",
    fetchImpl: mock.fetch,
  });
  const page = await api.productReviews("p1", { query: DEFAULT_QUERY, limit: 10 });
  const review = page.reviews[0];
  if (!review) throw new Error("no review");
  return review;
}

const photos = (count: number) =>
  Array.from({ length: count }, (_, i) => ({
    id: `m${i + 1}`,
    kind: "image" as const,
    url: `https://cdn.example/${i + 1}.jpg`,
    width: 1,
    height: 1,
  }));

/** Presses a key on `target` the way a browser does: it bubbles out of shadow roots. */
function press(target: EventTarget, key: string): KeyboardEvent {
  const event = new KeyboardEvent("keydown", {
    key,
    bubbles: true,
    composed: true,
    cancelable: true,
  });
  target.dispatchEvent(event);
  return event;
}

afterEach(() => {
  document.body.replaceChildren();
  resetVotes();
});

describe("safe DOM builders", () => {
  it("renders untrusted text as text, never as markup", () => {
    const el = h("p", { title: XSS }, XSS);
    expect(el.textContent).toBe(XSS);
    expect(el.querySelector("img, script")).toBeNull();
    expect(el.getAttribute("title")).toBe(XSS);
  });

  it("keeps only https URLs and same-origin paths, never data: or blob:", () => {
    expect(safeUrl("javascript:alert(1)", "link")).toBeNull();
    expect(safeUrl("//evil.example/x", "media")).toBeNull();
    expect(safeUrl("/\\evil.example/x", "link")).toBeNull();
    expect(safeUrl("http://cdn.example/a.jpg", "image")).toBeNull();
    expect(safeUrl("data:text/html,<script>", "image")).toBeNull();
    expect(safeUrl("data:image/png;base64,AAAA", "media")).toBeNull();
    expect(safeUrl("data:image/png;base64,AAAA", "image")).toBeNull();
    expect(safeUrl("data:image/svg+xml,<svg onload=alert(1)>", "image")).toBeNull();
    expect(safeUrl("blob:https://shop.example/1", "image")).toBeNull();
    expect(safeUrl("https://cdn.example/a.jpg", "image")).toBe("https://cdn.example/a.jpg");
    expect(safeUrl("/media/a.jpg", "media")).toBe("/media/a.jpg");
    expect(h("a", { href: "javascript:alert(1)" }).hasAttribute("href")).toBe(false);
    expect(h("img", { src: "data:image/png;base64,AAAA" }).hasAttribute("src")).toBe(false);
  });

  it("allows blob: images only in the demo build", () => {
    vi.stubGlobal("__ARCHWAY_DEMO__", true);
    try {
      expect(safeUrl("blob:https://shop.example/1", "image")).toBe("blob:https://shop.example/1");
      expect(safeUrl("blob:https://shop.example/1", "link")).toBeNull();
      expect(safeUrl("blob:https://shop.example/1", "media")).toBeNull();
      expect(safeUrl("data:image/png;base64,AAAA", "image")).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
    expect(safeUrl("blob:https://shop.example/1", "image")).toBeNull();
  });

  it("checks https URLs without URL.canParse, which older Safari and Chrome lack", () => {
    const original = Object.getOwnPropertyDescriptor(URL, "canParse");
    Object.defineProperty(URL, "canParse", { value: undefined, configurable: true });
    try {
      expect(safeUrl("https://cdn.example/a.jpg", "image")).toBe("https://cdn.example/a.jpg");
      expect(safeUrl("https://[bad", "link")).toBeNull();
      expect(h("img", { src: "https://cdn.example/a.jpg" }).getAttribute("src")).toBe(
        "https://cdn.example/a.jpg",
      );
    } finally {
      if (original) Object.defineProperty(URL, "canParse", original);
      else delete (URL as { canParse?: unknown }).canParse;
    }
  });

  it("labels the visual stars for assistive tech", () => {
    const el = stars(4.5);
    expect(el.getAttribute("role")).toBe("img");
    expect(el.getAttribute("aria-label")).toBe("4.5 out of 5 stars");
    expect(el.querySelector<HTMLElement>(".ar-stars-fill")?.style.width).toBe("90%");
  });
});

describe("API client", () => {
  it("always sends the sort, sends other filters only when set, and parses the page", async () => {
    const mock = createMockApi({
      publicKey: "pk_test",
      reviews: [mockReview(), mockReview({ id: "r2", rating: 2, verifiedBuyer: false })],
    });
    const api = createApi({
      apiOrigin: "https://api.test/",
      publicKey: "pk_test",
      fetchImpl: mock.fetch,
    });

    await api.productReviews("p1", { query: DEFAULT_QUERY, limit: 5 });
    // FTC 16 CFR 465: the default order is named on the wire, never left to a server default.
    expect(Object.fromEntries(mock.calls[0]?.search ?? [])).toEqual({
      limit: "5",
      sort: "most_recent",
    });

    const page = await api.productReviews("p1", {
      query: {
        ...DEFAULT_QUERY,
        sort: "lowest_rating",
        rating: 2,
        withMedia: true,
        verifiedOnly: true,
        search: " fit ",
        attribute: { key: "fit", value: "Small" },
      },
      limit: 5,
      cursor: "5",
    });
    const sent = mock.calls[1]?.search;
    // The names and values `parseReviewQuery` in src/domain/review-query.ts reads.
    expect(Object.fromEntries(sent ?? [])).toEqual({
      limit: "5",
      cursor: "5",
      sort: "lowest_rating",
      rating: "2",
      withMedia: "true",
      verifiedOnly: "true",
      q: "fit",
      attributeKey: "fit",
      attributeValue: "Small",
    });
    expect(page.filteredCount).toBe(0);
    expect(page.summary.count).toBe(2);
  });

  it("never sends a search the API would refuse", async () => {
    const mock = createMockApi({ publicKey: "pk_test", reviews: [mockReview()] });
    const api = createApi({
      apiOrigin: "https://api.test",
      publicKey: "pk_test",
      fetchImpl: mock.fetch,
    });
    for (const search of ["a", " b ", "!!", "?!.", "x".repeat(101)]) {
      await api.productReviews("p1", { query: { ...DEFAULT_QUERY, search }, limit: 5 });
    }
    expect(mock.calls.map((c) => c.search.has("q"))).toEqual([false, false, false, false, false]);
    await api.productReviews("p1", { query: { ...DEFAULT_QUERY, search: "ok" }, limit: 5 });
    expect(mock.calls.at(-1)?.search.get("q")).toBe("ok");
  });

  it("never sends q to the review feed, which rejects it", async () => {
    const mock = createMockApi({ publicKey: "pk_test", reviews: [mockReview()] });
    const api = createApi({
      apiOrigin: "https://api.test",
      publicKey: "pk_test",
      fetchImpl: mock.fetch,
    });
    const page = await api.scopedReviews("all", {
      query: { ...DEFAULT_QUERY, search: "nice" },
      limit: 5,
    });
    expect(mock.calls[0]?.path).toBe("/v1/pk_test/reviews");
    expect(mock.calls[0]?.search.get("scope")).toBe("all");
    expect(mock.calls[0]?.search.has("q")).toBe(false);
    expect(page.reviews).toHaveLength(1);
    expect(page.summary).toEqual({
      count: 1,
      average: 4,
      histogram: { "1": 0, "2": 0, "3": 0, "4": 1, "5": 0 },
    });
  });

  it("parses filteredCount and the display config of a product page (M7)", async () => {
    const api = createApi({
      apiOrigin: "https://api.test",
      publicKey: "pk_test",
      fetchImpl: async () =>
        Response.json({
          reviews: [mockReview()],
          summary: { count: 9, average: 4.2, histogram: { "5": 4, "4": 5 } },
          filteredCount: 3,
          nextCursor: null,
          config: {
            pageSize: 6,
            showVerifiedBadge: false,
            showPhotos: false,
            richSnippetsProductJsonLd: false,
            theme: {},
          },
        }),
    });
    const page = await api.productReviews("p1", { query: DEFAULT_QUERY, limit: 5 });
    expect(page.filteredCount).toBe(3);
    expect(page.config).toEqual({
      pageSize: 6,
      showVerifiedBadge: false,
      showPhotos: false,
      richSnippetsProductJsonLd: false,
    });
  });

  it("drops malformed reviews instead of rendering them", async () => {
    const api = createApi({
      apiOrigin: "https://api.test",
      publicKey: "pk_test",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ reviews: [{ id: "bad" }, mockReview()], summary: {}, nextCursor: null }),
          { status: 200 },
        ),
    });
    const page = await api.productReviews("p1", { query: DEFAULT_QUERY, limit: 5 });
    expect(page.reviews.map((r) => r.id)).toEqual(["r1"]);
  });

  it("never turns an unmarked answer into a Verified Buyer (FTC)", async () => {
    const mock = createMockApi({
      publicKey: "pk_test",
      reviews: [],
      questions: {
        p1: [
          {
            id: "q1",
            body: "Does it fit?",
            answers: [
              { authorKind: "merchant", body: "Yes." },
              { authorKind: "verified_buyer", body: "Runs small." },
              { authorKind: "shopper", body: "Fine." },
              { authorKind: "stranger", body: "Odd kind." },
              { body: "No kind at all." },
            ],
          },
        ],
      },
    });
    const api = createApi({
      apiOrigin: "https://api.test",
      publicKey: "pk_test",
      fetchImpl: mock.fetch,
    });
    const [question] = await api.questions("p1");
    expect(question?.answers.map((a) => a.authorKind)).toEqual([
      "merchant",
      "verified_buyer",
      "shopper",
      "shopper",
      "shopper",
    ]);
    // The FAQPage helper reads only the answer text, so a shopper is never relabelled.
    const faq = toQaItem(question!);
    expect(JSON.stringify(faq)).toContain("Fine.");
    expect(buildProductQaJsonLd([faq])).toContain("No kind at all.");
  });

  it("treats a 404 on optional features as off", async () => {
    const mock = createMockApi({ publicKey: "pk_test", reviews: [] });
    const api = createApi({
      apiOrigin: "https://api.test",
      publicKey: "pk_test",
      fetchImpl: mock.fetch,
    });
    expect(await api.aiSummary("p1")).toBeNull();
    expect(await api.groupRollup("p1")).toBeNull();
    expect(await api.customQuestions("p1")).toEqual([]);
  });

  it("votes with { vote } and reports with an ABUSE_REASONS reason (M3, M4, M5)", async () => {
    const mock = createMockApi({
      publicKey: "pk_test",
      reviews: [mockReview({ helpfulYesCount: 2, helpfulNoCount: 1 })],
    });
    const api = createApi({
      apiOrigin: "https://api.test",
      publicKey: "pk_test",
      fetchImpl: mock.fetch,
    });
    expect(await api.vote("r1", "no")).toEqual({ helpfulYesCount: 2, helpfulNoCount: 2 });
    expect(mock.calls[0]?.body).toEqual({ vote: "no" });
    expect(REPORT_REASONS.map(([reason]) => reason)).toEqual([
      "spam",
      "abusive",
      "personal_info",
      "fake",
      "unrelated",
    ]);
    for (const [reason] of REPORT_REASONS) await api.report("r1", reason);
    expect(mock.calls.slice(1).map((c) => c.body)).toEqual(
      REPORT_REASONS.map(([reason]) => ({ reason })),
    );
  });

  it("reads W1-C attribute rollups and falls back to /attributes when there are none (M9)", async () => {
    const rollups = {
      p1: [
        {
          attributeKey: "fit",
          label: "Fit",
          kind: "scale_1_5",
          totalResponses: 4,
          averageScale: 2.5,
          scaleLabels: { low: "Small", mid: "True", high: "Large" },
          scaleHistogram: [1, 1, 1, 0, 1],
        },
        {
          attributeKey: "used_with",
          label: "Used with",
          kind: "multi_choice",
          totalResponses: 2,
          averageScale: null,
          optionCounts: [
            { option: "Toner", count: 2 },
            { option: "Mask", count: 1 },
          ],
        },
        { attributeKey: "unanswered", label: "Nobody", kind: "single_choice", totalResponses: 0 },
      ],
    };
    const legacy = {
      p2: [
        {
          attributeKey: "fit",
          label: "Fit",
          totalResponses: 3,
          averageScale: null,
          valueCounts: [{ value: "Small", count: 3 }],
        },
      ],
    };
    const mock = createMockApi({
      publicKey: "pk_test",
      reviews: [],
      attributeRollups: rollups,
      attributes: legacy,
    });
    const api = createApi({
      apiOrigin: "https://api.test",
      publicKey: "pk_test",
      fetchImpl: mock.fetch,
    });

    expect(await api.attributes("p1")).toEqual([
      {
        attributeKey: "fit",
        label: "Fit",
        totalResponses: 4,
        averageScale: 2.5,
        valueCounts: [
          { value: "Small", count: 1 },
          { value: "Small – True", count: 1 },
          { value: "True", count: 1 },
          { value: "True – Large", count: 0 },
          { value: "Large", count: 1 },
        ],
        filterable: true,
      },
      {
        attributeKey: "used_with",
        label: "Used with",
        totalResponses: 2,
        averageScale: null,
        valueCounts: [
          { value: "Toner", count: 2 },
          { value: "Mask", count: 1 },
        ],
        filterable: false,
      },
    ]);
    expect(mock.calls.map((c) => c.path.split("/").at(-1))).toEqual(["attribute-summary"]);

    // p2 has no rollups (404), so the client asks the legacy route.
    const fallback = await api.attributes("p2");
    expect(fallback.map((a) => [a.attributeKey, a.valueCounts])).toEqual([
      ["fit", [{ value: "Small", count: 3 }]],
    ]);
    expect(mock.calls.slice(1).map((c) => c.path.split("/").at(-1))).toEqual([
      "attribute-summary",
      "attributes",
    ]);
  });

  it("parses each W1-C custom question kind and drops ones it cannot render (M8)", async () => {
    const api = createApi({
      apiOrigin: "https://api.test",
      publicKey: "pk_test",
      fetchImpl: async () =>
        Response.json({
          productId: "p1",
          questions: [
            {
              attributeKey: "fit",
              label: "Fit",
              helpText: "",
              kind: "scale_1_5",
              required: true,
              lowLabel: "Small",
              midLabel: "True",
              highLabel: "Large",
              options: [],
              maxSelections: null,
              displayOnReviewCard: true,
            },
            {
              attributeKey: "used_with",
              label: "Used with",
              helpText: "Pick any",
              kind: "multi_choice",
              required: false,
              options: ["Toner", "Mask", "Oil"],
              maxSelections: 2,
            },
            { attributeKey: "skin", label: "Skin", kind: "profile_attribute", options: ["Dry"] },
            { attributeKey: "size", label: "Size", kind: "single_choice", options: ["S", "M"] },
            { attributeKey: "empty", label: "Empty", kind: "single_choice", options: [] },
            { attributeKey: "free", label: "Free text", kind: "text" },
          ],
        }),
    });
    expect(await api.customQuestions("p1")).toEqual([
      {
        attributeKey: "fit",
        label: "Fit",
        helpText: null,
        required: true,
        kind: "scale_1_5",
        lowLabel: "Small",
        midLabel: "True",
        highLabel: "Large",
      },
      {
        attributeKey: "used_with",
        label: "Used with",
        helpText: "Pick any",
        required: false,
        kind: "multi_choice",
        options: ["Toner", "Mask", "Oil"],
        maxSelections: 2,
      },
      {
        attributeKey: "skin",
        label: "Skin",
        helpText: null,
        required: false,
        kind: "profile_attribute",
        options: ["Dry"],
      },
      {
        attributeKey: "size",
        label: "Size",
        helpText: null,
        required: false,
        kind: "single_choice",
        options: ["S", "M"],
      },
    ]);
  });

  it("submits customAnswers, then uploads media with the review's upload token (M10)", async () => {
    const mock = createMockApi({ publicKey: "pk_test", reviews: [] });
    const api = createApi({
      apiOrigin: "https://api.test",
      publicKey: "pk_test",
      fetchImpl: mock.fetch,
    });
    const base = {
      productId: "p1",
      rating: 5 as const,
      title: null,
      body: "Lovely.",
      authorDisplayName: "Sam",
      email: "sam@example.com",
      website: "",
    };
    const plain = await api.submitReview({ ...base, customAnswers: {} });
    expect(mock.calls[0]?.body).not.toHaveProperty("customAnswers");
    expect(plain.state).toBe("pending");

    const result = await api.submitReview({
      ...base,
      customAnswers: { fit: 4, size: "M", used_with: ["Toner", "Mask"] },
    });
    expect(mock.calls[1]?.body).toMatchObject({
      customAnswers: { fit: 4, size: "M", used_with: ["Toner", "Mask"] },
    });
    expect(result.reviewId).toBeTruthy();
    expect(result.uploadToken).toBeTruthy();

    const file = new File(["x"], "a.jpg", { type: "image/jpeg" });
    await api.uploadReviewMedia(result.reviewId!, file, result.uploadToken);
    expect(mock.calls[2]?.path).toBe(`/v1/pk_test/reviews/${result.reviewId}/media`);
    expect(mock.uploads.at(-1)?.uploadToken).toBe(result.uploadToken);
    await expect(api.uploadReviewMedia(result.reviewId!, file, "wrong")).rejects.toMatchObject({
      status: 401,
    });
  });

  it("leaves a blank name or email out of a question (W1-A gate)", async () => {
    const mock = createMockApi({ publicKey: "pk_test", reviews: [] });
    const api = createApi({
      apiOrigin: "https://api.test",
      publicKey: "pk_test",
      fetchImpl: mock.fetch,
    });
    await api.askQuestion("p1", {
      body: "Does it run small?",
      authorDisplayName: "",
      email: "",
      website: "",
    });
    expect(mock.calls[0]?.body).toEqual({ body: "Does it run small?", website: "" });
  });

  it.each([
    "",
    "<html>Intercepted</html>",
    "{}",
    '{"state":"pending"}',
    '{"id":" ","state":"pending"}',
    '{"id":"one","state":"published"}',
  ])("rejects an incomplete question acknowledgment %s", async (response) => {
    const api = createApi({
      apiOrigin: "https://api.test",
      publicKey: "pk_test",
      fetchImpl: (async () => new Response(response, { status: 201 })) as typeof fetch,
    });
    await expect(
      api.askQuestion("p1", {
        body: "Is this washable?",
        email: "",
        authorDisplayName: "",
        website: "",
      }),
    ).rejects.toThrow();
  });

  it("accepts the silent honeypot response without requiring a public receipt", async () => {
    const api = createApi({
      apiOrigin: "https://api.test",
      publicKey: "pk_test",
      fetchImpl: (async () => new Response('{"accepted":true}', { status: 202 })) as typeof fetch,
    });
    await expect(
      api.askQuestion("p1", {
        body: "Is this washable?",
        email: "",
        authorDisplayName: "",
        website: "spam",
      }),
    ).resolves.toBeUndefined();
  });

  it("dates a question from submittedAt, else publishedAt", async () => {
    const mock = createMockApi({
      publicKey: "pk_test",
      reviews: [],
      questions: {
        p1: [
          { id: "q1", body: "One?", submittedAt: "2026-11-02T00:00:00.000Z", answers: [] },
          { id: "q2", body: "Two?", publishedAt: "2026-11-03T00:00:00.000Z", answers: [] },
        ],
      },
    });
    const api = createApi({
      apiOrigin: "https://api.test",
      publicKey: "pk_test",
      fetchImpl: mock.fetch,
    });
    expect((await api.questions("p1")).map((q) => q.submittedAt)).toEqual([
      "2026-11-02T00:00:00.000Z",
      "2026-11-03T00:00:00.000Z",
    ]);
  });
});

describe("collection-page rating batch", () => {
  it("merges every badge request in one task into one HTTP call", async () => {
    const mock = createMockApi({
      publicKey: "pk_test",
      reviews: [mockReview()],
      extraRatings: { p2: { count: 7, average: 4.2 } },
    });
    const api = createApi({
      apiOrigin: "https://api.test",
      publicKey: "pk_test",
      fetchImpl: mock.fetch,
    });
    const ids = Array.from({ length: 48 }, (_, i) => `p${i + 1}`);
    const results = await Promise.all(ids.map((id) => requestRating(api, id)));
    expect(mock.calls).toHaveLength(1);
    expect(mock.calls[0]?.path).toBe("/v1/pk_test/products/ratings-batch");
    expect(mock.calls[0]?.body).toEqual({ productIds: ids });
    expect(results[0]).toEqual({ count: 1, average: 4 });
    expect(results[1]).toEqual({ count: 7, average: 4.2 });
    expect(results[47]).toEqual({ count: 0, average: null });
  });
});

describe("review card", () => {
  it("always shows insider and incentive disclosures, even with the verified badge off", async () => {
    const review = await parsedReview({ insiderLabel: "Employee", incentiveDisclosed: true });
    const card = reviewCard(review, { showVerified: false, showMedia: true, shape: "star" });
    expect(card.textContent).toContain("Employee");
    expect(card.textContent).toContain("Incentivized Review");
    expect(card.textContent).not.toContain("Verified Buyer");
    expect(
      reviewCard(review, { showVerified: true, showMedia: true, shape: "star" }).textContent,
    ).toContain("Verified Buyer");
  });

  it("escapes every review field", async () => {
    const review = await parsedReview({
      title: XSS,
      body: XSS,
      authorName: XSS,
      insiderLabel: XSS,
    });
    const card = reviewCard(review, { showVerified: true, showMedia: true, shape: "star" });
    expect(card.querySelector("script, img[src=x]")).toBeNull();
    expect(card.textContent).toContain(XSS);
  });

  it("votes once, updates the count from the API and disables both buttons", async () => {
    const review = await parsedReview({ helpfulYesCount: 3, helpfulNoCount: 2 });
    expect(review).toMatchObject({ helpfulYesCount: 3, helpfulNoCount: 2 });
    const votes: string[] = [];
    const card = reviewCard(review, {
      showVerified: true,
      showMedia: true,
      shape: "star",
      actions: {
        vote: async (_r, vote) => {
          votes.push(vote);
          return { helpfulYesCount: 10, helpfulNoCount: 4 };
        },
      },
    });
    const up = card.querySelector<HTMLButtonElement>("[part=vote-up]");
    expect(up?.textContent).toBe("3");
    expect(card.querySelector("[part=vote-down]")?.textContent).toBe("2");
    up?.click();
    expect(up?.textContent).toBe("4");
    up?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(votes).toEqual(["yes"]);
    expect(up?.textContent).toContain("10");
    expect(card.querySelector("[part=vote-down]")?.textContent).toBe("4");
    expect(up?.getAttribute("aria-pressed")).toBe("true");
    expect(card.querySelector<HTMLButtonElement>("[part=vote-down]")?.disabled).toBe(false);
    expect(
      card.querySelector<HTMLButtonElement>("[part=vote-down]")?.getAttribute("aria-disabled"),
    ).toBe("true");
  });

  it("keeps keyboard focus on a vote button after voting", async () => {
    const review = await parsedReview();
    const card = reviewCard(review, {
      showVerified: true,
      showMedia: true,
      shape: "star",
      actions: { vote: async () => ({ helpfulYesCount: 1, helpfulNoCount: 0 }) },
    });
    document.body.append(card);
    const up = card.querySelector<HTMLButtonElement>("[part=vote-up]")!;
    up.focus();
    up.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(up.disabled).toBe(false);
    expect(up.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(up);
  });
});

describe("<archway-media-lightbox>", () => {
  it("opens, steps with the arrow keys, closes on Escape and returns focus", async () => {
    const review = await parsedReview({
      media: [
        { id: "m1", kind: "image", url: "https://cdn.example/1.jpg", width: 1, height: 1 },
        { id: "m2", kind: "image", url: "https://cdn.example/2.jpg", width: 1, height: 1 },
      ],
      insiderLabel: "Affiliated",
    });
    const opener = document.createElement("button");
    document.body.append(opener);
    opener.focus();
    const box: ArchwayMediaLightbox = openLightbox(mediaItems([review]), 0);
    const root = box.shadowRoot!;
    expect(root.querySelector("[role=dialog]")?.getAttribute("aria-modal")).toBe("true");
    expect(root.textContent).toContain("Affiliated");
    expect(root.querySelector("img")?.getAttribute("src")).toBe("https://cdn.example/1.jpg");

    document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" }));
    expect(root.querySelector("img")?.getAttribute("src")).toBe("https://cdn.example/2.jpg");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" }));
    expect(box.currentIndex).toBe(0);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft" }));
    expect(box.currentIndex).toBe(1);

    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(box.isOpen).toBe(false);
    expect(root.querySelector("[role=dialog]")).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it("returns focus to a button inside a shadow root and carries the theme over", async () => {
    const review = await parsedReview({ media: photos(2) });
    const host = document.createElement("archway-test-host");
    host.setAttribute("theme", "dark");
    const inside = document.createElement("button");
    host.attachShadow({ mode: "open" }).append(inside);
    const plain = document.createElement("button");
    document.body.append(host, plain);

    inside.focus();
    expect(document.activeElement).toBe(host);
    const box = openLightbox(mediaItems([review]), 0);
    expect(box.getAttribute("theme")).toBe("dark");
    box.close();
    expect(host.shadowRoot!.activeElement).toBe(inside);

    plain.focus();
    openLightbox(mediaItems([review]), 0);
    expect(box.hasAttribute("theme")).toBe(false);
    box.close();
    expect(document.activeElement).toBe(plain);
  });

  it("keeps focus in the gallery when a new photo replaces a focused disclosure", async () => {
    const review = await parsedReview({ media: photos(2), insiderLabel: "Affiliated" });
    const box = openLightbox(mediaItems([review]), 0);
    const root = box.shadowRoot!;
    const summary = root.querySelector("summary")!;
    summary.focus();
    expect(root.activeElement).toBe(summary);
    press(summary, "ArrowRight");
    expect(root.activeElement).toBe(root.querySelector(".ar-lb-next"));
    const close = root.querySelector<HTMLButtonElement>(".ar-lb-close")!;
    close.focus();
    press(close, "ArrowLeft");
    expect(root.activeElement).toBe(close);
    box.close();
  });

  it("restores focus to an opener the caller names", async () => {
    const review = await parsedReview({ media: photos(1) });
    const opener = document.createElement("button");
    document.body.append(opener);
    const box = openLightbox(mediaItems([review]), 0, { opener });
    box.close();
    expect(document.activeElement).toBe(opener);
  });

  it.each([
    [false, false, []],
    [false, true, ["video/mp4"]],
    [true, false, ["application/vnd.apple.mpegurl"]],
    [true, true, ["application/vnd.apple.mpegurl", "video/mp4"]],
  ] as const)(
    "uses only offered video sources (native HLS %s, distinct MP4 %s)",
    async (native, fallback, expected) => {
      const playbackUrl = "https://cdn.example/stream.m3u8";
      const url = fallback ? "https://cdn.example/movie.mp4" : playbackUrl;
      const review = await parsedReview({
        media: [{ id: "v1", kind: "video", url, playbackUrl, width: 640, height: 360 }],
      });
      const support = vi
        .spyOn(HTMLMediaElement.prototype, "canPlayType")
        .mockReturnValue(native ? "maybe" : "");
      try {
        const box = openLightbox(mediaItems([review]), 0, { selection: "Store picks" });
        const root = box.shadowRoot!;
        const sources = Array.from(root.querySelectorAll("source"));
        expect(sources.map((source) => source.type)).toEqual(expected);
        expect(sources.map((source) => source.src)).toEqual(
          expected.map((type) => (type === "video/mp4" ? url : playbackUrl)),
        );
        expect(root.querySelector("[part=selection]")?.textContent).toBe("Store picks");
        expect(!!root.querySelector("video")).toBe(expected.length > 0);
        expect(!!root.querySelector("[part=media-unavailable]")).toBe(!expected.length);
        if (sources.length > 1) {
          sources[0]!.dispatchEvent(new Event("error"));
          expect(root.querySelector("video")).not.toBeNull();
        }
        if (sources.length) {
          sources.at(-1)!.dispatchEvent(new Event("error"));
          expect(root.querySelector("video")).toBeNull();
          expect(root.querySelector("[part=media-unavailable]")?.textContent).toContain(
            "unavailable",
          );
        }
        box.close();
      } finally {
        support.mockRestore();
      }
    },
  );

  it("ignores errors from a previous slide and handles a decoder failure on the active one", async () => {
    const review = await parsedReview({
      media: [
        { id: "v1", kind: "video", url: "https://cdn.example/v.mp4", width: 1, height: 1 },
        ...photos(1),
      ],
    });
    const box = openLightbox(mediaItems([review]), 0);
    const root = box.shadowRoot!;
    const stale = root.querySelector("video")!;
    box.go(1);
    const next = root.querySelector<HTMLButtonElement>(".ar-lb-next")!;
    next.focus();
    stale.dispatchEvent(new Event("error"));
    expect(root.activeElement).toBe(next);
    expect(root.querySelector("img")).not.toBeNull();
    expect(root.querySelector("[part=media-unavailable]")).toBeNull();
    box.go(-1);
    const playing = root.querySelector("video")!;
    playing.focus();
    expect(root.activeElement).toBe(playing);
    playing.dispatchEvent(new Event("error"));
    expect(root.activeElement).toBe(root.querySelector(".ar-lb-close"));
    expect(root.querySelector("video")).toBeNull();
    expect(root.querySelector("[part=media-unavailable]")?.textContent).toContain("unavailable");
    box.close();
  });

  it("leaves the arrow keys to a focused video so keyboard users can seek", async () => {
    const review = await parsedReview({
      media: [
        { id: "v1", kind: "video", url: "https://cdn.example/1.mp4", width: 1, height: 1 },
        ...photos(1),
      ],
    });
    const box = openLightbox(mediaItems([review]), 0);
    const video = box.shadowRoot!.querySelector("video")!;
    const onVideo = press(video, "ArrowRight");
    expect(onVideo.defaultPrevented).toBe(false);
    expect(box.currentIndex).toBe(0);

    const onButton = press(box.shadowRoot!.querySelector(".ar-lb-close")!, "ArrowRight");
    expect(onButton.defaultPrevented).toBe(true);
    expect(box.currentIndex).toBe(1);
  });

  it("keeps one live counter and the focused Next button while stepping", async () => {
    const review = await parsedReview({ media: photos(3) });
    const box = openLightbox(mediaItems([review]), 0);
    const root = box.shadowRoot!;
    const counter = root.querySelector("[aria-live]")!;
    expect(counter.textContent).toBe("1 / 3");
    const next = root.querySelector<HTMLButtonElement>(".ar-lb-next")!;
    next.focus();
    next.click();
    expect(root.querySelectorAll("[aria-live]")).toHaveLength(1);
    expect(root.querySelector("[aria-live]")).toBe(counter);
    expect(counter.textContent).toBe("2 / 3");
    expect(root.querySelector("img")?.getAttribute("src")).toBe("https://cdn.example/2.jpg");
    expect(root.activeElement).toBe(next);
    root.querySelector<HTMLButtonElement>(".ar-lb-prev")!.click();
    expect(counter.textContent).toBe("1 / 3");
    expect(root.querySelector(".ar-lb-next")).toBe(next);
  });
});
