// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { buildProductQaJsonLd } from "../src/index.ts";
import { createApi } from "../src/elements/api.ts";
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

  it("drops unsafe URLs and keeps https, same-origin paths and image data URIs", () => {
    expect(safeUrl("javascript:alert(1)", "link")).toBeNull();
    expect(safeUrl("//evil.example/x", "media")).toBeNull();
    expect(safeUrl("http://cdn.example/a.jpg", "image")).toBeNull();
    expect(safeUrl("data:text/html,<script>", "image")).toBeNull();
    expect(safeUrl("data:image/png;base64,AAAA", "media")).toBeNull();
    expect(safeUrl("data:image/png;base64,AAAA", "image")).toBe("data:image/png;base64,AAAA");
    expect(safeUrl("https://cdn.example/a.jpg", "image")).toBe("https://cdn.example/a.jpg");
    expect(safeUrl("/media/a.jpg", "media")).toBe("/media/a.jpg");
    expect(h("a", { href: "javascript:alert(1)" }).hasAttribute("href")).toBe(false);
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
        search: " fit ",
        attribute: { key: "fit", value: "Small" },
      },
      limit: 5,
      cursor: "5",
    });
    const sent = mock.calls[1]?.search;
    expect(Object.fromEntries(sent ?? [])).toEqual({
      limit: "5",
      cursor: "5",
      sort: "lowest_rating",
      rating: "2",
      q: "fit",
      attribute_key: "fit",
      attribute_value: "Small",
    });
    expect(page.summary.count).toBe(2);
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
    const review = await parsedReview({ helpfulCount: 3 });
    const votes: string[] = [];
    const card = reviewCard(review, {
      showVerified: true,
      showMedia: true,
      shape: "star",
      actions: {
        vote: async (_r, direction) => {
          votes.push(direction);
          return { helpfulCount: 10, unhelpfulCount: 0 };
        },
      },
    });
    const up = card.querySelector<HTMLButtonElement>("[part=vote-up]");
    up?.click();
    up?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(votes).toEqual(["up"]);
    expect(up?.textContent).toContain("10");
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
      actions: { vote: async () => ({ helpfulCount: 1, unhelpfulCount: 0 }) },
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

  it("restores focus to an opener the caller names", async () => {
    const review = await parsedReview({ media: photos(1) });
    const opener = document.createElement("button");
    document.body.append(opener);
    const box = openLightbox(mediaItems([review]), 0, { opener });
    box.close();
    expect(document.activeElement).toBe(opener);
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
