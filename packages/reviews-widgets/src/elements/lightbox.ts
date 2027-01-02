// <archway-media-lightbox>: a modal for one review photo or video with its attribution. Esc closes,
// ArrowLeft and ArrowRight step through the items, Tab stays inside the dialog, and focus returns
// to the element that opened it. Video plays MP4 directly, or HLS where the browser supports it
// natively (Safari, iOS); other browsers fall back to the MP4 source.

import { LIGHTBOX_CSS } from "./styles.ts";
import { ArchwayElement, define } from "./base.ts";
import { authorName, disclosureBadges } from "./card.ts";
import { activeIn, h, lockScroll, safeUrl, wrapTab } from "./dom.ts";
import { t } from "./i18n.ts";
import type { MediaItem, StarShape } from "./types.ts";

export const LIGHTBOX_TAG = "archway-media-lightbox";

export interface LightboxOptions {
  readonly locale?: string | null;
  readonly showVerified?: boolean;
  readonly shape?: StarShape;
  /** Gets focus back on close. Defaults to the focused element, looking inside shadow roots. */
  readonly opener?: HTMLElement;
}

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
  readonly count: HTMLElement;
  readonly prev: HTMLElement | null;
  readonly next: HTMLElement | null;
}

export class ArchwayMediaLightbox extends ArchwayElement {
  protected readonly css = LIGHTBOX_CSS;
  #items: readonly MediaItem[] = [];
  #index = 0;
  #showVerified = false;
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
    if (!this.isOpen) lockScroll(true);
    this.#items = items;
    this.#showVerified = !!options.showVerified;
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
    lockScroll(false);
    this.ownerDocument.removeEventListener("keydown", this.#onKey);
    this.mount();
    this.#opener?.focus();
    this.#opener = null;
    this.emit("lightbox-close", null);
  }

  /** Steps without wrapping, like the buttons: Previous is disabled on the first item, Next on the last. */
  go(step: number): void {
    const view = this.#view;
    const index = this.#index + step;
    if (!view || index < 0 || index >= this.#items.length) return;
    this.#index = index;
    this.#show();
    // The new item can replace a focused disclosure, link or video, and the end of the list
    // disables a button. Keep focus on a control that survives.
    const active = activeIn(this.root);
    if (!active || active.hasAttribute("disabled"))
      (view.next?.hasAttribute("disabled") ? view.prev : view.next)?.focus();
  }

  disconnectedCallback(): void {
    this.ownerDocument.removeEventListener("keydown", this.#onKey);
    if (this.isOpen) lockScroll(false);
    this.#items = [];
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
        "button:not(:disabled),a[href],video[controls]",
      );
      wrapTab(event, [...focusable], this.root.activeElement);
    }
  }

  #stage({ media }: MediaItem, label: string): HTMLElement {
    if (media.kind === "image") {
      const src = safeUrl(media.url, "image");
      return src
        ? h("img", {
            src,
            alt: label,
            part: "lightbox-media",
          })
        : h("p", { class: "ar-empty" }, t("photo_unavailable", "This photo is not available."));
    }
    // Chrome, Edge and Firefox on desktop have no native HLS, so a progressive file must be offered
    // whenever one exists. Only `mp4Url` is known to be MP4: a `url` that is not an `.m3u8`
    // playlist is the original upload (MP4, WebM or QuickTime), so its <source> names no type and
    // the browser sniffs it. A wrong `video/mp4` makes Safari refuse a WebM it could have skipped.
    const url = safeUrl(media.url, "media");
    const m3u8 = /\.m3u8($|[?#])/i;
    const mp4 = safeUrl(media.mp4Url, "media");
    const file = mp4 || (url && !m3u8.test(url) ? url : null);
    const hls = safeUrl(media.playbackUrl, "media") || (url && m3u8.test(url) ? url : null);
    const video = h("video", {
      controls: true,
      playsinline: true,
      preload: "metadata",
      poster: media.posterUrl,
      part: "lightbox-media",
      "aria-label": label,
    });
    const type = "application/vnd.apple.mpegurl";
    const native = video.canPlayType(type);
    if (hls && (native || !file)) video.append(h("source", { src: hls, type }));
    if (file) video.append(h("source", { src: file, type: mp4 ? "video/mp4" : null }));
    // Only a playlist, and this browser cannot play one: say so and offer it as a link.
    return hls && !file && !native
      ? h(
          "div",
          { class: "ar-lb-c" },
          video,
          h(
            "p",
            { class: "ar-muted" },
            t("video_unsupported", "This browser cannot play this video here."),
            " ",
            h("a", { href: hls, target: "_blank", rel: "noopener" }, t("open_video", "Open video")),
          ),
        )
      : video;
  }

  /** Builds the dialog once per open. `show` then fills the parts that change per item. */
  #build(): void {
    const many = this.#items.length > 1;
    const nav = (cls: string, label: string, step: number) =>
      h(
        "button",
        {
          type: "button",
          class: `ar-btn ${cls}`,
          onClick: () => this.go(step),
        },
        label,
      );
    const media = h("div", { class: "ar-lb-c" });
    const info = h("div", { class: "ar-lb-c" });
    const prev = many ? nav("ar-lb-prev", t("previous", "Previous"), -1) : null;
    const next = many ? nav("ar-lb-next", t("next", "Next"), 1) : null;
    // One live region for the whole open dialog, so a changed count is announced.
    const count = h("span", { dir: "auto", class: "ar-muted ar-lb-count", "aria-live": "polite" });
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
            "aria-label": t("lightbox_label", "Review media"),
          },
          info,
          count,
          media,
          h(
            "div",
            { class: "ar-lb-foot" },
            prev,
            next,
            h(
              "button",
              {
                type: "button",
                class: "ar-btn ar-btn-primary ar-lb-close",
                onClick: () => this.close(),
              },
              t("close", "Close"),
            ),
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
    view.prev?.toggleAttribute("disabled", this.#index === 0);
    view.next?.toggleAttribute("disabled", this.#index === this.#items.length - 1);
    const label = (
      item.media.kind === "image"
        ? t("photo_from", "Photo from {name}")
        : t("video_from", "Video from {name}")
    ).replace("{name}", () => authorName(review));
    const position = t("carousel_position", "{index} of {total}")
      .replace("{index}", `${this.#index + 1}`)
      .replace("{total}", `${this.#items.length}`);
    view.count.textContent = `${label} · ${position}`;
    view.media.replaceChildren(this.#stage(item, label + "'s review"));
    const title = review.productTitle;
    view.info.replaceChildren(
      h(
        "strong",
        { dir: "auto" },
        title && productUrl ? h("a", { href: productUrl, part: "lightbox-product" }, title) : title,
      ),
      disclosureBadges(review, this.#showVerified, true),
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
