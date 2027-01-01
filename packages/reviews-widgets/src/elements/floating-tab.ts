// <archway-floating-tab>: a side-docked tab ("★ 4.9 Reviews") that opens a slide-over drawer with
// the summary and compact review cards. Esc, the close button and the
// overlay close it, Tab stays inside, and focus returns to the tab.

import { CARD_CSS, FLOATING_TAB_CSS, SUMMARY_CSS } from "./styles.ts";
import { ArchwayApiElement } from "./api-element.ts";
import { starShape } from "./base.ts";
import { moreButton, reviewCard } from "./card.ts";
import { h, lockScroll, ratingLabel, reviewCount, wrapTab } from "./dom.ts";
import { t } from "./i18n.ts";
import { appendNew, cardActions, loadPage, once, ratingHead, resolveScope } from "./all-reviews.ts";
import type { StorefrontApi } from "./api.ts";
import type { ArchwayMediaLightbox } from "./lightbox.ts";
import { DEFAULT_QUERY, type Review, type ReviewPage } from "./types.ts";

export const FLOATING_TAB_TAG = "archway-floating-tab";

const PAGE = 10;

export class ArchwayFloatingTab extends ArchwayApiElement {
  static readonly observedAttributes = ["position", "product-id", "label"];
  protected readonly css = CARD_CSS + SUMMARY_CSS + FLOATING_TAB_CSS;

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
    if (this.#opened) lockScroll(false);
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
    lockScroll(true);
    this.ownerDocument.addEventListener("keydown", this.#onKey);
    this.#render();
    this.root.querySelector<HTMLElement>(".ar-close")?.focus();
  }

  close(): void {
    if (!this.#opened) return;
    this.#opened = false;
    lockScroll(false);
    this.ownerDocument.removeEventListener("keydown", this.#onKey);
    this.#render();
    this.#tab?.focus();
  }

  #fetchPage(api: StorefrontApi, cursor: string | null): Promise<ReviewPage> {
    return loadPage(api, resolveScope(this), this.getAttribute("product-id"), {
      query: DEFAULT_QUERY,
      limit: cursor === null ? 2 : PAGE,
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

  #card(api: StorefrontApi, page: ReviewPage, review: Review) {
    const shape = starShape(this);
    return reviewCard(review, {
      locale: this.widgetLocale,
      showVerified: page.config.showVerifiedBadge,
      showMedia: page.config.showPhotos,
      shape,
      compact: true,
      showProduct: resolveScope(this) !== "product",
      actions: cardActions(() => this.#reviews, api),
    });
  }

  #render(): void {
    const page = this.#page;
    const api = this.api;
    if (!api) return;
    const side = this.getAttribute("position") === "left" ? "left" : "right";
    const label = this.getAttribute("label")?.trim() || t("reviews", "Reviews");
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
              "aria-label": `${label}: ${ratingLabel(average.toFixed(1))}, ${reviewCount(page.summary.count)}`,
            }
          : {}),
        onClick: () => this.show(),
      },
      `${average === null ? "" : `★ ${average.toFixed(1)} `}${label}`,
    );
    this.mount(this.#tab, this.#opened ? this.#drawer(api, side, label) : null);
  }

  #drawer(api: StorefrontApi, side: string, label: string) {
    const page = this.#page;
    this.#more = moreButton(
      t("show_more", "Show more"),
      this.#cursor === null,
      () => void this.#loadMore(),
    );
    this.#list = h(
      "div",
      { class: "ar-dlist", part: "list" },
      page
        ? this.#reviews.length
          ? this.#reviews.map((r) => this.#card(api, page, r))
          : h("p", { class: "ar-empty", role: "status" }, t("no_reviews", "No reviews yet."))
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
          h(
            "h2",
            null,
            // The default label names the drawer by what it lists.
            label !== "Reviews" && label !== t("reviews", "Reviews")
              ? label
              : this.hasAttribute("product-id")
                ? t("product_reviews", "Product reviews")
                : t("store_reviews", "Store reviews"),
          ),
          h(
            "button",
            {
              type: "button",
              class: "ar-btn ar-close",
              part: "close",
              onClick: () => this.close(),
            },
            t("close", "Close"),
          ),
        ),
        h(
          "div",
          { class: "ar-dbody" },
          page ? ratingHead(page.summary, starShape(this), false) : null,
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
