// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ALL_REVIEWS_TAG, ArchwayAllReviews } from "../src/elements/all-reviews.ts";
import { ArchwayElement, define } from "../src/elements/base.ts";
import { resetVotes } from "../src/elements/card.ts";
import {
  ArchwayFeaturedReviews,
  ArchwayReviewsCarousel,
  CAROUSEL_TAG,
  FEATURED_TAG,
} from "../src/elements/carousel.ts";
import { ArchwayFloatingTab, FLOATING_TAB_TAG } from "../src/elements/floating-tab.ts";
import type { ArchwayMediaLightbox } from "../src/elements/lightbox.ts";
import { createMockApi, type MockApi, type MockReview } from "../src/elements/mock-api.ts";
import { ArchwayStarBadge, STAR_BADGE_TAG } from "../src/elements/star-badge.ts";
import { ArchwayUgcGallery, UGC_GALLERY_TAG } from "../src/elements/ugc-gallery.ts";
import { overlapping } from "./overlap.ts";

const KEY = "pk_test";
const XSS = `<img src=x onerror="alert(1)"><script>alert(2)</script>`;

define(STAR_BADGE_TAG, ArchwayStarBadge);
define(CAROUSEL_TAG, ArchwayReviewsCarousel);
define(FEATURED_TAG, ArchwayFeaturedReviews);
define(UGC_GALLERY_TAG, ArchwayUgcGallery);
define(FLOATING_TAB_TAG, ArchwayFloatingTab);
define(ALL_REVIEWS_TAG, ArchwayAllReviews);

function review(i: number, overrides: Partial<MockReview> = {}): MockReview {
  return {
    id: `r${i}`,
    subjectKind: "product",
    productId: "p1",
    productTitle: "Blue Hat",
    productUrl: "https://shop.example/products/blue-hat",
    rating: 5 - (i % 3),
    title: `Title ${i}`,
    body: `Body ${i}`,
    authorName: `Reviewer ${i}`,
    verifiedBuyer: true,
    insiderLabel: null,
    incentiveDisclosed: false,
    submittedAt: new Date(Date.UTC(2026, 11, 28 - i)).toISOString(),
    replies: [],
    media: [],
    ...overrides,
  };
}

const image = (id: string) => ({
  id,
  kind: "image" as const,
  url: `https://cdn.example/${id}.jpg`,
  width: 800,
  height: 1000,
});
const video = (id: string) => ({
  id,
  kind: "video" as const,
  url: `https://cdn.example/${id}.mp4`,
  posterUrl: `https://cdn.example/${id}.jpg`,
  width: 1080,
  height: 1920,
});

function setup(reviews: MockReview[], fetchWrap?: (inner: typeof fetch) => typeof fetch): MockApi {
  const mock = createMockApi({
    publicKey: KEY,
    reviews,
    extraRatings: { p2: { count: 7, average: 4.2 } },
  });
  ArchwayElement.defaults = {
    publicKey: KEY,
    apiOrigin: "https://api.test",
    fetchImpl: fetchWrap ? fetchWrap(mock.fetch) : mock.fetch,
  };
  return mock;
}

const settle = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));

function mountEl<T extends HTMLElement>(tag: string, attrs: Record<string, string> = {}): T {
  const el = document.createElement(tag) as T;
  for (const [name, value] of Object.entries(attrs)) el.setAttribute(name, value);
  document.body.append(el);
  return el;
}

const root = (el: HTMLElement) => el.shadowRoot as ShadowRoot;
const all = (el: HTMLElement, selector: string) => [...root(el).querySelectorAll(selector)];
const one = <T extends Element>(el: HTMLElement, selector: string) =>
  root(el).querySelector(selector) as T;
const lightbox = () => document.querySelector("archway-media-lightbox") as ArchwayMediaLightbox;

const active = (el: HTMLElement) => root(el).activeElement;

const carouselReviews = () => [
  review(1, { insiderLabel: "Employee", incentiveDisclosed: true }),
  ...[2, 3, 4, 5, 6].map((i) => review(i)),
];

const wallReviews = () => [
  review(1, { media: [image("m1"), image("m2")], insiderLabel: "Affiliated" }),
  review(2, { media: [video("v1")], incentiveDisclosed: true }),
  review(3, { media: [image("m3")], verifiedBuyer: false }),
  review(4),
];

const tabReviews = () => Array.from({ length: 12 }, (_, i) => review(i + 1));

const pageReviews = () =>
  Array.from({ length: 12 }, (_, i) =>
    review(i + 1, {
      rating: (i % 5) + 1,
      media: i % 4 === 0 ? [image(`m${i}`)] : [],
      ...(i % 2 ? { subjectKind: "store" as const, productId: null, productTitle: null } : {}),
    }),
  );

beforeEach(() => {
  ArchwayElement.defaults = {};
});

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  resetVotes();
});

describe("registration and shadow DOM", () => {
  it("defines every element twice without throwing and renders into an open shadow root", async () => {
    expect(() => {
      define(STAR_BADGE_TAG, ArchwayStarBadge);
      define(ALL_REVIEWS_TAG, ArchwayAllReviews);
    }).not.toThrow();
    setup([review(1, { media: [image("m1")] }), review(2)]);
    const tags = [
      [STAR_BADGE_TAG, { "product-id": "p1" }],
      [CAROUSEL_TAG, { "product-id": "p1" }],
      [UGC_GALLERY_TAG, { "product-id": "p1" }],
      [FLOATING_TAB_TAG, { "product-id": "p1" }],
      [ALL_REVIEWS_TAG, {}],
    ] as const;
    for (const [tag, attrs] of tags) {
      const el = mountEl(tag, attrs);
      await settle();
      expect(el.shadowRoot?.mode, tag).toBe("open");
      expect(el.shadowRoot?.querySelector("style"), tag).not.toBeNull();
      expect(el.querySelector("article, button"), tag).toBeNull();
    }
  });

  it("keeps the slot (server-rendered content) with no API, while loading and on failure", async () => {
    const noApi = mountEl(CAROUSEL_TAG, { "product-id": "p1" });
    await settle();
    expect(root(noApi).querySelector("slot")).not.toBeNull();

    ArchwayElement.defaults = {
      publicKey: KEY,
      apiOrigin: "https://api.test",
      fetchImpl: async () => new Response("{}", { status: 500 }),
    };
    const failing = [CAROUSEL_TAG, UGC_GALLERY_TAG, FLOATING_TAB_TAG, ALL_REVIEWS_TAG].map((tag) =>
      mountEl(tag, { "product-id": "p1" }),
    );
    await settle();
    for (const el of failing) expect(root(el).querySelector("slot"), el.localName).not.toBeNull();

    setup([review(1)]);
    const loading = mountEl(ALL_REVIEWS_TAG);
    await Promise.resolve();
    expect(root(loading).querySelector("slot")).not.toBeNull();
  });
});

describe("<archway-star-badge>", () => {
  it("makes one ratings-batch request for a 48-badge collection grid", async () => {
    const mock = setup([review(1, { rating: 5 }), review(2, { rating: 4 })]);
    const badges = Array.from({ length: 48 }, (_, i) =>
      mountEl<ArchwayStarBadge>(STAR_BADGE_TAG, { "product-id": `p${i + 1}` }),
    );
    await settle();
    const batches = mock.calls.filter((c) => c.path.endsWith("/ratings-batch"));
    expect(batches).toHaveLength(1);
    expect((batches[0]?.body as { productIds: string[] } | undefined)?.productIds).toHaveLength(48);
    expect(mock.calls).toHaveLength(1);

    const first = one(badges[0]!, "[part=badge]");
    expect(first.getAttribute("aria-label")).toBe("4.5 out of 5 stars, 2 reviews");
    expect(root(badges[0]!).textContent).toContain("4.5");
    expect(root(badges[0]!).textContent).toContain("(2 reviews)");
    expect(root(badges[1]!).textContent).toContain("4.2");
    expect(root(badges[1]!).textContent).toContain("(7 reviews)");
    expect(root(badges[2]!).textContent).toContain("No reviews yet");
  });

  it("renders rating and count attributes immediately with no network call", async () => {
    const mock = setup([]);
    const badge = mountEl(STAR_BADGE_TAG, { "product-id": "p1", rating: "4.9", count: "142" });
    await settle();
    expect(mock.calls).toHaveLength(0);
    expect(one(badge, "[part=badge]").getAttribute("aria-label")).toBe(
      "4.9 out of 5 stars, 142 reviews",
    );
    expect(root(badge).textContent).toContain("4.9");
    expect(root(badge).textContent).toContain("(142 reviews)");
    badge.setAttribute("count", "143");
    await settle();
    expect(root(badge).textContent).toContain("(143 reviews)");
    expect(mock.calls).toHaveLength(0);
  });

  it("hides an empty badge only with hide-empty, and honors show-count and show-value", async () => {
    setup([]);
    const hidden = mountEl(STAR_BADGE_TAG, { rating: "0", count: "0", "hide-empty": "" });
    const shown = mountEl(STAR_BADGE_TAG, { rating: "0", count: "0" });
    const plain = mountEl(STAR_BADGE_TAG, {
      rating: "4.5",
      count: "10",
      "show-count": "false",
      "show-value": "false",
    });
    await settle();
    expect(hidden.hidden).toBe(true);
    expect(shown.hidden).toBe(false);
    expect(one(plain, "[part=badge]").textContent).toBe("");
    expect(one(plain, "[part=badge]").getAttribute("aria-label")).toBe(
      "4.5 out of 5 stars, 10 reviews",
    );
  });

  it("links to href, or scrolls to the first reviews element when there is none", async () => {
    setup([]);
    const linked = mountEl(STAR_BADGE_TAG, {
      rating: "4",
      count: "2",
      href: "https://shop.example/products/a#reviews",
    });
    const unsafe = mountEl(STAR_BADGE_TAG, {
      rating: "4",
      count: "2",
      href: "javascript:alert(1)",
    });
    await settle();
    expect(one(linked, "a")?.getAttribute("href")).toBe("https://shop.example/products/a#reviews");
    expect(root(unsafe).querySelector("a")).toBeNull();

    const target = document.createElement("archway-reviews");
    const scrolled = vi.fn();
    target.scrollIntoView = scrolled;
    document.body.append(target);
    const scrolling = mountEl(STAR_BADGE_TAG, { rating: "4", count: "2" });
    await settle();
    one<HTMLButtonElement>(scrolling, "button").click();
    expect(scrolled).toHaveBeenCalledOnce();
  });
});

describe("<archway-featured-reviews>", () => {
  it("discloses store picks even with an empty translation and clears an old selection before an invalid key", async () => {
    const calls: string[] = [];
    setup([], () => async (input) => {
      calls.push(String(input));
      return Response.json({
        selection: "merchant",
        reviews: [review(1, { media: [image("photo")] })],
        config: { showPhotos: true },
      });
    });
    const dictionary = document.createElement("script");
    dictionary.type = "application/json";
    dictionary.dataset.archwayI18n = "";
    dictionary.textContent = JSON.stringify({ selected_by_store: "   " });
    document.body.append(dictionary);
    const el = mountEl(FEATURED_TAG, { "product-id": "p1", "media-only": "true", limit: "1" });
    await settle();
    expect(calls).toEqual([`https://api.test/v1/${KEY}/featured-reviews`]);
    expect(one(el, "[part=selection]").textContent).toBe("Selected by the store");
    one<HTMLButtonElement>(el, "[part=media-thumb]").click();
    const modal = lightbox();
    expect(modal.isOpen).toBe(true);
    modal.remove();
    expect(modal.isOpen).toBe(false);
    expect(all(modal, '[role="dialog"]')).toHaveLength(0);
    el.setAttribute("public-key", "\ud800");
    document.body.append(modal);
    await settle();
    expect(el.hidden).toBe(true);
    expect(all(el, "[part=review-card],slot")).toHaveLength(0);
    expect(modal.isOpen).toBe(false);
    expect(all(modal, '[role="dialog"]')).toHaveLength(0);
    expect(calls).toHaveLength(1);
  });
});

describe("<archway-reviews-carousel>", () => {
  it("renders labelled slides with compact cards and the FTC disclosures", async () => {
    const mock = setup(carouselReviews());
    const el = mountEl(CAROUSEL_TAG, { "product-id": "p1", heading: "Loved by shoppers" });
    await settle();
    const region = one(el, "[role=region]");
    expect(region.getAttribute("aria-roledescription")).toBe("carousel");
    expect(region.getAttribute("aria-label")).toBe("Loved by shoppers");
    const slides = all(el, "[part=slide]");
    expect(slides).toHaveLength(6);
    expect(slides[0]?.getAttribute("role")).toBe("group");
    expect(slides[0]?.getAttribute("aria-label")).toBe("1 of 6");
    expect(slides[5]?.getAttribute("aria-label")).toBe("6 of 6");
    expect(slides[0]?.querySelector(".ar-card.ar-compact")).not.toBeNull();
    expect(slides[0]?.textContent).toContain("Employee");
    expect(slides[0]?.textContent).toContain("Incentivized Review");
    expect(mock.calls[0]?.search.get("limit")).toBe("12");
    expect(mock.calls[0]?.search.get("sort")).toBe("most_recent");
    expect(root(el).querySelector("[part=selection]")).toBeNull();
  });

  it("labels a limited newest-first page independently of the heading and ratings", async () => {
    const mock = setup([review(1, { rating: 1 }), review(2, { rating: 5 })]);
    const el = mountEl(CAROUSEL_TAG, {
      "product-id": "p1",
      limit: "1",
      heading: "Customer voices",
    });
    await settle();
    expect(one(el, "h2").textContent).toBe("Customer voices");
    expect(one(el, "[part=selection]").textContent).toBe("Recent reviews only");
    expect(one(el, ".ar-card").getAttribute("data-rating")).toBe("1");
    expect(mock.calls).toHaveLength(1);
  });

  it.each([
    ["product", "accurate"],
    ["all", "accurate"],
    ["product", "absent"],
    ["all", "stale"],
    ["all", "invalid"],
  ] as const)(
    "discloses an omitted %s review without a cursor when the summary is %s",
    async (scope, summary) => {
      const rows = [review(1, { rating: 1 }), review(2, { rating: 5 }), review(3, { rating: 4 })];
      const mock = setup(rows, (inner) => async (input, init) => {
        const body = await (await inner(input, init)).json();
        expect(body.nextCursor).toBeNull();
        expect(body.summary.count).toBe(3);
        delete body.reviews[1].incentiveDisclosed;
        if (summary === "absent") {
          delete body.summary;
          delete body.filteredCount;
        }
        if (summary === "stale") body.summary.count = 2;
        if (summary === "invalid") body.summary.count = "unknown";
        return Response.json(body);
      });
      const el = mountEl(CAROUSEL_TAG, { scope, "product-id": "p1" });
      await settle();
      expect(one(el, "[part=selection]").textContent).toBe("Recent reviews only");
      expect(all(el, ".ar-card").map((card) => card.getAttribute("data-rating"))).toEqual([
        "1",
        "4",
      ]);
      expect(root(el).textContent).not.toContain("Body 2");
      expect(mock.calls.map((call) => call.method)).toEqual(["GET"]);
    },
  );

  it("discloses a short page when the summary alone indicates more reviews", async () => {
    const mock = setup(carouselReviews(), (inner) => async (input, init) => {
      const body = await (await inner(input, init)).json();
      return Response.json({ ...body, nextCursor: null });
    });
    const el = mountEl(CAROUSEL_TAG, { scope: "all", limit: "2" });
    await settle();
    expect(one(el, "[part=selection]").textContent).toBe("Recent reviews only");
    expect(all(el, "[part=slide]")).toHaveLength(2);
    expect(mock.calls.map((call) => call.method)).toEqual(["GET"]);
  });

  it("keeps the cursor notice when the server omits the summary", async () => {
    setup(carouselReviews(), (inner) => async (input, init) => {
      const body = await (await inner(input, init)).json();
      delete body.summary;
      return Response.json(body);
    });
    const el = mountEl(CAROUSEL_TAG, { "product-id": "p1", limit: "2" });
    await settle();
    expect(one(el, "[part=selection]").textContent).toBe("Recent reviews only");
    expect(all(el, "[part=slide]")).toHaveLength(2);
  });

  it("hides a carousel when no card has the required disclosures", async () => {
    setup([review(1)], (inner) => async (input, init) => {
      const body = await (await inner(input, init)).json();
      delete body.reviews[0].verifiedBuyer;
      return Response.json(body);
    });
    const el = mountEl(CAROUSEL_TAG, { "product-id": "p1" });
    await settle();
    expect(el.hidden).toBe(true);
    expect(root(el).querySelector("[part=selection]")).toBeNull();
  });

  it("tracks negative RTL slide offsets and clamps overscroll to the nearest end", async () => {
    setup(carouselReviews());
    const el = mountEl<ArchwayReviewsCarousel>(CAROUSEL_TAG, {
      "product-id": "p1",
      "per-view": "2",
      dir: "rtl",
    });
    await settle();
    const slides = all(el, "[part=slide]");
    slides.forEach((slide, i) =>
      Object.defineProperty(slide, "offsetLeft", { value: 200 - i * 100 }),
    );
    const track = one<HTMLElement>(el, "[part=track]");
    for (const [left, index] of [
      [-105, 1],
      [-900, 4],
      [80, 0],
    ] as const) {
      track.scrollLeft = left;
      track.dispatchEvent(new Event("scroll"));
      expect(el.index).toBe(index);
      expect(one<HTMLButtonElement>(el, "[part=prev]").disabled).toBe(index === 0);
      expect(one<HTMLButtonElement>(el, "[part=next]").disabled).toBe(index === 4);
    }
  });

  it("moves one card with Previous, Next and the arrow keys, and disables the ends", async () => {
    setup(carouselReviews());
    const el = mountEl<ArchwayReviewsCarousel>(CAROUSEL_TAG, {
      "product-id": "p1",
      "per-view": "2",
    });
    await settle();
    const prev = one<HTMLButtonElement>(el, "[part=prev]");
    const next = one<HTMLButtonElement>(el, "[part=next]");
    expect(one(el, "[role=region]").getAttribute("aria-label")).toBe("Customer reviews");
    expect(prev.getAttribute("aria-label")).toBe("Previous reviews");
    expect(next.getAttribute("aria-label")).toBe("Next reviews");
    expect(el.visible).toBe(2);
    expect(one<HTMLElement>(el, "[part=track]").style.getPropertyValue("--pv")).toBe("2");
    expect(el.index).toBe(0);
    expect(prev.disabled).toBe(true);
    expect(next.disabled).toBe(false);

    next.click();
    expect(el.index).toBe(1);
    expect(prev.disabled).toBe(false);

    const region = one(el, "[role=region]");
    const key = (name: string) =>
      region.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true }));
    key("ArrowRight");
    key("ArrowRight");
    key("ArrowRight");
    expect(el.index).toBe(4);
    expect(next.disabled).toBe(true);
    key("ArrowRight");
    expect(el.index).toBe(4);
    key("ArrowLeft");
    expect(el.index).toBe(3);
    prev.click();
    expect(el.index).toBe(2);
  });

  it("shows no more cards than the host width allows, and tolerates no ResizeObserver", async () => {
    setup(carouselReviews());
    let width = 1400;
    const callbacks: (() => void)[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(cb: () => void) {
          callbacks.push(cb);
        }
        observe() {}
        disconnect() {}
      },
    );
    const el = document.createElement(CAROUSEL_TAG) as ArchwayReviewsCarousel;
    el.setAttribute("product-id", "p1");
    el.setAttribute("per-view", "4");
    Object.defineProperty(el, "clientWidth", { configurable: true, get: () => width });
    document.body.append(el);
    await settle();
    expect(el.visible).toBe(4);
    for (const [px, expected] of [
      [1000, 3],
      [700, 2],
      [390, 1],
    ] as const) {
      width = px;
      for (const cb of callbacks) cb();
      expect(el.visible, `${px}px`).toBe(expected);
    }

    vi.stubGlobal("ResizeObserver", undefined);
    const plain = mountEl<ArchwayReviewsCarousel>(CAROUSEL_TAG, { "product-id": "p1" });
    await settle();
    expect(plain.visible).toBe(3);
  });

  it("sends withMedia=true for media-only and uses the store scope without a product", async () => {
    const mock = setup([review(1, { media: [image("m1")] }), review(2)]);
    const el = mountEl(CAROUSEL_TAG, { "media-only": "", limit: "4" });
    await settle();
    expect(mock.calls[0]?.path).toBe(`/v1/${KEY}/reviews`);
    expect(mock.calls[0]?.search.get("scope")).toBe("all");
    expect(mock.calls[0]?.search.get("withMedia")).toBe("true");
    expect(mock.calls[0]?.search.get("limit")).toBe("4");
    expect(all(el, "[part=slide]")).toHaveLength(1);
    expect(one(el, "[part=selection]").textContent).toBe("Recent reviews with media only");
    expect(root(el).textContent).toContain("Blue Hat");
  });

  it("lets the track's motion preference control both button and keyboard scrolling", async () => {
    setup(carouselReviews());
    const el = mountEl(CAROUSEL_TAG, { "product-id": "p1", "per-view": "1" });
    await settle();
    const track = one<HTMLElement>(el, "[part=track]");
    all(el, "[part=slide]").forEach((slide, i) =>
      Object.defineProperty(slide, "offsetLeft", { value: i * 100 }),
    );
    const requests: ScrollToOptions[] = [];
    Object.defineProperty(track, "scrollTo", {
      value: (options: ScrollToOptions) => requests.push({ behavior: "auto", ...options }),
    });
    const next = one<HTMLButtonElement>(el, "[part=next]");
    next.click();
    next.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    expect(requests).toEqual([
      { left: 100, behavior: "auto" },
      { left: 200, behavior: "auto" },
    ]);
  });

  it("holds the target card while its own smooth scroll runs, so quick presses add up", async () => {
    setup(carouselReviews());
    const el = mountEl<ArchwayReviewsCarousel>(CAROUSEL_TAG, {
      "product-id": "p1",
      "per-view": "1",
    });
    await settle();
    const slides = all(el, "[part=slide]") as HTMLElement[];
    slides.forEach((slide, i) => Object.defineProperty(slide, "offsetLeft", { value: i * 100 }));
    const track = one<HTMLElement>(el, "[part=track]");
    const next = one<HTMLButtonElement>(el, "[part=next]");
    const scrolled = (left: number) => {
      track.scrollLeft = left;
      track.dispatchEvent(new Event("scroll"));
    };

    next.click();
    expect(el.index).toBe(1);
    scrolled(0); // the smooth scroll has only just left card 0
    expect(el.index).toBe(1);
    next.click();
    scrolled(40);
    next.click();
    expect(el.index).toBe(3);

    // A competing swipe finishes during the hold. No further event will announce its position.
    scrolled(500);
    expect(el.index).toBe(3);
    await settle(220);
    expect(el.index).toBe(5);
    expect(next.disabled).toBe(true);
    scrolled(100);
    expect(el.index).toBe(1);
  });

  it("releases a pending scroll when the track is replaced and ignores detached events", async () => {
    setup(carouselReviews());
    const el = mountEl<ArchwayReviewsCarousel>(CAROUSEL_TAG, {
      "product-id": "p1",
      "per-view": "1",
    });
    await settle();
    const old = one<HTMLElement>(el, "[part=track]");
    one<HTMLButtonElement>(el, "[part=next]").click();
    el.setAttribute("heading", "New heading");
    await settle();
    const track = one<HTMLElement>(el, "[part=track]");
    expect(old.isConnected).toBe(false);
    all(el, "[part=slide]").forEach((slide, i) =>
      Object.defineProperty(slide, "offsetLeft", { value: i * 100 }),
    );
    Object.defineProperty(track, "scrollLeft", { value: 200 });
    old.dispatchEvent(new Event("scroll"));
    expect(el.index).toBe(0);
    track.dispatchEvent(new Event("scroll"));
    expect(el.index).toBe(2);
  });

  it("hides itself when there are no reviews and opens the lightbox from a card photo", async () => {
    setup([]);
    const empty = mountEl(CAROUSEL_TAG, { "product-id": "p1" });
    await settle();
    expect(empty.hidden).toBe(true);

    setup([review(1, { media: [image("m1"), image("m2")] })]);
    const el = mountEl(CAROUSEL_TAG, { "product-id": "p1" });
    await settle();
    const thumbs = all(el, "[part=media-thumb]") as HTMLButtonElement[];
    expect(thumbs).toHaveLength(2);
    expect(all(el, "[part=vote-up], [part=report]")).toHaveLength(0);
    thumbs[1]?.click();
    expect(lightbox().isOpen).toBe(true);
    expect(lightbox().currentIndex).toBe(1);
  });
});

describe("<archway-ugc-gallery>", () => {
  it("renders one tile per media item with stars, name and the disclosures", async () => {
    const mock = setup(wallReviews());
    const el = mountEl(UGC_GALLERY_TAG, { "product-id": "p1", heading: "As seen on you" });
    await settle();
    expect(mock.calls[0]?.search.get("withMedia")).toBe("true");
    expect(mock.calls[0]?.search.get("limit")).toBe("24");
    const tiles = all(el, "[part=tile]");
    expect(tiles).toHaveLength(4);
    expect(root(el).textContent).toContain("As seen on you");
    expect(tiles[0]?.textContent).toContain("Reviewer 1");
    expect(tiles[0]?.textContent).toContain("Affiliated");
    expect(tiles[0]?.querySelector("details, summary")).toBeNull();
    expect(tiles[0]?.querySelector(".ar-stars")).not.toBeNull();
    expect(tiles[2]?.textContent).toContain("Incentivized Review");
    expect(tiles[2]?.querySelector(".ar-play")).not.toBeNull();
    expect(tiles[2]?.querySelector("img")?.getAttribute("src")).toBe("https://cdn.example/v1.jpg");
    expect(tiles[3]?.textContent).not.toContain("Verified Buyer");
    expect(tiles[0]?.textContent).toContain("Verified Buyer");
  });

  it("opens the lightbox on the clicked item", async () => {
    setup(wallReviews());
    const el = mountEl(UGC_GALLERY_TAG, { "product-id": "p1" });
    await settle();
    (all(el, "[part=tile]")[2] as HTMLButtonElement).click();
    expect(lightbox().isOpen).toBe(true);
    expect(lightbox().currentIndex).toBe(2);
    expect(lightbox().shadowRoot?.textContent).toContain("Reviewer 2");
    expect(lightbox().shadowRoot?.textContent).toContain("Incentivized Review");
    expect(lightbox().shadowRoot?.querySelector("summary")?.textContent).toContain(
      "Incentivized Review",
    );
    expect(lightbox().shadowRoot?.querySelector("details")?.textContent).toContain(
      "A reward was offered",
    );
  });

  it("applies columns and layout, and appends more tiles on Load more", async () => {
    const mock = setup(wallReviews());
    const el = mountEl(UGC_GALLERY_TAG, {
      "product-id": "p1",
      limit: "2",
      columns: "9",
      layout: "masonry",
    });
    await settle();
    expect(one(el, "[part=ugc]").getAttribute("data-c")).toBe("6");
    expect(one(el, "[part=gallery]").classList.contains("ar-masonry")).toBe(true);
    expect(all(el, "[part=tile]")).toHaveLength(3);
    const more = one<HTMLButtonElement>(el, "[part=load-more]");
    expect(more.hidden).toBe(false);
    more.click();
    await settle();
    expect(mock.calls.at(-1)?.search.get("cursor")).toBe("2");
    expect(all(el, "[part=tile]")).toHaveLength(4);
    expect(more.hidden).toBe(true);
    (all(el, "[part=tile]")[3] as HTMLButtonElement).click();
    expect(lightbox().currentIndex).toBe(3);
  });

  it("does not repeat a tile when pages overlap", async () => {
    setup(wallReviews(), overlapping);
    const el = mountEl(UGC_GALLERY_TAG, { "product-id": "p1", limit: "2" });
    await settle();
    expect(all(el, "[part=tile]")).toHaveLength(3);
    one<HTMLButtonElement>(el, "[part=load-more]").click();
    await settle();
    expect(all(el, "[part=tile]")).toHaveLength(4);
    (all(el, "[part=tile]")[3] as HTMLButtonElement).click();
    expect(lightbox().currentIndex).toBe(3);
  });

  it("loads one page per activation and focuses its first new photo after overlap", async () => {
    const mock = setup(wallReviews(), overlapping);
    const strings = document.createElement("script");
    strings.type = "application/json";
    strings.dataset.archwayI18n = "";
    strings.textContent = JSON.stringify({ show_more: "Voir plus d’avis" });
    document.body.append(strings);
    const el = mountEl(UGC_GALLERY_TAG, { "product-id": "p1", limit: "2" });
    await settle();
    const more = one<HTMLButtonElement>(el, "[part=load-more]");
    expect(more.textContent).toBe("Voir plus d’avis");
    more.focus();
    more.click();
    more.click();
    expect(more.getAttribute("aria-disabled")).toBe("true");
    await settle();
    expect(mock.calls).toHaveLength(2);
    expect(more.hidden).toBe(true);
    expect(active(el)).toBe(all(el, "[part=tile]")[3]);
  });

  it("keeps the cursor for retry and respects focus moved away while waiting", async () => {
    let fail = true;
    const mock = setup(wallReviews(), (inner) => async (input, init) => {
      if (fail && String(input).includes("cursor=")) {
        fail = false;
        return new Response("", { status: 500 });
      }
      return inner(input, init);
    });
    const el = mountEl(UGC_GALLERY_TAG, { "product-id": "p1", limit: "2" });
    await settle();
    const more = one<HTMLButtonElement>(el, "[part=load-more]");
    more.focus();
    more.click();
    await settle();
    expect(more.hasAttribute("aria-disabled")).toBe(false);
    expect(active(el)).toBe(more);
    expect(all(el, "[part=tile]")).toHaveLength(3);
    more.click();
    const outside = document.createElement("button");
    document.body.append(outside);
    outside.focus();
    await settle();
    expect(mock.calls.at(-1)?.search.get("cursor")).toBe("2");
    expect(all(el, "[part=tile]")).toHaveLength(4);
    expect(document.activeElement).toBe(outside);
  });

  it("keeps focus on the last photo if the final page contains only an overlap", async () => {
    setup(wallReviews(), (inner) => async (input, init) => {
      const response = await inner(input, init);
      if (!String(input).includes("cursor=")) return response;
      const body = await response.json();
      return Response.json({ ...body, reviews: [wallReviews()[0]] });
    });
    const el = mountEl(UGC_GALLERY_TAG, { "product-id": "p1", limit: "2" });
    await settle();
    const more = one<HTMLButtonElement>(el, "[part=load-more]");
    more.focus();
    more.click();
    await settle();
    expect(more.hidden).toBe(true);
    expect(active(el)).toBe(all(el, "[part=tile]")[2]);
  });

  it("ignores a delayed gallery page after the product changes", async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    setup(wallReviews(), (inner) => async (input, init) => {
      if (String(input).includes("cursor=")) await pending;
      return inner(input, init);
    });
    const el = mountEl(UGC_GALLERY_TAG, { "product-id": "p1", limit: "2" });
    await settle();
    const more = one<HTMLButtonElement>(el, "[part=load-more]");
    more.focus();
    more.click();
    el.setAttribute("product-id", "without-media");
    await settle();
    release();
    await settle();
    expect(el.hidden).toBe(true);
    expect(all(el, "[part=tile]")).toHaveLength(0);
  });

  it("is hidden when there is no media", async () => {
    setup([review(1), review(2)]);
    const el = mountEl(UGC_GALLERY_TAG, { "product-id": "p1" });
    await settle();
    expect(el.hidden).toBe(true);
  });
});

describe("<archway-floating-tab>", () => {
  it("identifies the empty review drawer as a status", async () => {
    setup([]);
    const el = mountEl(FLOATING_TAB_TAG);
    await settle();
    one<HTMLButtonElement>(el, "[part=tab]").click();
    expect(one(el, "[role=status]")?.textContent).toBe("No reviews yet.");
  });

  it("docks to the chosen side with the rating, defaulting to the right", async () => {
    const mock = setup(tabReviews());
    const right = mountEl(FLOATING_TAB_TAG, { "product-id": "p1" });
    const left = mountEl(FLOATING_TAB_TAG, { "product-id": "p1", position: "left", label: "Love" });
    await settle();
    expect(one(right, "[part=tab]").getAttribute("data-side")).toBe("right");
    expect(one(left, "[part=tab]").getAttribute("data-side")).toBe("left");
    expect(one(right, "[part=tab]").textContent).toMatch(/^★ 4\.\d Reviews$/);
    expect(one(left, "[part=tab]").textContent).toMatch(/Love$/);
    expect(mock.calls[0]?.search.get("limit")).toBe("10");
    expect(root(right).querySelector("[role=dialog]")).toBeNull();
  });

  it("opens a modal drawer, closes on Esc and returns focus to the tab", async () => {
    setup(tabReviews());
    const el = mountEl<ArchwayFloatingTab>(FLOATING_TAB_TAG, { "product-id": "p1" });
    await settle();
    one<HTMLButtonElement>(el, "[part=tab]").click();
    const dialog = one(el, "[role=dialog]");
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(el.isOpen).toBe(true);
    // M6: the drawer head shows the summary and histogram from the response.
    expect(one(el, "[part=summary]").textContent).toContain("Based on 12 reviews");
    expect(all(el, "[part=histogram] li").map((r) => r.textContent)).toEqual([
      "5 stars4",
      "4 stars4",
      "3 stars4",
      "2 stars0",
      "1 star0",
    ]);
    expect(all(el, "[part=list] .ar-card")).toHaveLength(10);
    expect(all(el, "[part=list] [part=vote-up]").length).toBe(10);
    expect(active(el)?.getAttribute("part")).toBe("close");

    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(el.isOpen).toBe(false);
    expect(root(el).querySelector("[role=dialog]")).toBeNull();
    expect(active(el)).toBe(one(el, "[part=tab]"));
  });

  it("closes from the close button and from the overlay", async () => {
    setup(tabReviews());
    const el = mountEl<ArchwayFloatingTab>(FLOATING_TAB_TAG, { "product-id": "p1" });
    await settle();
    one<HTMLButtonElement>(el, "[part=tab]").click();
    one<HTMLButtonElement>(el, "[part=close]").click();
    expect(el.isOpen).toBe(false);
    one<HTMLButtonElement>(el, "[part=tab]").click();
    one<HTMLElement>(el, "[part=overlay]").click();
    expect(el.isOpen).toBe(false);
  });

  it("keeps Tab inside the drawer and appends more reviews", async () => {
    const mock = setup(tabReviews());
    const el = mountEl<ArchwayFloatingTab>(FLOATING_TAB_TAG, { "product-id": "p1" });
    await settle();
    one<HTMLButtonElement>(el, "[part=tab]").click();
    const more = one<HTMLButtonElement>(el, "[part=load-more]");
    expect(more.hidden).toBe(false);
    const firstCard = one(el, "[part=list] .ar-card");
    more.focus();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", cancelable: true }));
    expect(active(el)?.getAttribute("part")).toBe("close");
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, cancelable: true }),
    );
    expect(active(el)).toBe(more);

    more.click();
    await settle();
    expect(mock.calls.at(-1)?.search.get("cursor")).toBe("10");
    expect(all(el, "[part=list] .ar-card")).toHaveLength(12);
    expect(one(el, "[part=list] .ar-card")).toBe(firstCard);
    expect(more.hidden).toBe(true);
  });
});

describe("<archway-floating-tab> paging", () => {
  it("opens later media from the first batch without adding reporting to the drawer", async () => {
    setup(tabReviews().map((row, index) => ({ ...row, media: [image("m" + index)] })));
    const el = mountEl<ArchwayFloatingTab>(FLOATING_TAB_TAG, { "product-id": "p1" });
    await settle();
    one<HTMLButtonElement>(el, "[part=tab]").click();
    const first = one<HTMLButtonElement>(el, "[part=media-thumb]");
    one<HTMLButtonElement>(el, "[part=load-more]").click();
    await settle();
    expect(all(el, "[part=vote-up]")).toHaveLength(12);
    expect(all(el, "[part=report]")).toHaveLength(0);
    first.click();
    lightbox().go(-1);
    expect(lightbox().currentIndex).toBe(11);
    expect(lightbox().shadowRoot?.textContent).toContain("Reviewer 12");
    lightbox().close();
  });

  it("does not repeat a card when pages overlap", async () => {
    setup(tabReviews(), overlapping);
    const el = mountEl<ArchwayFloatingTab>(FLOATING_TAB_TAG, { "product-id": "p1" });
    await settle();
    one<HTMLButtonElement>(el, "[part=tab]").click();
    one<HTMLButtonElement>(el, "[part=load-more]").click();
    await settle();
    const ids = all(el, "[part=list] .ar-card").map((c) => c.id);
    expect(ids).toHaveLength(12);
    expect(new Set(ids).size).toBe(12);
  });
});

describe("<archway-all-reviews>", () => {
  it("does not repeat a card when pages overlap", async () => {
    setup(pageReviews(), overlapping);
    const el = mountEl(ALL_REVIEWS_TAG, { "page-size": "5" });
    await settle();
    const more = one<HTMLButtonElement>(el, "[part=load-more]");
    more.click();
    await settle();
    more.click();
    await settle();
    const ids = all(el, "[part=list] .ar-card").map((c) => c.id);
    expect(ids).toHaveLength(12);
    expect(new Set(ids).size).toBe(12);
  });

  it("offers Try again after a failed load more, and after a failed filter", async () => {
    let failMore = true;
    let failMedia = true;
    setup(pageReviews(), (inner) => async (input, init) => {
      const url = String(input);
      if (failMore && url.includes("cursor=")) {
        failMore = false;
        return new Response("{}", { status: 500 });
      }
      if (failMedia && url.includes("withMedia=true")) {
        failMedia = false;
        return new Response("{}", { status: 500 });
      }
      return inner(input, init);
    });
    const el = mountEl(ALL_REVIEWS_TAG, { "page-size": "5" });
    await settle();
    const retry = () => one<HTMLButtonElement>(el, "[part=list] .ar-error button");

    one<HTMLButtonElement>(el, "[part=load-more]").click();
    await settle();
    expect(one(el, "[part=list] .ar-error").textContent).toContain("Could not load reviews.");
    expect(all(el, "[part=list] .ar-card")).toHaveLength(5);
    retry().click();
    await settle();
    expect(all(el, "[part=list] .ar-error")).toHaveLength(0);
    expect(all(el, "[part=list] .ar-card")).toHaveLength(10);

    one<HTMLButtonElement>(el, "[part=chip]").click();
    await settle();
    expect(all(el, "[part=list] .ar-card")).toHaveLength(0);
    retry().click();
    await settle();
    expect(all(el, "[part=list] .ar-error")).toHaveLength(0);
    expect(all(el, "[part=list] .ar-card")).toHaveLength(3);
  });

  it("asks for the all scope with the default sort and shows the header and histogram", async () => {
    const mock = setup(pageReviews());
    const el = mountEl(ALL_REVIEWS_TAG, { "page-size": "5" });
    await settle();
    const first = mock.calls[0];
    expect(first?.path).toBe(`/v1/${KEY}/reviews`);
    expect(first?.search.get("scope")).toBe("all");
    expect(first?.search.get("limit")).toBe("5");
    expect(first?.search.get("sort")).toBe("most_recent");
    expect(first?.search.has("withMedia")).toBe(false);
    expect(first?.search.has("q")).toBe(false);
    // FTC: a neutral default heading, never a claim like "Happy customers".
    expect(one(el, "h2").textContent).toBe("Customer reviews");
    expect(root(el).textContent).not.toContain("Happy customers");
    // M6: the head shows the feed's own summary and histogram.
    expect(one(el, "[part=summary]").textContent).toContain("Based on 12 reviews");
    const rows = all(el, "[part=histogram] li");
    expect(rows).toHaveLength(5);
    // pageReviews() rates 1, 2, 3, 4, 5, 1, 2, ...: three 1s and 2s, two of each other rating.
    expect(rows.map((r) => r.textContent)).toEqual([
      "5 stars2",
      "4 stars2",
      "3 stars2",
      "2 stars3",
      "1 star3",
    ]);
    expect(one<HTMLSelectElement>(el, "select").value).toBe("most_recent");
    expect(all(el, "select option").map((o) => o.textContent)).toContain("Most helpful");
    expect(all(el, "[part=list] .ar-card")).toHaveLength(5);
    expect(root(el).textContent).toContain("Blue Hat");
    expect(all(el, "[part=list] [part=vote-up]")).toHaveLength(5);
    expect(all(el, "[part=list] [part=report]")).toHaveLength(5);
  });

  it("appends the next page on Show more and keeps earlier cards", async () => {
    const mock = setup(pageReviews());
    const el = mountEl(ALL_REVIEWS_TAG, { "page-size": "5", heading: "Our fans" });
    await settle();
    expect(root(el).textContent).toContain("Our fans");
    const firstCard = one(el, "[part=list] .ar-card");
    const more = one<HTMLButtonElement>(el, "[part=load-more]");
    more.click();
    await settle();
    expect(mock.calls.at(-1)?.search.get("cursor")).toBe("5");
    expect(all(el, "[part=list] .ar-card")).toHaveLength(10);
    expect(one(el, "[part=list] .ar-card")).toBe(firstCard);
    more.click();
    await settle();
    expect(all(el, "[part=list] .ar-card")).toHaveLength(12);
    expect(more.hidden).toBe(true);
  });

  it("resets the list when the photo chip or the sort changes", async () => {
    const mock = setup(pageReviews());
    const el = mountEl(ALL_REVIEWS_TAG, { "page-size": "5" });
    await settle();
    const chip = one<HTMLButtonElement>(el, "[part=chip]");
    expect(chip.getAttribute("aria-pressed")).toBe("false");
    chip.click();
    await settle();
    expect(chip.getAttribute("aria-pressed")).toBe("true");
    expect(mock.calls.at(-1)?.search.get("withMedia")).toBe("true");
    expect(mock.calls.at(-1)?.search.get("scope")).toBe("all");
    expect(all(el, "[part=list] .ar-card")).toHaveLength(3);

    const select = one<HTMLSelectElement>(el, "select");
    select.value = "lowest_rating";
    select.dispatchEvent(new Event("change"));
    await settle();
    expect(mock.calls.at(-1)?.search.get("sort")).toBe("lowest_rating");
    expect(mock.calls.at(-1)?.search.get("withMedia")).toBe("true");
    expect(mock.calls.at(-1)?.search.has("cursor")).toBe(false);

    chip.click();
    await settle();
    expect(mock.calls.at(-1)?.search.has("withMedia")).toBe(false);
    expect(all(el, "[part=list] .ar-card")).toHaveLength(5);
  });

  it("drops a stale response that arrives after a newer query", async () => {
    setup(pageReviews(), (inner) => async (input, init) => {
      const url = String(input);
      if (url.includes("withMedia=true") && url.includes("sort=most_recent")) await settle(80);
      return inner(input, init);
    });
    const el = mountEl(ALL_REVIEWS_TAG, { "page-size": "5" });
    await settle();
    one<HTMLButtonElement>(el, "[part=chip]").click();
    const select = one<HTMLSelectElement>(el, "select");
    select.value = "lowest_rating";
    select.dispatchEvent(new Event("change"));
    await settle(150);
    const ratings = all(el, "[part=list] .ar-card").map((c) => c.getAttribute("data-rating"));
    // The slow media-only query (newest first: 1, 5, 4) must not overwrite the lowest-rating one.
    expect(ratings).toEqual(["1", "4", "5"]);
  });

  it("shows the empty state when there are no reviews", async () => {
    setup([]);
    const el = mountEl(ALL_REVIEWS_TAG);
    await settle();
    expect(one(el, ".ar-empty[role=status]")?.textContent).toBe("No reviews yet.");
    expect(one<HTMLButtonElement>(el, "[part=load-more]").hidden).toBe(true);
  });
});

describe("untrusted review text", () => {
  it("stays text in every layout", async () => {
    setup([
      review(1, {
        title: XSS,
        body: XSS,
        authorName: XSS,
        insiderLabel: XSS,
        productTitle: XSS,
        media: [image("m1")],
      }),
    ]);
    const carousel = mountEl(CAROUSEL_TAG, { "product-id": "p1" });
    const gallery = mountEl(UGC_GALLERY_TAG, { "product-id": "p1" });
    const tab = mountEl<ArchwayFloatingTab>(FLOATING_TAB_TAG, { "product-id": "p1", label: XSS });
    const page = mountEl(ALL_REVIEWS_TAG, { heading: XSS });
    await settle();
    one<HTMLButtonElement>(tab, "[part=tab]").click();
    for (const el of [carousel, gallery, tab, page]) {
      expect(root(el).querySelector("script, img[src=x], img[onerror]"), el.localName).toBeNull();
      expect(root(el).textContent, el.localName).toContain(XSS);
      expect(el.querySelector("*"), el.localName).toBeNull();
    }
  });
});

describe("theme Liquid attribute contract parity (behavioral)", () => {
  it("clamps <archway-reviews-carousel> per-view strictly to 1..4 with default 3", async () => {
    setup([review(1), review(2), review(3), review(4), review(5)]);
    const measurePerView = async (attr?: string) => {
      const el = mountEl<ArchwayReviewsCarousel>(
        CAROUSEL_TAG,
        attr === undefined ? { "product-id": "p1" } : { "product-id": "p1", "per-view": attr },
      );
      await settle();
      el.measure();
      return el.visible;
    };
    expect(await measurePerView(undefined)).toBe(3);
    expect(await measurePerView("0")).toBe(1);
    expect(await measurePerView("-2")).toBe(1);
    expect(await measurePerView("2")).toBe(2);
    expect(await measurePerView("4")).toBe(4);
    expect(await measurePerView("99")).toBe(4);
  });

  it("observes position, product-id and label on <archway-floating-tab> and re-renders on live attribute changes", async () => {
    expect(ArchwayFloatingTab.observedAttributes).toEqual(["position", "product-id", "label"]);
    setup([review(1)]);
    const tab = mountEl<ArchwayFloatingTab>(FLOATING_TAB_TAG, {
      "product-id": "p1",
      position: "right",
      label: "Reviews",
    });
    await settle();
    expect(one<HTMLButtonElement>(tab, "[part=tab]").getAttribute("data-side")).toBe("right");
    expect(one<HTMLButtonElement>(tab, "[part=tab]").textContent).toContain("Reviews");

    tab.setAttribute("position", "left");
    tab.setAttribute("label", "Customer stories");
    await settle();
    expect(one<HTMLButtonElement>(tab, "[part=tab]").getAttribute("data-side")).toBe("left");
    expect(one<HTMLButtonElement>(tab, "[part=tab]").textContent).toContain("Customer stories");
  });
});
