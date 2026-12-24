// <archway-reviews-carousel>: a horizontal, scroll-snapping slider of compact review cards.
// Previous / Next and the arrow keys move one card; the number of visible cards follows the
// host width (1 / 2 / 3 / 4) and never exceeds `per-view`.

import { ArchwayElement, boolAttr, intAttr, starShape } from "./base.ts";
import { CARD_CSS, reviewCard } from "./card.ts";
import { h, icon, ICONS } from "./dom.ts";
import { cardActions, loadPage, once, resolveScope } from "./all-reviews.ts";
import { DEFAULT_QUERY, type ReviewPage, type Scope } from "./types.ts";
import type { ReviewsApi } from "./api.ts";

export const CAROUSEL_TAG = "archway-reviews-carousel";

const CSS = `
.ar-car{display:grid;gap:.75rem}
.ar-top{display:flex;align-items:center;gap:.75rem}
.ar-h{margin:0;font-size:1.25rem;flex:1}
.ar-nav{display:flex;gap:.4rem;margin-left:auto}
.ar-track{display:flex;gap:1rem;overflow-x:auto;scroll-snap-type:x mandatory;overscroll-behavior-x:contain;scrollbar-width:none;padding:2px}
.ar-track::-webkit-scrollbar{display:none}
.ar-slide{flex:0 0 calc((100% - (var(--pv,3) - 1) * 1rem) / var(--pv,3));min-width:0;display:grid;scroll-snap-align:start}
.ar-slide>.ar-card{height:100%}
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

  private run = 0;
  private slides: HTMLElement[] = [];
  private track: HTMLElement | null = null;
  private prev: HTMLButtonElement | null = null;
  private next: HTMLButtonElement | null = null;
  private first = 0;
  private shown = 1;
  private moving = false;
  private idle: ReturnType<typeof setTimeout> | undefined;
  private watcher: ResizeObserver | null = null;
  private readonly onResize = () => this.measure();
  override readonly reload = once(() => void this.load());

  /** Index of the first fully visible card. */
  get index(): number {
    return this.first;
  }

  /** How many cards fit the viewport right now. */
  get visible(): number {
    return this.shown;
  }

  connectedCallback(): void {
    if (typeof ResizeObserver === "function") {
      this.watcher = new ResizeObserver(() => this.measure());
      this.watcher.observe(this);
    } else {
      window.addEventListener("resize", this.onResize);
    }
    this.reload();
  }

  disconnectedCallback(): void {
    this.watcher?.disconnect();
    this.watcher = null;
    clearTimeout(this.idle);
    window.removeEventListener("resize", this.onResize);
  }

  attributeChangedCallback(): void {
    if (this.isConnected) this.reload();
  }

  private async load(): Promise<void> {
    const run = ++this.run;
    const api = this.api;
    this.hidden = false;
    this.mount(h("slot"));
    if (!api) return;
    const scope = resolveScope(this);
    try {
      const page = await loadPage(api, scope, this.getAttribute("product-id"), {
        query: { ...DEFAULT_QUERY, withMedia: boolAttr(this, "media-only", false) },
        limit: intAttr(this, "limit", 12, 1, 50),
      });
      if (run === this.run) this.render(api, page, scope);
    } catch {
      // The slot keeps any server-rendered reviews visible.
    }
  }

  private render(api: ReviewsApi, page: ReviewPage, scope: Scope): void {
    const { reviews, config } = page;
    this.hidden = reviews.length === 0;
    if (reviews.length === 0) return;
    const shape = starShape(this);
    const actions = cardActions(api, () => reviews, config, shape);
    this.slides = reviews.map((review, i) =>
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
    const button = (part: string, label: string, flip: string, step: number) =>
      h(
        "button",
        {
          type: "button",
          class: "ar-icon-btn",
          part,
          "aria-label": label,
          onClick: () => this.goTo(this.first + step),
        },
        icon(ICONS.chevronLeft, 20, flip),
      );
    this.prev = button("prev", "Previous reviews", "", -1);
    this.next = button("next", "Next reviews", "ar-flip", 1);
    this.track = h(
      "div",
      { class: "ar-track", part: "track", onScroll: () => this.sync() },
      this.slides,
    );
    const heading = this.getAttribute("heading")?.trim();
    this.first = 0;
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
            this.goTo(this.first + (key === "ArrowRight" ? 1 : -1));
          },
        },
        h(
          "div",
          { class: "ar-top" },
          heading ? h("h2", { class: "ar-h" }, heading) : null,
          h("div", { class: "ar-nav" }, this.prev, this.next),
        ),
        this.track,
      ),
    );
    this.measure();
  }

  private lastFirst(): number {
    return Math.max(0, this.slides.length - this.shown);
  }

  /** Recomputes how many cards fit. An unmeasured (0 px) host is not capped. */
  measure(): void {
    const width = this.clientWidth || this.getBoundingClientRect().width;
    const cap = width === 0 ? 4 : width < 600 ? 1 : width < 900 ? 2 : width < 1200 ? 3 : 4;
    this.shown = Math.min(intAttr(this, "per-view", 3, 1, 4), cap);
    this.track?.style.setProperty("--pv", String(this.shown));
    this.first = Math.min(this.first, this.lastFirst());
    this.update();
  }

  private goTo(index: number): void {
    this.first = Math.min(this.lastFirst(), Math.max(0, index));
    const slide = this.slides[this.first];
    const lead = this.slides[0];
    if (slide && lead) {
      this.track?.scrollTo?.({ left: slide.offsetLeft - lead.offsetLeft, behavior: "smooth" });
    }
    this.hold();
    this.update();
  }

  /** While our own smooth scroll runs, `sync` must not round back to the old card. */
  private hold(): void {
    this.moving = true;
    clearTimeout(this.idle);
    this.idle = setTimeout(() => {
      this.moving = false;
    }, 150);
  }

  /** Follows the shopper's own swipe or scroll. */
  private sync(): void {
    if (this.moving) {
      this.hold();
      return;
    }
    const [a, b] = this.slides;
    const step = a && b ? b.offsetLeft - a.offsetLeft : 0;
    if (step <= 0 || !this.track) return;
    this.first = Math.min(this.lastFirst(), Math.round(this.track.scrollLeft / step));
    this.update();
  }

  private update(): void {
    const { prev, next } = this;
    if (!prev || !next) return;
    prev.disabled = this.first <= 0;
    next.disabled = this.first >= this.lastFirst();
    // A disabled button cannot keep focus, so hand it to the other one.
    if (next.disabled && this.root.activeElement === next && !prev.disabled) prev.focus();
    else if (prev.disabled && this.root.activeElement === prev && !next.disabled) next.focus();
  }
}
