// <archway-media-lightbox>: a modal for one review photo or video beside its review. Esc closes,
// ArrowLeft and ArrowRight step through the items, Tab stays inside the dialog, and focus returns
// to the element that opened it. Video plays MP4 directly, or HLS where the browser supports it
// natively (Safari, iOS); other browsers fall back to the MP4 source.

import { ArchwayElement, define } from "./base.ts";
import { CARD_CSS, authorName, disclosureBadges, profileLine } from "./card.ts";
import { activeIn, append, formatDate, h, icon, ICONS, safeUrl, stars, wrapTab } from "./dom.ts";
import type { MediaItem, StarShape } from "./types.ts";

export const LIGHTBOX_TAG = "archway-media-lightbox";

export interface LightboxOptions {
  readonly showVerified?: boolean;
  readonly shape?: StarShape;
  /** Gets focus back on close. Defaults to the focused element, looking inside shadow roots. */
  readonly opener?: HTMLElement;
}

const CSS = `
:host{display:contents}
.ar-lb{position:fixed;inset:0;z-index:2147483000;display:grid;place-items:center;padding:clamp(0px,3vw,32px);background:var(--_overlay)}
.ar-lb-panel{position:relative;display:grid;grid-template-columns:minmax(0,1.6fr) minmax(260px,1fr);width:min(1100px,100%);max-height:100%;overflow:hidden;border-radius:var(--_radius);background:var(--_bg);color:var(--_text)}
.ar-lb-stage{position:relative;display:grid;place-items:center;min-height:320px;background:#000}
.ar-lb-stage img,.ar-lb-stage video{display:block;max-width:100%;max-height:min(82vh,820px);object-fit:contain}
.ar-lb-c{display:contents}
.ar-lb-side{display:grid;align-content:start;gap:.6rem;padding:1.25rem;overflow:auto;max-height:min(86vh,860px)}
.ar-lb-close{position:absolute;top:.6rem;right:.6rem;z-index:2}
.ar-lb-nav{position:absolute;top:50%;transform:translateY(-50%);z-index:1;background:rgba(255,255,255,.92);color:#111;border:0}
.ar-lb-prev{left:.6rem}.ar-lb-next{right:.6rem}
.ar-lb-count{font-size:.8rem;color:var(--_muted)}
.ar-lb-head{display:flex;flex-wrap:wrap;gap:.4rem .6rem;align-items:center}
.ar-lb-body{margin:0;white-space:pre-line;overflow-wrap:anywhere}
.ar-lb-title{margin:0;font-size:1.05rem}
.ar-lb-product a{color:var(--_accent)}
@media (max-width:760px){
  .ar-lb{padding:0;place-items:stretch}
  .ar-lb-panel{grid-template-columns:1fr;grid-template-rows:auto 1fr;border-radius:0;height:100%}
  .ar-lb-stage{min-height:0}
  .ar-lb-stage img,.ar-lb-stage video{max-height:56vh}
  .ar-lb-side{max-height:none}
}
`;

/** The focused element, looking through open shadow roots (the page sees only the outer host). */
function deepActive(doc: Document): HTMLElement | null {
  let el = doc.activeElement;
  while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
  return el instanceof HTMLElement ? el : null;
}

/** The `theme` of the nearest `archway-*` element around `node`, looking out through shadow roots. */
function themeOf(node: Node | null): string | null {
  for (let n = node; n; n = n.parentNode ?? (n as ShadowRoot).host) {
    if (n instanceof Element && n.localName.startsWith("archway-")) return n.getAttribute("theme");
  }
  return null;
}

/** The pieces that survive stepping to another item, so focus and the live count stay put. */
interface View {
  readonly media: HTMLElement;
  readonly info: HTMLElement;
  readonly count: HTMLElement | null;
  readonly prev: HTMLElement | null;
  readonly next: HTMLElement | null;
}

export class ArchwayMediaLightbox extends ArchwayElement {
  protected readonly css = CARD_CSS + CSS;
  #items: readonly MediaItem[] = [];
  #index = 0;
  #options: LightboxOptions = {};
  #opener: HTMLElement | null = null;
  #view: View | null = null;
  readonly #onKey = (event: KeyboardEvent) => this.#handleKey(event);

  get isOpen(): boolean {
    return this.#items.length > 0;
  }

  get currentIndex(): number {
    return this.#index;
  }

  open(items: readonly MediaItem[], index = 0, options: LightboxOptions = {}): void {
    if (items.length === 0) return;
    this.#opener = options.opener ?? deepActive(this.ownerDocument);
    // A dark store gets a dark panel: take the theme from the widget that opened us.
    const theme = themeOf(this.#opener);
    if (theme) this.setAttribute("theme", theme);
    else this.removeAttribute("theme");
    this.#items = items;
    this.#options = options;
    this.#index = Math.min(items.length - 1, Math.max(0, index));
    this.ownerDocument.addEventListener("keydown", this.#onKey);
    this.#build();
    this.#show();
    this.root.querySelector<HTMLElement>(".ar-lb-close")?.focus();
    this.emit("lightbox-open", {
      reviewId: this.#items[this.#index]?.review.id,
      index: this.#index,
    });
  }

  close(): void {
    if (!this.isOpen) return;
    this.#items = [];
    this.#view = null;
    this.ownerDocument.removeEventListener("keydown", this.#onKey);
    this.mount();
    this.#opener?.focus();
    this.#opener = null;
    this.emit("lightbox-close", null);
  }

  go(step: number): void {
    const view = this.#view;
    if (!view || this.#items.length < 2) return;
    this.#index = (this.#index + step + this.#items.length) % this.#items.length;
    this.#show();
    // The new item can replace a focused disclosure, link or video. Keep surviving controls focused.
    if (!activeIn(this.root)) (step < 0 ? view.prev : view.next)?.focus();
  }

  disconnectedCallback(): void {
    this.ownerDocument.removeEventListener("keydown", this.#onKey);
  }

  #handleKey(event: KeyboardEvent): void {
    if (!this.isOpen) return;
    const { key } = event;
    if (key === "Escape") {
      event.preventDefault();
      this.close();
    } else if (key === "ArrowLeft" || key === "ArrowRight") {
      // Keyboard users seek inside a video with the arrows, so leave those keys to it.
      if (event.composedPath().some((node) => node instanceof HTMLVideoElement)) return;
      event.preventDefault();
      this.go(key === "ArrowLeft" ? -1 : 1);
    } else if (key === "Tab") {
      const focusable = this.root.querySelectorAll<HTMLElement>(
        "button, summary, a[href], video[controls], [tabindex]:not([tabindex='-1'])",
      );
      wrapTab(event, [...focusable], this.root.activeElement);
    }
  }

  #stage(item: MediaItem): HTMLElement {
    const { media, review } = item;
    if (media.kind === "image") {
      const src = safeUrl(media.url, "image");
      return src
        ? h("img", {
            src,
            alt: `Photo from ${authorName(review)}'s review`,
            part: "lightbox-media",
          })
        : h("p", { class: "ar-empty" }, "This photo is not available.");
    }
    const hls = safeUrl(media.playbackUrl, "media");
    const mp4 = safeUrl(media.url, "media");
    const video = h("video", {
      controls: true,
      playsinline: true,
      preload: "metadata",
      poster: media.posterUrl,
      part: "lightbox-media",
      "aria-label": `Video from ${authorName(review)}'s review`,
    });
    const nativeHls = hls !== null && video.canPlayType("application/vnd.apple.mpegurl") !== "";
    if (nativeHls) video.append(h("source", { src: hls, type: "application/vnd.apple.mpegurl" }));
    if (mp4 && mp4 !== hls) video.append(h("source", { src: mp4, type: "video/mp4" }));
    if (!nativeHls && !mp4 && hls)
      video.append(h("source", { src: hls, type: "application/vnd.apple.mpegurl" }));
    return video;
  }

  /** Builds the dialog once per open. `show` then fills the parts that change per item. */
  #build(): void {
    const many = this.#items.length > 1;
    const nav = (cls: string, label: string, flip: string, step: number) =>
      h(
        "button",
        {
          type: "button",
          class: `ar-icon-btn ar-lb-nav ${cls}`,
          "aria-label": label,
          onClick: () => this.go(step),
        },
        icon(ICONS.chevronLeft, 22, flip),
      );
    const media = h("div", { class: "ar-lb-c" });
    const info = h("div", { class: "ar-lb-c" });
    const prev = many ? nav("ar-lb-prev", "Previous", "", -1) : null;
    const next = many ? nav("ar-lb-next", "Next", "ar-flip", 1) : null;
    // One live region for the whole open dialog, so a changed count is announced.
    const count = many ? h("span", { class: "ar-lb-count ar-num", "aria-live": "polite" }) : null;
    this.#view = { media, info, count, prev, next };
    this.mount(
      h(
        "div",
        {
          class: "ar-lb",
          part: "lightbox",
          onClick: (event: Event) => {
            if (event.target === event.currentTarget) this.close();
          },
        },
        h(
          "div",
          {
            class: "ar-lb-panel",
            role: "dialog",
            "aria-modal": "true",
            "aria-label": "Review media",
          },
          h("div", { class: "ar-lb-stage" }, media, prev, next),
          h(
            "div",
            { class: "ar-lb-side", part: "lightbox-review" },
            h(
              "button",
              {
                type: "button",
                class: "ar-icon-btn ar-lb-close",
                "aria-label": "Close",
                onClick: () => this.close(),
              },
              icon(ICONS.close, 20),
            ),
            count,
            info,
          ),
        ),
      ),
    );
  }

  #show(): void {
    const item = this.#items[this.#index];
    const view = this.#view;
    if (!item || !view) return;
    const { review } = item;
    const productUrl = safeUrl(review.productUrl, "link");
    if (view.count) view.count.textContent = `${this.#index + 1} / ${this.#items.length}`;
    view.media.replaceChildren(this.#stage(item));
    view.info.replaceChildren();
    append(view.info, [
      h(
        "div",
        { class: "ar-lb-head" },
        stars(review.rating, { shape: this.#options.shape ?? "star" }),
        h("strong", null, authorName(review)),
      ),
      disclosureBadges(review, this.#options.showVerified !== false),
      profileLine(review),
      review.title ? h("h3", { class: "ar-lb-title", dir: "auto" }, review.title) : null,
      h("p", { class: "ar-lb-body", dir: "auto" }, review.body),
      h(
        "time",
        { class: "ar-muted", datetime: review.submittedAt },
        formatDate(review.submittedAt),
      ),
      review.productTitle
        ? h(
            "p",
            { class: "ar-lb-product" },
            productUrl
              ? h("a", { href: productUrl, part: "lightbox-product" }, review.productTitle)
              : review.productTitle,
          )
        : null,
    ]);
  }
}

/** Opens the page's shared lightbox, creating it on first use. */
export function openLightbox(
  items: readonly MediaItem[],
  index: number,
  options: LightboxOptions = {},
): ArchwayMediaLightbox {
  define(LIGHTBOX_TAG, ArchwayMediaLightbox);
  let box = document.querySelector<ArchwayMediaLightbox>(LIGHTBOX_TAG);
  if (!box) {
    box = document.createElement(LIGHTBOX_TAG) as ArchwayMediaLightbox;
    document.body.append(box);
  }
  box.open(items, index, options);
  return box;
}
