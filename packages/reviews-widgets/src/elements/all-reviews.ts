// <archway-all-reviews>: the "Customer reviews" page. Overall rating, a display-only histogram,
// a photo filter, a sort select and a list that "Show more reviews" appends to. This file also
// holds the small helpers the other list widgets share (scope, page loading, card actions, the
// rating head).

import type { ListOptions, ReviewsApi } from "./api.ts";
import { ArchwayElement, intAttr, starShape } from "./base.ts";
import { CARD_CSS, moreButton, retryNotice, reviewCard, type CardActions } from "./card.ts";
import { h, plural, stars } from "./dom.ts";
import { t } from "./i18n.ts";
import { openLightbox } from "./lightbox.ts";
import {
  DEFAULT_DISPLAY,
  DEFAULT_QUERY,
  SORTS,
  STARS,
  mediaItems,
  type DisplayConfig,
  type HelpfulVote,
  type Histogram,
  type RatingSummary,
  type Review,
  type ReviewPage,
  type ReviewQuery,
  type Scope,
  type Sort,
  type Star,
  type StarShape,
} from "./types.ts";

export const ALL_REVIEWS_TAG = "archway-all-reviews";

/** `scope` attribute, else product when `product-id` is set, else all. */
export function resolveScope(el: Element): Scope {
  const scope = el.getAttribute("scope");
  const hasProduct = Boolean(el.getAttribute("product-id"));
  const want: Scope =
    scope === "product" || scope === "store" || scope === "all"
      ? scope
      : hasProduct
        ? "product"
        : "all";
  return want === "product" && !hasProduct ? "all" : want;
}

/** One page of a product list or a scoped (store / all) list. */
export function loadPage(
  api: ReviewsApi,
  scope: Scope,
  productId: string | null,
  options: ListOptions,
): Promise<ReviewPage> {
  return scope === "product" && productId
    ? api.productReviews(productId, options)
    : api.scopedReviews(scope === "product" ? "all" : scope, options);
}

/** `existing` plus the `incoming` reviews it does not hold yet, so overlapping pages never repeat. */
export function appendNew(existing: readonly Review[], incoming: readonly Review[]): Review[] {
  const seen = new Set(existing.map((r) => r.id));
  return [...existing, ...incoming.filter((r) => !seen.has(r.id) && seen.add(r.id))];
}

/** Runs `fn` once per microtask, so several attribute changes cause one reload. */
export function once(fn: () => void): () => void {
  let queued = false;
  return () => {
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      fn();
    });
  };
}

/** Opens the shared lightbox on one review media item, among every loaded item. */
export function cardActions(
  api: ReviewsApi,
  reviews: () => readonly Review[],
  config: DisplayConfig,
  shape: StarShape,
  wire: { vote?: boolean; report?: boolean } = {},
): CardActions {
  return {
    openMedia: (review, mediaIndex) => {
      const items = mediaItems(reviews());
      const id = review.media[mediaIndex]?.id;
      const at = items.findIndex((i) => i.review.id === review.id && i.media.id === id);
      openLightbox(items, Math.max(0, at), { showVerified: config.showVerifiedBadge, shape });
    },
    ...(wire.vote ? { vote: (r: Review, v: HelpfulVote) => api.vote(r.id, v) } : {}),
    ...(wire.report ? { report: (r: Review, reason: string) => api.report(r.id, reason) } : {}),
  };
}

export const SUMMARY_CSS = `
.ar-head{display:grid;grid-template-columns:auto minmax(0,1fr);gap:1.25rem 2.5rem;align-items:center;padding:1.25rem;border:1px solid var(--_border);border-radius:var(--_radius);background:var(--_bg)}
.ar-sum{display:flex;align-items:center;gap:.75rem}
.ar-avg{font-size:2.5rem;font-weight:700;line-height:1}
.ar-sum-meta{display:grid;gap:.15rem}
.ar-hist{display:grid;gap:.35rem;margin:0;padding:0;list-style:none}
.ar-hrow{display:grid;grid-template-columns:4.5rem minmax(0,1fr) 2.5rem;gap:.6rem;align-items:center;font-size:.85rem}
.ar-bar{height:8px;border-radius:99px;background:var(--_surface);overflow:hidden}
.ar-bar>span{display:block;height:100%;background:var(--_star)}
@media (max-width:600px){.ar-head{grid-template-columns:minmax(0,1fr);padding:1rem}}
`;

/** A bar track filled to `pct` percent. */
export function bar(pct: number): HTMLSpanElement {
  const fill = h("span");
  fill.style.width = `${pct}%`;
  return h("span", { class: "ar-bar", "aria-hidden": "true" }, fill);
}

/** Makes the histogram rows buttons that filter the list by one rating. */
export interface RatingFilter {
  readonly rating: Star | null;
  pick(n: Star): void;
}

/**
 * The rating head: average, stars and count beside the histogram, all from `summary`. The
 * histogram is display-only, filters when `filter` is given, and is left out when it is `false`.
 */
export function ratingHead(
  summary: RatingSummary,
  shape: StarShape,
  filter?: RatingFilter | false,
): HTMLElement {
  return h(
    "div",
    { class: "ar-head" },
    h(
      "div",
      { class: "ar-sum", part: "summary" },
      h(
        "span",
        { class: "ar-avg ar-num" },
        summary.average === null ? "–" : summary.average.toFixed(1),
      ),
      h(
        "span",
        { class: "ar-sum-meta" },
        stars(summary.average, { size: 20, shape }),
        h("span", { class: "ar-muted" }, `Based on ${plural(summary.count, "review", "reviews")}`),
        summary.verifiedCount === undefined
          ? null
          : h(
              "span",
              { class: "ar-muted" },
              plural(summary.verifiedCount, "verified buyer", "verified buyers"),
            ),
      ),
    ),
    filter === false
      ? null
      : h(
          filter ? "div" : "ul",
          {
            class: "ar-hist",
            part: "histogram",
            ...(filter
              ? { role: "group", "aria-label": "Filter by rating" }
              : { "aria-label": "Rating breakdown" }),
          },
          STARS.map((n) => {
            const count = summary.histogram[String(n) as keyof Histogram];
            return h(
              filter ? "button" : "li",
              filter
                ? {
                    type: "button",
                    class: "ar-hrow",
                    "aria-pressed": String(filter.rating === n),
                    "aria-label": `${n} star reviews: ${count}`,
                    "data-k": `h${n}`,
                    onClick: () => filter.pick(n),
                  }
                : { class: "ar-hrow" },
              h("span", { class: "ar-num" }, `${n} ${n === 1 ? "star" : "stars"}`),
              bar(summary.count ? (count / summary.count) * 100 : 0),
              h("span", { class: "ar-num ar-muted" }, count),
            );
          }),
        ),
  );
}

const CSS = `
.ar-all{display:grid;gap:1rem}
.ar-h{margin:0;font-size:1.5rem}
.ar-filters{display:flex;flex-wrap:wrap;gap:.6rem;align-items:center;justify-content:space-between}
.ar-chip{min-height:36px;padding:.3rem .9rem;border:1px solid var(--_border);border-radius:999px;background:var(--_bg)}
.ar-chip[aria-pressed=true]{background:var(--_accent);border-color:var(--_accent);color:var(--_accent-text)}
.ar-sort{min-height:36px;padding:.3rem .6rem;border:1px solid var(--_border);border-radius:var(--_radius);background:var(--_bg)}
.ar-list{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,420px),1fr));gap:.75rem}
.ar-list>.ar-empty,.ar-list>.ar-error{grid-column:1/-1}
.ar-more{display:flex;justify-content:center}
@media (max-width:600px){.ar-h{font-size:1.25rem}}
`;

interface Shell {
  readonly list: HTMLElement;
  readonly more: HTMLButtonElement;
  readonly status: HTMLElement;
}

export class ArchwayAllReviews extends ArchwayElement {
  static readonly observedAttributes = ["page-size", "heading", "scope", "product-id"];
  protected readonly css = CARD_CSS + SUMMARY_CSS + CSS;

  #run = 0;
  #query: ReviewQuery = DEFAULT_QUERY;
  #reviews: Review[] = [];
  #cursor: string | null = null;
  #config: DisplayConfig = DEFAULT_DISPLAY;
  #shell: Shell | null = null;
  override readonly reload = once(() => {
    this.#query = DEFAULT_QUERY;
    void this.#load("init");
  });

  connectedCallback(): void {
    this.reload();
  }

  attributeChangedCallback(): void {
    if (this.isConnected) this.reload();
  }

  async #load(mode: "init" | "query" | "more"): Promise<void> {
    const api = this.api;
    const run = ++this.#run;
    if (mode === "init") {
      this.#shell = null;
      this.mount(h("slot"));
    }
    if (!api) return;
    if (mode === "query") {
      this.#reviews = [];
      this.#cursor = null;
      this.#skeleton();
    } else if (mode === "more" && this.#shell) {
      this.#shell.more.disabled = true;
    }
    try {
      const page = await loadPage(api, resolveScope(this), this.getAttribute("product-id"), {
        query: this.#query,
        limit: intAttr(this, "page-size", 10, 1, 50),
        cursor: mode === "more" ? this.#cursor : null,
      });
      if (run !== this.#run) return;
      this.#config = page.config;
      this.#cursor = page.nextCursor;
      const prior = mode === "more" ? this.#reviews : [];
      this.#reviews = appendNew(prior, page.reviews);
      if (mode === "init") this.#build(page.summary);
      this.#paint(api, this.#reviews.slice(prior.length), mode !== "more");
    } catch {
      if (run !== this.#run) return;
      if (mode === "init" || !this.#shell) {
        this.mount(h("slot"));
        return;
      }
      this.#shell.more.disabled = false;
      const note = retryNotice("Could not load reviews.", () => void this.#load(mode));
      if (mode === "query") this.#shell.list.replaceChildren(note);
      else this.#shell.list.append(note);
    }
  }

  #requery(next: ReviewQuery): void {
    this.#query = next;
    void this.#load("query");
  }

  #skeleton(): void {
    if (!this.#shell) return;
    this.#shell.list.replaceChildren(...[0, 1, 2].map(() => h("div", { class: "ar-skeleton" })));
    this.#shell.more.hidden = true;
  }

  #paint(api: ReviewsApi, fresh: readonly Review[], replace: boolean): void {
    const shell = this.#shell;
    if (!shell) return;
    const scope = resolveScope(this);
    const shape = starShape(this);
    const actions = cardActions(api, () => this.#reviews, this.#config, shape, {
      vote: true,
      report: true,
    });
    const cards = fresh.map((review) =>
      reviewCard(review, {
        showVerified: this.#config.showVerifiedBadge,
        showMedia: this.#config.showPhotos,
        shape,
        showProduct: scope !== "product",
        actions,
      }),
    );
    shell.list.querySelectorAll(".ar-error").forEach((n) => n.remove());
    if (replace) {
      shell.list.replaceChildren(
        ...(cards.length
          ? cards
          : [h("p", { class: "ar-empty" }, t("no_reviews", "No reviews yet."))]),
      );
    } else {
      shell.list.append(...cards);
    }
    shell.more.hidden = this.#cursor === null;
    shell.more.disabled = false;
    shell.status.textContent = cards.length
      ? `${plural(cards.length, "review", "reviews")} loaded.`
      : "";
  }

  #build(summary: RatingSummary): void {
    const shape = starShape(this);
    const heading = this.getAttribute("heading")?.trim() || "Customer reviews";
    const chip = h(
      "button",
      {
        type: "button",
        class: "ar-chip",
        part: "chip",
        "aria-pressed": "false",
        onClick: () => {
          const on = !this.#query.withMedia;
          chip.setAttribute("aria-pressed", String(on));
          this.#requery({ ...this.#query, withMedia: on });
        },
      },
      t("with_media", "With photos & video"),
    );
    const select = h(
      "select",
      {
        class: "ar-sort",
        part: "sort",
        "aria-label": "Sort reviews",
        onChange: () => this.#requery({ ...this.#query, sort: select.value as Sort }),
      },
      SORTS.map((s) => h("option", { value: s.value }, s.label)),
    );
    const list = h("div", { class: "ar-list", part: "list" });
    const more = moreButton(
      t("show_more", "Show more reviews"),
      true,
      () => void this.#load("more"),
    );
    const status = h("p", { class: "ar-sr", role: "status" });
    this.#shell = { list, more, status };
    this.mount(
      h(
        "section",
        { class: "ar-all", part: "all-reviews" },
        h("h2", { class: "ar-h" }, heading),
        ratingHead(summary, shape),
        h("div", { class: "ar-filters", part: "filters" }, chip, select),
        list,
        h("div", { class: "ar-more" }, more),
        status,
      ),
    );
  }
}
