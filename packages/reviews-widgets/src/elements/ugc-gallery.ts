// <archway-ugc-gallery>: a photo and video wall. Every tile shows stars, the reviewer name and the
// disclosure badges at all times (never only on hover), and opens the shared lightbox.

import { UGC_GALLERY_CSS } from "./styles.ts";
import { ArchwayApiElement } from "./api-element.ts";
import { intAttr, starShape } from "./base.ts";
import { authorName, disclosureBadges, moreButton, thumbnailUrl } from "./card.ts";
import { activeIn, h, icon, ICONS, stars } from "./dom.ts";
import { t } from "./i18n.ts";
import { appendNew, loadPage, once, resolveScope } from "./all-reviews.ts";
import { showLightbox } from "./lazy-forms.ts";
import {
  DEFAULT_DISPLAY,
  DEFAULT_QUERY,
  mediaItems,
  type DisplayConfig,
  type MediaItem,
  type Review,
  type Scope,
  type StarShape,
} from "./types.ts";
import type { StorefrontApi } from "./api.ts";

export const UGC_GALLERY_TAG = "archway-ugc-gallery";

export class ArchwayUgcGallery extends ArchwayApiElement {
  static readonly observedAttributes = [
    "product-id",
    "scope",
    "limit",
    "columns",
    "layout",
    "heading",
  ];
  protected readonly css = UGC_GALLERY_CSS;

  #run = 0;
  #reviews: Review[] = [];
  #cursor: string | null = null;
  #config: DisplayConfig = DEFAULT_DISPLAY;
  #wall: HTMLElement | null = null;
  #more: HTMLButtonElement | null = null;
  override readonly reload = once(() => void this.#load());

  connectedCallback(): void {
    this.reload();
  }

  attributeChangedCallback(): void {
    if (this.isConnected) this.reload();
  }

  #fetch(api: StorefrontApi, scope: Scope, cursor: string | null) {
    return loadPage(api, scope, this.getAttribute("product-id"), {
      query: { ...DEFAULT_QUERY, withMedia: true },
      limit: intAttr(this, "limit", 24, 1, 50),
      cursor,
    });
  }

  async #load(): Promise<void> {
    const run = ++this.#run;
    const api = this.api;
    this.hidden = false;
    this.mount(h("slot"));
    if (!api) return;
    try {
      const page = await this.#fetch(api, resolveScope(this), null);
      if (run !== this.#run) return;
      this.#reviews = [...page.reviews];
      this.#cursor = page.nextCursor;
      this.#config = page.config;
      this.studio(page.config.theme);
      this.#build(api);
    } catch {
      // The slot keeps any server-rendered content visible.
    }
  }

  #build(api: StorefrontApi): void {
    const items = mediaItems(this.#reviews);
    if (!this.#config.showPhotos || items.length === 0) {
      this.hidden = true;
      return;
    }
    const heading = this.getAttribute("heading")?.trim();
    const masonry = this.getAttribute("layout") === "masonry";
    this.#wall = h("div", { class: masonry ? "ar-wall ar-masonry" : "ar-wall", part: "gallery" });
    this.#wall.append(...items.map((item, i) => this.#tile(item, i, masonry)));
    this.#more = moreButton(
      t("show_more", "Load more"),
      this.#cursor === null,
      () => void this.#loadMore(api),
    );
    this.mount(
      h(
        "section",
        {
          class: "ar-ugc",
          part: "ugc",
          "data-c": intAttr(this, "columns", 4, 2, 6),
        },
        heading ? h("h2", { class: "ar-h" }, heading) : null,
        this.#wall,
        h("div", { class: "ar-more" }, this.#more),
      ),
    );
  }

  #tile(item: MediaItem, index: number, masonry: boolean): HTMLElement {
    const { media, review } = item;
    const shape: StarShape = starShape(this);
    const src = thumbnailUrl(media);
    const name = authorName(review);
    const tile = h(
      "button",
      {
        type: "button",
        class: "ar-tile",
        part: "tile",
        onClick: () =>
          showLightbox(mediaItems(this.#reviews), index, {
            showVerified: this.#config.showVerifiedBadge,
          }),
      },
      h(
        "span",
        { class: "ar-sr" },
        `Open ${media.kind === "video" ? "video" : "photo"} from ${name}. `,
      ),
      src ? h("img", { src, alt: "", loading: "lazy", decoding: "async" }) : null,
      media.kind === "video" ? h("span", { class: "ar-play" }, icon(ICONS.play, 22)) : null,
      h(
        "span",
        { class: "ar-ov", part: "tile-info" },
        stars(review.rating, { size: 12, shape }),
        h("span", { class: "ar-who" }, name),
        disclosureBadges(review, this.#config.showVerifiedBadge, true),
      ),
    );
    if (masonry) {
      const ratio = media.width && media.height ? media.width / media.height : 0.8;
      tile.style.setProperty("--ratio", Math.min(1.6, Math.max(0.6, ratio)).toFixed(3));
    }
    return tile;
  }

  async #loadMore(api: StorefrontApi): Promise<void> {
    const more = this.#more;
    const wall = this.#wall;
    const cursor = this.#cursor;
    if (!more || !wall || !cursor || more.hasAttribute("aria-disabled")) return;
    const run = ++this.#run;
    // A native disabled button drops keyboard focus while the request is in flight.
    more.setAttribute("aria-disabled", "true");
    try {
      const page = await this.#fetch(api, resolveScope(this), cursor);
      if (run !== this.#run) return;
      const before = this.#reviews.length;
      const offset = mediaItems(this.#reviews).length;
      this.#reviews = appendNew(this.#reviews, page.reviews);
      this.#cursor = page.nextCursor;
      const tiles = mediaItems(this.#reviews.slice(before)).map((item, i) =>
        this.#tile(item, offset + i, wall.classList.contains("ar-masonry")),
      );
      wall.append(...tiles);
      if (activeIn(this.root) === more) {
        // An overlapping final page can remove the button without adding any tiles.
        const target = tiles[0] ?? (this.#cursor === null ? wall.lastElementChild : more);
        if (target instanceof HTMLElement) target.focus();
      }
      more.hidden = this.#cursor === null;
    } catch {
      // Keep the same cursor and button available for retry.
    } finally {
      more.removeAttribute("aria-disabled");
    }
  }
}
