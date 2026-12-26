import { describe, expect, it } from "vitest";

import {
  buildProductReviewsJsonLd,
  fetchProductReviews,
  hydrateReviewsWidgets,
  renderReviewListHtml,
  renderReviewsWidgetSectionHtml,
  type HydratableWidgetElement,
  type WidgetReviewItem,
} from "../../packages/reviews-widgets/src/index.ts";

const SUMMARY = { count: 1, average: 5, histogram: { "1": 0, "2": 0, "3": 0, "4": 0, "5": 1 } };

function review(overrides: Record<string, unknown> = {}): WidgetReviewItem {
  return {
    id: "r1",
    subjectKind: "product",
    productId: "p1",
    rating: 5,
    title: "Excelente",
    body: "Muy bueno.",
    authorName: "Ana",
    verifiedBuyer: false,
    insiderLabel: null,
    incentiveDisclosed: false,
    language: "es",
    submittedAt: "2026-02-03T04:05:06Z",
    replies: [],
    media: [],
    ...overrides,
  } as WidgetReviewItem;
}

/** A review the server machine-translated from Spanish into English. */
const TRANSLATED = {
  title: "Excellent",
  body: "Very good.",
  isTranslated: true,
  translatedFrom: "es",
  translatedTo: "en",
  originalTitle: "Excelente",
  originalBody: "Muy bueno.",
};

function jsonResponse(body: unknown, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function fetchStub(body: unknown) {
  const urls: string[] = [];
  const fetchImpl = (async (url: string) => {
    urls.push(String(url));
    return jsonResponse(body);
  }) as unknown as typeof fetch;
  return { urls, fetchImpl };
}

describe("translation disclosure in the review list", () => {
  it("renders the translation, the notice and a no-JavaScript original toggle", () => {
    const html = renderReviewListHtml([review(TRANSLATED)]);
    expect(html).toContain(
      '<p class="archway-review-translation" data-translated-from="es">Translated from Spanish · Machine-translated by AI</p>',
    );
    expect(html).toContain(
      '<details class="archway-review-original"><summary>View original</summary><div lang="es"><h3>Excelente</h3><p>Muy bueno.</p></div></details>',
    );
    // The translated text is marked with the target language, the original with the source.
    expect(html).toContain('<h3 lang="en">Excellent</h3><p lang="en">Very good.</p>');
    expect(html).not.toContain("<script");
  });

  it("localizes the notice and the toggle, naming the source language in that locale", () => {
    const html = renderReviewListHtml([review({ ...TRANSLATED, translatedTo: "de" })], {
      locale: "de",
    });
    expect(html).toContain(
      '<p class="archway-review-translation" data-translated-from="es">Übersetzt aus: Spanisch · Maschinell von KI übersetzt</p>',
    );
    expect(html).toContain("<summary>Original anzeigen</summary>");
    expect(html).toContain('<h3 lang="de">Excellent</h3>');
  });

  it("lays Arabic and Hebrew translated text and originals out right-to-left", () => {
    const html = renderReviewListHtml(
      [review({ ...TRANSLATED, translatedFrom: "ar", translatedTo: "he", originalBody: "ممتاز" })],
      { locale: "he" },
    );
    expect(html).toContain('<p lang="he" dir="rtl">Very good.</p>');
    expect(html).toContain('<div lang="ar" dir="rtl"><h3>Excelente</h3><p>ممتاز</p></div>');
  });

  it("omits the original title when the reviewer wrote none", () => {
    const html = renderReviewListHtml([
      review({ ...TRANSLATED, title: null, originalTitle: null }),
    ]);
    expect(html).toContain('<div lang="es"><p>Muy bueno.</p></div>');
  });

  it("escapes hostile original and translated text and hostile language tags", () => {
    const html = renderReviewListHtml([
      review({
        ...TRANSLATED,
        title: "<b>t</b>",
        body: "<script>alert(1)</script>",
        originalTitle: '"><img src=x onerror=alert(1)>',
        originalBody: "<img src=x onerror=alert(2)> & 'quote'",
        translatedFrom: 'es" onmouseover="alert(3)',
        translatedTo: 'en"><script>alert(4)</script>',
      }),
    ]);
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<img");
    expect(html).not.toMatch(/onerror=alert\(\d\)>/);
    expect(html).toContain("&lt;img src=x onerror=alert(2)&gt; &amp; &#39;quote&#39;");
    expect(html).toContain("&quot;&gt;&lt;img src=x onerror=alert(1)&gt;");
    // A malformed language tag is dropped from lang, and escaped in the data attribute.
    expect(html).not.toMatch(/lang="[^"]*onmouseover/);
    expect(html).toContain('data-translated-from="es&quot; onmouseover=&quot;alert(3)"');
    expect(html).not.toContain('onmouseover="');
  });

  it("falls back to the uppercase code for a language it cannot name", () => {
    const html = renderReviewListHtml([review({ ...TRANSLATED, translatedFrom: "zz" })]);
    expect(html).toContain("Translated from ZZ · Machine-translated by AI");
  });

  it("still discloses the translation when no original is available", () => {
    const html = renderReviewListHtml([
      review({ ...TRANSLATED, originalBody: undefined, originalTitle: undefined }),
    ]);
    expect(html).toContain("Machine-translated by AI");
    expect(html).not.toContain("<details");
  });

  it("leaves untranslated reviews, and reviews with isTranslated false, alone", () => {
    const plain = renderReviewListHtml([review()]);
    expect(plain).not.toContain("archway-review-translation");
    expect(plain).toContain("<h3>Excelente</h3><p>Muy bueno.</p>");
    expect(renderReviewListHtml([review({ isTranslated: false })])).toBe(plain);
  });

  it("carries the disclosure through the full widget section in the shopper's locale", () => {
    const html = renderReviewsWidgetSectionHtml({
      subjectKind: "product",
      summary: SUMMARY,
      reviews: [review(TRANSLATED)],
      locale: "fr",
    });
    expect(html).toContain(
      "Traduit (langue d’origine : espagnol) · Traduit automatiquement par IA",
    );
    expect(html).toContain("<summary>Voir l’original</summary>");
  });
});

describe("JSON-LD publishes only what the reviewer wrote", () => {
  const params = {
    productName: "Mug",
    productUrl: "https://shop.example/p/mug",
    productId: "p1",
    summary: SUMMARY,
  };

  it("uses the original title and body for a translated review", () => {
    const doc = buildProductReviewsJsonLd({
      ...params,
      reviews: [review({ ...TRANSLATED, insiderLabel: "Employee", incentiveDisclosed: true })],
    });
    const node = doc.review?.[0];
    expect(node?.name).toBe("Excelente");
    expect(node?.reviewBody).toBe("[Disclosure: Employee] [Incentivized review] Muy bueno.");
    expect(JSON.stringify(doc)).not.toContain("Very good");
    expect(JSON.stringify(doc)).not.toContain("Excellent");
  });

  it("drops the name when the original had no title", () => {
    const doc = buildProductReviewsJsonLd({
      ...params,
      reviews: [review({ ...TRANSLATED, originalTitle: null })],
    });
    expect(doc.review?.[0]).not.toHaveProperty("name");
    expect(doc.review?.[0]?.reviewBody).toBe("Muy bueno.");
  });

  it("skips a translated review that has no original instead of publishing machine text", () => {
    const doc = buildProductReviewsJsonLd({
      ...params,
      reviews: [
        review({ ...TRANSLATED, originalBody: undefined }),
        review({ id: "r2", body: "Fine." }),
      ],
    });
    expect(doc.review).toHaveLength(1);
    expect(doc.review?.[0]?.reviewBody).toBe("Fine.");
  });

  it("emits original text in the rendered section script too", () => {
    const html = renderReviewsWidgetSectionHtml({
      subjectKind: "product",
      summary: SUMMARY,
      reviews: [review(TRANSLATED)],
      locale: "de",
      jsonLd: { productName: "Mug", productUrl: "https://shop.example/p/mug", productId: "p1" },
    });
    const script =
      /<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "";
    expect(script).toContain("Muy bueno.");
    expect(script).not.toContain("Very good.");
  });

  it("leaves untranslated JSON-LD as before", () => {
    const doc = buildProductReviewsJsonLd({ ...params, reviews: [review()] });
    expect(doc.review?.[0]?.name).toBe("Excelente");
    expect(doc.review?.[0]?.reviewBody).toBe("Muy bueno.");
  });
});

function page(reviews: unknown[], config?: unknown) {
  return {
    reviews,
    summary: SUMMARY,
    nextCursor: null,
    ...(config === undefined ? {} : { config }),
  };
}

describe("fetchProductReviews", () => {
  const options = { apiOrigin: "https://api.example", publicKey: "pk", productId: "p1" };

  it("maps language and translateTo to query parameters", async () => {
    const { urls, fetchImpl } = fetchStub(page([]));
    await fetchProductReviews({
      ...options,
      limit: 5,
      language: "es",
      translateTo: "de",
      fetchImpl,
    });
    const url = new URL(urls[0] ?? "");
    expect(url.pathname).toBe("/v1/pk/products/p1/reviews");
    expect(url.searchParams.get("limit")).toBe("5");
    expect(url.searchParams.get("language")).toBe("es");
    expect(url.searchParams.get("translateTo")).toBe("de");
  });

  it("sends no query string by default", async () => {
    const { urls, fetchImpl } = fetchStub(page([]));
    await fetchProductReviews({ ...options, fetchImpl });
    expect(urls[0]).toBe("https://api.example/v1/pk/products/p1/reviews");
  });

  it("accepts translated reviews and the optional config fields", async () => {
    const { fetchImpl } = fetchStub(
      page([TRANSLATED_WIRE()], {
        showVerifiedBadge: true,
        showPhotos: true,
        autoTranslate: true,
        defaultLocale: "ja",
      }),
    );
    const result = await fetchProductReviews({ ...options, fetchImpl });
    expect(result.reviews[0]?.originalBody).toBe("Muy bueno.");
    expect(result.config?.autoTranslate).toBe(true);
    expect(result.config?.defaultLocale).toBe("ja");
  });

  it("drops an unknown defaultLocale but rejects malformed config fields", async () => {
    const ok = fetchStub(
      page([], { showVerifiedBadge: true, showPhotos: true, defaultLocale: "xx" }),
    );
    const result = await fetchProductReviews({ ...options, fetchImpl: ok.fetchImpl });
    expect(result.config).toEqual({ showVerifiedBadge: true, showPhotos: true });
    for (const bad of [{ autoTranslate: "yes" }, { defaultLocale: 7 }]) {
      const { fetchImpl } = fetchStub(
        page([], { showVerifiedBadge: true, showPhotos: true, ...bad }),
      );
      await expect(fetchProductReviews({ ...options, fetchImpl })).rejects.toThrow(
        "Invalid Archway Reviews response",
      );
    }
  });

  it.each([
    ["no translatedFrom", { translatedFrom: undefined }],
    ["no originalBody", { originalBody: undefined }],
    ["a numeric originalBody", { originalBody: 5 }],
    ["a null translatedFrom", { translatedFrom: null }],
  ])("rejects isTranslated true with %s", async (_label, change) => {
    const { fetchImpl } = fetchStub(page([{ ...TRANSLATED_WIRE(), ...change }]));
    await expect(fetchProductReviews({ ...options, fetchImpl })).rejects.toThrow(
      "Invalid Archway Reviews response",
    );
  });

  it.each([
    ["isTranslated", "yes"],
    ["translatedTo", 3],
    ["originalTitle", 3],
  ])("rejects a wrongly typed %s", async (key, value) => {
    const { fetchImpl } = fetchStub(page([{ ...TRANSLATED_WIRE(), [key]: value }]));
    await expect(fetchProductReviews({ ...options, fetchImpl })).rejects.toThrow(
      "Invalid Archway Reviews response",
    );
  });

  it("rejects the whole page when one review in it is invalid", async () => {
    const { fetchImpl } = fetchStub(
      page([TRANSLATED_WIRE(), { ...TRANSLATED_WIRE(), id: "r2", originalBody: undefined }]),
    );
    await expect(fetchProductReviews({ ...options, fetchImpl })).rejects.toThrow();
  });

  it("allows a null originalTitle", async () => {
    const { fetchImpl } = fetchStub(page([{ ...TRANSLATED_WIRE(), originalTitle: null }]));
    await expect(fetchProductReviews({ ...options, fetchImpl })).resolves.toBeDefined();
  });
});

function TRANSLATED_WIRE(): Record<string, unknown> {
  return { ...review(TRANSLATED) };
}

function host(config: Record<string, unknown>) {
  const attrs = new Map<string, string>([["data-archway-reviews-config", JSON.stringify(config)]]);
  const el: HydratableWidgetElement & { attrs: Map<string, string> } = {
    attrs,
    innerHTML: "",
    getAttribute: (name) => attrs.get(name) ?? null,
    setAttribute: (name, value) => void attrs.set(name, value),
  };
  return el;
}

describe("hydrateReviewsWidgets with a locale", () => {
  it("passes translateTo to the API and renders in that locale with lang and dir", async () => {
    const { urls, fetchImpl } = fetchStub({
      reviews: [TRANSLATED_WIRE()],
      summary: SUMMARY,
      nextCursor: null,
    });
    const el = host({ publicKey: "pk", productId: "p1", translateTo: "ar" });
    const count = await hydrateReviewsWidgets({
      root: { querySelectorAll: () => [el] },
      apiOrigin: "https://api.example",
      fetchImpl,
    });
    expect(count).toBe(1);
    expect(new URL(urls[0] ?? "").searchParams.get("translateTo")).toBe("ar");
    expect(el.innerHTML).toContain("ترجمة آلية بالذكاء الاصطناعي");
    expect(el.innerHTML).toContain("<summary>عرض النص الأصلي</summary>");
    expect(el.attrs.get("lang")).toBe("ar");
    expect(el.attrs.get("dir")).toBe("rtl");
  });

  it("renders in an explicit locale without asking for translations", async () => {
    const { urls, fetchImpl } = fetchStub({
      reviews: [review()],
      summary: SUMMARY,
      nextCursor: null,
    });
    const el = host({ publicKey: "pk", productId: "p1", locale: "es-MX" });
    await hydrateReviewsWidgets({
      root: { querySelectorAll: () => [el] },
      apiOrigin: "https://api.example",
      fetchImpl,
    });
    expect(urls[0]).toBe("https://api.example/v1/pk/products/p1/reviews");
    expect(el.innerHTML).toContain("5 de 5 estrellas");
    expect(el.attrs.get("lang")).toBe("es");
    expect(el.attrs.has("dir")).toBe(false);
  });

  it("preserves Traditional Chinese after hydration without requesting translation", async () => {
    const { urls, fetchImpl } = fetchStub({
      reviews: [review()],
      summary: SUMMARY,
      nextCursor: null,
    });
    const el = host({ publicKey: "pk", productId: "p1", locale: "zh-Hant" });
    await hydrateReviewsWidgets({
      root: { querySelectorAll: () => [el] },
      apiOrigin: "https://api.example",
      fetchImpl,
    });
    expect(new URL(urls[0] ?? "").searchParams.has("translateTo")).toBe(false);
    expect(el.innerHTML).toContain("滿分 5 星");
    expect(el.attrs.get("lang")).toBe("zh-Hant");
  });

  it("renders English and sets no lang when no locale is configured", async () => {
    const { fetchImpl } = fetchStub({ reviews: [review()], summary: SUMMARY, nextCursor: null });
    const el = host({ publicKey: "pk", productId: "p1" });
    await hydrateReviewsWidgets({
      root: { querySelectorAll: () => [el] },
      apiOrigin: "https://api.example",
      fetchImpl,
    });
    expect(el.innerHTML).toContain("★");
    expect(el.attrs.has("lang")).toBe(false);
  });
});
