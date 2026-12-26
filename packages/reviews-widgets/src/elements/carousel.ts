// <archway-reviews-carousel>: a horizontal, scroll-snapping slider of compact review cards.
// Previous / Next and the arrow keys move one card; the number of visible cards follows the
// host width (1 / 2 / 3 / 4) and never exceeds `per-view`.

import { ArchwayElement, boolAttr, intAttr, starShape } from "./base.ts";
import { CARD_CSS, reviewCard } from "./card.ts";
import { h, icon, ICONS } from "./dom.ts";
import { t } from "./i18n.ts";
import { cardActions, loadPage, once, resolveScope } from "./all-reviews.ts";
import { DEFAULT_QUERY, type ReviewPage, type Scope } from "./types.ts";
import type { ReviewsApi } from "./api.ts";

export const CAROUSEL_TAG = "archway-reviews-carousel";

const CSS = `
.ar-car{display:grid;gap:.75rem}
.ar-top{display:flex;align-items:center;gap:.75rem}
.ar-h{margin:0;font-size:1.25rem}
.ar-nav{display:flex;gap:.4rem;margin-inline-start:auto}
.ar-track{display:flex;gap:1rem;overflow-x:auto;scroll-snap-type:x mandatory;overscroll-behavior-x:contain;scrollbar-width:none;padding:2px}
.ar-track::-webkit-scrollbar{display:none}
.ar-slide{flex:0 0 calc((100% + 1rem) / var(--pv) - 1rem);min-width:0;display:grid;scroll-snap-align:start}
.ar-icon-btn:disabled{opacity:.4;cursor:default}
`;

export class ArchwayReviewsCarousel extends ArchwayElement {
  static readonly observedAttributes = [
    "product-id",
    "scope",
    "per-view",
    "media-only",
    "limit",
    "heading",
  ];
  protected readonly css = CARD_CSS + CSS;

  #run = 0;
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
    clearTimeout(this.#idle);
    this.#idle = undefined;
    window.removeEventListener("resize", this.measure);
  }

  attributeChangedCallback(): void {
    if (this.isConnected) this.reload();
  }

  async #load(): Promise<void> {
    const run = ++this.#run;
    const api = this.api;
    this.hidden = false;
    this.mount(h("slot"));
    if (!api) return;
    const scope = resolveScope(this);
    const withMedia = boolAttr(this, "media-only", false);
    try {
      const page = await loadPage(api, scope, this.getAttribute("product-id"), {
        query: { ...DEFAULT_QUERY, withMedia },
        limit: intAttr(this, "limit", 12, 1, 50),
      });
      if (run === this.#run) this.#render(api, page, scope, withMedia);
    } catch {
      // The slot keeps any server-rendered reviews visible.
    }
  }

  #render(api: ReviewsApi, page: ReviewPage, scope: Scope, withMedia: boolean): void {
    const { reviews, config } = page;
    this.hidden = !reviews.length;
    if (this.hidden) return;
    const shape = starShape(this);
    const actions = cardActions(api, () => reviews, config, shape);
    this.#slides = reviews.map((review, i) =>
      h(
        "div",
        {
          class: "ar-slide",
          part: "slide",
          role: "group",
          "aria-roledescription": "slide",
          "aria-label": `${i + 1} of ${reviews.length}`,
        },
        reviewCard(review, {
          showVerified: config.showVerifiedBadge,
          showMedia: config.showPhotos,
          shape,
          compact: true,
          showProduct: scope !== "product",
          actions,
        }),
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
    this.#prev = button("prev", "Previous reviews", -1);
    this.#next = button("next", "Next reviews", 1);
    this.#track = h(
      "div",
      { class: "ar-track", part: "track", onScroll: () => this.#sync() },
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
          "aria-roledescription": "carousel",
          "aria-label": heading || "Customer reviews",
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
        withMedia || page.nextCursor
          ? h(
              "span",
              { part: "selection", class: "ar-muted" },
              withMedia
                ? t("recent_media", "Recent reviews with media only")
                : t("recent_reviews", "Recent reviews only"),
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
      behavior: "smooth",
    });
    this.#hold();
  }

  /** While our own smooth scroll runs, `sync` must not round back to the old card. */
  #hold(): void {
    clearTimeout(this.#idle);
    this.#idle = setTimeout(() => {
      this.#idle = undefined;
    }, 150);
  }

  /** Follows the shopper's own swipe or scroll. */
  #sync(): void {
    if (this.#idle) return this.#hold();
    // In RTL both scrollLeft and the distance between adjacent cards are negative.
    const [a, b] = this.#slides;
    const step = b && b.offsetLeft - a!.offsetLeft;
    if (step) this.#update(Math.round(this.#track!.scrollLeft / step));
  }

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
