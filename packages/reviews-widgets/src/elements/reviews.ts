// <archway-reviews>: the product-page reviews and Q&A hub. One `HubState` drives every region.
// Until the first page arrives the shadow root keeps a <slot>, so the server-rendered light
// DOM stays visible (no layout shift, still indexable). With server-rendered content there is no
// loading skeleton beside it, and a failed load leaves that content in place. The first page
// renders as soon as it arrives; the optional sections (AI summary, topics, Q&A, fit, media strip,
// family rollup) fill in as each resolves. Each load gets a new `#load` id, and every late
// response for an older load is dropped. Every query change bumps `seq`, resets the list, the
// family reviews and a pinned deep-linked review, and fetches page 1; a response for an old `seq`
// is dropped. Load more appends.
//
// Wave 2: the hub speaks the shopper's locale (`locale` attribute, else the page's <html lang>).
// It sets `lang`, and `dir="rtl"` for Arabic and Hebrew, and asks the API for disclosed machine
// translations into that locale unless `translate="false"`. AI topic chips filter the list.
// Engagement beacons (`telemetry="false"` turns them off) go to `POST /v1/:pk/telemetry`.

import { CARD_CSS, QA_CSS, REVIEWS_CSS, SUMMARY_CSS } from "./styles.ts";
import {
  createReviewsTelemetry,
  writeCartSessionAttribute,
  type ReviewsTelemetry,
  type ReviewsTelemetryEventType,
} from "../index.ts";
import { parseSummary, searchable, type StorefrontApi } from "./api.ts";
import { ArchwayApiElement } from "./api-element.ts";
import { boolAttr, starShape } from "./base.ts";
import {
  appendNew,
  bar,
  cardActions,
  noMatches,
  ratingHead,
  ratingMenu,
  reviewSort,
} from "./all-reviews.ts";
import { mediaThumb, moreButton, retryNotice, reviewCard } from "./card.ts";
import { activeIn, h, icon, ICONS, langDir, plural, starLabel, type Child } from "./dom.ts";
import { t } from "./i18n.ts";
import { buildQa } from "./qa.ts";
import {
  DEFAULT_DISPLAY,
  DEFAULT_QUERY,
  mediaItems,
  type AiSummary,
  type AttributeFilter,
  type AttributeSummary,
  type DisplayConfig,
  type GroupRollup,
  type MediaItem,
  type Question,
  type RatingSummary,
  type Review,
  type ReviewPage,
  type ReviewQuery,
  type Topic,
} from "./types.ts";
import { showLightbox, withForms } from "./lazy-forms.ts";

export const REVIEWS_TAG = "archway-reviews";

interface HubState {
  query: ReviewQuery;
  reviews: readonly Review[];
  nextCursor: string | null;
  summary: RatingSummary;
  /** How many reviews the current filters keep, from the last list response. */
  filteredCount: number | null;
  config: DisplayConfig;
  /** List fetches after the first load. */
  list: "idle" | "loading" | "more" | "error";
  aiSummary: AiSummary | null;
  attributes: AttributeSummary[];
  questions: Question[];
  rollup: GroupRollup | null;
  mediaStrip: MediaItem[];
  topics: Topic[];
  /**
   * Reviews shared across the product family, shown after the list and kept out of its filters.
   * `idle` offers the button; `error` offers a retry.
   */
  family: readonly Review[];
  familyState: "idle" | "loading" | "error" | "done";
  /** A `#review-<id>` review that is not on the loaded pages, shown first. */
  pinned: Review | null;
}

const initial = (): HubState => ({
  query: DEFAULT_QUERY,
  reviews: [],
  nextCursor: null,
  summary: parseSummary(null),
  filteredCount: null,
  config: DEFAULT_DISPLAY,
  list: "idle",
  aiSummary: null,
  attributes: [],
  questions: [],
  rollup: null,
  mediaStrip: [],
  topics: [],
  family: [],
  familyState: "idle",
  pinned: null,
});

const isFiltered = (q: ReviewQuery): boolean =>
  q.rating !== null ||
  q.withMedia ||
  q.verifiedOnly ||
  q.search !== "" ||
  !!q.variantId ||
  !!q.attribute ||
  !!q.topic;

type Ui = {
  sum: HTMLElement;
  ai: HTMLElement;
  strip: HTMLElement;
  attrs: HTMLElement;
  chips: HTMLElement;
  topics: HTMLElement;
  ratings: HTMLElement;
  status: HTMLElement;
  list: HTMLElement;
  more: HTMLButtonElement;
  sort: HTMLSelectElement;
  variant: HTMLSelectElement;
  search: HTMLInputElement;
  hint: HTMLElement;
  qa: HTMLElement;
};

const pills = (items: readonly string[]) =>
  items.length
    ? h(
        "ul",
        { class: "ar-pills" },
        items.map((item) => h("li", { class: "ar-badge", dir: "auto" }, item)),
      )
    : h("p", { class: "ar-muted" }, t("ai_none", "None mentioned"));

/** Glyph and screen-reader word per topic sentiment. */
const TOPIC_SENTIMENT = {
  positive: ["✓", "topic_positive", "Positive"],
  mixed: ["~", "topic_mixed", "Mixed"],
  negative: ["✗", "topic_negative", "Negative"],
} as const;

const chip = (label: Child, pressed: boolean, k: string, onClick: () => void) =>
  h(
    "button",
    { type: "button", class: "ar-chip", "aria-pressed": String(pressed), "data-k": k, onClick },
    label,
  );

/** One tracker per API origin and key, so every hub on a page shares the session token. */
const trackers = new Map<
  string,
  { readonly fetchImpl: typeof fetch | undefined; readonly tracker: ReviewsTelemetry }
>();

const removable = (label: Child, name: string, k: string, onClick: () => void) =>
  h(
    "button",
    {
      type: "button",
      class: "ar-chip ar-chip-x",
      "aria-label": t("remove_filter", "Remove {name} filter").replace("{name}", () => name),
      "data-k": k,
      onClick,
    },
    label,
    icon(ICONS.close, 12),
  );

export class ArchwayReviews extends ArchwayApiElement {
  static observedAttributes = ["product-id", "public-key", "api-origin"];

  protected readonly css = CARD_CSS + QA_CSS + SUMMARY_CSS + REVIEWS_CSS;
  #s: HubState = initial();
  #seq = 0;
  /** The product load: bumped by `#load` and on disconnect, never by a filter change. */
  #load = 0;
  #started = false;
  /** Unset until the first successful load. The server-rendered slot stays visible meanwhile. */
  #ui: Ui | null = null;
  #timer: ReturnType<typeof setTimeout> | undefined;
  readonly #cards = new Map<string, HTMLElement>();
  #closeWrite: ((restoreFocus?: boolean) => void) | null = null;
  #carted = false;
  readonly #onHash = () => void this.#revealHash();

  connectedCallback(): void {
    this.#started = true;
    addEventListener("hashchange", this.#onHash);
    void this.#loadAll();
  }

  disconnectedCallback(): void {
    this.#started = false;
    this.#seq++;
    this.#load++;
    removeEventListener("hashchange", this.#onHash);
    clearTimeout(this.#timer);
    this.#closeWrite?.(false);
  }

  attributeChangedCallback(_name: string, before: string | null, after: string | null): void {
    if (before !== after) this.reload();
  }

  override readonly reload = () => {
    if (this.#started) void this.#loadAll();
  };

  #on(name: string, fallback = true): boolean {
    return boolAttr(this, name, fallback);
  }

  get #productId(): string {
    return this.getAttribute("product-id")?.trim() ?? "";
  }

  #limit(): number {
    const n = Number(this.getAttribute("page-size"));
    if (Number.isInteger(n) && n >= 1 && n <= 50) return n;
    return this.#s.config.pageSize;
  }

  get #translateTo(): string | null {
    return this.#on("translate") ? this.widgetLocale : null;
  }

  /** The merchant's heading (the theme block's `heading` setting), else the translated default. */
  get #title(): string {
    return this.getAttribute("heading")?.trim() || t("customer_reviews", "Customer reviews");
  }

  /** Best effort and never throws. The first interaction also tags the Shopify cart. */
  #track(type: ReviewsTelemetryEventType, extra?: { reviewId?: string; topic?: string }): void {
    const api = this.api;
    const id = this.#productId;
    if (!api || !id || !this.#on("telemetry")) return;
    try {
      const { apiOrigin, publicKey, fetchImpl } = api.config;
      const key = `${apiOrigin} ${publicKey}`;
      let entry = trackers.get(key);
      if (!entry || entry.fetchImpl !== fetchImpl) {
        // A custom fetch (a headless storefront, a test) carries the beacons too.
        const custom = fetchImpl ? { fetchImpl, sendBeacon: undefined } : {};
        entry = { fetchImpl, tracker: createReviewsTelemetry({ apiOrigin, publicKey, ...custom }) };
        trackers.set(key, entry);
      }
      const { tracker } = entry;
      tracker.track(type, id, extra);
      if (type !== "widget_viewed" && !this.#carted && "Shopify" in window) {
        this.#carted = true;
        void writeCartSessionAttribute({ sessionToken: tracker.sessionToken });
      }
    } catch {
      // Beacons never get in the shopper's way.
    }
  }

  #set(patch: Partial<HubState>, focus?: string): void {
    this.#s = { ...this.#s, ...patch };
    // The family state also drives the summary's "Show reviews from this product family" button.
    this.#render(focus, !!patch.query || !!patch.familyState);
  }

  // -------------------------------------------------------------------------------- loading

  async #loadAll(): Promise<void> {
    const load = ++this.#load;
    ++this.#seq;
    clearTimeout(this.#timer);
    this.#closeWrite?.(false);
    this.#closeWrite = null;
    this.#cards.clear();
    this.#ui = null;
    this.#s = initial();
    this.#clearJsonLd();

    const api = this.api;
    const id = this.#productId;
    if (!api || !id) return this.mount(h("slot"));
    const ssr = !!this.querySelector(":scope>:not(template,script)");
    const heading = h("h2", null, this.#title);
    // Keep an open dialog mounted while the first page replaces its placeholder.
    const content = h("div");
    const status = h("p", { "aria-live": "polite" });
    const write = this.#writeButton(api, id, status);
    this.mount(content);
    const state = (body: HTMLElement) =>
      content.replaceChildren(
        h("slot"),
        h(
          "section",
          { class: "ar-box" },
          heading,
          body,
          status,
          write && h("div", { class: "ar-write" }, write),
        ),
      );
    // Server-rendered reviews stay the only list until the first load; the button joins them.
    if (ssr) {
      content.replaceChildren(h("slot"), status);
      if (write) content.append(h("div", { class: "ar-write" }, write));
    } else
      state(
        h(
          "div",
          { role: "status" },
          h("h2", null, t("loading_reviews", "Loading reviews")),
          h("div", { class: "ar-skeleton" }),
          h("div", { class: "ar-skeleton" }),
        ),
      );
    // Each optional section fills in on its own. A failed fetch, or a switched-off section, just
    // leaves it empty. `done` resolves once the section has settled either way.
    const optional = <K extends keyof HubState>(
      key: K,
      attr: string,
      make: () => Promise<HubState[K]>,
    ): Promise<void> =>
      this.#on(attr)
        ? make().then(
            (value) => {
              if (load !== this.#load) return;
              this.#s = { ...this.#s, [key]: value };
              // The Q&A panel is built once the questions settle (below).
              if (key !== "questions") this.#render(undefined, true);
            },
            () => {},
          )
        : Promise.resolve();
    void optional("aiSummary", "show-ai-summary", () => api.aiSummary(id));
    void optional("attributes", "show-attributes", () => api.attributes(id));
    const asked = optional("questions", "show-qa", () => api.questions(id));
    void optional("rollup", "show-group", () =>
      api.groupRollup(id).then((r) => (r?.publishedCount ? r : null)),
    );
    void optional("mediaStrip", "show-media-strip", () =>
      api
        .productReviews(id, { query: { ...DEFAULT_QUERY, withMedia: true }, limit: 20 })
        .then((p) => mediaItems(p.reviews)),
    );
    void optional("topics", "show-topics", () => api.topics(id));
    try {
      const page = await api.productReviews(id, {
        query: DEFAULT_QUERY,
        limit: this.#limit(),
        translateTo: this.#translateTo,
      });
      if (load !== this.#load) return;
      this.#s = { ...this.#s, ...page };
      this.studio(page.config.theme);
      this.#ui = this.#shell(api, id, content, write, status);
      this.#render();
      // Once the questions settle (loaded, failed or switched off), the Q&A panel and the
      // structured data can be built. Structured data describes the unfiltered first page,
      // whatever the shopper filters next.
      void asked.then(() => {
        if (load !== this.#load) return;
        this.#fillQa(api, id);
        this.#syncJsonLd(id, load, page);
      });
      this.#track("widget_viewed");
      void this.#revealHash();
    } catch {
      if (load === this.#load && !ssr) {
        this.#ui = null;
        state(
          h(
            "div",
            { class: "ar-empty ar-row", role: "alert" },
            h("strong", null, t("load_error", "Reviews could not load")),
            h(
              "button",
              { class: "ar-btn", onClick: () => this.reload() },
              t("try_again", "Try again"),
            ),
          ),
        );
      }
    }
  }

  /**
   * A `#review-<id>` link (QR codes, Google product feeds, review emails) points inside the shadow
   * root, where the browser cannot find it on its own. A review beyond the loaded pages is fetched,
   * checked against this product, and shown first.
   */
  async #revealHash(): Promise<void> {
    const target = location.hash.slice(1);
    const api = this.api;
    const load = this.#load;
    if (!target.startsWith("review-") || !this.#ui || !api) return;
    if (!this.root.getElementById(target)) {
      const review = await api.review(target.slice(7), this.#translateTo).catch(() => null);
      if (load !== this.#load || review?.productId !== this.#productId) return;
      this.#set({ pinned: review });
    }
    const card = this.root.getElementById(target);
    card?.setAttribute("data-linked", "");
    card?.scrollIntoView({ behavior: "smooth", block: "center" });
  }

  /** Page 1 again (or the next page). `summary` also refreshes the rating summary. */
  async #fetchList(more: boolean, summary = false): Promise<void> {
    const api = this.api;
    const id = this.#productId;
    if (!api || !id || (more && (this.#s.list === "more" || this.#s.list === "loading"))) return;
    const seq = more ? this.#seq : ++this.#seq;
    const { query, nextCursor } = this.#s;
    if (this.#s.list !== "loading") this.#set({ list: more ? "more" : "loading" });
    try {
      const page = await api.productReviews(id, {
        query,
        limit: this.#limit(),
        cursor: more ? nextCursor : null,
        translateTo: this.#translateTo,
      });
      if (seq !== this.#seq) return;
      this.#set({
        reviews: more ? appendNew(this.#s.reviews, page.reviews) : page.reviews,
        nextCursor: page.nextCursor,
        filteredCount: page.filteredCount,
        list: "idle",
        ...(summary ? { summary: page.summary, query: this.#s.query } : {}),
      });
    } catch {
      if (seq === this.#seq) this.#set({ list: "error" });
    }
  }

  #setQuery(patch: Partial<ReviewQuery>, focus?: string): void {
    const query = { ...this.#s.query, ...patch };
    this.#cards.clear();
    this.#set(
      {
        query,
        reviews: [],
        nextCursor: null,
        list: "loading",
        family: [],
        familyState: "idle",
        pinned: null,
      },
      focus,
    );
    this.emit("filter-change", query);
    this.#track("filter_used", query.topic ? { topic: query.topic } : undefined);
    void this.#fetchList(false);
  }

  #clearFilters(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    if (this.#ui) this.#ui.search.value = this.#ui.hint.textContent = "";
    this.#setQuery({ ...DEFAULT_QUERY, sort: this.#s.query.sort }, "all");
  }

  // ---------------------------------------------------------------------------------- shell

  #writeButton(api: StorefrontApi, id: string, status: HTMLElement) {
    const write = this.#on("show-write-review")
      ? h(
          "button",
          { type: "button", class: "ar-btn", part: "write-review" },
          t("write_review", "Write a review"),
        )
      : null;
    // The storefront script loads the form on the first click (see lazy-forms.ts).
    write?.addEventListener("click", () => {
      if (this.root.querySelector(".ar-ov") || write.getAttribute("aria-busy")) return;
      write.setAttribute("aria-busy", "true");
      withForms(
        "openWriteReview",
        (open) => {
          write.removeAttribute("aria-busy");
          if (!write.isConnected || this.root.querySelector(".ar-ov")) return;
          this.#closeWrite = open({
            api,
            productId: id,
            productName: this.getAttribute("product-name"),
            shape: starShape(this),
            host: this.root,
            opener: write,
            allowVideo: this.#on("allow-video", false),
            onSubmitted: (detail) => {
              this.emit("review-submitted", detail);
              // Show a live review at once. A full reload would also close the thank-you dialog.
              if (detail.state === "published") void this.#fetchList(false, true);
            },
          });
        },
        () => {
          write.removeAttribute("aria-busy");
          status.className = "";
          status.textContent = t("wr_load_error", "The review form could not load. Try again.");
        },
      );
    });
    return write;
  }
  #shell(
    api: StorefrontApi,
    id: string,
    content: HTMLElement,
    write: HTMLButtonElement | null,
    status: HTMLElement,
  ): Ui {
    const template = this.querySelector<HTMLTemplateElement>(
      ":scope > template[data-review-variants]",
    );
    const variants =
      template?.dataset.reviewVariants === id
        ? Array.from(template.content.querySelectorAll("option")).filter(
            (o) => /^[A-Za-z0-9_:./-]{1,128}$/.test(o.value) && o.textContent?.trim(),
          )
        : [];
    const label = t("all_variants", "All variants");
    const variant = h(
      "select",
      {
        class: "ar-in",
        "aria-label": label,
        onChange: () => this.#setQuery({ variantId: variant.value }),
      },
      h("option", { value: "" }, label),
      variants.map((o) => h("option", { value: o.value }, o.textContent)),
    );
    const sort = reviewSort("ar-in", (value) => this.#setQuery({ sort: value }));
    // A search the API cannot run (one character, punctuation only) shows a hint and fetches nothing.
    const hint = h("p", { class: "ar-muted ar-hint", id: "ar-search-hint", role: "status" });
    const searchLabel = t("search_placeholder", "Search reviews");
    const search = h("input", {
      type: "search",
      class: "ar-in",
      "aria-label": searchLabel,
      "aria-describedby": "ar-search-hint",
      placeholder: searchLabel,
      autocomplete: "off",
      maxlength: "100",
      onInput: () => {
        clearTimeout(this.#timer);
        this.#timer = setTimeout(() => {
          this.#timer = undefined;
          const text = search.value.trim();
          const ok = !text || searchable(text);
          hint.textContent = ok
            ? ""
            : t("search_hint", "Enter at least 2 characters, including a letter or number.");
          if (ok && text !== this.#s.query.search) this.#setQuery({ search: text });
        }, 300);
      },
    });
    const chips = h("div", {
      class: "ar-chips",
      role: "group",
      "aria-label": t("filter_reviews", "Filter reviews"),
    });

    const list = h("div", {
      class: "ar-list",
      part: "list",
      "data-layout": this.getAttribute("layout") || this.#s.config.theme?.layout,
      onClick: (event) => {
        const card = (event.target as Element).closest?.("[part=review-card]");
        if (card) this.#track("review_clicked", { reviewId: card.id.slice(7) });
      },
    });
    const more = moreButton(t("show_more", "Show more"), false, () => void this.#fetchList(true));
    const reviewsPanel = h(
      "div",
      {
        role: "region",
        id: "ar-panel-reviews",
        "aria-label": `${t("reviews", "Reviews")} (${this.#s.summary.count})`,
        class: "ar-hub",
      },
      status,
      list,
      more,
    );
    const qa = h("div");
    const sum = h("div");
    const attrs = h("div", { class: "ar-attrs", part: "attributes" });
    qa.addEventListener("click", () => this.#track("qa_viewed"), { once: true });
    const ratings = h("div");
    const ai = h("div");
    const strip = h("div");
    const empty = !this.#s.summary.count && !this.#s.reviews.length;
    const topics = h("div", {
      class: "ar-chips",
      role: "group",
      part: "topics",
      "aria-label": t("ai_topics", "AI-suggested topics:"),
    });
    const title = this.#title;
    const locale = this.widgetLocale;
    content.replaceChildren(
      h(
        "div",
        {
          class: "ar-hub",
          role: "region",
          "aria-label": title,
          ...(locale ? langDir(locale) : {}),
        },
        h(
          "section",
          { class: "ar-box" },
          h("div", { class: "ar-row" }, h("h2", null, title), sum, empty ? null : write),
          empty
            ? [list, status, write && h("div", { class: "ar-write" }, write)]
            : h(
                "div",
                { class: "ar-tools", part: "toolbar" },
                h(
                  "div",
                  { class: "ar-row" },
                  search,
                  sort,
                  variants.length ? variant : null,
                  chips,
                ),
                hint,
                topics,
              ),
        ),
        !empty && this.#on("show-attributes") ? attrs : null,
        strip,
        empty
          ? null
          : h(
              "div",
              { class: "ar-cols" },
              reviewsPanel,
              h("aside", { class: "ar-tools" }, ai, ratings),
            ),
        qa,
      ),
    );
    return {
      sum,
      ai,
      strip,
      attrs,
      chips,
      topics,
      ratings,
      status,
      list,
      more,
      sort,
      variant,
      search,
      hint,
      qa,
    };
  }

  /** Builds the Q&A panel once, when both the shell and the settled questions are there. */
  #fillQa(api: StorefrontApi, id: string): void {
    const ui = this.#ui;
    if (!ui || ui.qa.firstChild || !this.#on("show-qa")) return;
    ui.qa.replaceChildren(
      h(
        "div",
        {
          role: "region",
          id: "ar-panel-qa",
          "aria-label": `${t("questions", "Questions & Answers")} (${this.#s.questions.length})`,
        },
        buildQa({
          locale: this.widgetLocale,
          api,
          productId: id,
          questions: this.#s.questions,
          showVerified: this.#s.config.showVerifiedBadge,
          onAsked: () => this.emit("question-submitted", { productId: id }),
        }),
      ),
    );
  }

  #aiCard(): HTMLElement | null {
    const a = this.#s.aiSummary;
    if (!a) return null;
    const span =
      a.minRatingSeen === a.maxRatingSeen
        ? `${a.minRatingSeen}★`
        : `${a.minRatingSeen}–${a.maxRatingSeen}★`;
    return h(
      "section",
      {
        class: "ar-card-ai",
        part: "ai-summary",
        "aria-label": t("ai_summary", "AI review summary"),
      },
      h("h2", null, t("ai_summary", "What reviewers say")),
      h("p", { dir: "auto" }, a.summaryText),
      a.positiveThemes.length ? h("h3", { class: "ar-h" }, t("ai_likes", "Customers like")) : null,
      a.positiveThemes.length ? pills(a.positiveThemes) : null,
      h("h3", { class: "ar-h" }, t("ai_consider", "Things to consider")),
      pills(a.criticalThemes),
      h(
        "p",
        { class: "ar-muted" },
        h("span", { class: "ar-badge" }, `Balanced · covers ${span} reviews`),
        ` AI-generated from ${plural(a.sourceReviewCount, "review", "reviews")}`,
      ),
    );
  }

  #strip(): HTMLElement | null {
    const { mediaStrip, config } = this.#s;
    if (!this.#on("show-media-strip") || !config.showPhotos || mediaStrip.length === 0) return null;
    return h(
      "div",
      {
        class: "ar-strip",
        part: "media-strip",
        role: "group",
        "aria-label": "Customer photos and videos",
      },
      mediaStrip.map((item, index) =>
        mediaThumb(item.media, `${index + 1} of ${mediaStrip.length}`, () => {
          this.#track("media_opened", { reviewId: item.review.id });
          showLightbox(mediaStrip, index, { showVerified: config.showVerifiedBadge });
        }),
      ),
    );
  }

  // --------------------------------------------------------------------------------- render

  #render(focus?: string, controls = true): void {
    const ui = this.#ui;
    if (!ui) return;
    const { query, filteredCount: total, reviews, list, nextCursor } = this.#s;
    if (controls) {
      const key = focus ?? (activeIn(this.root) as HTMLElement | null)?.dataset.k;
      ui.sum.replaceChildren(...this.#summaryNodes());
      ui.attrs.replaceChildren(...this.#attrNodes());
      ui.chips.replaceChildren(...this.#chipNodes());
      ui.topics.replaceChildren(...this.#topicNodes());
      ui.ai.replaceChildren(this.#aiCard() ?? "");
      ui.strip.replaceChildren(this.#strip() ?? "");
      const histogram = ui.sum.querySelector(".ar-hist");
      if (histogram)
        ui.ratings.replaceChildren(
          h(
            "section",
            { class: "ar-box" },
            h("h2", null, t("rating_breakdown", "Ratings")),
            h(
              "div",
              { class: "ar-hist-head" },
              h("span", null, "Rating"),
              h("span", null, t("reviews", "Reviews")),
            ),
            histogram,
          ),
        );
      ui.sort.value = query.sort;
      ui.variant.value = query.variantId ?? "";
      if (key)
        Array.from(this.root.querySelectorAll<HTMLElement>("[data-k]"))
          .find((e) => e.dataset.k === key)
          ?.focus();
    }

    // Cards are built once per review and reused, so an open report form survives load more.
    const nodes: Node[] = [];
    const api = this.api;
    const shape = starShape(this);
    const { config } = this.#s;
    const actions =
      api &&
      cardActions(
        () => this.#s.reviews,
        api,
        (review) => {
          this.#track("media_opened", { reviewId: review.id });
        },
      );
    const { pinned, family, familyState } = this.#s;
    const seen = new Set<string>();
    for (const review of [...(pinned ? [pinned] : []), ...reviews, ...family]) {
      if (seen.has(review.id)) continue;
      seen.add(review.id);
      let card = this.#cards.get(review.id);
      if (!card) {
        card = reviewCard(review, {
          locale: this.widgetLocale,
          storeName: this.getAttribute("store-name"),
          showVerified: config.showVerifiedBadge,
          showMedia: config.showPhotos,
          shape,
          ...(actions ? { actions } : {}),
        });
        this.#cards.set(review.id, card);
      }
      nodes.push(card);
    }
    if (reviews.length === 0 && list === "loading") {
      nodes.push(
        h("div", {
          class: "ar-skeleton",
          role: "status",
          "aria-label": t("loading_reviews", "Loading reviews"),
        }),
      );
    } else if (reviews.length === 0 && list !== "error") {
      const emptyLabel = t("no_reviews", "No published reviews yet");
      nodes.push(
        isFiltered(query)
          ? noMatches(() => this.#clearFilters())
          : h(
              "p",
              { class: "ar-empty", role: "status" },
              h("strong", null, emptyLabel),
              " ",
              emptyLabel === "No published reviews yet" &&
                `Be the first to review ${this.getAttribute("product-name") || "this product"}.`,
            ),
      );
    }
    if (list === "error") {
      nodes.push(
        retryNotice(t("load_error", "Reviews could not load"), () =>
          this.#fetchList(reviews.length > 0),
        ),
      );
    }
    if (familyState === "error") {
      nodes.push(
        retryNotice(t("family_error", "Reviews from this product family could not load."), () =>
          this.#loadFamily(),
        ),
      );
    }
    ui.list.replaceChildren(...nodes);

    ui.status.className = "ar-sr";
    ui.status.textContent = reviews.length
      ? total === null
        ? `Showing ${plural(reviews.length, "review", "reviews")}`
        : `Showing ${reviews.length} of ${plural(total, "review", "reviews")}`
      : "";
    ui.more.hidden = nextCursor === null;
    ui.more.disabled = list === "more" || list === "loading";
  }

  #summaryNodes(): Node[] {
    const { summary, rollup, query } = this.#s;
    const nodes: Node[] = summary.count
      ? [
          ratingHead(
            summary,
            starShape(this),
            this.#on("show-histogram") && {
              rating: query.rating,
              pick: (n) =>
                this.#setQuery({ rating: this.#s.query.rating === n ? null : n }, `h${n}`),
            },
          ),
        ]
      : [];
    // The family rollup shows even when this variant has no reviews of its own.
    if (rollup) {
      nodes.push(
        h(
          "p",
          { class: "ar-pill", part: "group-rollup" },
          h(
            "strong",
            null,
            `${rollup.averageRating === null ? "" : `${rollup.averageRating.toFixed(1)} ★ · `}${plural(rollup.publishedCount, "review", "reviews")} across this product family`,
          ),
          rollup.includesCrossStoreShares
            ? h("span", { class: "ar-muted" }, "Includes reviews shared from our other stores")
            : null,
          rollup.publishedCount > summary.count && this.#s.familyState === "idle"
            ? h(
                "button",
                { type: "button", class: "ar-link", onClick: () => void this.#loadFamily() },
                t("family_reviews", "Show reviews from this product family"),
              )
            : null,
        ),
      );
    }
    return nodes;
  }

  /**
   * Shows the published reviews shared across the product family (`/group-reviews`) after the
   * list. A filter change or a new load drops them, and a late answer for either is ignored.
   */
  async #loadFamily(): Promise<void> {
    const api = this.api;
    const { query } = this.#s;
    const load = this.#load;
    if (!api) return;
    this.#set({ familyState: "loading" });
    try {
      const family = await api.groupReviews(this.#productId);
      if (load === this.#load && query === this.#s.query)
        this.#set({ family, familyState: "done" });
    } catch {
      if (load === this.#load && query === this.#s.query) this.#set({ familyState: "error" });
    }
  }

  get #answers(): readonly AttributeFilter[] {
    const { attribute, attributes = [] } = this.#s.query;
    return attribute ? [attribute, ...attributes] : [];
  }

  #answer(key: string, value: string | null, focus: string): void {
    const answers = this.#answers.filter((a) => a.key !== key);
    if (value !== null) answers.push({ key, value });
    const [attribute = null, ...attributes] = answers;
    this.#setQuery({ attribute, attributes }, focus);
  }

  #attrNodes(): Node[] {
    const answers = this.#answers;
    return this.#s.attributes.map((a) => {
      const active = answers.find((answer) => answer.key === a.attributeKey);
      const marker = h("span");
      if (a.averageScale !== null) marker.style.left = `${((a.averageScale - 1) / 4) * 100}%`;
      return h(
        "section",
        { class: "ar-attr" },
        h(
          "h3",
          { class: "ar-h" },
          h("bdi", null, a.label),
          " ",
          h("span", { class: "ar-muted ar-num" }, `(${a.totalResponses})`),
        ),
        a.averageScale === null
          ? null
          : h(
              "div",
              { class: "ar-scale" },
              h("span", { class: "ar-track", "aria-hidden": "true" }, marker),
              h("span", { class: "ar-num" }, `Average ${a.averageScale.toFixed(1)} out of 5`),
            ),
        h(
          "div",
          a.filterable
            ? {
                role: "group",
                "aria-label": t("filter_by", "Filter by {name}").replace("{name}", () => a.label),
              }
            : null,
          a.valueCounts.map((v) => {
            const on = active?.value === v.value;
            const k = `a:${a.attributeKey}:${v.value}`;
            return h(
              a.filterable ? "button" : "div",
              a.filterable
                ? {
                    type: "button",
                    class: "ar-orow",
                    disabled: !active && answers.length >= 6,
                    "aria-pressed": String(on),
                    "data-k": k,
                    onClick: () => this.#answer(a.attributeKey, on ? null : v.value, k),
                  }
                : { class: "ar-orow" },
              // <bdi> isolates the value, so "18–24" and "55+" keep their order in RTL.
              h("bdi", null, v.value),
              bar((v.count / a.totalResponses) * 100),
              h("span", { class: "ar-num ar-muted" }, v.count),
            );
          }),
        ),
      );
    });
  }

  #chipNodes(): Node[] {
    const q = this.#s.query;
    const rating = q.rating === null ? null : starLabel(q.rating);
    const menu = ratingMenu((rating) => this.#setQuery({ rating }, "rating"));
    menu.value = String(q.rating ?? "");
    return [
      menu,
      chip(t("clear_filters", "Reset"), !isFiltered(q), "all", () => this.#clearFilters()),
      chip(t("with_media", "Photos & videos"), q.withMedia, "media", () =>
        this.#setQuery({ withMedia: !this.#s.query.withMedia }, "media"),
      ),
      chip(t("verified_only", "Verified buyers"), q.verifiedOnly, "verified", () =>
        this.#setQuery({ verifiedOnly: !this.#s.query.verifiedOnly }, "verified"),
      ),
      rating === null
        ? null
        : removable(rating, rating, "x-rating", () => this.#setQuery({ rating: null }, "all")),
      ...this.#answers.map(({ key, value }) => {
        const label = this.#s.attributes.find((a) => a.attributeKey === key)?.label ?? key;
        return removable([label, ": ", h("bdi", null, value)], label, `x-attr-${key}`, () =>
          this.#answer(key, null, "all"),
        );
      }),
      this.#answers.length === 6
        ? h("span", { role: "status" }, t("attribute_limit", "Select up to six attributes."))
        : null,
    ].filter((n) => n !== null);
  }

  #topicNodes(): Node[] {
    const active = this.#s.query.topic;
    if (this.#s.topics.length === 0) return [];
    // The labels are machine-written, so they say so, like the AI summary. Each chip shows its
    // sentiment and mention count, like the server-rendered chips.
    return [
      h("span", { class: "ar-muted" }, t("ai_topics", "AI-suggested topics:")),
      ...this.#s.topics.map((topic) => {
        const [glyph, key, word] = TOPIC_SENTIMENT[topic.sentiment];
        return chip(
          [
            h("span", { "aria-hidden": "true" }, glyph),
            ` ${topic.label} (${topic.mentionCount})`,
            h("span", { class: "ar-sr" }, `, ${t(key, word)}`),
          ],
          active === topic.slug,
          `tp:${topic.slug}`,
          () =>
            this.#setQuery(
              { topic: this.#s.query.topic === topic.slug ? null : topic.slug },
              `tp:${topic.slug}`,
            ),
        );
      }),
    ];
  }

  // --------------------------------------------------------------------------------- JSON-LD

  #clearJsonLd(): void {
    for (const child of Array.from(this.children)) {
      if (child.hasAttribute("data-archway-jsonld")) child.remove();
    }
  }

  /**
   * Runs once per load with its first, unfiltered page, so a filtered list never leaks into
   * structured data. It is keyed to the product load, not the list query, so sorting or filtering
   * before the forms chunk arrives still adds it. The storefront script fetches the builder with
   * the forms chunk; a failed load just adds nothing.
   */
  #syncJsonLd(productId: string, load: number, { summary, reviews, config }: ReviewPage): void {
    if (load !== this.#load || !this.#on("jsonld", false)) return;
    const { questions } = this.#s;
    withForms(
      "reviewsJsonLd",
      (build) => {
        if (load !== this.#load) return;
        this.#clearJsonLd();
        for (const text of build({ productId, host: this, summary, reviews, config, questions }))
          this.append(
            h("script", { type: "application/ld+json", "data-archway-jsonld": "" }, text),
          );
      },
      () => {},
    );
  }
}
