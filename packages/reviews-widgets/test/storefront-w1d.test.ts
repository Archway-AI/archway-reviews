// @vitest-environment happy-dom
// Storefront fixes: video playback without native HLS, the merchant's Studio theme, deep links,
// votes kept across reloads, the forms chunk URL and nonce, and the full `createApi` client.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApi, parseTheme } from "../src/elements/api.ts";
import { ArchwayElement, define } from "../src/elements/base.ts";
import { resetVotes } from "../src/elements/card.ts";
import { openLightbox } from "../src/elements/lightbox.ts";
import { createMockApi, type MockReview } from "../src/elements/mock-api.ts";
import { ArchwayReviews, REVIEWS_TAG } from "../src/elements/reviews.ts";
import {
  DEFAULT_QUERY,
  type MediaItem,
  type Review,
  type ReviewMedia,
} from "../src/elements/types.ts";

function mockReview(id: string, overrides: Partial<MockReview> = {}): MockReview {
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
    submittedAt: "2026-12-01T10:00:00.000Z",
    replies: [],
    media: [],
    ...overrides,
  };
}

const wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await wait(10);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function videoItem(media: Partial<ReviewMedia>): MediaItem {
  return {
    media: {
      id: "v1",
      kind: "video",
      url: null,
      playbackUrl: null,
      posterUrl: null,
      width: null,
      height: null,
      ...media,
    },
    review: {} as Review,
  };
}

const sources = (root: ShadowRoot) =>
  Array.from(root.querySelectorAll("video source"), (s) => [
    s.getAttribute("src"),
    s.getAttribute("type"),
  ]);

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe("lightbox video", () => {
  const HLS = "https://cdn.example/v/ready.m3u8";
  const MP4 = "https://cdn.example/v/ready.mp4";

  it("never leaves an empty player when both URLs are playlists and HLS is not native", () => {
    vi.spyOn(HTMLMediaElement.prototype, "canPlayType").mockReturnValue("");
    const box = openLightbox([videoItem({ url: HLS, playbackUrl: HLS })], 0);
    const root = box.shadowRoot!;
    expect(sources(root)).toEqual([[HLS, "application/vnd.apple.mpegurl"]]);
    const link = root.querySelector<HTMLAnchorElement>(`a[href="${HLS}"]`);
    expect(link?.textContent).toBe("Open video");
    expect(root.textContent).toContain("This browser cannot play this video here.");
    box.close();
  });

  it("plays the MP4 (mp4Url, or a url that is not a playlist) where HLS is not native", () => {
    vi.spyOn(HTMLMediaElement.prototype, "canPlayType").mockReturnValue("");
    const WEBM = "https://cdn.example/original.webm";
    const box = openLightbox(
      [
        videoItem({ url: HLS, playbackUrl: HLS, mp4Url: MP4 }),
        videoItem({ url: MP4 }),
        videoItem({ url: WEBM }),
      ],
      0,
    );
    const root = box.shadowRoot!;
    expect(sources(root)).toEqual([[MP4, "video/mp4"]]);
    expect(root.querySelector(`a[href="${HLS}"]`)).toBeNull();
    // A raw upload may be WebM or QuickTime: its <source> names no type, so the browser sniffs it.
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" }));
    expect(sources(root)).toEqual([[MP4, null]]);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" }));
    expect(sources(root)).toEqual([[WEBM, null]]);
    box.close();
  });

  it("offers HLS first and the MP4 second where HLS is native (Safari)", () => {
    vi.spyOn(HTMLMediaElement.prototype, "canPlayType").mockReturnValue("maybe");
    const box = openLightbox([videoItem({ playbackUrl: HLS, mp4Url: MP4 })], 0);
    expect(sources(box.shadowRoot!)).toEqual([
      [HLS, "application/vnd.apple.mpegurl"],
      [MP4, "video/mp4"],
    ]);
    box.close();
  });
});

describe("Studio theme", () => {
  it("keeps only safe --ar-* declarations and maps named colors, radius and layout", () => {
    const theme = parseTheme({
      accentColor: "#112233",
      starColor: "red; } body { display:none",
      radius: 12,
      layout: "cards",
      starStyle: "rounded",
      colorScheme: "auto",
      cssVars: { "--ar-bg": "#ffffff", "--ar-fg": "#000;}*{x:y", color: "#fff" },
      autoDarkCssVars: { "--ar-bg": "#000000" },
    });
    expect(theme).toEqual({
      vars: "--ar-accent:#112233;--ar-radius:12px;--ar-bg:#ffffff",
      darkVars: "--ar-bg:#000000",
      colorScheme: "auto",
      layout: "cards",
      starStyle: "circle",
    });
    expect(parseTheme(null)).toBeNull();
  });

  describe("on <archway-reviews>", () => {
    beforeEach(() => define(REVIEWS_TAG, ArchwayReviews));
    afterEach(() => resetVotes());

    function mount(attrs: Record<string, string>, theme: Record<string, unknown>) {
      const mock = createMockApi({
        publicKey: "pk_test",
        reviews: [mockReview("r1"), mockReview("r2"), mockReview("r3")],
        config: { showVerifiedBadge: true, showPhotos: true, pageSize: 5, theme },
      });
      ArchwayElement.defaults = {
        publicKey: "pk_test",
        apiOrigin: "https://api.test",
        fetchImpl: mock.fetch,
      };
      const el = document.createElement(REVIEWS_TAG) as ArchwayReviews;
      el.setAttribute("product-id", "p1");
      for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
      document.body.append(el);
      return el;
    }

    it("applies the theme as host defaults and its layout unless the page sets one", async () => {
      const el = mount({}, { accentColor: "#112233", layout: "grid" });
      await until(() => !!el.shadowRoot?.querySelector(".ar-list"), "first load");
      const css = Array.from(el.shadowRoot!.querySelectorAll("style"), (s) => s.textContent).join(
        "",
      );
      expect(css).toContain(":host{--ar-accent:#112233}");
      expect(el.shadowRoot!.querySelector(".ar-list")?.getAttribute("data-layout")).toBe("grid");

      const own = mount({ layout: "list" }, { layout: "grid" });
      await until(() => !!own.shadowRoot?.querySelector(".ar-list"), "second load");
      expect(own.shadowRoot!.querySelector(".ar-list")?.getAttribute("data-layout")).toBe("list");
    });

    it("scrolls a #review-<id> link to its card inside the shadow root", async () => {
      const scrolled: string[] = [];
      vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(function (
        this: HTMLElement,
      ) {
        scrolled.push(this.id);
      });
      // Only this hub: every connected hub answers the hashchange that setting the hash fires.
      document.body.replaceChildren();
      location.hash = "#review-r2";
      // As on a page opened at the link: the hash is there before the element loads.
      await new Promise((resolve) => setTimeout(resolve, 0));
      try {
        const el = mount({}, {});
        await until(() => scrolled.length > 0, "scroll");
        expect(scrolled).toEqual(["review-r2"]);
        expect(el.shadowRoot!.getElementById("review-r2")).not.toBeNull();
      } finally {
        location.hash = "";
      }
    });
  });
});

describe("helpful votes", () => {
  afterEach(() => {
    localStorage.clear();
    vi.resetModules();
  });

  it("keeps the shopper's votes across page loads", async () => {
    localStorage.setItem("archway_rev_votes", JSON.stringify({ r9: "yes", bad: "maybe" }));
    vi.resetModules();
    const { reviewCard } = await import("../src/elements/card.ts");
    const api = createApi({
      apiOrigin: "https://api.test",
      publicKey: "pk_test",
      fetchImpl: createMockApi({ publicKey: "pk_test", reviews: [mockReview("r9")] }).fetch,
    });
    const [review] = (await api.productReviews("p1", { query: DEFAULT_QUERY, limit: 5 })).reviews;
    const card = reviewCard(review!, {
      showVerified: true,
      showMedia: true,
      shape: "star",
      actions: { vote: async () => null },
    });
    const up = card.querySelector("[part=vote-up]");
    expect(up?.getAttribute("aria-pressed")).toBe("true");
    expect(up?.getAttribute("aria-disabled")).toBe("true");
  });
});

describe("forms chunk URL", () => {
  let appended: HTMLScriptElement[];
  beforeEach(() => {
    appended = [];
    vi.spyOn(document.head, "append").mockImplementation((...nodes) => {
      for (const node of nodes) if (node instanceof HTMLScriptElement) appended.push(node);
    });
  });
  afterEach(() => {
    document.getElementById("archway-reviews-config")?.remove();
  });

  it("loads the page config's formsUrl with the storefront script's nonce", async () => {
    const config = document.createElement("script");
    config.type = "application/json";
    config.id = "archway-reviews-config";
    config.textContent = JSON.stringify({
      formsUrl: "https://cdn.shopify.example/ext/assets/archway-reviews-forms.js?v=7",
    });
    document.body.append(config);
    const current = document.createElement("script");
    current.src = "https://cdn.shopify.example/ext/assets/archway-reviews.js?v=7";
    current.nonce = "n0nce";
    vi.resetModules();
    Object.defineProperty(document, "currentScript", { configurable: true, get: () => current });
    let loader: typeof import("../src/elements/lazy-forms-remote.ts");
    try {
      loader = await import("../src/elements/lazy-forms-remote.ts");
    } finally {
      Reflect.deleteProperty(document, "currentScript");
    }
    loader.withForms(
      "openReport",
      () => {},
      () => {},
    );
    expect(appended.map((s) => [s.src, s.nonce])).toEqual([
      ["https://cdn.shopify.example/ext/assets/archway-reviews-forms.js?v=7", "n0nce"],
    ]);
  });
});

describe("createApi", () => {
  it("keeps the form requests for apps and headless storefronts", async () => {
    const mock = createMockApi({ publicKey: "pk_test", reviews: [] });
    const api = createApi({
      apiOrigin: "https://api.test",
      publicKey: "pk_test",
      fetchImpl: mock.fetch,
    });
    const result = await api.submitReview({
      productId: "p1",
      rating: 5,
      title: "Great",
      body: "Lovely mug.",
      authorDisplayName: "Sam",
      email: "sam@example.com",
      website: "",
      customAnswers: {},
    });
    expect(result.reviewId).toEqual(expect.any(String));
    expect(mock.calls.at(-1)).toMatchObject({ method: "POST", path: "/v1/pk_test/reviews" });
    expect(await api.customQuestions("p1")).toEqual([]);
  });
});
