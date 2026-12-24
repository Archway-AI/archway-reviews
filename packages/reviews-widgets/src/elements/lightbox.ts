// <archway-media-lightbox>: a modal for one review photo or video beside its review. Esc closes,
// ArrowLeft and ArrowRight step through the items, Tab stays inside the dialog, and focus returns
// to the element that opened it. Video plays MP4 directly, or HLS where the browser supports it
// natively (Safari, iOS); other browsers fall back to the MP4 source.

import { ArchwayElement, define } from "./base.ts";
import { CARD_CSS, authorName, disclosureBadges } from "./card.ts";
import { formatDate, h, icon, ICONS, safeUrl, stars } from "./dom.ts";
import type { MediaItem, StarShape } from "./types.ts";

export const LIGHTBOX_TAG = "archway-media-lightbox";

export interface LightboxOptions {
  readonly showVerified?: boolean;
  readonly shape?: StarShape;
}

const CSS = `
:host{display:contents}
.ar-lb{position:fixed;inset:0;z-index:2147483000;display:grid;place-items:center;padding:clamp(0px,3vw,32px);background:var(--_overlay)}
.ar-lb-panel{position:relative;display:grid;grid-template-columns:minmax(0,1.6fr) minmax(260px,1fr);width:min(1100px,100%);max-height:100%;overflow:hidden;border-radius:var(--_radius);background:var(--_bg);color:var(--_text)}
.ar-lb-stage{position:relative;display:grid;place-items:center;min-height:320px;background:#000}
.ar-lb-stage img,.ar-lb-stage video{display:block;max-width:100%;max-height:min(82vh,820px);object-fit:contain}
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

export class ArchwayMediaLightbox extends ArchwayElement {
  protected readonly css = CARD_CSS + CSS;
  private items: readonly MediaItem[] = [];
  private index = 0;
  private options: LightboxOptions = {};
  private opener: HTMLElement | null = null;
  private readonly onKey = (event: KeyboardEvent) => this.handleKey(event);

  get isOpen(): boolean {
    return this.items.length > 0;
  }

  get currentIndex(): number {
    return this.index;
  }

  open(items: readonly MediaItem[], index = 0, options: LightboxOptions = {}): void {
    if (items.length === 0) return;
    const active = this.ownerDocument.activeElement;
    this.opener = active instanceof HTMLElement ? active : null;
    this.items = items;
    this.options = options;
    this.index = Math.min(items.length - 1, Math.max(0, index));
    this.ownerDocument.addEventListener("keydown", this.onKey);
    this.render();
    this.root.querySelector<HTMLElement>(".ar-lb-close")?.focus();
    this.emit("lightbox-open", { reviewId: this.items[this.index]?.review.id, index: this.index });
  }

  close(): void {
    if (!this.isOpen) return;
    this.items = [];
    this.ownerDocument.removeEventListener("keydown", this.onKey);
    this.mount();
    this.opener?.focus();
    this.opener = null;
    this.emit("lightbox-close", null);
  }

  go(step: number): void {
    if (this.items.length < 2) return;
    this.index = (this.index + step + this.items.length) % this.items.length;
    this.render();
    this.root.querySelector<HTMLElement>(step < 0 ? ".ar-lb-prev" : ".ar-lb-next")?.focus();
  }

  disconnectedCallback(): void {
    this.ownerDocument.removeEventListener("keydown", this.onKey);
  }

  private handleKey(event: KeyboardEvent): void {
    if (!this.isOpen) return;
    if (event.key === "Escape") {
      event.preventDefault();
      this.close();
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      this.go(-1);
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      this.go(1);
    } else if (event.key === "Tab") {
      this.trapFocus(event);
    }
  }

  private trapFocus(event: KeyboardEvent): void {
    const focusable = [
      ...this.root.querySelectorAll<HTMLElement>(
        "button, a[href], video[controls], [tabindex]:not([tabindex='-1'])",
      ),
    ].filter((el) => !el.hasAttribute("disabled"));
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (!first || !last) return;
    const active = this.root.activeElement;
    if (event.shiftKey && (active === first || !active)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (active === last || !active)) {
      event.preventDefault();
      first.focus();
    }
  }

  private stage(item: MediaItem): HTMLElement {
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

  private render(): void {
    const item = this.items[this.index];
    if (!item) return;
    const { review } = item;
    const many = this.items.length > 1;
    const productUrl = safeUrl(review.productUrl, "link");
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
          h(
            "div",
            { class: "ar-lb-stage" },
            this.stage(item),
            many
              ? h(
                  "button",
                  {
                    type: "button",
                    class: "ar-icon-btn ar-lb-nav ar-lb-prev",
                    "aria-label": "Previous",
                    onClick: () => this.go(-1),
                  },
                  icon(ICONS.chevronLeft, 22),
                )
              : null,
            many
              ? h(
                  "button",
                  {
                    type: "button",
                    class: "ar-icon-btn ar-lb-nav ar-lb-next",
                    "aria-label": "Next",
                    onClick: () => this.go(1),
                  },
                  icon(ICONS.chevronRight, 22),
                )
              : null,
          ),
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
            many
              ? h(
                  "span",
                  { class: "ar-lb-count ar-num", "aria-live": "polite" },
                  `${this.index + 1} / ${this.items.length}`,
                )
              : null,
            h(
              "div",
              { class: "ar-lb-head" },
              stars(review.rating, { shape: this.options.shape ?? "star" }),
              h("strong", null, authorName(review)),
            ),
            disclosureBadges(review, this.options.showVerified !== false),
            review.reviewerAttributes.length
              ? h(
                  "p",
                  { class: "ar-card-profile" },
                  review.reviewerAttributes.map((a) => `${a.label}: ${a.value}`).join(" · "),
                )
              : null,
            review.title ? h("h3", { class: "ar-lb-title" }, review.title) : null,
            h("p", { class: "ar-lb-body" }, review.body),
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
          ),
        ),
      ),
    );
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
