// <archway-reviews>: the product-page reviews and Q&A hub. One `HubState` drives every region.
// Until the first load succeeds the shadow root holds only a <slot>, so the server-rendered light
// DOM stays visible (no layout shift, still indexable). Every query change bumps `seq`, resets the
// list and fetches page 1; a response for an old `seq` is dropped. Load more appends.

import {
  buildProductQaJsonLd,
  buildProductReviewsJsonLd,
  serializeSafeJsonLd,
  type WidgetReviewItem,
} from "../index.ts";
import type { ReviewsApi } from "./api.ts";
import { ArchwayElement, boolAttr, starShape } from "./base.ts";
import { CARD_CSS, reviewCard, thumbnailUrl } from "./card.ts";
import { h, icon, ICONS, plural, stars } from "./dom.ts";
import { openLightbox } from "./lightbox.ts";
import { buildQa, QA_CSS } from "./qa.ts";
import {
  DEFAULT_DISPLAY,
  DEFAULT_QUERY,
  SORTS,
  STARS,
  mediaItems,
  toQaItem,
  type AiSummary,
  type AttributeSummary,
  type DisplayConfig,
  type GroupRollup,
  type MediaItem,
  type Question,
  type RatingSummary,
  type Review,
  type ReviewQuery,
  type Sort,
} from "./types.ts";
import { FORM_CSS, activeIn, openWriteReview } from "./write-review.ts";

export const REVIEWS_TAG = "archway-reviews";

interface HubState {
  /** First load. `loading` and `error` both leave the SSR slot showing. */
  phase: "loading" | "ready" | "error";
  tab: "reviews" | "qa";
  query: ReviewQuery;
  reviews: Review[];
  nextCursor: string | null;
  summary: RatingSummary;
  config: DisplayConfig;
  /** List fetches after the first load. */
  list: "idle" | "loading" | "more" | "error";
  aiSummary: AiSummary | null;
  attributes: AttributeSummary[];
  questions: Question[];
  rollup: GroupRollup | null;
  mediaStrip: MediaItem[];
}

const initial = (): HubState => ({
  phase: "loading",
  tab: "reviews",
  query: DEFAULT_QUERY,
  reviews: [],
  nextCursor: null,
  summary: { count: 0, average: null, histogram: { "1": 0, "2": 0, "3": 0, "4": 0, "5": 0 } },
  config: DEFAULT_DISPLAY,
  list: "idle",
  aiSummary: null,
  attributes: [],
  questions: [],
  rollup: null,
  mediaStrip: [],
});

const CLEARED = {
  rating: null,
  withMedia: false,
  verifiedOnly: false,
  search: "",
  attribute: null,
} as const;

const isFiltered = (q: ReviewQuery): boolean =>
  q.rating !== null || q.withMedia || q.verifiedOnly || q.search.trim() !== "" || !!q.attribute;

const CSS = `
.ar-hub{display:grid;gap:1.25rem}
.ar-sum{display:grid;gap:1rem}
@media(min-width:720px){.ar-sum{grid-template-columns:minmax(180px,.8fr) 1.4fr;align-items:center}.ar-sum>.ar-pill{grid-column:1/-1}}
.ar-avg{display:grid;justify-items:start;gap:.2rem}
.ar-big{font-size:2.6rem;font-weight:700;line-height:1}
.ar-hist{display:grid;gap:.25rem}
.ar-hrow,.ar-orow{display:grid;grid-template-columns:2.6rem 1fr 2.4rem;align-items:center;gap:.6rem;min-height:32px;padding:0 .3rem;border:1px solid transparent;border-radius:6px;background:none;text-align:left}
.ar-hrow:hover,.ar-orow:hover{background:var(--_surface)}
.ar-hrow[aria-pressed=true],.ar-orow[aria-pressed=true]{border-color:var(--_accent);background:var(--_surface)}
.ar-orow{grid-template-columns:minmax(5rem,9rem) 1fr 2.4rem}
.ar-bar,.ar-track{position:relative;display:block;height:8px;border-radius:99px;background:var(--_surface);border:1px solid var(--_border);overflow:hidden}
.ar-bar>span{display:block;height:100%;background:var(--_star)}
.ar-orow .ar-bar>span{background:var(--_accent)}
.ar-pill{display:flex;flex-wrap:wrap;gap:.3rem .8rem;align-items:center;padding:.6rem .9rem;border-radius:var(--_radius);background:var(--_surface);margin:0}
.ar-card-ai,.ar-attr{display:grid;gap:.6rem;padding:1rem;border:1px solid var(--_border);border-radius:var(--_radius);background:var(--_bg)}
.ar-hub h2,.ar-hub h3.ar-h{margin:0;font-size:1.05rem}
.ar-hub p{margin:0}
.ar-pills{display:flex;flex-wrap:wrap;gap:.4rem;list-style:none;margin:0;padding:0}
.ar-pills .ar-badge{background:var(--_surface);border-color:var(--_border);color:var(--_text)}
.ar-attrs{display:grid;gap:.75rem;grid-template-columns:repeat(auto-fit,minmax(240px,1fr))}
.ar-scale{display:grid;grid-template-columns:1fr auto;align-items:center;gap:.6rem}
.ar-track{overflow:visible}
.ar-track>span{position:absolute;top:50%;width:14px;height:14px;margin:-7px 0 0 -7px;border-radius:50%;background:var(--_accent);border:2px solid var(--_bg)}
.ar-strip{display:flex;gap:.5rem;overflow-x:auto;padding-bottom:.3rem;scroll-snap-type:x proximity}
.ar-strip .ar-thumb{flex:none;width:96px;height:96px;scroll-snap-align:start}
.ar-tools{display:grid;gap:.6rem}
.ar-row{display:flex;flex-wrap:wrap;gap:.5rem;align-items:center}
.ar-row .ar-in{flex:1 1 200px;width:auto}
.ar-chips{display:flex;flex-wrap:wrap;gap:.4rem;flex:1}
.ar-chip{display:inline-flex;align-items:center;gap:.35em;min-height:36px;padding:.2rem .8rem;border:1px solid var(--_border);border-radius:99px;background:var(--_bg)}
.ar-chip[aria-pressed=true],.ar-chip-x{border-color:var(--_accent);background:var(--_surface)}
.ar-tabs{display:flex;gap:.25rem;border-bottom:1px solid var(--_border);overflow-x:auto}
.ar-tab{min-height:44px;padding:.4rem 1rem;border:0;border-bottom:3px solid transparent;background:none;font-weight:600;color:var(--_muted);white-space:nowrap}
.ar-tab[aria-selected=true]{color:var(--_text);border-bottom-color:var(--_accent)}
.ar-list{display:grid;gap:.8rem}
.ar-more{justify-self:center}
`;

type Ui = {
  sum: HTMLElement;
  attrs: HTMLElement;
  chips: HTMLElement;
  tabs: HTMLElement;
  status: HTMLElement;
  list: HTMLElement;
  more: HTMLButtonElement;
  reviewsPanel: HTMLElement;
  qaPanel: HTMLElement | null;
  sort: HTMLSelectElement;
  search: HTMLInputElement;
};

/** An optional section: a failed fetch, or a switched-off section, just resolves empty. */
const optional = <T>(on: boolean, make: () => Promise<T>, empty: T): Promise<T> =>
  on ? make().catch(() => empty) : Promise.resolve(empty);

const pills = (items: readonly string[]) =>
  items.length
    ? h(
        "ul",
        { class: "ar-pills" },
        items.map((t) => h("li", { class: "ar-badge" }, t)),
      )
    : h("p", { class: "ar-muted" }, "None mentioned");

const chip = (label: string, pressed: boolean, k: string, onClick: () => void) =>
  h(
    "button",
    { type: "button", class: "ar-chip", "aria-pressed": String(pressed), "data-k": k, onClick },
    label,
  );

const removable = (label: string, aria: string, k: string, onClick: () => void) =>
  h(
    "button",
    { type: "button", class: "ar-chip ar-chip-x", "aria-label": aria, "data-k": k, onClick },
    label,
    icon(ICONS.close, 12),
  );

function fill(pct: number): HTMLSpanElement {
  const el = h("span");
  el.style.width = `${pct}%`;
  return el;
}

export class ArchwayReviews extends ArchwayElement {
  static observedAttributes = ["product-id", "public-key", "api-origin"];

  protected readonly css = CARD_CSS + FORM_CSS + QA_CSS + CSS;
  private s: HubState = initial();
  private seq = 0;
  private started = false;
  private ui: Ui | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly cards = new Map<string, HTMLElement>();
  private closeWrite: ((restoreFocus?: boolean) => void) | null = null;

  connectedCallback(): void {
    this.started = true;
    void this.load();
  }

  disconnectedCallback(): void {
    this.started = false;
    this.seq++;
    clearTimeout(this.timer);
    this.closeWrite?.(false);
  }

  attributeChangedCallback(_name: string, before: string | null, after: string | null): void {
    if (this.started && before !== after) void this.load();
  }

  private on(name: string, fallback = true): boolean {
    return boolAttr(this, name, fallback);
  }

  private get productId(): string {
    return this.getAttribute("product-id")?.trim() ?? "";
  }

  private limit(): number {
    const n = Number(this.getAttribute("page-size"));
    if (Number.isInteger(n) && n >= 1 && n <= 50) return n;
    return this.s.phase === "ready" ? this.s.config.pageSize : DEFAULT_DISPLAY.pageSize;
  }

  private set(patch: Partial<HubState>, focus?: string): void {
    this.s = { ...this.s, ...patch };
    this.render(focus);
  }

  // -------------------------------------------------------------------------------- loading

  private async load(): Promise<void> {
    const seq = ++this.seq;
    clearTimeout(this.timer);
    this.closeWrite?.(false);
    this.closeWrite = null;
    this.cards.clear();
    this.ui = null;
    this.s = initial();
    this.clearJsonLd();
    this.mount(h("slot"));
    const api = this.api;
    const id = this.productId;
    if (!api || !id) return;
    try {
      const [page, aiSummary, attributes, questions, rollup, mediaStrip] = await Promise.all([
        api.productReviews(id, { query: DEFAULT_QUERY, limit: this.limit() }),
        optional(this.on("show-ai-summary"), () => api.aiSummary(id), null),
        optional(this.on("show-attributes"), () => api.attributes(id), []),
        optional(this.on("show-qa"), () => api.questions(id), []),
        optional(this.on("show-group"), () => api.groupRollup(id), null),
        optional(
          this.on("show-media-strip"),
          () =>
            api
              .productReviews(id, { query: { ...DEFAULT_QUERY, withMedia: true }, limit: 20 })
              .then((p) => mediaItems(p.reviews)),
          [] as MediaItem[],
        ),
      ]);
      if (seq !== this.seq) return;
      this.s = {
        ...this.s,
        phase: "ready",
        reviews: [...page.reviews],
        nextCursor: page.nextCursor,
        summary: page.summary,
        config: page.config,
        aiSummary,
        attributes,
        questions,
        rollup: rollup && rollup.groupKeys.length > 0 ? rollup : null,
        mediaStrip,
      };
      this.ui = this.shell(api, id);
      this.render();
      this.syncJsonLd(id);
    } catch {
      if (seq === this.seq) this.s = { ...this.s, phase: "error" };
    }
  }

  private async fetchList(more: boolean): Promise<void> {
    const api = this.api;
    const id = this.productId;
    if (!api || !id || (more && (this.s.list === "more" || this.s.list === "loading"))) return;
    const seq = more ? this.seq : ++this.seq;
    const { query, nextCursor } = this.s;
    this.set({ list: more ? "more" : "loading" });
    try {
      const page = await api.productReviews(id, {
        query,
        limit: this.limit(),
        cursor: more ? nextCursor : null,
      });
      if (seq !== this.seq) return;
      const seen = new Set(this.s.reviews.map((r) => r.id));
      const fresh = page.reviews.filter((r) => !seen.has(r.id) && seen.add(r.id));
      this.set({
        reviews: [...this.s.reviews, ...fresh],
        nextCursor: page.nextCursor,
        list: "idle",
      });
    } catch {
      if (seq === this.seq) this.set({ list: "error" });
    }
  }

  private setQuery(patch: Partial<ReviewQuery>, focus?: string): void {
    const query = { ...this.s.query, ...patch };
    this.cards.clear();
    this.set({ query, reviews: [], nextCursor: null }, focus);
    this.emit("filter-change", query);
    void this.fetchList(false);
  }

  private clearFilters(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.ui) this.ui.search.value = "";
    this.setQuery(CLEARED, "all");
  }

  // ---------------------------------------------------------------------------------- shell

  private shell(api: ReviewsApi, id: string): Ui {
    const sort = h(
      "select",
      {
        class: "ar-in",
        "aria-label": "Sort reviews",
        onChange: () => this.setQuery({ sort: sort.value as Sort }),
      },
      SORTS.map((o) => h("option", { value: o.value }, o.label)),
    );
    const search = h("input", {
      type: "search",
      class: "ar-in",
      "aria-label": "Search reviews",
      placeholder: "Search reviews",
      autocomplete: "off",
      onInput: () => {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => {
          this.timer = undefined;
          if (search.value.trim() !== this.s.query.search.trim()) {
            this.setQuery({ search: search.value });
          }
        }, 300);
      },
    });
    const chips = h("div", { class: "ar-chips", role: "group", "aria-label": "Filter reviews" });
    const write = this.on("show-write-review")
      ? h(
          "button",
          { type: "button", class: "ar-btn ar-btn-primary", part: "write-review" },
          "Write a review",
        )
      : null;
    write?.addEventListener("click", () => {
      if (this.root.querySelector(".ar-ov")) return;
      this.closeWrite = openWriteReview({
        api,
        productId: id,
        productName: this.getAttribute("product-name"),
        shape: starShape(this),
        host: this.root,
        opener: write,
        onSubmitted: (detail) => this.emit("review-submitted", detail),
      });
    });
    const status = h("p", { class: "ar-muted", "aria-live": "polite" });
    const list = h("div", { class: "ar-list", part: "list" });
    const more = h(
      "button",
      {
        type: "button",
        class: "ar-btn ar-more",
        part: "load-more",
        onClick: () => void this.fetchList(true),
      },
      "Show more reviews",
    );
    const reviewsPanel = h(
      "div",
      {
        role: "tabpanel",
        id: "ar-panel-reviews",
        "aria-labelledby": "ar-tab-reviews",
        class: "ar-hub",
      },
      status,
      list,
      more,
    );
    const qaPanel = this.on("show-qa")
      ? h(
          "div",
          { role: "tabpanel", id: "ar-panel-qa", "aria-labelledby": "ar-tab-qa", hidden: true },
          buildQa({
            api,
            productId: id,
            questions: this.s.questions,
            onAsked: () => this.emit("question-submitted", { productId: id }),
          }),
        )
      : null;
    const sum = h("div", { class: "ar-sum" });
    const attrs = h("div", { class: "ar-attrs", part: "attributes" });
    const tabs = h("div", { class: "ar-tabs", role: "tablist", part: "tabs" });
    this.mount(
      h(
        "div",
        { class: "ar-hub", role: "region", "aria-label": "Customer reviews" },
        h("div", { class: "ar-sum-wrap", part: "summary" }, sum),
        this.aiCard(),
        this.on("show-attributes") ? attrs : null,
        this.strip(),
        h(
          "div",
          { class: "ar-tools", part: "toolbar" },
          h("div", { class: "ar-row" }, search, sort, write),
          h("div", { class: "ar-row" }, chips),
        ),
        tabs,
        reviewsPanel,
        qaPanel,
      ),
    );
    return { sum, attrs, chips, tabs, status, list, more, reviewsPanel, qaPanel, sort, search };
  }

  private aiCard(): HTMLElement | null {
    const a = this.s.aiSummary;
    if (!a) return null;
    const span =
      a.minRatingSeen === a.maxRatingSeen
        ? `${a.minRatingSeen}★`
        : `${a.minRatingSeen}–${a.maxRatingSeen}★`;
    return h(
      "section",
      { class: "ar-card-ai", part: "ai-summary", "aria-label": "AI review summary" },
      h("h2", null, "AI review summary"),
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

  private strip(): HTMLElement | null {
    const { mediaStrip, config } = this.s;
    if (!this.on("show-media-strip") || !config.showPhotos || mediaStrip.length === 0) return null;
    const shape = starShape(this);
    return h(
      "div",
      {
        class: "ar-strip",
        part: "media-strip",
        role: "group",
        "aria-label": "Customer photos and videos",
      },
      mediaStrip.map((item, index) => {
        const src = thumbnailUrl(item.media);
        return h(
          "button",
          {
            type: "button",
            class: "ar-thumb",
            "aria-label": `Open ${item.media.kind === "video" ? "video" : "photo"} ${index + 1} of ${mediaStrip.length}`,
            onClick: () =>
              openLightbox(mediaStrip, index, { showVerified: config.showVerifiedBadge, shape }),
          },
          src ? h("img", { src, alt: "", loading: "lazy", decoding: "async" }) : null,
          item.media.kind === "video"
            ? h("span", { class: "ar-thumb-play" }, icon(ICONS.play, 22))
            : null,
        );
      }),
    );
  }

  // --------------------------------------------------------------------------------- render

  private render(focus?: string): void {
    const ui = this.ui;
    if (!ui || this.s.phase !== "ready") return;
    const { query, summary, reviews, list, nextCursor, tab } = this.s;
    const keyed = (k: string) =>
      Array.from(this.root.querySelectorAll<HTMLElement>("[data-k]")).find(
        (e) => e.dataset.k === k,
      );
    const key = focus ?? (activeIn(this.root) as HTMLElement | null)?.dataset.k;

    ui.sum.replaceChildren(...this.summaryNodes());
    ui.attrs.replaceChildren(...this.attrNodes());
    ui.chips.replaceChildren(...this.chipNodes());
    ui.tabs.replaceChildren(...this.tabNodes());
    ui.sort.value = query.sort;
    if (this.timer === undefined) ui.search.value = query.search;
    ui.reviewsPanel.hidden = tab !== "reviews";
    if (ui.qaPanel) ui.qaPanel.hidden = tab !== "qa";

    // Cards are built once per review and reused, so an open report form survives load more.
    const nodes: Node[] = [];
    const api = this.api;
    const shape = starShape(this);
    const { config } = this.s;
    for (const review of reviews) {
      let card = this.cards.get(review.id);
      if (!card) {
        card = reviewCard(review, {
          showVerified: config.showVerifiedBadge,
          showMedia: config.showPhotos,
          shape,
          actions: {
            vote: (r, direction) => api?.vote(r.id, direction) ?? Promise.resolve(null),
            report: (r, reason) => api?.report(r.id, reason) ?? Promise.resolve(),
            openMedia: (r, index) => {
              const items = mediaItems(this.s.reviews);
              const at = items.findIndex(
                (it) => it.review.id === r.id && it.media.id === r.media[index]?.id,
              );
              openLightbox(items, Math.max(0, at), {
                showVerified: config.showVerifiedBadge,
                shape,
              });
            },
          },
        });
        this.cards.set(review.id, card);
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
          ? h(
              "div",
              { class: "ar-empty" },
              h("p", null, "No reviews match these filters."),
              h(
                "button",
                { type: "button", class: "ar-btn", onClick: () => this.clearFilters() },
                "Clear filters",
              ),
            )
          : h("p", { class: "ar-empty" }, "No reviews yet. Be the first to write one."),
      );
    }
    if (list === "error") {
      nodes.push(
        h(
          "div",
          { class: "ar-error", role: "alert" },
          h("p", null, "We could not load reviews."),
          h(
            "button",
            {
              type: "button",
              class: "ar-btn",
              onClick: () => void this.fetchList(reviews.length > 0),
            },
            "Try again",
          ),
        ),
      );
    }
    ui.list.replaceChildren(...nodes);

    const onlyRating =
      query.rating !== null &&
      !query.withMedia &&
      !query.verifiedOnly &&
      !query.search.trim() &&
      !query.attribute;
    const total =
      nextCursor === null
        ? reviews.length
        : !isFiltered(query)
          ? summary.count
          : onlyRating
            ? summary.histogram[`${query.rating}` as "1"]
            : null;
    ui.status.textContent = reviews.length
      ? total === null
        ? `Showing ${plural(reviews.length, "review", "reviews")}`
        : `Showing ${reviews.length} of ${plural(total, "review", "reviews")}`
      : "";
    ui.more.hidden = nextCursor === null;
    ui.more.disabled = list === "more" || list === "loading";

    if (key) keyed(key)?.focus();
  }

  private summaryNodes(): Node[] {
    const { summary: sm, rollup, query } = this.s;
    const shape = starShape(this);
    const nodes: Node[] = [
      h(
        "div",
        { class: "ar-avg" },
        h("span", { class: "ar-big ar-num" }, sm.average === null ? "–" : sm.average.toFixed(1)),
        stars(sm.average, { size: 20, shape }),
        h("span", { class: "ar-muted" }, `Based on ${plural(sm.count, "review", "reviews")}`),
        sm.verifiedCount === undefined
          ? null
          : h(
              "span",
              { class: "ar-muted" },
              plural(sm.verifiedCount, "verified buyer", "verified buyers"),
            ),
      ),
    ];
    if (this.on("show-histogram")) {
      nodes.push(
        h(
          "div",
          { class: "ar-hist", part: "histogram", role: "group", "aria-label": "Filter by rating" },
          STARS.map((n) => {
            const count = sm.histogram[`${n}` as "1"];
            return h(
              "button",
              {
                type: "button",
                class: "ar-hrow",
                "aria-pressed": String(query.rating === n),
                "aria-label": `${n} star reviews: ${count}`,
                "data-k": `h${n}`,
                onClick: () =>
                  this.setQuery({ rating: this.s.query.rating === n ? null : n }, `h${n}`),
              },
              h("span", { class: "ar-num" }, `${n}★`),
              h(
                "span",
                { class: "ar-bar", "aria-hidden": "true" },
                fill(sm.count ? (count / sm.count) * 100 : 0),
              ),
              h("span", { class: "ar-num ar-muted" }, count),
            );
          }),
        ),
      );
    }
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

  private attrNodes(): Node[] {
    const active = this.s.query.attribute;
    return this.s.attributes.map((a) => {
      const total = a.valueCounts.reduce((n, v) => n + v.count, 0);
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
          { role: "group", "aria-label": `Filter by ${a.label}` },
          a.valueCounts.map((v) => {
            const on = active?.key === a.attributeKey && active.value === v.value;
            return h(
              "button",
              {
                type: "button",
                class: "ar-orow",
                "aria-pressed": String(on),
                "data-k": `a:${a.attributeKey}:${v.value}`,
                onClick: () =>
                  this.setQuery(
                    { attribute: on ? null : { key: a.attributeKey, value: v.value } },
                    `a:${a.attributeKey}:${v.value}`,
                  ),
              },
              h("span", null, v.value),
              h(
                "span",
                { class: "ar-bar", "aria-hidden": "true" },
                fill(total ? (v.count / total) * 100 : 0),
              ),
              h("span", { class: "ar-num ar-muted" }, v.count),
            );
          }),
        ),
      );
    });
  }

  private chipNodes(): Node[] {
    const q = this.s.query;
    const attr = q.attribute;
    const attrLabel = attr
      ? (this.s.attributes.find((a) => a.attributeKey === attr.key)?.label ?? attr.key)
      : "";
    return [
      chip("All", !isFiltered(q), "all", () => this.clearFilters()),
      chip("With photos & video", q.withMedia, "media", () =>
        this.setQuery({ withMedia: !this.s.query.withMedia }, "media"),
      ),
      chip("Verified buyers", q.verifiedOnly, "verified", () =>
        this.setQuery({ verifiedOnly: !this.s.query.verifiedOnly }, "verified"),
      ),
      q.rating === null
        ? null
        : removable(`${q.rating} stars`, `Remove ${q.rating} star filter`, "x-rating", () =>
            this.setQuery({ rating: null }),
          ),
      attr
        ? removable(`${attrLabel}: ${attr.value}`, `Remove ${attrLabel} filter`, "x-attr", () =>
            this.setQuery({ attribute: null }),
          )
        : null,
    ].filter((n) => n !== null);
  }

  private tabNodes(): Node[] {
    const defs: [HubState["tab"], string][] = [["reviews", `Reviews (${this.s.summary.count})`]];
    if (this.on("show-qa")) defs.push(["qa", `Questions & Answers (${this.s.questions.length})`]);
    return defs.map(([id, label]) =>
      h(
        "button",
        {
          type: "button",
          class: "ar-tab",
          role: "tab",
          id: `ar-tab-${id}`,
          "aria-selected": String(this.s.tab === id),
          "aria-controls": `ar-panel-${id}`,
          tabindex: this.s.tab === id ? "0" : "-1",
          "data-k": `t-${id}`,
          onClick: () => this.set({ tab: id }, `t-${id}`),
          onKeydown: (event) => {
            const key = (event as KeyboardEvent).key;
            if (key !== "ArrowLeft" && key !== "ArrowRight") return;
            event.preventDefault();
            const at = defs.findIndex(([d]) => d === id);
            const next = defs[(at + (key === "ArrowRight" ? 1 : -1) + defs.length) % defs.length];
            if (next) this.set({ tab: next[0] }, `t-${next[0]}`);
          },
        },
        label,
      ),
    );
  }

  // --------------------------------------------------------------------------------- JSON-LD

  private clearJsonLd(): void {
    for (const child of Array.from(this.children)) {
      if (child.hasAttribute("data-archway-jsonld")) child.remove();
    }
  }

  /** Runs once after the first load, so a filtered list never leaks into structured data. */
  private syncJsonLd(id: string): void {
    this.clearJsonLd();
    if (!this.on("jsonld", false)) return;
    const add = (text: string) => {
      const script = h("script", { type: "application/ld+json", "data-archway-jsonld": "" }, text);
      this.append(script);
    };
    const { summary, reviews, config, questions } = this.s;
    const name = this.getAttribute("product-name")?.trim();
    const url = this.getAttribute("product-url")?.trim();
    if (name && url && config.richSnippetsProductJsonLd && summary.count > 0) {
      const items: WidgetReviewItem[] = reviews.map((r) => ({
        ...r,
        language: null,
        media: r.media.map((m) => ({ ...m })),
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
