// <archway-all-reviews>: the "Customer reviews" page. Overall rating, a display-only histogram,
// a photo filter, a sort select and a list that "Show more reviews" appends to. This file also
// holds the small helpers the other list widgets share (scope, page loading, card actions, the
// rating head).

import { ALL_REVIEWS_CSS, CARD_CSS, SUMMARY_CSS } from "./styles.ts";
import type { ListOptions, StorefrontApi } from "./api.ts";
import { ArchwayApiElement } from "./api-element.ts";
import { intAttr, starShape } from "./base.ts";
import { moreButton, retryNotice, reviewCard, type CardActions } from "./card.ts";
import { h, langDir, plural, reviewCount, starLabel, stars } from "./dom.ts";
import { t } from "./i18n.ts";
import { showLightbox } from "./lazy-forms.ts";
import {
  DEFAULT_DISPLAY,
  DEFAULT_QUERY,
  SORTS,
  STARS,
  mediaItems,
  type DisplayConfig,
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
  if (scope === "store" || scope === "all") return scope;
  return el.getAttribute("product-id") ? "product" : "all";
}

/** One page of a product list or a scoped (store / all) list. */
export function loadPage(
  api: StorefrontApi,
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
  reviews: () => readonly Review[],
  api?: StorefrontApi,
  onOpen?: (review: Review) => void,
): CardActions {
  const openMedia = (review: Review, mediaIndex: number, showVerified: boolean) => {
    onOpen?.(review);
    const items = mediaItems(reviews());
    const id = review.media[mediaIndex]?.id;
    const at = items.findIndex((i) => i.review.id === review.id && i.media.id === id);
    showLightbox(items, Math.max(0, at), { showVerified });
  };
  if (!api) return { openMedia };
  return {
    openMedia,
    vote: (review, vote) => api.vote(review.id, vote),
    report: (review, reason) => api.report(review.id, reason),
  };
}

export { SUMMARY_CSS } from "./styles.ts";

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
  const verified = t("verified_buyer", "");
  const breakdown = t("rating_breakdown", "Rating breakdown");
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
        h(
          "span",
          { class: "ar-muted" },
          reviewCount(summary.count, filter === undefined ? "Based on " : ""),
        ),
        summary.verifiedCount === undefined
          ? null
          : h(
              "span",
              { class: "ar-muted" },
              verified
                ? `${verified} · ${summary.verifiedCount}`
                : plural(summary.verifiedCount, "verified buyer", "verified buyers"),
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
              ? {
                  role: "group",
                  "aria-label": `${t("filter_reviews", "Filter by rating")} · ${breakdown}`,
                }
              : { "aria-label": breakdown }),
          },
          STARS.map((n) => {
            const count = summary.histogram[String(n) as keyof Histogram];
            const label = starLabel(n);
            return h(
              filter ? "button" : "li",
              filter
                ? {
                    type: "button",
                    class: "ar-hrow",
                    "aria-pressed": String(filter.rating === n),
                    "aria-label": `${label} · ${reviewCount(count)}`,
                    "data-k": `h${n}`,
                    onClick: () => filter.pick(n),
                  }
                : { class: "ar-hrow" },
              h("span", { class: "ar-num" }, label),
              bar(summary.count ? (count / summary.count) * 100 : 0),
              h("span", { class: "ar-num ar-muted" }, count),
            );
          }),
        ),
  );
}

export function ratingMenu(pick: (value: Star | null) => void) {
  const menu = h(
    "select",
    {
      class: "ar-in",
      "data-k": "rating",
      part: "rating",
      "aria-label": t("rating_breakdown", "All ratings"),
      onChange: () => pick(STARS.find((n) => String(n) === menu.value) ?? null),
    },
    h("option", { value: "" }, t("all", "All ratings")),
    STARS.map((n) => h("option", { value: String(n) }, starLabel(n))),
  );
  return menu;
}

export function reviewSort(className: string, onSort: (value: Sort) => void): HTMLSelectElement {
  const select = h(
    "select",
    {
      class: className,
      part: "sort",
      "aria-label": t("sort_reviews", "Sort reviews"),
      onChange: () => onSort(select.value as Sort),
    },
    SORTS.map(({ value, label }) => h("option", { value }, t(`sort_${value}`, label))),
  );
  return select;
}

export function noMatches(clear: () => void): HTMLElement {
  return h(
    "div",
    { class: "ar-empty" },
    h("p", { role: "status" }, t("no_matches", "No reviews match these filters.")),
    h(
      "button",
      { type: "button", class: "ar-btn", onClick: clear },
      t("clear_filters", "Clear filters"),
    ),
  );
}

interface Shell {
  readonly chip: HTMLButtonElement;
  readonly rating: HTMLSelectElement;
  readonly list: HTMLElement;
  readonly more: HTMLButtonElement;
  readonly status: HTMLElement;
}

export class ArchwayAllReviews extends ArchwayApiElement {
  static readonly observedAttributes = ["page-size", "heading", "scope", "product-id"];
  protected readonly css = CARD_CSS + SUMMARY_CSS + ALL_REVIEWS_CSS;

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
      this.studio(page.config.theme);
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
    this.#shell?.chip.setAttribute("aria-pressed", String(next.withMedia));
    void this.#load("query");
  }

  #skeleton(): void {
    if (!this.#shell) return;
    this.#shell.list.replaceChildren(...[0, 1, 2].map(() => h("div", { class: "ar-skeleton" })));
    this.#shell.more.hidden = true;
  }

  #paint(api: StorefrontApi, fresh: readonly Review[], replace: boolean): void {
    const shell = this.#shell;
    if (!shell) return;
    const scope = resolveScope(this);
    const shape = starShape(this);
    const actions = cardActions(() => this.#reviews, api);
    const cards = fresh.map((review) =>
      reviewCard(review, {
        locale: this.widgetLocale,
        showVerified: this.#config.showVerifiedBadge,
        showMedia: this.#config.showPhotos,
        shape,
        showProduct: scope !== "product",
        actions,
      }),
    );
    if (!replace) {
      shell.list.querySelectorAll(".ar-error").forEach((n) => n.remove());
      shell.list.append(...cards);
    } else if (cards.length) {
      shell.list.replaceChildren(...cards);
    } else {
      shell.list.replaceChildren(
        this.#query.withMedia || this.#query.rating
          ? noMatches(() => {
              shell.rating.value = "";
              this.#requery({ ...this.#query, withMedia: false, rating: null });
              shell.chip.focus();
            })
          : h("p", { class: "ar-empty", role: "status" }, t("no_reviews", "No reviews yet.")),
      );
    }
    shell.more.hidden = this.#cursor === null;
    shell.more.disabled = false;
    shell.status.textContent = cards.length
      ? `${plural(cards.length, "review", "reviews")} loaded.`
      : "";
  }

  #build(summary: RatingSummary): void {
    const shape = starShape(this);
    const locale = this.widgetLocale;
    const heading = this.getAttribute("heading")?.trim() || t("customer_reviews", "All reviews");
    const chip = h(
      "button",
      {
        type: "button",
        class: "ar-btn ar-vote",
        part: "chip",
        "aria-pressed": "false",
        onClick: () => this.#requery({ ...this.#query, withMedia: !this.#query.withMedia }),
      },
      t("with_media", "With photos & video"),
    );
    const select = reviewSort("ar-in", (sort) => this.#requery({ ...this.#query, sort }));
    const list = h("div", { class: "ar-list", part: "list" });
    const more = moreButton(t("show_more", "Show more"), true, () => void this.#load("more"));
    const status = h("p", { class: "ar-sr", role: "status" });
    const rating = ratingMenu((rating) => this.#requery({ ...this.#query, rating }));
    this.#shell = { chip, rating, list, more, status };
    this.mount(
      h(
        "section",
        { class: "ar-list", part: "all-reviews", ...(locale ? langDir(locale) : {}) },
        h("h2", { class: "ar-h" }, heading),
        ratingHead(summary, shape),
        h(
          "div",
          { class: "ar-filters", part: "filters" },
          h("label", {}, t("rating_breakdown", "Rating"), rating),
          h("label", {}, t("sort_reviews", "Sort by"), select),
        ),
        chip,
        list,
        more,
        status,
      ),
    );
  }
}
