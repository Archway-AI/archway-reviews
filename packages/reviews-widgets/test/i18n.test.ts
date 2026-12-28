// @vitest-environment happy-dom
// Storefront chrome strings come from the theme locale files: the `reviews-core` app embed writes
// `<script type="application/json" data-archway-i18n>` and the elements read it through `t()`.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ArchwayAllReviews, ALL_REVIEWS_TAG, ratingHead } from "../src/elements/all-reviews.ts";
import { ArchwayElement, define } from "../src/elements/base.ts";
import { resetVotes } from "../src/elements/card.ts";
import { ArchwayReviewsCarousel, CAROUSEL_TAG } from "../src/elements/carousel.ts";
import { ArchwayFloatingTab, FLOATING_TAB_TAG } from "../src/elements/floating-tab.ts";
import { widgetTrustLabels } from "../src/index.ts";
import { t } from "../src/elements/i18n.ts";
import { I18N_KEYS } from "../src/locales.ts";
import { createMockApi, type MockReview } from "../src/elements/mock-api.ts";
import { ArchwayReviews, REVIEWS_TAG } from "../src/elements/reviews.ts";
import { ArchwayStarBadge, STAR_BADGE_TAG } from "../src/elements/star-badge.ts";

const FR = {
  reviews: "Avis",
  stars_label: "{rating} sur 5 étoiles",
  rating_breakdown: "Répartition des notes",
  star_one: "1 étoile",
  star_two: "2 étoiles",
  star_three: "3 étoiles",
  star_four: "4 étoiles",
  star_five: "5 étoiles",
  recent_reviews: "Avis récents uniquement",
  recent_media: "Avis récents avec photo ou vidéo uniquement",
  selected_by_store: "Avis sélectionnés par la boutique",
  video_unavailable: "Cette vidéo ne peut pas être lue dans ce navigateur.",
  carousel_previous: "Avis précédents",
  carousel_next: "Avis suivants",
  carousel_label: "Avis clients",
  carousel_role: "carrousel",
  carousel_slide: "diapositive",
  carousel_position: "{index} sur {total}",
  questions: "Questions et réponses",
  write_review: "Rédiger un avis",
  ask_question: "Poser une question",
  qa_asked: "Question posée par {name}",
  qa_date: "le {date}",
  qa_anonymous: "Anonyme",
  qa_store: "Boutique",
  qa_none: "Aucune question pour le moment.",
  qa_unanswered: "Aucune réponse pour le moment.",
  qa_load_error: "Impossible de charger le formulaire pour poser une question. Réessayez.",
  qa_body: "Votre question (obligatoire)",
  qa_public_hint: "Votre question pourrait être publiée. N’indiquez aucune donnée personnelle.",
  qa_name: "Nom (facultatif)",
  qa_name_hint: "Laissez ce champ vide pour masquer votre nom aux autres clients.",
  qa_email: "Adresse e-mail (facultative)",
  qa_email_hint:
    "La boutique peut vous contacter à cette adresse. Les autres clients ne la verront pas.",
  qa_submit: "Envoyer la question",
  qa_cancel: "Annuler",
  qa_required: "Saisissez votre question.",
  qa_short: "Votre question doit comporter au moins {min} caractères.",
  qa_email_error: "Saisissez une adresse e-mail valide.",
  qa_conflict:
    "Cet envoi entre en conflit avec une question précédente. Vérifiez-la avant d’en poser une autre.",
  qa_invalid: "Vérifiez votre question et votre nom. Retirez les adresses e-mail de ces champs.",
  qa_retry:
    "Nous n’avons pas pu confirmer la réception de votre question. Réessayez dans ce formulaire.",
  qa_received:
    "Merci ! La boutique examinera votre question avant de décider de la publier ou non.",
  verified_buyer: "Acheteur vérifié",
  note_verified: "Cet avis est lié à un achat.",
  note_insider: "La personne qui a rédigé cet avis a un lien avec la marque.",
  note_incentive: "Une contrepartie a été proposée pour cet avis.",
  employee: "Personnel de la marque",
  affiliate: "Personne affiliée à la marque",
  sample: "Produit gratuit reçu en échange d’un avis honnête",
  helpful: "Utile ?",
  report: "Signaler",
  report_load_error: "Impossible de charger le formulaire de signalement. Réessayez.",
  report_prompt: "Pourquoi signalez-vous cet avis ?",
  report_submit: "Envoyer le signalement",
  report_group: "Signaler un avis",
  report_sent: "Merci. Nous examinerons cet avis.",
  report_error: "Échec de l’envoi. Réessayez.",
  report_spam: "Spam ou publicité",
  report_abusive: "Contenu injurieux ou offensant",
  report_personal_info: "Divulgation de données personnelles",
  report_fake: "Avis faux ou trompeur",
  report_unrelated: "Sans rapport avec ce produit ou cette boutique",
  show_original: "Voir l'original",
  translate: "Voir la traduction",
  ai_topics: "Sujets suggérés par l'IA :",
  ai_summary: "Résumé des avis par l'IA",
  show_more: "Plus d'avis",
  review_progress: "Avis affichés · {shown} sur {total}",
  reviews_loaded: "Avis chargés · {shown}",
  search_placeholder: "Rechercher dans les avis",
  customer_reviews: "Avis clients",
  search_hint: "Saisissez au moins 2 caractères, dont une lettre ou un chiffre.",
  filter_reviews: "Filtrer les avis",
  sort_reviews: "Trier les avis",
  sort_most_recent: "Les plus récents",
  sort_most_helpful: "Les plus utiles",
  sort_highest_rating: "Les mieux notés",
  sort_lowest_rating: "Les moins bien notés",
  sort_with_media: "Photos et vidéos en premier",
  with_media: "Avec photos et vidéos",
  verified_only: "Acheteurs vérifiés",
  all_variants: "Toutes les variantes",
  all: "Tous",
  clear_filters: "Effacer les filtres",
  no_matches: "Aucun avis ne correspond à ces filtres.",
  attribute_limit: "Sélectionnez jusqu’à six caractéristiques.",
  remove_filter: "Supprimer le filtre {name}",
  filter_by: "Filtrer par {name}",
  free_product: "Avis incité",
  store_response: "Réponse de la boutique",
  no_reviews: "Aucun avis pour le moment",
};

const ES = {
  reviews: "Reseñas",
  no_reviews: "Aún no hay reseñas",
  write_review: "Escribir una reseña",
};
const AR = { reviews: "التقييمات", questions: "الأسئلة والأجوبة", write_review: "اكتب تقييمًا" };

function dictionary(text: string): void {
  document.head.querySelector("script[data-archway-i18n]")?.remove();
  const script = document.createElement("script");
  script.type = "application/json";
  script.setAttribute("data-archway-i18n", "");
  script.textContent = text;
  document.head.append(script);
}

const wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check: () => boolean, label = "condition"): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await wait(10);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function review(id: string, overrides: Partial<MockReview> = {}): MockReview {
  return {
    id,
    subjectKind: "product",
    productId: "p1",
    rating: 5,
    title: `Title ${id}`,
    body: `Body ${id}`,
    authorName: "Sam",
    verifiedBuyer: true,
    insiderLabel: null,
    incentiveDisclosed: false,
    submittedAt: "2026-12-01T10:00:00.000Z",
    replies: [{ body: "Thanks!", postedAt: "2026-12-02T10:00:00.000Z" }],
    media: [],
    ...overrides,
  };
}

function setup(reviews: MockReview[]): void {
  const mock = createMockApi({ publicKey: "pk_test", reviews });
  ArchwayElement.defaults = {
    publicKey: "pk_test",
    apiOrigin: "https://api.test",
    fetchImpl: mock.fetch,
  };
}

async function hub(attrs: Record<string, string> = {}): Promise<ShadowRoot> {
  const el = document.createElement(REVIEWS_TAG);
  el.setAttribute("product-id", "p1");
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  document.body.append(el);
  await until(() => !!el.shadowRoot?.querySelector(".ar-hub"), "first load");
  return el.shadowRoot!;
}

const tabs = (root: ShadowRoot) =>
  Array.from(root.querySelectorAll("[role=tab]"), (tab) => tab.textContent?.trim());

beforeEach(() => {
  define(FLOATING_TAB_TAG, ArchwayFloatingTab);
  define(ALL_REVIEWS_TAG, ArchwayAllReviews);
  define(CAROUSEL_TAG, ArchwayReviewsCarousel);
  define(REVIEWS_TAG, ArchwayReviews);
  define(STAR_BADGE_TAG, ArchwayStarBadge);
});

afterEach(() => {
  document.head.querySelector("script[data-archway-i18n]")?.remove();
  document.body.replaceChildren();
  resetVotes();
});

describe("t()", () => {
  it("returns the fallback when the page has no dictionary", () => {
    expect(t("reviews", "Reviews")).toBe("Reviews");
  });

  it("keeps the store disclosure when an older dictionary has no selection label", () => {
    const fallback = "Selected by the store";
    expect(widgetTrustLabels("unsupported").selected_by_store).toBe(fallback);
    dictionary(JSON.stringify(ES));
    expect(t("selected_by_store", fallback)).toBe(fallback);
    dictionary(JSON.stringify(FR));
    expect(t("selected_by_store", fallback)).toBe(FR.selected_by_store);
  });

  it("returns the theme string for a known key", () => {
    dictionary(JSON.stringify(FR));
    expect(t("reviews", "Reviews")).toBe("Avis");
    expect(t("write_review", "Write a review")).toBe("Rédiger un avis");
  });

  it("reads the dictionary again when the page replaces it", () => {
    dictionary(JSON.stringify(FR));
    expect(t("reviews", "Reviews")).toBe("Avis");
    dictionary(JSON.stringify(ES));
    expect(t("reviews", "Reviews")).toBe("Reseñas");
  });

  it.each(["{not json", "", "null", "42", '"Avis"', '["Avis"]'])(
    "returns the fallback for a malformed dictionary %j",
    (text) => {
      dictionary(text);
      expect(t("reviews", "Reviews")).toBe("Reviews");
    },
  );

  it("ignores prototype keys, non-string and empty values", () => {
    dictionary(
      '{"__proto__":{"reviews":"Pwned"},"constructor":{"reviews":"Pwned"},"helpful":5,"report":["x"],"show_more":""}',
    );
    expect(t("reviews", "Reviews")).toBe("Reviews");
    expect(t("helpful", "Helpful?")).toBe("Helpful?");
    expect(t("report", "Report")).toBe("Report");
    expect(t("show_more", "Show more reviews")).toBe("Show more reviews");
    expect(({} as Record<string, unknown>).reviews).toBeUndefined();
  });

  it("has exactly the keys the theme app embed writes", () => {
    expect(I18N_KEYS.toSorted()).toEqual(Object.keys(FR).toSorted());
  });
});

describe("translated storefront chrome", () => {
  it("announces cumulative progress against the filtered total in French", async () => {
    dictionary(JSON.stringify(widgetTrustLabels("fr-FR")));
    setup([review("one"), review("two", { verifiedBuyer: false }), review("three")]);
    const root = await hub({ locale: "fr-FR", "page-size": "2", telemetry: "false" });
    const status = root.querySelector("[aria-live=polite]")!;
    expect(status.textContent).toBe("Avis affichés · 2 sur 3");
    root.querySelector<HTMLButtonElement>("[part=load-more]")!.click();
    await until(() => root.querySelectorAll("[part=review-card]").length === 3);
    expect(status.textContent).toBe("Avis affichés · 3 sur 3");
    root.querySelector<HTMLButtonElement>("[data-k=verified]")!.click();
    await until(() => root.querySelectorAll("[part=review-card]").length === 2);
    expect(status.textContent).toBe("Avis affichés · 2 sur 2");
  });

  it.each([
    ["fr", "Avis chargés · 2", "Avis chargés · 3"],
    ["en", "Showing 2 reviews", "Showing 3 reviews"],
  ])(
    "announces cumulative %s counts when the product response omits the total",
    async (locale, first, last) => {
      if (locale === "fr") dictionary(JSON.stringify(FR));
      setup([review("one"), review("two"), review("three")]);
      const fetchPage = ArchwayElement.defaults.fetchImpl!;
      ArchwayElement.defaults = {
        ...ArchwayElement.defaults,
        fetchImpl: async (input, init) => {
          const response = await fetchPage(input, init);
          if (!String(input).includes("/products/p1/reviews")) return response;
          const page = (await response.json()) as { filteredCount?: number };
          delete page.filteredCount;
          return Response.json(page);
        },
      };
      const root = await hub({ locale, "page-size": "2", telemetry: "false" });
      const status = root.querySelector("[aria-live=polite]")!;
      expect(status.textContent).toBe(first);
      root.querySelector<HTMLButtonElement>("[part=load-more]")!.click();
      await until(() => root.querySelectorAll("[part=review-card]").length === 3);
      expect(status.textContent).toBe(last);
    },
  );

  it.each([
    ["fr", "Avis chargés · 2", "Avis chargés · 1"],
    ["en", "2 reviews loaded.", "1 review loaded."],
  ])("announces only the newest batch of all reviews in %s", async (locale, first, last) => {
    if (locale === "fr") dictionary(JSON.stringify(FR));
    setup([review("one"), review("two"), review("three")]);
    const element = document.createElement(ALL_REVIEWS_TAG);
    element.setAttribute("locale", locale);
    element.setAttribute("page-size", "2");
    document.body.append(element);
    const root = element.shadowRoot!;
    await until(() => root.querySelectorAll("[part=review-card]").length === 2);
    const status = root.querySelector("[role=status]")!;
    expect(status.textContent).toBe(first);
    root.querySelector<HTMLButtonElement>("[part=load-more]")!.click();
    await until(() => root.querySelectorAll("[part=review-card]").length === 3);
    expect(status.textContent).toBe(last);
  });

  it("respects RTL placeholder order and renders the progress label as text", async () => {
    dictionary(JSON.stringify({ review_progress: "المجموع {total} · المعروض <b>{shown}</b>" }));
    setup([review("one"), review("two")]);
    const root = await hub({ locale: "ar-EG", "page-size": "1", telemetry: "false" });
    const status = root.querySelector("[aria-live=polite]")!;
    expect(status.closest("[dir]")?.getAttribute("dir")).toBe("rtl");
    expect(status.textContent).toBe("المجموع 2 · المعروض <b>1</b>");
    expect(status.childElementCount).toBe(0);
  });

  it.each([REVIEWS_TAG, ALL_REVIEWS_TAG])(
    "%s distinguishes media-first order from a media-only filter in the shopper's language",
    async (tag) => {
      dictionary(JSON.stringify(FR));
      setup([
        review("new", { submittedAt: "2026-12-02T00:00:00Z" }),
        review("photo", {
          rating: 1,
          media: [
            { id: "m", kind: "image", url: "https://cdn.example/m.jpg", width: 1, height: 1 },
          ],
        }),
      ]);
      const element = document.createElement(tag);
      if (tag === REVIEWS_TAG) element.setAttribute("product-id", "p1");
      document.body.append(element);
      const titles = () =>
        Array.from(
          element.shadowRoot!.querySelectorAll("[part=review-title]"),
          (node) => node.textContent,
        );
      await until(() => titles().length === 2);
      const root = element.shadowRoot!;
      if (tag === ALL_REVIEWS_TAG)
        expect(root.querySelector("h2")?.textContent).toBe(FR.customer_reviews);
      else
        expect(root.querySelector('[role="region"]')?.getAttribute("aria-label")).toBe(
          FR.customer_reviews,
        );
      const sort = root.querySelector<HTMLSelectElement>("select")!;
      expect(sort.getAttribute("aria-label")).toBe(FR.sort_reviews);
      expect(Array.from(sort.options, (o) => [o.value, o.textContent])).toEqual([
        ["most_recent", FR.sort_most_recent],
        ["most_helpful", FR.sort_most_helpful],
        ["highest_rating", FR.sort_highest_rating],
        ["lowest_rating", FR.sort_lowest_rating],
        ["with_media", FR.sort_with_media],
      ]);
      expect(sort.value).toBe("most_recent");
      expect(titles()).toEqual(["Title new", "Title photo"]);
      sort.value = "with_media";
      sort.dispatchEvent(new Event("change"));
      await until(() => titles()[0] === "Title photo");
      expect(titles()).toEqual(["Title photo", "Title new"]);
      const media = Array.from(root.querySelectorAll("button")).find(
        (button) => button.textContent === FR.with_media,
      )!;
      media.click();
      await until(() => titles().length === 1);
      expect(titles()).toEqual(["Title photo"]);
      expect(sort.value).toBe("with_media");
    },
  );

  it.each(["zh-CN", "ja-JP"])(
    "separates the verified count from the buyer filter in %s",
    async (locale) => {
      const labels = widgetTrustLabels(locale);
      dictionary(JSON.stringify(labels));
      setup([review("one"), review("two", { verifiedBuyer: false })]);
      const root = await hub();
      const summary = ratingHead(
        { count: 2, verifiedCount: 1, average: 5, histogram: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 2 } },
        "star",
      );
      expect(labels.verified_buyer).not.toBe(labels.verified_only);
      expect(summary.textContent).toContain(`${labels.verified_buyer} · 1`);
      expect(summary.textContent).not.toContain(labels.verified_only);
      expect(root.querySelector("[data-k=verified]")?.textContent).toBe(labels.verified_only);
    },
  );

  it("uses headless rating labels across the summary, filters, reviews and badge", async () => {
    dictionary(JSON.stringify(widgetTrustLabels("fr-FR")));
    setup([review("low", { rating: 1 }), review("high")]);
    const root = await hub();
    const summary = root.querySelector("[part=summary]")!;
    expect(summary.textContent).toContain("Avis · 2");
    expect(summary.querySelector("[part=stars]")?.getAttribute("aria-label")).toBe(
      "3 sur 5 étoiles",
    );
    const low = root.querySelector<HTMLButtonElement>("[data-k=h1]")!;
    expect(low.textContent).toContain("1 étoile");
    expect(low.getAttribute("aria-label")).toBe("1 étoile · Avis · 1");
    low.click();
    await until(() => !!root.querySelector(".ar-card"));
    expect(root.querySelector(".ar-card [part=stars]")?.getAttribute("aria-label")).toBe(
      "1 sur 5 étoiles",
    );
    const remove = root.querySelector<HTMLButtonElement>("[data-k=x-rating]")!;
    expect(remove.getAttribute("aria-label")).toBe("Supprimer le filtre 1 étoile");
    remove.click();
    await until(() => root.querySelectorAll(".ar-card").length === 2);
    const tab = document.createElement(FLOATING_TAB_TAG);
    document.body.append(tab);
    await until(() => !!tab.shadowRoot?.querySelector("[part=tab][aria-label]"));
    expect(tab.shadowRoot!.querySelector("[part=tab]")!.getAttribute("aria-label")).toBe(
      "Avis: 3.0 sur 5 étoiles, Avis · 2",
    );
    const badge = document.createElement(STAR_BADGE_TAG);
    badge.setAttribute("rating", "4.5");
    badge.setAttribute("count", "3");
    document.body.append(badge);
    await until(() => !!badge.shadowRoot?.querySelector("[part=badge]"));
    expect(badge.shadowRoot!.querySelector("[part=badge]")!.getAttribute("aria-label")).toBe(
      "4.5 sur 5 étoiles, Avis · 3",
    );
  });

  it("clears an empty media filter in French and restores focus without resetting sort", async () => {
    dictionary(JSON.stringify(FR));
    setup([review("new", { submittedAt: "2026-12-02T00:00:00Z" }), review("low", { rating: 1 })]);
    const element = document.createElement(ALL_REVIEWS_TAG);
    element.setAttribute("page-size", "1");
    document.body.append(element);
    const root = element.shadowRoot!;
    const title = () => root.querySelector("[part=review-title]")?.textContent;
    await until(() => title() === "Title new");
    const sort = root.querySelector<HTMLSelectElement>("select")!;
    sort.value = "lowest_rating";
    sort.dispatchEvent(new Event("change"));
    await until(() => title() === "Title low");

    const media = root.querySelector<HTMLButtonElement>("[part=chip]")!;
    media.click();
    await until(() => !!root.querySelector(".ar-empty"));
    expect(root.querySelector(".ar-empty [role=status]")?.textContent).toBe(FR.no_matches);
    expect(root.querySelector(".ar-empty")?.textContent).not.toContain(FR.no_reviews);
    const clear = root.querySelector<HTMLButtonElement>(".ar-empty button")!;
    expect(clear.textContent).toBe(FR.clear_filters);
    clear.focus();
    clear.click();
    await until(() => title() === "Title low");
    expect(root.activeElement).toBe(media);
    expect(media.getAttribute("aria-pressed")).toBe("false");
    expect(sort.value).toBe("lowest_rating");
    expect(root.querySelector(".ar-empty")).toBeNull();
  });

  it("honors the all-reviews locale and merchant heading alongside a partial dictionary", async () => {
    dictionary(JSON.stringify({ sort_reviews: "ترتيب التقييمات", sort_most_recent: "الأحدث" }));
    setup([review("one")]);
    const element = document.createElement(ALL_REVIEWS_TAG);
    element.setAttribute("locale", "ar-EG");
    element.setAttribute("heading", "آراء المشترين");
    document.body.append(element);
    await until(() => !!element.shadowRoot?.querySelector("select"));
    const root = element.shadowRoot!;
    const section = root.querySelector("section")!;
    expect(section.lang).toBe("ar-EG");
    expect(section.dir).toBe("rtl");
    expect(section.querySelector("h2")?.textContent).toBe("آراء المشترين");
    expect(section.querySelector("select")?.getAttribute("aria-label")).toBe("ترتيب التقييمات");
    expect(section.querySelector("option")?.textContent).toBe("الأحدث");
    expect(section.querySelector("[value=with_media]")?.textContent).toBe("Photos & videos first");
  });

  it("names the review filters and explains rejected searches in French", async () => {
    dictionary(JSON.stringify(FR));
    setup([review("one")]);
    const root = await hub();
    expect(
      root.querySelector(".ar-chips [data-k=media]")?.parentElement?.getAttribute("aria-label"),
    ).toBe(FR.filter_reviews);
    const search = root.querySelector<HTMLInputElement>("input[type=search]")!;
    search.value = "!!";
    search.dispatchEvent(new Event("input"));
    await until(() => !!root.querySelector("#ar-search-hint")?.textContent);
    expect(root.querySelector("#ar-search-hint")?.textContent).toBe(FR.search_hint);
  });

  it("names the carousel and each control with the host's slide order", async () => {
    dictionary(JSON.stringify(widgetTrustLabels("ja-JP")));
    setup([review("one"), review("two")]);
    const el = document.createElement(CAROUSEL_TAG);
    el.setAttribute("product-id", "p1");
    document.body.append(el);
    await until(() => !!el.shadowRoot?.querySelector("[part=slide]"));
    const part = (name: string) => el.shadowRoot!.querySelector(`[part=${name}]`)!;
    expect(part("carousel").getAttribute("aria-label")).toBe("カスタマーレビュー");
    expect(part("carousel").getAttribute("aria-roledescription")).toBe("カルーセル");
    expect(part("prev").getAttribute("aria-label")).toBe("前のレビュー");
    expect(part("next").getAttribute("aria-label")).toBe("次のレビュー");
    expect(part("slide").getAttribute("aria-roledescription")).toBe("スライド");
    expect(part("slide").getAttribute("aria-label")).toBe("全2件中1件目");
  });

  it("explains only visible disclosures and preserves custom labels as text", async () => {
    dictionary(JSON.stringify(FR));
    setup([
      review("yes", {
        rating: 1,
        insiderLabel: "Employee of this brand",
        incentiveDisclosed: true,
      }),
      review("sample", {
        verifiedBuyer: false,
        insiderLabel: "Affiliated with this brand",
        incentiveDisclosure: "Received free product in exchange for an honest review",
      }),
      review("custom", { verifiedBuyer: false, incentiveDisclosure: "<b>Gift</b>" }),
      review("no", { verifiedBuyer: false }),
    ]);
    const root = await hub();
    const details = (id: string) => root.querySelector(`#review-${id} details`);
    const summary = (id: string) => details(id)?.querySelector("summary")?.textContent;
    expect(summary("yes")).toContain(FR.verified_buyer);
    expect(summary("yes")).toContain(FR.employee);
    expect(summary("yes")).toContain(FR.free_product);
    expect(Array.from(details("yes")!.querySelectorAll("p"), (p) => p.textContent)).toEqual([
      FR.note_verified,
      FR.note_insider,
      FR.note_incentive,
    ]);
    expect(summary("sample")).toContain(FR.affiliate);
    expect(summary("sample")).toContain(FR.sample);
    expect(details("sample")?.textContent).not.toContain(FR.note_verified);
    expect(summary("custom")).toBe("<b>Gift</b>");
    expect(details("custom")?.querySelector("b")).toBeNull();
    expect(details("no")).toBeNull();
  });

  it("localizes report reasons, ARIA, failure and success without translating the submitted key", async () => {
    dictionary(JSON.stringify(FR));
    const { openReport } = await import("../src/elements/report.ts");
    const wrap = document.createElement("div");
    const reasons: string[] = [];
    openReport(wrap, async (reason) => {
      reasons.push(reason);
      if (reasons.length === 1) throw new Error("offline");
    });
    const select = wrap.querySelector("select")!;
    expect(select.getAttribute("aria-label")).toBe(FR.report_prompt);
    expect(wrap.querySelector('[role="group"]')?.getAttribute("aria-label")).toBe(FR.report_group);
    select.value = "personal_info";
    expect(select.selectedOptions[0]?.textContent).toBe(FR.report_personal_info);
    const submit = wrap.querySelector("button")!;
    expect(submit.textContent).toBe(FR.report_submit);
    submit.click();
    await wait();
    expect(wrap.querySelector('[role="alert"]')?.textContent).toBe(FR.report_error);
    submit.click();
    await wait();
    expect(wrap.textContent).toBe(FR.report_sent);
    expect(reasons).toEqual(["personal_info", "personal_info"]);
  });

  it("renders French chrome from the dictionary", async () => {
    dictionary(JSON.stringify(FR));
    setup([review("r1"), review("r2", { verifiedBuyer: false })]);
    const root = await hub({ locale: "fr", "show-qa": "true" });
    expect(tabs(root)).toEqual(["Avis (2)", "Questions et réponses (0)"]);
    expect(root.querySelector("[part=write-review]")?.textContent).toBe("Rédiger un avis");
    const search = root.querySelector<HTMLInputElement>("input[type=search]")!;
    expect(search.placeholder).toBe("Rechercher dans les avis");
    expect(search.getAttribute("aria-label")).toBe("Rechercher dans les avis");
    const text = root.textContent ?? "";
    for (const s of [
      "Acheteur vérifié",
      "Utile ?",
      "Signaler",
      "Réponse de la boutique",
      "Avec photos et vidéos",
      "Acheteurs vérifiés",
      "Tous",
    ]) {
      expect(text).toContain(s);
    }
    expect(text).not.toContain("Verified Buyer");
    expect(text).not.toContain("Write a review");
    expect(root.querySelector(".ar-hub[role=region]")?.getAttribute("dir")).toBe("ltr");
  });

  it("renders Spanish chrome and keeps English for keys the dictionary lacks", async () => {
    dictionary(JSON.stringify(ES));
    setup([review("r1")]);
    const root = await hub({ locale: "es" });
    expect(tabs(root)[0]).toBe("Reseñas (1)");
    expect(root.querySelector("[part=write-review]")?.textContent).toBe("Escribir una reseña");
    expect(root.textContent).toContain("Verified Buyer");
  });

  it("renders Arabic chrome right to left", async () => {
    dictionary(JSON.stringify(AR));
    setup([review("r1")]);
    const root = await hub({ locale: "ar", "show-qa": "true" });
    expect(tabs(root)).toEqual(["التقييمات (1)", "الأسئلة والأجوبة (0)"]);
    expect(root.querySelector("[part=write-review]")?.textContent).toBe("اكتب تقييمًا");
    expect(root.querySelector(".ar-hub[role=region]")?.getAttribute("dir")).toBe("rtl");
  });

  it("falls back to English when the dictionary is missing or malformed", async () => {
    setup([review("r1")]);
    let root = await hub();
    expect(tabs(root)[0]).toBe("Reviews (1)");
    document.body.replaceChildren();

    dictionary("{oops");
    root = await hub();
    expect(tabs(root)[0]).toBe("Reviews (1)");
    expect(root.querySelector("[part=write-review]")?.textContent).toBe("Write a review");
  });

  it("writes dictionary strings as text, never as markup", async () => {
    dictionary(JSON.stringify({ reviews: "<img src=x onerror=alert(1)>" }));
    setup([review("r1")]);
    const root = await hub();
    expect(root.querySelector("img[onerror]")).toBeNull();
    expect(tabs(root)[0]).toBe("<img src=x onerror=alert(1)> (1)");
  });

  it("translates the empty star badge", async () => {
    dictionary(JSON.stringify(ES));
    setup([]);
    const el = document.createElement(STAR_BADGE_TAG);
    el.setAttribute("product-id", "p1");
    document.body.append(el);
    await until(() => !!el.shadowRoot?.querySelector("[part=badge]"), "badge");
    const badge = el.shadowRoot!.querySelector("[part=badge]")!;
    expect(badge.textContent).toContain("Aún no hay reseñas");
    expect(badge.getAttribute("aria-label")).toBe("Aún no hay reseñas");
  });

  it("translates the write-a-review form heading in the forms code", async () => {
    dictionary(JSON.stringify(FR));
    setup([review("r1")]);
    const root = await hub();
    root.querySelector<HTMLButtonElement>("[part=write-review]")!.click();
    await until(() => !!root.querySelector("[role=dialog]"), "dialog");
    expect(root.querySelector("#ar-wr-h")?.textContent).toBe("Rédiger un avis");
  });
});
