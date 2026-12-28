// <archway-reviews-carousel>: a horizontal, scroll-snapping slider of compact review cards.
// Previous / Next and the arrow keys move one card; the number of visible cards follows the
// host width (1 / 2 / 3 / 4) and never exceeds `per-view`.

import { CARD_CSS, CAROUSEL_CSS } from "./styles.ts";
import { ArchwayElement, boolAttr, intAttr } from "./base.ts";
import { LIGHTBOX_TAG } from "./lightbox.ts";
import { reviewCard } from "./card.ts";
import { h, icon, ICONS } from "./dom.ts";
import { t } from "./i18n.ts";
import { cardOptions, loadPage, once, resolveScope } from "./all-reviews.ts";
import { DEFAULT_QUERY, type ReviewPage, type Scope } from "./types.ts";
import type { ReviewsApi } from "./api.ts";

export const CAROUSEL_TAG = "archway-reviews-carousel";
export const FEATURED_TAG = "archway-featured-reviews";

export class ArchwayReviewsCarousel extends ArchwayElement {
  static readonly observedAttributes = [
    "product-id",
    "scope",
    "per-view",
    "media-only",
    "limit",
    "heading",
  ];
  protected readonly css = CARD_CSS + CAROUSEL_CSS;

  #run = 0;
  readonly #featured = this.localName === FEATURED_TAG;
  #slides: HTMLElement[] = [];
  #track: HTMLElement | null = null;
  #prev: HTMLButtonElement | null = null;
  #next: HTMLButtonElement | null = null;
  #first = 0;
  #shown = 1;
  #idle: ReturnType<typeof setTimeout> | undefined;
  #watcher: ResizeObserver | null = null;
  override readonly reload = once(() => void this.#load());

  /** Index of the first fully visible card. */
  get index(): number {
    return this.#first;
  }

  /** How many cards fit the viewport right now. */
  get visible(): number {
    return this.#shown;
  }

  connectedCallback(): void {
    if (window.ResizeObserver) {
      this.#watcher = new ResizeObserver(this.measure);
      this.#watcher.observe(this);
    } else {
      window.addEventListener("resize", this.measure);
    }
    this.reload();
  }

  disconnectedCallback(): void {
    this.#watcher?.disconnect();
    this.#releaseTrack();
    window.removeEventListener("resize", this.measure);
  }

  #releaseTrack(): void {
    clearTimeout(this.#idle);
    this.#idle = undefined;
    this.#track = null;
    this.#slides = [];
    this.#prev = this.#next = null;
    if (this.#featured) this.ownerDocument.querySelector(LIGHTBOX_TAG)?.closeFor?.(this);
  }

  attributeChangedCallback(): void {
    if (this.isConnected) this.reload();
  }

  async #load(): Promise<void> {
    const run = ++this.#run;
    this.#releaseTrack();
    // Only the recent carousel accepts fallback content. A selection requires a current receipt.
    this.hidden = this.#featured;
    this.mount(!this.#featured && h("slot"));
    try {
      const api = this.api;
      if (!api) return;
      const scope = this.#featured ? "all" : resolveScope(this);
      const withMedia = boolAttr(this, "media-only", false);
      const page = this.#featured
        ? await api.featuredReviews()
        : await loadPage(api, scope, this.getAttribute("product-id"), {
            query: { ...DEFAULT_QUERY, withMedia },
            limit: intAttr(this, "limit", 12, 1, 50),
          });
      if (run === this.#run && this.isConnected) this.#render(api, page, scope, withMedia);
    } catch {
      // The slot keeps any server-rendered reviews visible.
    }
  }

  #render(api: ReviewsApi, page: ReviewPage, scope: Scope, withMedia: boolean): void {
    const { reviews, config } = page;
    this.hidden = !reviews.length;
    if (this.hidden) return;
    const selection = this.#featured
      ? t("selected_by_store", "").trim() || "Selected by the store"
      : "";
    const options = cardOptions(this, api, () => reviews, config, {
      selection,
      locale: this.widgetLocale,
      compact: true,
      showProduct: scope !== "product",
    });
    const slide = t("carousel_slide", "slide");
    const position = t("carousel_position", "{index} of {total}").replaceAll(
      "{total}",
      String(reviews.length),
    );
    this.#slides = reviews.map((review, i) =>
      h(
        "div",
        {
          class: "ar-slide",
          part: "slide",
          role: "group",
          "aria-roledescription": slide,
          "aria-label": position.replaceAll("{index}", String(i + 1)),
        },
        reviewCard(review, options),
      ),
    );
    const rtl = getComputedStyle(this).direction === "rtl";
    const button = (part: string, label: string, step: number) =>
      h(
        "button",
        {
          type: "button",
          class: "ar-icon-btn",
          part,
          "aria-label": label,
          onClick: () => this.#goTo(this.#first + step),
        },
        icon(ICONS.chevronLeft, 20, step > 0 !== rtl ? "ar-flip" : ""),
      );
    this.#prev = button("prev", t("carousel_previous", "Previous reviews"), -1);
    this.#next = button("next", t("carousel_next", "Next reviews"), 1);
    this.#track = h(
      "div",
      { class: "ar-track", part: "track", onScroll: this.#sync },
      this.#slides,
    );
    const heading = this.getAttribute("heading")?.trim();
    this.#first = 0;
    this.mount(
      h(
        "section",
        {
          class: "ar-car",
          part: "carousel",
          role: "region",
          "aria-roledescription": t("carousel_role", "carousel"),
          "aria-label": heading || t("carousel_label", "Customer reviews"),
          onKeydown: (event: Event) => {
            const key = (event as KeyboardEvent).key;
            if (key !== "ArrowLeft" && key !== "ArrowRight") return;
            event.preventDefault();
            this.#goTo(this.#first + ((key === "ArrowRight") !== rtl ? 1 : -1));
          },
        },
        h(
          "div",
          { class: "ar-top" },
          heading ? h("h2", { class: "ar-h" }, heading) : null,
          h("div", { class: "ar-nav" }, this.#prev, this.#next),
        ),
        // A review missing required disclosures can be omitted even on a single page.
        selection ||
          withMedia ||
          page.omitted ||
          page.summary.count > reviews.length ||
          page.nextCursor
          ? h(
              "span",
              { part: "selection", class: "ar-muted" },
              selection ||
                (withMedia
                  ? t("recent_media", "Recent reviews with media only")
                  : t("recent_reviews", "Recent reviews only")),
            )
          : null,
        this.#track,
      ),
    );
    this.measure();
  }

  /** Each 300 px fits another card. An unmeasured host keeps the configured maximum of four. */
  readonly measure = (): void => {
    const cap = Math.max(1, Math.floor((this.clientWidth || 1200) / 300));
    this.#shown = Math.min(intAttr(this, "per-view", 3, 1, 4), cap);
    this.#track?.style.setProperty("--pv", String(this.#shown));
    this.#update(this.#first);
  };

  #goTo(index: number): void {
    this.#update(index);
    this.#track?.scrollTo?.({
      left: this.#slides[this.#first]!.offsetLeft - this.#slides[0]!.offsetLeft,
    });
    this.#hold();
  }

  /** While our own smooth scroll runs, `sync` must not round back to the old card. */
  #hold(): void {
    clearTimeout(this.#idle);
    this.#idle = setTimeout(() => {
      this.#idle = undefined;
      // A swipe can finish before the hold expires, with no later scroll event.
      this.#sync();
    }, 150);
  }

  /** Follows the shopper's own swipe or scroll. */
  #sync = (event?: Event): void => {
    const track = this.#track;
    if (!track?.isConnected || (event && event.target !== track)) return;
    if (this.#idle) return this.#hold();
    // In RTL both scrollLeft and the distance between adjacent cards are negative.
    const [a, b] = this.#slides;
    const step = b && b.offsetLeft - a!.offsetLeft;
    if (step) this.#update(Math.round(track.scrollLeft / step));
  };

  #update(index: number): void {
    const last = this.#slides.length - this.#shown;
    this.#first = Math.max(0, Math.min(index, last));
    const prev = this.#prev;
    const next = this.#next;
    if (!prev || !next) return;
    const active = this.root.activeElement;
    prev.disabled = this.#first <= 0;
    next.disabled = this.#first >= last;
    // A disabled button cannot keep focus, so hand it to the other one.
    if (next.disabled && active === next) prev.focus();
    else if (prev.disabled && active === prev) next.focus();
  }
}

/** A separate tag stays inert on older storefront scripts. */
export class ArchwayFeaturedReviews extends ArchwayReviewsCarousel {
  static override readonly observedAttributes = ["public-key", "api-origin", "per-view", "heading"];
}
