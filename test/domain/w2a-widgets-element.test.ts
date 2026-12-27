import { afterEach, describe, expect, it, vi } from "vitest";

import { defineArchwayReviewsElement } from "../../packages/reviews-widgets/src/index.ts";

// A tiny stand-in for the browser: just enough of customElements, HTMLElement and a shadow root.
class FakeShadowRoot {
  innerHTML = "";
  listeners = new Map<string, (event: { target?: unknown }) => void>();
  addEventListener(type: string, listener: (event: { target?: unknown }) => void) {
    this.listeners.set(type, listener);
  }
}

class FakeHTMLElement {
  attrs = new Map<string, string>();
  shadow: FakeShadowRoot | undefined;
  attachCalls = 0;
  getAttribute(name: string) {
    return this.attrs.get(name) ?? null;
  }
  setAttribute(name: string, value: string) {
    this.attrs.set(name, value);
  }
  attachShadow(init: { mode: string }) {
    expect(init).toEqual({ mode: "open" });
    this.attachCalls += 1;
    this.shadow = new FakeShadowRoot();
    return this.shadow;
  }
}

class FakeRegistry {
  defined = new Map<string, unknown>();
  get(name: string) {
    return this.defined.get(name);
  }
  define(name: string, ctor: unknown) {
    if (this.defined.has(name)) throw new Error("already defined");
    this.defined.set(name, ctor);
  }
}

interface ElementInstance extends FakeHTMLElement {
  connectedCallback(): Promise<void>;
  attributeChangedCallback(): void;
  render(cursor?: string): Promise<void>;
}

const TRANSLATED_REVIEW = {
  id: "r1",
  subjectKind: "product",
  productId: "p1",
  rating: 5,
  title: "Excellent",
  body: "Very good.",
  authorName: "Ana",
  verifiedBuyer: false,
  insiderLabel: null,
  incentiveDisclosed: false,
  language: "es",
  submittedAt: "2026-02-03T04:05:06Z",
  replies: [],
  media: [],
  isTranslated: true,
  translatedFrom: "es",
  translatedTo: "ar",
  originalTitle: "Excelente",
  originalBody: "Muy bueno <b>y</b>.",
};

function setup(page: unknown = null) {
  const registry = new FakeRegistry();
  vi.stubGlobal("customElements", registry);
  vi.stubGlobal("HTMLElement", FakeHTMLElement);
  const urls: string[] = [];
  const body = page ?? {
    reviews: [TRANSLATED_REVIEW],
    summary: { count: 1, average: 5, histogram: { "1": 0, "2": 0, "3": 0, "4": 0, "5": 1 } },
    nextCursor: null,
  };
  const fetchImpl = (async (url: string) => {
    urls.push(String(url));
    return { ok: true, status: 200, json: async () => body };
  }) as unknown as typeof fetch;
  return { registry, urls, fetchImpl };
}

function create(registry: FakeRegistry, tag: string, attrs: Record<string, string>) {
  const Ctor = registry.get(tag) as new () => ElementInstance;
  const el = new Ctor();
  for (const [name, value] of Object.entries(attrs)) el.setAttribute(name, value);
  return el;
}

const ATTRS = { "api-origin": "https://api.example", "public-key": "pk", "product-id": "p1" };

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("defineArchwayReviewsElement", () => {
  it("does nothing, without throwing, when the browser APIs are missing", () => {
    expect(defineArchwayReviewsElement()).toBe(false);
    vi.stubGlobal("customElements", new FakeRegistry());
    expect(defineArchwayReviewsElement()).toBe(false);
  });

  it("registers once and does not throw when the tag is already defined", () => {
    const { registry, fetchImpl } = setup();
    expect(defineArchwayReviewsElement({ fetchImpl })).toBe(true);
    expect(registry.get("archway-reviews")).toBeTypeOf("function");
    expect(defineArchwayReviewsElement({ fetchImpl })).toBe(false);
    expect(defineArchwayReviewsElement({ tagName: "my-reviews", fetchImpl })).toBe(true);
    expect(registry.get("my-reviews")).toBeTypeOf("function");
  });

  it("observes the five documented attributes", () => {
    const { registry, fetchImpl } = setup();
    defineArchwayReviewsElement({ fetchImpl });
    const Ctor = registry.get("archway-reviews") as { observedAttributes: string[] };
    expect(Ctor.observedAttributes).toEqual([
      "api-origin",
      "public-key",
      "product-id",
      "locale",
      "limit",
    ]);
  });

  it("sets dir=rtl and lang on the host for Arabic and asks the API for translations", async () => {
    const { registry, urls, fetchImpl } = setup();
    defineArchwayReviewsElement({ fetchImpl });
    const el = create(registry, "archway-reviews", { ...ATTRS, locale: "ar", limit: "3" });
    await el.connectedCallback();
    expect(el.attrs.get("lang")).toBe("ar");
    expect(el.attrs.get("dir")).toBe("rtl");
    const url = new URL(urls[0] ?? "");
    expect(url.pathname).toBe("/v1/pk/products/p1/reviews");
    expect(url.searchParams.get("translateTo")).toBe("ar");
    expect(url.searchParams.get("limit")).toBe("3");
  });

  it("renders the localized section, disclosure and original text into an open shadow root", async () => {
    const { registry, fetchImpl } = setup();
    defineArchwayReviewsElement({ fetchImpl });
    const el = create(registry, "archway-reviews", { ...ATTRS, locale: "ar" });
    await el.connectedCallback();
    expect(el.attachCalls).toBe(1);
    const html = el.shadow?.innerHTML ?? "";
    expect(html.startsWith("<style>")).toBe(true);
    expect(html).toContain(':host([dir="rtl"])');
    expect(html).toContain(".archway-review-translation");
    expect(html).toContain(".archway-review-original");
    expect(html).toContain('lang="ar" dir="rtl"');
    expect(html).toContain(
      '<p class="archway-review-translation" data-translated-from="es">تُرجم من الإسبانية · ترجمة آلية بالذكاء الاصطناعي</p>',
    );
    expect(html).toContain("<summary>عرض النص الأصلي</summary>");
    expect(html).toContain(
      '<div lang="es" dir="ltr"><h3>Excelente</h3><p>Muy bueno &lt;b&gt;y&lt;/b&gt;.</p></div>',
    );
    expect(html).not.toContain("<b>");
  });

  it("keeps the display script when the translation service uses a base language", async () => {
    const { registry, urls, fetchImpl } = setup();
    defineArchwayReviewsElement({ fetchImpl });
    const el = create(registry, "archway-reviews", { ...ATTRS, locale: "zh-TW" });
    await el.connectedCallback();
    expect(new URL(urls[0] ?? "").searchParams.get("translateTo")).toBe("zh");
    expect(el.attrs.get("lang")).toBe("zh-Hant");
    expect(el.shadow?.innerHTML).toContain("譯自西班牙文 · 由 AI 機器翻譯");
  });

  it("renders English, with no translateTo and no lang on the host, when no locale is set", async () => {
    const { registry, urls, fetchImpl } = setup();
    defineArchwayReviewsElement({ fetchImpl });
    const el = create(registry, "archway-reviews", ATTRS);
    await el.connectedCallback();
    expect(new URL(urls[0] ?? "").searchParams.has("translateTo")).toBe(false);
    expect(el.attrs.has("lang")).toBe(false);
    expect(el.attrs.has("dir")).toBe(false);
    expect(el.shadow?.innerHTML).toContain("Translated from Spanish · Machine-translated by AI");
  });

  it("sets ltr for a left-to-right locale and resolves tags like nb", async () => {
    const { registry, urls, fetchImpl } = setup();
    defineArchwayReviewsElement({ fetchImpl });
    const el = create(registry, "archway-reviews", { ...ATTRS, locale: "nb" });
    await el.connectedCallback();
    expect(el.attrs.get("lang")).toBe("no");
    expect(el.attrs.get("dir")).toBe("ltr");
    expect(new URL(urls[0] ?? "").searchParams.get("translateTo")).toBe("no");
  });

  it("renders nothing and fetches nothing when a required attribute is missing", async () => {
    const { registry, urls, fetchImpl } = setup();
    defineArchwayReviewsElement({ fetchImpl });
    const el = create(registry, "archway-reviews", { "api-origin": "https://api.example" });
    await el.connectedCallback();
    expect(urls).toHaveLength(0);
    expect(el.shadow?.innerHTML).toBe("");
  });

  it("fails closed on an invalid response and keeps what it had", async () => {
    const bad = {
      reviews: [{ ...TRANSLATED_REVIEW, originalBody: undefined }],
      summary: { count: 1, average: 5, histogram: { "1": 0, "2": 0, "3": 0, "4": 0, "5": 1 } },
      nextCursor: null,
    };
    const { registry, fetchImpl } = setup(bad);
    defineArchwayReviewsElement({ fetchImpl });
    const el = create(registry, "archway-reviews", { ...ATTRS, locale: "es" });
    await el.connectedCallback();
    expect(el.shadow?.innerHTML).toBe("");
  });

  it("re-renders on attribute change only while connected, and wires pagination once", async () => {
    const { registry, urls, fetchImpl } = setup();
    defineArchwayReviewsElement({ fetchImpl });
    const el = create(registry, "archway-reviews", { ...ATTRS, locale: "es" });
    el.attributeChangedCallback();
    expect(urls).toHaveLength(0);
    await el.connectedCallback();
    expect(urls).toHaveLength(1);
    el.setAttribute("locale", "de");
    el.attributeChangedCallback();
    await vi.waitFor(() => expect(urls).toHaveLength(2));
    expect(new URL(urls[1] ?? "").searchParams.get("translateTo")).toBe("de");
    expect(el.attachCalls).toBe(1);
    expect(el.shadow?.listeners.has("click")).toBe(true);
  });

  it("loads the next page when the load-more button is clicked", async () => {
    const page = {
      reviews: [TRANSLATED_REVIEW],
      summary: { count: 2, average: 5, histogram: { "1": 0, "2": 0, "3": 0, "4": 0, "5": 2 } },
      nextCursor: "cur 1",
    };
    const { registry, urls, fetchImpl } = setup(page);
    defineArchwayReviewsElement({ fetchImpl });
    const el = create(registry, "archway-reviews", { ...ATTRS, locale: "es", limit: "1" });
    await el.connectedCallback();
    expect(el.shadow?.innerHTML).toContain('data-next-cursor="cur 1">Cargar más reseñas</button>');
    el.shadow?.listeners.get("click")?.({ target: { getAttribute: () => "cur 1" } });
    await vi.waitFor(() => expect(urls).toHaveLength(2));
    expect(new URL(urls[1] ?? "").searchParams.get("cursor")).toBe("cur 1");
  });
});
