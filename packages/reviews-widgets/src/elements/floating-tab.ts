// <archway-floating-tab>: a side-docked tab ("★ 4.9 Reviews") that opens a slide-over drawer with
// the summary, the rating histogram and compact review cards. Esc, the close button and the
// overlay close it, Tab stays inside, and focus returns to the tab.

import { ArchwayElement, starShape } from "./base.ts";
import { CARD_CSS, moreButton, reviewCard } from "./card.ts";
import { h, icon, ICONS, plural, wrapTab } from "./dom.ts";
import { t } from "./i18n.ts";
import {
  SUMMARY_CSS,
  appendNew,
  cardActions,
  loadPage,
  once,
  ratingHead,
  resolveScope,
} from "./all-reviews.ts";
import type { ReviewsApi } from "./api.ts";
import type { ArchwayMediaLightbox } from "./lightbox.ts";
import { DEFAULT_QUERY, type Review, type ReviewPage } from "./types.ts";

export const FLOATING_TAB_TAG = "archway-floating-tab";

const PAGE = 10;

const CSS = `
.ar-tab{position:fixed;top:50%;z-index:2147482000;display:inline-flex;align-items:center;gap:.4rem;padding:.9rem .55rem;border:0;background:var(--_accent);color:var(--_accent-text);font-weight:600;writing-mode:vertical-rl;box-shadow:0 2px 10px var(--_overlay);transform:translateY(-50%)}
.ar-tab[data-side=right]{right:0;border-radius:var(--_radius) 0 0 var(--_radius)}
.ar-tab[data-side=left]{left:0;border-radius:0 var(--_radius) var(--_radius) 0}
.ar-scrim{position:fixed;inset:0;z-index:2147482900;background:var(--_overlay)}
.ar-drawer{position:absolute;top:0;bottom:0;display:flex;flex-direction:column;width:min(440px,100%);background:var(--_bg);color:var(--_text);box-shadow:0 0 24px var(--_overlay);animation:ar-in .22s ease}
.ar-drawer[data-side=right]{right:0}
.ar-drawer[data-side=left]{left:0;--from:-100%}
@keyframes ar-in{from{transform:translateX(var(--from,100%))}}
.ar-dhead{display:flex;align-items:center;gap:.75rem;padding:1rem 1.1rem;border-bottom:1px solid var(--_border)}
.ar-dhead h2{margin:0;font-size:1.15rem;flex:1}
.ar-dbody{flex:1;overflow:auto;display:grid;align-content:start;gap:.75rem;padding:1rem}
.ar-dlist{display:grid;gap:.75rem}
.ar-more{display:flex;justify-content:center}
@media (max-width:599px){
  .ar-tab{top:auto;bottom:1rem;transform:none;writing-mode:horizontal-tb;padding:.55rem 1rem;border-radius:999px}
  .ar-tab[data-side=right]{right:.75rem}
  .ar-tab[data-side=left]{left:.75rem}
}
`;

export class ArchwayFloatingTab extends ArchwayElement {
  static readonly observedAttributes = ["position", "product-id", "label"];
  protected readonly css = CARD_CSS + SUMMARY_CSS + CSS;

  #run = 0;
  #page: ReviewPage | null = null;
  #reviews: Review[] = [];
  #cursor: string | null = null;
  #opened = false;
  #failed = false;
  #tab: HTMLButtonElement | null = null;
  #list: HTMLElement | null = null;
  #more: HTMLButtonElement | null = null;
  readonly #onKey = (event: KeyboardEvent) => this.#handleKey(event);
  override readonly reload = once(() => void this.#load());

  get isOpen(): boolean {
    return this.#opened;
  }

  connectedCallback(): void {
    this.reload();
  }

  disconnectedCallback(): void {
    this.ownerDocument.removeEventListener("keydown", this.#onKey);
    this.#opened = false;
  }

  attributeChangedCallback(name: string): void {
    if (!this.isConnected) return;
    if (name === "product-id" || !this.#page) this.reload();
    else this.#render();
  }

  show(): void {
    if (this.#opened || this.#failed) return;
    this.#opened = true;
    this.ownerDocument.addEventListener("keydown", this.#onKey);
    this.#render();
    this.root.querySelector<HTMLElement>(".ar-close")?.focus();
  }

  close(): void {
    if (!this.#opened) return;
    this.#opened = false;
    this.ownerDocument.removeEventListener("keydown", this.#onKey);
    this.#render();
    this.#tab?.focus();
  }

  #fetchPage(api: ReviewsApi, cursor: string | null): Promise<ReviewPage> {
    return loadPage(api, resolveScope(this), this.getAttribute("product-id"), {
      query: DEFAULT_QUERY,
      limit: PAGE,
      cursor,
    });
  }

  async #load(): Promise<void> {
    const run = ++this.#run;
    const api = this.api;
    this.#page = null;
    this.#reviews = [];
    this.#cursor = null;
    this.#failed = false;
    if (this.#opened) this.close();
    if (!api) {
      this.mount(h("slot"));
      return;
    }
    this.#render();
    try {
      const page = await this.#fetchPage(api, null);
      if (run !== this.#run) return;
      this.#page = page;
      this.#reviews = [...page.reviews];
      this.#cursor = page.nextCursor;
      this.#render();
      if (this.#opened) this.root.querySelector<HTMLElement>(".ar-close")?.focus();
    } catch {
      if (run !== this.#run) return;
      this.#failed = true;
      if (this.#opened) this.close();
      this.mount(h("slot"));
    }
  }

  async #loadMore(): Promise<void> {
    const more = this.#more;
    const cursor = this.#cursor;
    const api = this.api;
    if (!more || !cursor || !api) return;
    const run = ++this.#run;
    more.disabled = true;
    try {
      const page = await this.#fetchPage(api, cursor);
      if (run !== this.#run) return;
      const before = this.#reviews.length;
      this.#reviews = appendNew(this.#reviews, page.reviews);
      this.#cursor = page.nextCursor;
      this.#list?.append(...this.#reviews.slice(before).map((r) => this.#card(api, page, r)));
      more.hidden = this.#cursor === null;
      more.disabled = false;
    } catch {
      if (run === this.#run) more.disabled = false;
    }
  }

  #card(api: ReviewsApi, page: ReviewPage, review: Review) {
    const shape = starShape(this);
    return reviewCard(review, {
      showVerified: page.config.showVerifiedBadge,
      showMedia: page.config.showPhotos,
      shape,
      compact: true,
      showProduct: resolveScope(this) !== "product",
      actions: cardActions(api, () => this.#reviews, page.config, shape, { vote: true }),
    });
  }

  #render(): void {
    const page = this.#page;
    const api = this.api;
    if (!api) return;
    const side = this.getAttribute("position") === "left" ? "left" : "right";
    const label = this.getAttribute("label")?.trim() || "Reviews";
    const average = page?.summary.average ?? null;
    this.#tab = h(
      "button",
      {
        type: "button",
        class: "ar-tab",
        part: "tab",
        "data-side": side,
        "aria-haspopup": "dialog",
        "aria-expanded": String(this.#opened),
        ...(page && average !== null
          ? {
              "aria-label": `${label}: ${average.toFixed(1)} out of 5 stars, ${plural(page.summary.count, "review", "reviews")}`,
            }
          : {}),
        onClick: () => this.show(),
      },
      `${average === null ? "" : `★ ${average.toFixed(1)} `}${label}`,
    );
    this.mount(this.#tab, this.#opened ? this.#drawer(api, side, label) : null);
  }

  #drawer(api: ReviewsApi, side: string, label: string) {
    const page = this.#page;
    this.#more = moreButton(
      t("show_more", "Show more reviews"),
      this.#cursor === null,
      () => void this.#loadMore(),
    );
    this.#list = h(
      "div",
      { class: "ar-dlist", part: "list" },
      page
        ? this.#reviews.length
          ? this.#reviews.map((r) => this.#card(api, page, r))
          : h("p", { class: "ar-empty" }, t("no_reviews", "No reviews yet."))
        : h("div", { class: "ar-skeleton" }),
    );
    return h(
      "div",
      {
        class: "ar-scrim",
        part: "overlay",
        onClick: (event: Event) => {
          if (event.target === event.currentTarget) this.close();
        },
      },
      h(
        "div",
        {
          class: "ar-drawer",
          part: "drawer",
          role: "dialog",
          "aria-modal": "true",
          "aria-label": label,
          "data-side": side,
        },
        h(
          "div",
          { class: "ar-dhead" },
          h("h2", null, label),
          h(
            "button",
            {
              type: "button",
              class: "ar-icon-btn ar-close",
              part: "close",
              "aria-label": "Close",
              onClick: () => this.close(),
            },
            icon(ICONS.close, 20),
          ),
        ),
        h(
          "div",
          { class: "ar-dbody" },
          page ? ratingHead(page.summary, starShape(this)) : null,
          this.#list,
          h("div", { class: "ar-more" }, this.#more),
        ),
      ),
    );
  }

  #handleKey(event: KeyboardEvent): void {
    if (!this.#opened) return;
    // The media lightbox handles its own keys while it is open on top of the drawer.
    const box = this.ownerDocument.querySelector<ArchwayMediaLightbox>("archway-media-lightbox");
    if (box?.isOpen) return;
    if (event.key === "Escape") {
      event.preventDefault();
      this.close();
    } else if (event.key === "Tab") {
      const focusable = [
        ...this.root.querySelectorAll<HTMLElement>(
          "button, summary, a[href], select, [tabindex]:not([tabindex='-1'])",
        ),
      ].filter((el) => !el.hasAttribute("disabled") && !el.closest("[hidden]") && el !== this.#tab);
      wrapTab(event, focusable, this.root.activeElement);
    }
  }
}
