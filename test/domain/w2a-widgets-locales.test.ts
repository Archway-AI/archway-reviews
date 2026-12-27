import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { SUPPORTED_LOCALES, localeDirection } from "../../src/domain/locales.ts";
import {
  WIDGET_LOCALES,
  WIDGET_STRINGS,
  renderAiSummaryHtml,
  renderAttributeRollupsHtml,
  renderCheckoutCroPreviewBadgeHtml,
  renderProductGroupBadgeHtml,
  renderProductQaHtml,
  renderReviewListHtml,
  renderReviewsWidgetSectionHtml,
  renderStarBadgeHtml,
  resolveWidgetLocale,
  widgetDirection,
  widgetTrustLabels,
  type PluralForms,
  type WidgetLocale,
  type WidgetReviewItem,
} from "../../packages/reviews-widgets/src/index.ts";
import {
  fillWidgetTemplate,
  formatWidgetDecimal,
  pluralizeWidget,
  widgetLanguageName,
} from "../../packages/reviews-widgets/src/locales.ts";

const NON_ENGLISH = WIDGET_LOCALES.filter((locale) => locale !== "en");

function review(overrides: Partial<WidgetReviewItem> = {}): WidgetReviewItem {
  return {
    id: "r1",
    subjectKind: "product",
    productId: "p1",
    rating: 4,
    title: "Great",
    body: "Works well.",
    authorName: "Sam",
    verifiedBuyer: true,
    insiderLabel: "Employee",
    incentiveDisclosed: true,
    language: "en",
    submittedAt: "2026-01-02T03:04:05Z",
    replies: [],
    media: [{ id: "m1", kind: "image", url: "https://cdn.example.com/a.jpg", width: 1, height: 1 }],
    ...overrides,
  };
}

function count(locale: WidgetLocale, n: number): string {
  return pluralizeWidget(WIDGET_STRINGS[locale].reviewCount, n, locale, String(n));
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** The `{{ name }}` variables used by a set of Liquid strings. */
function variables(texts: string[]): Set<string> {
  return new Set(
    texts.flatMap((t) => [...t.matchAll(/\{\{\s*(\w+)\s*\}\}/g)].map((m) => m[1] as string)),
  );
}

function leafStrings(forms: PluralForms | string): string[] {
  return typeof forms === "string" ? [forms] : Object.values(forms);
}

describe("widget locale list", () => {
  it("mirrors the core locale list and direction exactly", () => {
    expect([...WIDGET_LOCALES]).toEqual([...SUPPORTED_LOCALES]);
    for (const locale of SUPPORTED_LOCALES) {
      expect(widgetDirection(locale), locale).toBe(localeDirection(locale));
    }
  });

  it.each([
    ["pt-BR", "pt"],
    ["pt_PT", "pt"],
    ["nb", "no"],
    ["nn-NO", "no"],
    ["iw", "he"],
    ["zh-Hant", "zh"],
    ["zh_TW", "zh"],
    ["AR", "ar"],
    [" de-AT ", "de"],
    ["ru", "en"],
    ["xx", "en"],
    ["english", "en"],
    ["", "en"],
    [undefined, "en"],
    [null, "en"],
    [42, "en"],
  ])("resolves %s to %s", (tag, expected) => {
    expect(resolveWidgetLocale(tag)).toBe(expected);
  });

  it("marks only Arabic and Hebrew as right-to-left", () => {
    expect(WIDGET_LOCALES.filter((locale) => widgetDirection(locale) === "rtl")).toEqual([
      "ar",
      "he",
    ]);
  });
});

describe("widget strings", () => {
  const sample = WIDGET_STRINGS.en;
  const keys = Object.keys(sample) as (keyof typeof sample)[];

  it.each(WIDGET_LOCALES)("%s has every key, non-empty, with the right placeholders", (locale) => {
    const strings = WIDGET_STRINGS[locale];
    expect(Object.keys(strings).filter((key) => key !== "aiSummaryReviews")).toEqual(
      keys.filter((key) => key !== "aiSummaryReviews"),
    );
    for (const key of keys) {
      const value = strings[key];
      if (value === undefined) continue;
      for (const text of leafStrings(value)) expect(text.trim(), `${locale}.${key}`).not.toBe("");
    }
    expect(strings.starsLabel).toContain("{rating}");
    expect(strings.translatedFrom).toContain("{language}");
    expect(strings.reviewCount.other).toContain("{count}");
    expect(strings.acrossVariants.other).toContain("{count}");
    expect(strings.verifiedCount.other).toContain("{count}");
    expect(strings.reviewCount.other).toBeTruthy();
  });

  it.each(NON_ENGLISH)("%s is not a copy of the English headings", (locale) => {
    const s = WIDGET_STRINGS[locale];
    const en = WIDGET_STRINGS.en;
    for (const key of [
      "noReviewsYet",
      "noPublishedReviews",
      "verifiedBuyer",
      "incentivizedReview",
      "aiSummaryHeading",
      "positiveThemes",
      "criticalThemes",
      "buyerAttributes",
      "questionsAndAnswers",
      "merchant",
      "loadMoreReviews",
      "materialConnection",
      "noteVerifiedBuyer",
      "noteMaterialConnection",
      "noteIncentivized",
      "sharedFromOtherStores",
      "translatedFrom",
      "viewOriginal",
      "machineTranslated",
    ] as const) {
      expect(s[key], `${locale}.${key}`).not.toBe(en[key]);
    }
  });

  it.each(WIDGET_LOCALES)("%s keeps the FTC citation in the disclosure notes", (locale) => {
    expect(WIDGET_STRINGS[locale].noteMaterialConnection).toContain("FTC 16 CFR 465");
  });
});

describe("plurals and numbers", () => {
  it("uses Polish one, few and many forms", () => {
    expect(count("pl", 1)).toBe("1 opinia");
    expect(count("pl", 2)).toBe("2 opinie");
    expect(count("pl", 5)).toBe("5 opinii");
    expect(count("pl", 22)).toBe("22 opinie");
    expect(count("pl", 12)).toBe("12 opinii");
  });

  it("uses all six Arabic plural categories", () => {
    expect(count("ar", 0)).toBe("0 تقييم");
    expect(count("ar", 1)).toBe("تقييم واحد");
    expect(count("ar", 2)).toBe("تقييمان");
    expect(count("ar", 3)).toBe("3 تقييمات");
    expect(count("ar", 11)).toBe("11 تقييمًا");
    expect(count("ar", 100)).toBe("100 تقييم");
  });

  it("falls back to other when a locale has no form for the category", () => {
    expect(count("ja", 1)).toBe("1件のレビュー");
    expect(count("en", 1)).toBe("1 review");
    expect(count("en", 2)).toBe("2 reviews");
  });

  it("renders plural badge text end to end", () => {
    expect(renderStarBadgeHtml({ average: 4.5, count: 2, locale: "pl" })).toContain("(2 opinie)");
    expect(renderStarBadgeHtml({ average: 4.5, count: 5, locale: "pl" })).toContain("(5 opinii)");
    expect(renderStarBadgeHtml({ average: 4.5, count: 3, locale: "ar" })).toContain("(3 تقييمات)");
    expect(
      renderCheckoutCroPreviewBadgeHtml({ averageRating: 4, reviewCount: 5, locale: "pl" }),
    ).toContain("5 opinii");
  });

  it("groups and decimals follow the locale; English keeps en-US", () => {
    expect(renderStarBadgeHtml({ average: 4.5, count: 9412, locale: "de" })).toContain(
      "<strong>4,5</strong> <span>(9.412 Bewertungen)</span>",
    );
    expect(renderStarBadgeHtml({ average: 4.5, count: 9412 })).toContain("(9,412 reviews)");
    expect(formatWidgetDecimal(4.5, "en")).toBe("4.5");
    // The machine-readable attribute never localizes.
    expect(renderStarBadgeHtml({ average: 4.5, count: 9412, locale: "de" })).toContain(
      'data-rating="4.5"',
    );
    // Arabic keeps Latin digits so they match the data attributes.
    expect(renderStarBadgeHtml({ average: 4.5, count: 12, locale: "ar" })).toContain("4.5");
  });

  it("composes the group badge with localized plurals", () => {
    const html = renderProductGroupBadgeHtml({
      averageRating: 4.9,
      reviewCount: 142,
      variantCount: 4,
      includesCrossStoreShares: true,
      verifiedReviewCount: 3,
      locale: "pl",
    });
    expect(html).toContain("142 opinie w 4 wariantach · 3 zweryfikowane");
    expect(html).toContain(WIDGET_STRINGS.pl.sharedFromOtherStores);
    expect(html).toContain('data-rating="4.9"');
  });

  it("names languages with Intl.DisplayNames and falls back to the uppercase code", () => {
    expect(widgetLanguageName("es", "en")).toBe("Spanish");
    expect(widgetLanguageName("es", "de")).toBe("Spanisch");
    expect(widgetLanguageName("zz", "en")).toBe("ZZ");
    expect(widgetLanguageName("not a code", "en")).toBe("NOT A CODE");
    expect(fillWidgetTemplate("a {x} b {y}", { x: "1" })).toBe("a 1 b {y}");
  });
});

describe("trust labels for signed and imported reviews", () => {
  it("keeps Portuguese display variants distinct without changing API language", () => {
    expect(widgetTrustLabels(" PT_pt ").no_reviews).toBe("Ainda não existem avaliações");
    expect(widgetTrustLabels("pt-BR").no_reviews).toBe("Ainda não há avaliações");
    expect(widgetTrustLabels("pt-x-PT")).toEqual(widgetTrustLabels("pt"));
    expect(widgetTrustLabels("pt-PT-!")).toEqual(widgetTrustLabels("en"));
  });

  it.each(WIDGET_LOCALES)(
    "%s shows independent, localized explanations and specific disclosures",
    (locale) => {
      const labels = widgetTrustLabels(locale);
      expect(labels).toMatchObject({
        show_more: WIDGET_STRINGS[locale].loadMoreReviews,
        no_reviews: WIDGET_STRINGS[locale].noReviewsYet,
      });
      const sample = review({
        insiderLabel: WIDGET_STRINGS.en.employee,
        incentiveDisclosed: false,
        incentiveDisclosure: WIDGET_STRINGS.en.sample,
      });
      const html = renderReviewListHtml([sample], { locale });
      const text = html.split("<summary>")[1]!.split("</summary>")[0]!;
      for (const label of [labels.verified_buyer, labels.employee, labels.sample])
        expect(text).toContain(label);
      for (const note of [labels.note_verified, labels.note_insider, labels.note_incentive])
        expect(html).toContain(note);
      const hidden = renderReviewListHtml([sample], { locale, showVerifiedBadge: false });
      expect(hidden).not.toContain("archway-badge-verified");
      expect(hidden).not.toContain(labels.note_verified);
      expect(hidden).toContain(labels.note_incentive);
      expect(hidden).toContain(labels.note_insider);
      const custom = renderReviewListHtml(
        [review({ insiderLabel: "<i>Partner</i>", incentiveDisclosure: "<i>Gift</i>" })],
        { locale },
      );
      expect(custom).toContain("&lt;i&gt;Gift&lt;/i&gt;");
      expect(custom).toContain("&lt;i&gt;Partner&lt;/i&gt;");
    },
  );
  it("leaves an unlabelled review without an empty disclosure control", () => {
    expect(
      renderReviewListHtml([
        review({ verifiedBuyer: false, insiderLabel: null, incentiveDisclosed: false }),
      ]),
    ).not.toContain("<details");
  });
});

describe("English output and fallback", () => {
  const summary = { count: 2, average: 4.5, histogram: { "1": 0, "2": 0, "3": 0, "4": 1, "5": 1 } };

  it("renders today's exact badge, list and disclosure markup with no locale or en", () => {
    const badge = `<div class="archway-reviews-badge" data-rating="4.5" data-count="2"><span aria-label="4.5 out of 5 stars">★★★★★</span> <strong>4.5</strong> <span>(2 reviews)</span></div>`;
    expect(renderStarBadgeHtml({ average: 4.5, count: 2 })).toBe(badge);
    expect(renderStarBadgeHtml({ average: 4.5, count: 2, locale: "en" })).toBe(badge);
    expect(renderStarBadgeHtml({ average: null, count: 0 })).toBe(
      `<div class="archway-reviews-badge" data-count="0"><span>No reviews yet</span></div>`,
    );
    expect(renderReviewListHtml([])).toBe(
      `<section class="archway-reviews-list"><p>No published reviews yet.</p></section>`,
    );
    const list = renderReviewListHtml([review()]);
    expect(list).toBe(renderReviewListHtml([review()], { locale: "en" }));
    expect(list).toContain('<span class="archway-badge-verified">Verified Buyer</span>');
    expect(list).toContain('<span class="archway-badge-incentive">Incentivized Review</span>');
    expect(list).toContain('alt="Customer review photo"');
    expect(list).toContain('aria-label="4 out of 5 stars"');
    expect(list).toContain("<h3>Great</h3><p>Works well.</p>");
    expect(list).not.toContain("archway-review-translation");
  });

  it("keeps the English section root, disclosure notes and legacy AI summary count", () => {
    const base = {
      subjectKind: "product" as const,
      summary,
      reviews: [review()],
      page: { pageSize: 5, nextCursor: "c1" },
    };
    const none = renderReviewsWidgetSectionHtml(base);
    expect(renderReviewsWidgetSectionHtml({ ...base, locale: "en" })).toBe(none);
    expect(
      none.startsWith(
        '<section class="archway-reviews-widget" data-archway-reviews-widget data-subject="product">',
      ),
    ).toBe(true);
    expect(none).toContain(
      '<li class="archway-disclosure-verified"><strong>Verified Buyer</strong>: A purchase is linked to this review.</li>',
    );
    expect(none).toContain(
      '<li class="archway-disclosure-insider"><strong>Material connection</strong>: labelled reviews come from employees or others connected to the brand (FTC 16 CFR 465).</li>',
    );
    expect(none).toContain(
      '<li class="archway-disclosure-incentive"><strong>Incentivized Review</strong>: A reward was offered for this review.</li>',
    );
    expect(none).toContain('data-next-cursor="c1">Load more reviews</button>');
    const ai = renderAiSummaryHtml({
      summaryText: "Good.",
      sourceReviewCount: 1234,
      minRatingSeen: 2,
      maxRatingSeen: 5,
      positiveThemes: [],
      criticalThemes: ["Noise"],
    });
    expect(ai).toContain('<p class="tabular-nums">1234 reviews · 2–5★</p>');
    expect(ai).toContain("<h3>AI review summary</h3>");
    expect(
      renderAttributeRollupsHtml([
        { attributeKey: "fit", label: "Fit", totalResponses: 3, averageScale: 4, valueCounts: [] },
      ]),
    ).toContain("4.0 / 5");
    expect(
      renderProductQaHtml([
        {
          id: "q1",
          state: "published",
          body: "Does it fit?",
          authorDisplayName: null,
          answers: [{ authorKind: "merchant", authorDisplayName: null, body: "Yes." }],
        },
      ]),
    ).toContain('<span class="archway-badge">Merchant</span>');
  });
});

describe("localized rendering", () => {
  const summary = { count: 2, average: 4.5, histogram: { "1": 0, "2": 0, "3": 0, "4": 1, "5": 1 } };
  const section = (locale: string) =>
    renderReviewsWidgetSectionHtml({
      subjectKind: "product",
      summary,
      reviews: [review()],
      page: { pageSize: 5, nextCursor: "c1" },
      locale,
    });

  it("sets lang on the section root and dir=rtl only for ar and he", () => {
    expect(section("es")).toContain('data-subject="product" lang="es">');
    expect(section("pt-BR")).toContain('data-subject="product" lang="pt">');
    expect(section("ar")).toContain('data-subject="product" lang="ar" dir="rtl">');
    expect(section("he")).toContain('data-subject="product" lang="he" dir="rtl">');
    expect(section("de")).not.toContain("dir=");
    expect(section("ru")).not.toContain("lang=");
  });

  it.each(["zh-TW", " zh_hant ", "ZH-HANT-cn", "zh-HK", "zh-MO", "zh-TW-u-nu-latn"])(
    "uses Traditional Chinese display text for %s while preserving the supported locale",
    (tag) => {
      expect(resolveWidgetLocale(tag)).toBe("zh");
      const html = section(tag);
      expect(html).toContain('lang="zh-Hant"');
      expect(html).toContain("已驗證買家");
      expect(html).toContain("2 則評價");
      expect(html).toContain("查看更多評價");
      expect(widgetTrustLabels(tag).carousel_next).toBe("下一組評價");
    },
  );

  it.each(["zh", "zh-Hans-TW", "zh-CN", "zh-x-tw", "zh-SG", "zh-Two"])(
    "keeps the default Chinese display for %s",
    (tag) => {
      expect(section(tag)).toBe(section("zh"));
      expect(widgetTrustLabels(tag)).toEqual(widgetTrustLabels("zh"));
    },
  );

  it("renders the Arabic and Hebrew sections right-to-left in their own words", () => {
    const ar = section("ar");
    expect(ar).toContain(WIDGET_STRINGS.ar.verifiedBuyer);
    expect(ar).toContain(WIDGET_STRINGS.ar.loadMoreReviews);
    expect(ar).not.toContain("Verified Buyer");
    expect(section("he")).toContain(WIDGET_STRINGS.he.incentivizedReview);
  });

  it.each(["ar", "he"])("lets buyer text set its own direction in %s", (locale) => {
    expect(section(locale)).toContain('<h3 dir="auto">Great</h3><p dir="auto">Works well.</p>');
    const translated = renderReviewListHtml(
      [
        review({
          isTranslated: true,
          translatedTo: locale,
          translatedFrom: "en",
          originalBody: "Original.",
        }),
      ],
      { locale },
    );
    expect(translated).toContain(
      `<h3 lang="${locale}" dir="rtl">Great</h3><p lang="${locale}" dir="rtl">Works well.</p>`,
    );
    expect(translated).toContain('<div lang="en" dir="ltr"><p>Original.</p></div>');
    expect(translated).not.toContain('dir="auto"');
    const toEnglish = renderReviewListHtml(
      [
        review({
          isTranslated: true,
          translatedTo: "en-US",
          translatedFrom: locale,
          originalBody: "מקור.",
        }),
      ],
      { locale },
    );
    expect(toEnglish).toContain('<p lang="en-US" dir="ltr">Works well.</p>');
    expect(toEnglish).toContain(`<div lang="${locale}" dir="rtl">`);
  });

  it.each(["fa", "ur-PK"])("isolates %s originals from the widget language", (translatedFrom) => {
    for (const locale of ["en", "ar", "he"]) {
      const html = renderReviewListHtml(
        [
          review({
            isTranslated: true,
            translatedTo: locale,
            translatedFrom,
            originalTitle: "A tall hat.",
            originalBody: "کلاه خوبی است.",
          }),
        ],
        { locale },
      );
      expect(html).toContain(
        `<div lang="${translatedFrom}"><h3 dir="auto">A tall hat.</h3><p dir="auto">کلاه خوبی است.</p></div>`,
      );
    }
  });

  it.each(NON_ENGLISH)("%s renders no English chrome in the section", (locale) => {
    const html = section(locale);
    for (const english of [
      "Verified Buyer",
      "Incentivized Review",
      "Load more reviews",
      "Material connection",
      "Customer review photo",
      "out of 5 stars",
    ]) {
      expect(html, `${locale}: ${english}`).not.toContain(english);
    }
  });

  it("localizes the rich sections and badges", () => {
    const html = renderReviewsWidgetSectionHtml({
      subjectKind: "product",
      summary,
      reviews: [review()],
      locale: "fr",
      aiSummary: {
        summaryText: "Bien.",
        sourceReviewCount: 1,
        minRatingSeen: 3,
        maxRatingSeen: 5,
        positiveThemes: [],
        criticalThemes: [],
      },
      attributes: [
        {
          attributeKey: "fit",
          label: "Taille",
          totalResponses: 3,
          averageScale: 4.5,
          valueCounts: [],
        },
      ],
      qa: [
        {
          id: "q1",
          state: "published",
          body: "Q?",
          authorDisplayName: null,
          answers: [{ authorKind: "merchant", authorDisplayName: null, body: "A." }],
        },
      ],
    });
    expect(html).toContain("Synthèse des avis par IA");
    expect(html).toContain("1 avis · 3–5★");
    expect(html).toContain("Attributs des acheteurs");
    expect(html).toContain("4,5 / 5");
    expect(html).toContain("Questions et réponses");
    expect(html).toContain("Anonyme");
    expect(html).toContain('<span class="archway-badge">Vendeur</span>');
  });

  it("keeps JSON-LD prefixes English (machine-read) in a localized section", () => {
    const html = renderReviewsWidgetSectionHtml({
      subjectKind: "product",
      summary,
      reviews: [review()],
      locale: "de",
      jsonLd: { productName: "Mug", productUrl: "https://shop.example/p/mug", productId: "p1" },
    });
    expect(html).toContain("[Disclosure: Employee] [Incentivized review] Works well.");
  });
});

describe("storefront theme locale files", () => {
  const dir = join(process.cwd(), "extensions/theme-app-extension/locales");
  const EXPECTED = [
    "es",
    "fr",
    "de",
    "it",
    "pt-BR",
    "pt-PT",
    "nl",
    "sv",
    "da",
    "nb",
    "fi",
    "pl",
    "ja",
    "ko",
    "zh-CN",
    "zh-TW",
    "ar",
    "he",
    "tr",
  ];
  const CATEGORIES = new Set(["zero", "one", "two", "few", "many", "other"]);
  const readJson = (name: string): unknown => JSON.parse(readFileSync(join(dir, name), "utf8"));
  // A node is a plural group when it is an object whose keys are all plural categories.
  const isPlural = (v: unknown): v is Record<string, string> =>
    isObject(v) && Object.keys(v).length > 0 && Object.keys(v).every((k) => CATEGORIES.has(k));

  /** Leaf paths; plural groups collapse to one path mapped to all their strings. */
  function collect(node: unknown, path = "", out = new Map<string, string[]>()) {
    if (typeof node === "string") out.set(path, [node]);
    else if (isPlural(node)) out.set(path, Object.values(node));
    else if (isObject(node)) {
      for (const [key, child] of Object.entries(node))
        collect(child, path ? `${path}.${key}` : path + key, out);
    } else throw new Error(`bad value at ${path}`);
    return out;
  }
  const en = collect(readJson("en.default.json"));

  it("ships the three English keys for the translation disclosure", () => {
    expect(en.get("reviews.translation.translated_from")).toEqual([
      "Translated from {{ language }}",
    ]);
    expect(en.get("reviews.translation.view_original")).toEqual(["View original"]);
    expect(en.get("reviews.translation.machine_translated")).toEqual(["Machine-translated by AI"]);
  });

  it("has a file for every storefront locale and nothing else", () => {
    const files = readdirSync(dir)
      .filter((f) => f.endsWith(".json"))
      .toSorted();
    const expected = [
      ...EXPECTED.map((l) => `${l}.json`),
      "en.default.json",
      "en.default.schema.json",
    ].toSorted();
    expect(files).toEqual(expected);
  });

  it.each(EXPECTED)("%s.json has the English key tree, plural groups and variables", (name) => {
    const tree = collect(readJson(`${name}.json`));
    expect([...tree.keys()].toSorted()).toEqual([...en.keys()].toSorted());
    for (const [path, texts] of tree) {
      for (const text of texts) expect(text.trim(), `${name}: ${path}`).not.toBe("");
      const english = en.get(path) as string[];
      const node = path
        .split(".")
        .reduce<unknown>(
          (acc, key) => (acc as Record<string, unknown>)[key],
          readJson(`${name}.json`),
        );
      if (isPlural(node)) {
        expect(Object.keys(node), `${name}: ${path}`).toEqual(
          expect.arrayContaining(["one", "other"]),
        );
      }
      // A translation may drop a variable (Arabic "one"), never invent one.
      for (const variable of variables(texts)) {
        expect(variables(english).has(variable), `${name}: ${path} uses {{ ${variable} }}`).toBe(
          true,
        );
      }
      // Singular strings keep every variable the English string has.
      if (!isPlural(node)) {
        expect(variables(texts), `${name}: ${path}`).toEqual(variables(english));
      }
    }
  });

  it.each(["pl", "ar", "he"])("%s adds the plural categories its language needs", (name) => {
    const forms = (readJson(`${name}.json`) as { reviews: { count: Record<string, string> } })
      .reviews.count;
    const extra = Object.keys(forms).filter((k) => k !== "one" && k !== "other");
    expect(extra.length).toBeGreaterThan(0);
  });

  it.each(["zh-TW", "zh-CN"])("%s uses the right script", (name) => {
    const json = JSON.stringify(readJson(`${name}.json`));
    if (name === "zh-TW") {
      expect(json).toContain("顧客評價");
      expect(json).not.toContain("顾客评价");
    } else {
      expect(json).toContain("顾客评价");
    }
  });

  it("does not copy English into the other storefront locales", () => {
    for (const name of EXPECTED) {
      const tree = collect(readJson(`${name}.json`));
      for (const key of [
        "reviews.heading",
        "reviews.verified_buyer",
        "reviews.ai_summary.heading",
        "reviews.translation.view_original",
        "reviews.translation.machine_translated",
      ]) {
        expect(tree.get(key), `${name}: ${key}`).not.toEqual(en.get(key));
      }
    }
  });
});
