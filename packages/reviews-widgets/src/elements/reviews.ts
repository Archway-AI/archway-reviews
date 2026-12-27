// <archway-reviews>: the product-page reviews and Q&A hub. One `HubState` drives every region.
// Until the first load succeeds the shadow root keeps a <slot>, so the server-rendered light
// DOM stays visible (no layout shift, still indexable). Every query change bumps `seq`, resets the
// list and fetches page 1; a response for an old `seq` is dropped. Load more appends.
//
// Wave 2: the hub speaks the shopper's locale (`locale` attribute, else the page's <html lang>).
// It sets `lang`, and `dir="rtl"` for Arabic and Hebrew, and asks the API for disclosed machine
// translations into that locale unless `translate="false"`. AI topic chips filter the list.
// Engagement beacons (`telemetry="false"` turns them off) go to `POST /v1/:pk/telemetry`.

import { CARD_CSS, QA_CSS, REVIEWS_CSS, SUMMARY_CSS } from "./styles.ts";
import {
  buildProductQaJsonLd,
  buildProductReviewsJsonLd,
  createReviewsTelemetry,
  serializeSafeJsonLd,
  writeCartSessionAttribute,
  type ReviewsTelemetry,
  type ReviewsTelemetryEventType,
  type WidgetReviewItem,
} from "../index.ts";
import { parseSummary, searchable, type ReviewsApi } from "./api.ts";
import { ArchwayElement, boolAttr, starShape } from "./base.ts";
import { appendNew, bar, cardActions, noMatches, ratingHead, reviewSort } from "./all-reviews.ts";
import { mediaThumb, moreButton, retryNotice, reviewCard } from "./card.ts";
import { activeIn, h, icon, ICONS, langDir, plural, starLabel } from "./dom.ts";
import { t } from "./i18n.ts";
import { openLightbox } from "./lightbox.ts";
import { buildQa } from "./qa.ts";
import {
  STARS,
  DEFAULT_DISPLAY,
  DEFAULT_QUERY,
  mediaItems,
  toQaItem,
  type AiSummary,
  type AttributeFilter,
  type AttributeSummary,
  type DisplayConfig,
  type GroupRollup,
  type MediaItem,
  type Question,
  type RatingSummary,
  type Review,
  type ReviewQuery,
  type Topic,
} from "./types.ts";
import { withForms } from "./lazy-forms.ts";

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
};

/** An optional section: a failed fetch, or a switched-off section, just resolves empty. */
const optional = <T>(on: boolean, make: () => Promise<T>, empty: T): Promise<T> =>
  on ? make().catch(() => empty) : Promise.resolve(empty);

const pills = (items: readonly string[]) =>
  items.length
    ? h(
        "ul",
        { class: "ar-pills" },
        items.map((item) => h("li", { class: "ar-badge" }, item)),
      )
    : h("p", { class: "ar-muted" }, "None mentioned");

const chip = (label: string, pressed: boolean, k: string, onClick: () => void) =>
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

const removable = (label: string, name: string, k: string, onClick: () => void) =>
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

export class ArchwayReviews extends ArchwayElement {
  static observedAttributes = ["product-id", "public-key", "api-origin"];

  protected readonly css = CARD_CSS + QA_CSS + SUMMARY_CSS + REVIEWS_CSS;
  #s: HubState = initial();
  #seq = 0;
  #started = false;
  /** Unset until the first successful load. The server-rendered slot stays visible meanwhile. */
  #ui: Ui | null = null;
  #timer: ReturnType<typeof setTimeout> | undefined;
  readonly #cards = new Map<string, HTMLElement>();
  #closeWrite: ((restoreFocus?: boolean) => void) | null = null;
  #carted = false;

  connectedCallback(): void {
    this.#started = true;
    void this.#load();
  }

  disconnectedCallback(): void {
    this.#started = false;
    this.#seq++;
    clearTimeout(this.#timer);
    this.#closeWrite?.(false);
  }

  attributeChangedCallback(_name: string, before: string | null, after: string | null): void {
    if (before !== after) this.reload();
  }

  override readonly reload = () => {
    if (this.#started) void this.#load();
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
    this.#render(focus, !!patch.query);
  }

  // -------------------------------------------------------------------------------- loading

  async #load(): Promise<void> {
    const seq = ++this.#seq;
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
    const heading = h("h2", null, t("customer_reviews", "Customer reviews"));
    // Keep an open dialog mounted while the first page replaces its placeholder.
    const content = h("div");
    const status = h("p", { "aria-live": "polite" });
    const write = this.#writeButton(api, id, status);
    this.mount(content);
    const state = (body: HTMLElement) =>
      content.replaceChildren(
        h("slot"),
        h("section", { class: "ar-box" }, heading, body, status, write),
      );
    state(
      h(
        "div",
        { role: "status" },
        h("strong", null, "Loading reviews"),
        h("div", { class: "ar-skeleton" }),
        h("div", { class: "ar-skeleton" }),
      ),
    );
    try {
      const translateTo = this.#translateTo;
      const [page, aiSummary, attributes, questions, rollup, mediaStrip, topics] =
        await Promise.all([
          api.productReviews(id, { query: DEFAULT_QUERY, limit: this.#limit(), translateTo }),
          optional(this.#on("show-ai-summary"), () => api.aiSummary(id), null),
          optional(this.#on("show-attributes"), () => api.attributes(id), []),
          optional(this.#on("show-qa"), () => api.questions(id), []),
          optional(this.#on("show-group"), () => api.groupRollup(id), null),
          optional(
            this.#on("show-media-strip"),
            () =>
              api
                .productReviews(id, { query: { ...DEFAULT_QUERY, withMedia: true }, limit: 20 })
                .then((p) => mediaItems(p.reviews)),
            [] as MediaItem[],
          ),
          optional(this.#on("show-topics"), () => api.topics(id), [] as Topic[]),
        ]);
      if (seq !== this.#seq) return;
      this.#s = {
        ...this.#s,
        ...page,
        aiSummary,
        attributes,
        questions,
        rollup: rollup?.groupKeys.length ? rollup : null,
        mediaStrip,
        topics,
      };
      this.#ui = this.#shell(api, id, content, write, status);
      this.#render();
      this.#syncJsonLd(id);
      this.#track("widget_viewed");
    } catch {
      if (seq === this.#seq) {
        this.#ui = null;
        state(
          h(
            "div",
            { class: "ar-empty ar-row", role: "alert" },
            h("strong", null, "Reviews could not load"),
            h("button", { class: "ar-btn", onClick: () => this.reload() }, "Try again"),
          ),
        );
      }
    }
  }

  async #fetchList(more: boolean): Promise<void> {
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
        reviews: appendNew(this.#s.reviews, page.reviews),
        nextCursor: page.nextCursor,
        filteredCount: page.filteredCount,
        list: "idle",
      });
    } catch {
      if (seq === this.#seq) this.#set({ list: "error" });
    }
  }

  #setQuery(patch: Partial<ReviewQuery>, focus?: string): void {
    const query = { ...this.#s.query, ...patch };
    this.#cards.clear();
    this.#set({ query, reviews: [], nextCursor: null, list: "loading" }, focus);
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

  #writeButton(api: ReviewsApi, id: string, status: HTMLElement) {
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
            onSubmitted: (detail) => this.emit("review-submitted", detail),
          });
        },
        () => {
          write.removeAttribute("aria-busy");
          status.className = "";
          status.textContent = "The review form could not load. Try again.";
        },
      );
    });
    return write;
  }
  #shell(
    api: ReviewsApi,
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
    const search = h("input", {
      type: "search",
      class: "ar-in",
      "aria-label": t("search_placeholder", "Search reviews"),
      "aria-describedby": "ar-search-hint",
      placeholder: t("search_placeholder", "Search reviews"),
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
    const qaPanel = this.#on("show-qa")
      ? h(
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
        )
      : null;
    const sum = h("div");
    const attrs = h("div", { class: "ar-attrs", part: "attributes" });
    qaPanel?.addEventListener("click", () => this.#track("qa_viewed"), { once: true });
    const ratings = h("div");
    const empty = !this.#s.summary.count && !this.#s.reviews.length;
    const topics = h("div", {
      class: "ar-chips",
      role: "group",
      part: "topics",
      "aria-label": "Filter by AI-suggested topic",
    });
    const locale = this.widgetLocale;
    content.replaceChildren(
      h(
        "div",
        {
          class: "ar-hub",
          role: "region",
          "aria-label": t("customer_reviews", "Customer reviews"),
          ...(locale ? langDir(locale) : {}),
        },
        h(
          "section",
          { class: "ar-box" },
          h(
            "div",
            { class: "ar-row" },
            h("h2", null, t("customer_reviews", "Customer reviews")),
            empty ? null : sum,
            empty ? null : write,
          ),
          empty
            ? [list, status, write]
            : h(
                "div",
                { class: "ar-tools", part: "toolbar" },
                h(
                  "div",
                  { class: "ar-row" },
                  sort,
                  variants.length ? variant : null,
                  chips,
                  search,
                ),
                hint,
                this.#s.topics.length ? topics : null,
              ),
        ),
        this.#strip(),
        empty
          ? null
          : h(
              "div",
              { class: "ar-cols" },
              reviewsPanel,
              h(
                "aside",
                { class: "ar-tools" },
                ratings,
                this.#aiCard(),
                this.#on("show-attributes") ? attrs : null,
              ),
            ),
        qaPanel,
      ),
    );
    return {
      sum,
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
    };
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
      h("p", null, a.summaryText),
      a.positiveThemes.length ? h("h3", { class: "ar-h" }, "Customers like") : null,
      a.positiveThemes.length ? pills(a.positiveThemes) : null,
      h("h3", { class: "ar-h" }, "Things to consider"),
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
    const shape = starShape(this);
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
          openLightbox(mediaStrip, index, {
            locale: this.widgetLocale,
            showVerified: config.showVerifiedBadge,
            shape,
          });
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
    const wired =
      api &&
      cardActions(api, () => this.#s.reviews, config, shape, {
        locale: this.widgetLocale,
        vote: true,
        report: true,
      });
    const actions = wired && {
      ...wired,
      openMedia: (review: Review, index: number) => {
        this.#track("media_opened", { reviewId: review.id });
        wired.openMedia?.(review, index);
      },
    };
    for (const review of reviews) {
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
        h("div", { class: "ar-skeleton", role: "status", "aria-label": "Loading reviews" }),
      );
    } else if (reviews.length === 0 && list !== "error") {
      nodes.push(
        isFiltered(query)
          ? noMatches(() => this.#clearFilters())
          : h(
              "p",
              { class: "ar-empty", role: "status" },
              h("strong", null, t("no_reviews", "No published reviews yet")),
              " ",
              t("no_reviews", "No published reviews yet") === "No published reviews yet" &&
                `Be the first to review ${this.getAttribute("product-name") || "this product"}.`,
            ),
      );
    }
    if (list === "error") {
      nodes.push(
        retryNotice("We could not load reviews.", () => void this.#fetchList(reviews.length > 0)),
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
    const nodes: Node[] = [
      ratingHead(
        summary,
        starShape(this),
        this.#on("show-histogram") && {
          rating: query.rating,
          pick: (n) => this.#setQuery({ rating: this.#s.query.rating === n ? null : n }, `h${n}`),
        },
      ),
    ];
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
        ),
      );
    }
    return nodes;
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
          a.label,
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
              h("span", null, v.value),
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
    const menu = h(
      "select",
      {
        class: "ar-in",
        "data-k": "rating",
        "aria-label": t("rating_breakdown", "All ratings"),
        onChange: () =>
          this.#setQuery({ rating: STARS.find((n) => String(n) === menu.value) ?? null }, "rating"),
      },
      h("option", { value: "" }, t("all", "All ratings")),
      STARS.map((n) => h("option", { value: String(n) }, starLabel(n))),
    );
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
        return removable(`${label}: ${value}`, label, `x-attr-${key}`, () =>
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
    // The labels are machine-written, so they say so, like the AI summary.
    return [
      h("span", { class: "ar-muted" }, t("ai_topics", "AI-suggested topics:")),
      ...this.#s.topics.map((topic) =>
        chip(topic.label, active === topic.slug, `tp:${topic.slug}`, () =>
          this.#setQuery(
            { topic: this.#s.query.topic === topic.slug ? null : topic.slug },
            `tp:${topic.slug}`,
          ),
        ),
      ),
    ];
  }

  // --------------------------------------------------------------------------------- JSON-LD

  #clearJsonLd(): void {
    for (const child of Array.from(this.children)) {
      if (child.hasAttribute("data-archway-jsonld")) child.remove();
    }
  }

  /** Runs once after the first load, so a filtered list never leaks into structured data. */
  #syncJsonLd(id: string): void {
    this.#clearJsonLd();
    if (!this.#on("jsonld", false)) return;
    const add = (text: string) => {
      const script = h("script", { type: "application/ld+json", "data-archway-jsonld": "" }, text);
      this.append(script);
    };
    const { summary, reviews, config, questions } = this.#s;
    const name = this.getAttribute("product-name")?.trim();
    const url = this.getAttribute("product-url")?.trim();
    if (name && url && config.richSnippetsProductJsonLd && summary.count > 0) {
      // Structured data carries the reviewer's own words, never a machine translation.
      const items: WidgetReviewItem[] = reviews.map(({ translation, ...r }) => ({
        ...r,
        ...(translation ? { title: translation.title, body: translation.body } : {}),
        language: translation?.from ?? null,
      }));
      add(
        serializeSafeJsonLd(
          buildProductReviewsJsonLd({
            productName: name,
            productUrl: url,
            productId: id,
            summary,
            reviews: items,
          }),
        ),
      );
    }
    const faq = buildProductQaJsonLd(questions.map(toQaItem));
    if (faq) add(faq);
  }
}
