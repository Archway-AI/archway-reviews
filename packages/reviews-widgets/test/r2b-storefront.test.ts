// @vitest-environment happy-dom
// Round 2 storefront fixes: product-family reviews in the real `/group-reviews` shape, progressive
// first render, JSON-LD keyed to the product load, deep links beyond page 1, the merchant heading,
// scroll lock, read timeouts and the forms-chunk fallback.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStorefrontApi, parseSharedReview, READ_TIMEOUT_MS } from "../src/elements/api.ts";
import { ArchwayElement, define } from "../src/elements/base.ts";
import { resetVotes } from "../src/elements/card.ts";
import { FLOATING_TAB_TAG, ArchwayFloatingTab } from "../src/elements/floating-tab.ts";
import { openLightbox } from "../src/elements/lightbox.ts";
import {
  createMockApi,
  type MockApi,
  type MockFixtures,
  type MockReview,
} from "../src/elements/mock-api.ts";
import { ArchwayReviews, REVIEWS_TAG } from "../src/elements/reviews.ts";
import { DEFAULT_QUERY, mediaItems, type MediaItem } from "../src/elements/types.ts";

function review(id: string, overrides: Partial<MockReview> = {}): MockReview {
  return {
    id,
    subjectKind: "product",
    productId: "p1",
    rating: 4,
    title: `Title ${id}`,
    body: `Body ${id}`,
    authorName: "Sam",
    verifiedBuyer: true,
    insiderLabel: null,
    incentiveDisclosed: false,
    submittedAt: `2026-12-${String(30 - Number(id.replace(/\D/g, "") || 0)).padStart(2, "0")}T10:00:00.000Z`,
    replies: [],
    media: [],
    ...overrides,
  };
}

/** One row exactly as `GET /v1/public/:pk/products/:id/group-reviews` returns it. */
const SERVER_ROW = {
  id: "shared-1",
  sourceProductId: "p-blue",
  isSharedFromSibling: true,
  isCrossStoreShare: false,
  rating: 5,
  title: "Same mug, blue",
  body: "Holds heat well.",
  authorDisplayName: "Rin",
  verifiedBuyer: true,
  insiderLabel: "Employee of this brand",
  incentiveDisclosed: true,
  incentiveDisclosure: "Received free product in exchange for an honest review",
  publishedAt: "2026-11-02T09:30:00.000Z",
};

const ROLLUP = {
  publishedCount: 9,
  verifiedCount: 5,
  averageRating: 4.5,
  groupKeys: ["mugs"],
  includesCrossStoreShares: false,
};

const wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check: () => boolean, label = "condition"): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await wait(10);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

let mock: MockApi;

function setup(fixtures: Partial<MockFixtures> = {}, fetchImpl?: typeof fetch) {
  mock = createMockApi({
    publicKey: "pk_test",
    reviews: [review("r1"), review("r2"), review("r3")],
    ...fixtures,
  });
  ArchwayElement.defaults = {
    publicKey: "pk_test",
    apiOrigin: "https://api.test",
    fetchImpl: fetchImpl ?? mock.fetch,
  };
}

/** A fetch that holds every request whose path ends with `suffix` until `release()`. */
function gated(suffix: string) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (new URL(String(input)).pathname.endsWith(suffix)) await gate;
    return mock.fetch(input, init);
  }) as typeof fetch;
  return { fetchImpl, release };
}

function mountHub(attrs: Record<string, string> = {}): ArchwayReviews {
  const el = document.createElement(REVIEWS_TAG) as ArchwayReviews;
  el.setAttribute("product-id", "p1");
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  document.body.append(el);
  return el;
}

async function ready(attrs: Record<string, string> = {}): Promise<ArchwayReviews> {
  const el = mountHub(attrs);
  await until(() => !!el.shadowRoot?.querySelector(".ar-hub"), "first load");
  return el;
}

const q = <T extends Element = HTMLElement>(el: Element, sel: string) =>
  el.shadowRoot!.querySelector<T>(sel);
const qa = (el: Element, sel: string) => Array.from(el.shadowRoot!.querySelectorAll(sel));
const button = (el: Element, text: string) =>
  qa(el, "button").find((b) => b.textContent?.trim() === text) as HTMLButtonElement | undefined;
const cardIds = (el: Element) => qa(el, ".ar-card").map((c) => c.id);

beforeEach(() => {
  define(REVIEWS_TAG, ArchwayReviews);
  define(FLOATING_TAB_TAG, ArchwayFloatingTab);
});

afterEach(() => {
  document.body.replaceChildren();
  location.hash = "";
  resetVotes();
  vi.restoreAllMocks();
});

describe("product-family reviews", () => {
  it("maps the real /group-reviews row: publishedAt, authorDisplayName and sourceProductId", () => {
    expect(parseSharedReview(SERVER_ROW)).toEqual({
      id: "shared-1",
      subjectKind: "product",
      productId: "p-blue",
      productTitle: null,
      productUrl: null,
      rating: 5,
      title: "Same mug, blue",
      body: "Holds heat well.",
      authorName: "Rin",
      verifiedBuyer: true,
      insiderLabel: "Employee of this brand",
      incentiveDisclosed: true,
      incentiveText: "Received free product in exchange for an honest review",
      submittedAt: "2026-11-02T09:30:00.000Z",
      replies: [],
      media: [],
      reviewerAttributes: [],
      helpfulYesCount: 0,
      helpfulNoCount: 0,
    });
    // Product title, media and attributes read as on a direct review when a row carries them.
    const rich = parseSharedReview({
      ...SERVER_ROW,
      productTitle: "Blue mug",
      media: [{ id: "m1", kind: "image", url: "https://cdn.example/m.jpg" }],
      attributes: [{ label: "Fit", valueText: "True to size" }],
    });
    expect(rich?.productTitle).toBe("Blue mug");
    expect(rich?.media.map((m) => m.id)).toEqual(["m1"]);
    expect(rich?.reviewerAttributes).toEqual([{ label: "Fit", value: "True to size" }]);
    expect(parseSharedReview({ ...SERVER_ROW, publishedAt: null })).toBeNull();
  });

  it("shows the family after the list, with disclosures, and drops them on a filter change", async () => {
    setup({ groupRollups: { p1: ROLLUP }, groupReviews: { p1: [SERVER_ROW] } });
    const el = await ready();
    await until(() => !!button(el, "Show reviews from this product family"), "family button");
    button(el, "Show reviews from this product family")!.click();
    await until(() => cardIds(el).includes("review-shared-1"), "family card");
    expect(cardIds(el)).toEqual(["review-r1", "review-r2", "review-r3", "review-shared-1"]);
    const card = q(el, "#review-shared-1")!;
    expect(card.textContent).toContain("Rin");
    expect(card.textContent).toContain("Employee of this brand");
    expect(card.querySelector("time")?.getAttribute("datetime")).toBe(SERVER_ROW.publishedAt);
    expect(button(el, "Show reviews from this product family")).toBeUndefined();

    button(el, "Verified buyers")!.click();
    await until(() => cardIds(el).length === 3, "filtered list");
    expect(cardIds(el)).not.toContain("review-shared-1");
    // The family is offered again for the new filters.
    expect(button(el, "Show reviews from this product family")).toBeDefined();
  });

  it("offers a retry when the family fails to load, and loads on retry", async () => {
    let fail = true;
    setup({ groupRollups: { p1: ROLLUP }, groupReviews: { p1: [SERVER_ROW] } }, (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) =>
      fail && String(input).includes("/group-reviews")
        ? new Response("{}", { status: 500 })
        : mock.fetch(input, init)) as typeof fetch);
    const el = await ready();
    await until(() => !!button(el, "Show reviews from this product family"), "family button");
    button(el, "Show reviews from this product family")!.click();
    await until(() => !!q(el, ".ar-error"), "retry notice");
    expect(q(el, ".ar-error")!.getAttribute("role")).toBe("alert");
    expect(q(el, ".ar-error")!.textContent).toContain("product family could not load");
    fail = false;
    (q(el, ".ar-error button") as HTMLButtonElement).click();
    await until(() => cardIds(el).includes("review-shared-1"), "family after retry");
    expect(q(el, ".ar-error")).toBeNull();
  });
});

describe("progressive first render", () => {
  it("shows the first page while an optional section hangs, then fills it in", async () => {
    const { fetchImpl, release } = gated("/summary-ai");
    setup(
      {
        aiSummaries: {
          p1: {
            summaryText: "Warm and sturdy.",
            sourceReviewCount: 3,
            minRatingSeen: 4,
            maxRatingSeen: 4,
            positiveThemes: [],
            criticalThemes: [],
          },
        },
      },
      fetchImpl,
    );
    const el = await ready();
    expect(cardIds(el)).toHaveLength(3);
    expect(q(el, "[part=ai-summary]")).toBeNull();
    release();
    await until(() => !!q(el, "[part=ai-summary]"), "AI summary");
    expect(q(el, "[part=ai-summary]")!.textContent).toContain("Warm and sturdy.");
  });

  it("builds the Q&A panel from questions that arrive after the first page", async () => {
    const { fetchImpl, release } = gated("/qa");
    setup(
      {
        questions: {
          p1: [{ id: "q1", body: "Oven safe?", authorDisplayName: null, answers: [] }],
        },
      },
      fetchImpl,
    );
    const el = await ready();
    expect(q(el, "#ar-panel-qa")).toBeNull();
    release();
    await until(() => !!q(el, "#ar-panel-qa"), "Q&A panel");
    expect(q(el, "#ar-panel-qa")!.textContent).toContain("Oven safe?");
    expect(q(el, "#ar-panel-qa")!.getAttribute("aria-label")).toMatch(/\(1\)$/);
  });

  it("still offers Ask a question when the questions fail to load", async () => {
    setup({}, (async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).endsWith("/qa")
        ? new Response("{}", { status: 500 })
        : mock.fetch(input, init)) as typeof fetch);
    const el = await ready();
    await until(() => !!q(el, "#ar-panel-qa"), "Q&A panel");
    expect(button(el, "Ask a question")).toBeDefined();
  });

  it("aborts a read after READ_TIMEOUT_MS, but never a post", async () => {
    const signals: (AbortSignal | null | undefined)[] = [];
    const api = createStorefrontApi({
      apiOrigin: "https://api.test",
      publicKey: "pk_test",
      fetchImpl: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        signals.push(init?.signal);
        return Response.json({ helpfulYesCount: 1, helpfulNoCount: 0 });
      }) as typeof fetch,
    });
    const timeout = vi.spyOn(AbortSignal, "timeout");
    await api.topics("p1");
    await api.vote("r1", "yes");
    expect(timeout).toHaveBeenCalledWith(READ_TIMEOUT_MS);
    expect(READ_TIMEOUT_MS).toBe(8000);
    expect(signals[0]).toBeInstanceOf(AbortSignal);
    expect(signals[1]).toBeNull();
  });
});

describe("structured data", () => {
  it("still adds the unfiltered JSON-LD when the shopper sorts before the questions arrive", async () => {
    const { fetchImpl, release } = gated("/qa");
    setup(
      {
        questions: {
          p1: [
            {
              id: "q1",
              body: "Dishwasher safe?",
              authorDisplayName: null,
              answers: [{ authorKind: "merchant", authorDisplayName: null, body: "Yes." }],
            },
          ],
        },
      },
      fetchImpl,
    );
    const el = await ready({
      jsonld: "",
      "product-name": "Mug",
      "product-url": "https://shop.example/mug",
    });
    const sort = q<HTMLSelectElement>(el, "[aria-label='Sort reviews']")!;
    sort.value = "lowest_rating";
    sort.dispatchEvent(new Event("change"));
    q<HTMLButtonElement>(el, "[data-k=verified]")!.click();
    await wait(30);
    release();
    await until(() => el.querySelectorAll("script[type='application/ld+json']").length === 2);
    const [product, faq] = Array.from(
      el.querySelectorAll("script[type='application/ld+json']"),
      (s) => JSON.parse(s.textContent!),
    );
    expect(product.review.map((r: { name: string }) => r.name)).toEqual([
      "Title r1",
      "Title r2",
      "Title r3",
    ]);
    expect(faq.mainEntity[0].acceptedAnswer).toEqual({ "@type": "Answer", text: "Yes." });
  });
});

const many = () => Array.from({ length: 6 }, (_, i) => review(`r${i + 1}`));

describe("#review-<id> deep links", () => {
  it("fetches a review beyond page 1, shows it first, highlighted, and scrolls to it", async () => {
    const scrolled: string[] = [];
    vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(function (
      this: HTMLElement,
    ) {
      scrolled.push(this.id);
    });
    setup({ reviews: many() });
    location.hash = "#review-r6";
    await wait();
    const el = await ready({ "page-size": "2" });
    await until(() => scrolled.includes("review-r6"), "scroll");
    expect(mock.calls.some((c) => c.path === "/v1/pk_test/reviews/r6")).toBe(true);
    expect(cardIds(el)).toEqual(["review-r6", "review-r1", "review-r2"]);
    expect(q(el, "#review-r6")!.hasAttribute("data-linked")).toBe(true);
  });

  it("follows hashchange, ignores another product's review, and stops listening when removed", async () => {
    setup({ reviews: [...many(), review("other", { productId: "p2" })] });
    const el = await ready({ "page-size": "2", telemetry: "false" });
    location.hash = "#review-other";
    await wait(40);
    expect(mock.calls.some((c) => c.path === "/v1/pk_test/reviews/other")).toBe(true);
    expect(cardIds(el)).toEqual(["review-r1", "review-r2"]);

    location.hash = "#review-r5";
    await until(() => cardIds(el)[0] === "review-r5", "hashchange");

    el.remove();
    // Another test's element may still flush its telemetry batch here, so count reads only.
    const reads = () => mock.calls.filter((c) => c.path !== "/v1/pk_test/telemetry").length;
    const before = reads();
    location.hash = "#review-r4";
    await wait(40);
    expect(mock.calls.some((c) => c.path === "/v1/pk_test/reviews/r4")).toBe(false);
    expect(reads()).toBe(before);
  });
});

describe("ESM openLightbox", () => {
  it("opens at once for npm callers and returns a handle that closes it", async () => {
    const { openLightbox: esmOpen } = await import("../src/elements/index.ts");
    const items = mediaItems([
      (
        await createStorefrontApi({
          apiOrigin: "https://api.test",
          publicKey: "pk_test",
          fetchImpl: createMockApi({
            publicKey: "pk_test",
            reviews: [
              review("r1", {
                media: [
                  { id: "m", kind: "image", url: "https://cdn.example/m.jpg", width: 1, height: 1 },
                ],
              }),
            ],
          }).fetch,
        }).productReviews("p1", { query: DEFAULT_QUERY, limit: 1 })
      ).reviews[0]!,
    ]);
    const handle = esmOpen(items, 0);
    expect(handle.isOpen).toBe(true);
    handle.close();
    expect(handle.isOpen).toBe(false);
  });
});

describe("merchant heading", () => {
  it("keeps the theme block's heading and names the region with it after hydration", async () => {
    setup();
    const el = await ready({ heading: "What our customers say" });
    expect(q(el, ".ar-box h2")!.textContent).toBe("What our customers say");
    expect(q(el, ".ar-hub[role=region]")!.getAttribute("aria-label")).toBe(
      "What our customers say",
    );
  });
});

/** The media items of a product with one photo, parsed by the real client. */
async function photoItems(): Promise<MediaItem[]> {
  setup({
    reviews: [
      review("r1", {
        media: [{ id: "m1", kind: "image", url: "https://cdn.example/1.jpg", width: 1, height: 1 }],
      }),
    ],
  });
  const api = createStorefrontApi({
    apiOrigin: "https://api.test",
    publicKey: "pk_test",
    fetchImpl: mock.fetch,
  });
  const { reviews } = await api.productReviews("p1", { query: DEFAULT_QUERY, limit: 5 });
  return mediaItems(reviews);
}

describe("scroll lock", () => {
  const html = document.documentElement;

  it("holds the page while the lightbox is open and restores the page's own overflow", async () => {
    html.style.overflow = "clip";
    const items = await photoItems();
    const box = openLightbox(items, 0);
    expect(html.style.overflow).toBe("hidden");
    // Opening again while open does not stack a second lock.
    openLightbox(items, 0);
    box.close();
    expect(html.style.overflow).toBe("clip");
    html.style.overflow = "";
  });

  it("keeps the lock while a lightbox over the drawer closes, and releases it with the drawer", async () => {
    const items = await photoItems();
    const tab = document.createElement(FLOATING_TAB_TAG) as ArchwayFloatingTab;
    tab.setAttribute("product-id", "p1");
    document.body.append(tab);
    await until(() => !!tab.shadowRoot?.querySelector(".ar-tab"), "tab");
    tab.show();
    expect(html.style.overflow).toBe("hidden");
    const box = openLightbox(items, 0);
    box.close();
    expect(html.style.overflow).toBe("hidden");
    tab.close();
    expect(html.style.overflow).toBe("");
    expect(html.dataset.arLock).toBeUndefined();
  });
});

describe("translated chrome", () => {
  it("reads the vote labels and the machine-translation note from the theme strings", async () => {
    const dict = document.createElement("script");
    dict.type = "application/json";
    dict.setAttribute("data-archway-i18n", "");
    dict.textContent = JSON.stringify({
      vote_yes_label: "Utile ({count})",
      vote_no_label: "Pas utile ({count})",
      translated_from: "Traduit de l’{language} par l’IA",
    });
    document.head.append(dict);
    try {
      setup({
        reviews: [
          review("r1", {
            helpfulYesCount: 2,
            isTranslated: true,
            translatedFrom: "ar",
            originalTitle: "عنوان",
            originalBody: "نص",
          }),
        ],
      });
      const el = await ready({ locale: "fr" });
      expect(q(el, "[part=vote-up]")!.getAttribute("aria-label")).toBe("Utile (2)");
      expect(q(el, "[part=vote-down]")!.getAttribute("aria-label")).toBe("Pas utile (0)");
      // The language is named in the shopper's language too.
      expect(q(el, "[part=translation-note]")!.textContent).toContain(
        "Traduit de l’arabe par l’IA",
      );
    } finally {
      dict.remove();
    }
  });
});
