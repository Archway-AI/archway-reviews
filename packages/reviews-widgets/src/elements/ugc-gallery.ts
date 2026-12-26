// <archway-ugc-gallery>: a photo and video wall. Every tile shows stars, the reviewer name and the
// disclosure badges at all times (never only on hover), and opens the shared lightbox.

import { ArchwayElement, intAttr, starShape } from "./base.ts";
import { authorName, disclosureBadges, moreButton, thumbnailUrl } from "./card.ts";
import { h, icon, ICONS, stars } from "./dom.ts";
import { appendNew, loadPage, once, resolveScope } from "./all-reviews.ts";
import { openLightbox } from "./lightbox.ts";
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
import type { ReviewsApi } from "./api.ts";

export const UGC_GALLERY_TAG = "archway-ugc-gallery";

const COLUMNS = [2, 3, 4, 5, 6].map((n) => `.ar-ugc[data-c="${n}"]{--n:${n}}`).join("");

// Let the aspect ratio set a minimum size. A long disclosure must be able to grow the tile.
const CSS = `
.ar-ugc{--n:4;display:grid;gap:.75rem}
${COLUMNS}
@media (max-width:900px){.ar-ugc[data-c="4"],.ar-ugc[data-c="5"],.ar-ugc[data-c="6"]{--n:3}}
@media (max-width:600px){.ar-ugc[data-c]{--n:2}}
.ar-h{margin:0;font-size:1.25rem}
.ar-wall{display:grid;grid-template-columns:repeat(var(--n),minmax(0,1fr));gap:.5rem}
.ar-masonry{display:block;column-count:var(--n);column-gap:.5rem}
.ar-tile{position:relative;display:grid;align-items:end;width:100%;padding:0;border:0;border-radius:calc(var(--_radius) - 2px);overflow:hidden;background:var(--_surface);color:#fff;text-align:start}
.ar-tile:before{content:"";grid-area:1/1;aspect-ratio:var(--ratio,1)}
.ar-masonry .ar-tile{margin-bottom:.5rem;break-inside:avoid}
.ar-tile img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;transition:transform .2s}
.ar-tile:hover img{transform:scale(1.04)}
.ar-play{position:absolute;top:.5rem;right:.5rem;display:grid;place-items:center;width:34px;height:34px;border-radius:50%;background:var(--_overlay)}
.ar-ov{position:relative;display:grid;grid-area:1/1;gap:.2rem;margin-top:5rem;padding:3rem .6rem .5rem;background:linear-gradient(transparent,var(--_overlay) 3rem);font-size:.8rem}
.ar-who{font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ar-ov .ar-badge{background:var(--_bg);color:var(--_text);border-color:var(--_border);line-height:1.3}
.ar-more{display:flex;justify-content:center}
`;

export class ArchwayUgcGallery extends ArchwayElement {
  static readonly observedAttributes = [
    "product-id",
    "scope",
    "limit",
    "columns",
    "layout",
    "heading",
  ];
  protected readonly css = CSS;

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

  #fetch(api: ReviewsApi, scope: Scope, cursor: string | null) {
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
      this.#build(api);
    } catch {
      // The slot keeps any server-rendered content visible.
    }
  }

  #build(api: ReviewsApi): void {
    const items = mediaItems(this.#reviews);
    if (!this.#config.showPhotos || items.length === 0) {
      this.hidden = true;
      return;
    }
    const heading = this.getAttribute("heading")?.trim();
    const masonry = this.getAttribute("layout") === "masonry";
    this.#wall = h("div", { class: masonry ? "ar-wall ar-masonry" : "ar-wall", part: "gallery" });
    this.#wall.append(...items.map((item, i) => this.#tile(item, i, masonry)));
    this.#more = moreButton("Load more", this.#cursor === null, () => void this.#loadMore(api));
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
          openLightbox(mediaItems(this.#reviews), index, {
            showVerified: this.#config.showVerifiedBadge,
            shape,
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

  async #loadMore(api: ReviewsApi): Promise<void> {
    const more = this.#more;
    const wall = this.#wall;
    const cursor = this.#cursor;
    if (!more || !wall || !cursor) return;
    const run = ++this.#run;
    more.disabled = true;
    try {
      const page = await this.#fetch(api, resolveScope(this), cursor);
      if (run !== this.#run) return;
      const before = this.#reviews.length;
      const offset = mediaItems(this.#reviews).length;
      this.#reviews = appendNew(this.#reviews, page.reviews);
      this.#cursor = page.nextCursor;
      wall.append(
        ...mediaItems(this.#reviews.slice(before)).map((item, i) =>
          this.#tile(item, offset + i, wall.classList.contains("ar-masonry")),
        ),
      );
      more.hidden = this.#cursor === null;
      more.disabled = false;
    } catch {
      if (run === this.#run) more.disabled = false;
    }
  }
}
