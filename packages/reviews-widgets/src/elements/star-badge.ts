// <archway-star-badge>: "★★★★★ 4.9 (142 reviews)". With `rating` and `count` attributes it renders
// at once with no network call (server-rendered path). Otherwise every badge on the page asks the
// batcher, so a 48-product grid makes one ratings-batch request.

import { ArchwayElement, boolAttr, starShape } from "./base.ts";
import { requestRating } from "./batch.ts";
import { h, plural, safeUrl, stars } from "./dom.ts";
import type { RatingBadge } from "./types.ts";

export const STAR_BADGE_TAG = "archway-star-badge";

const CSS = `
:host{display:inline-block}
.ar-sb{display:inline-flex;align-items:center;gap:.4em;padding:0;border:0;background:none;color:inherit;font:inherit;line-height:1.3;text-decoration:none}
a.ar-sb:hover,button.ar-sb:hover{text-decoration:underline}
`;

export class ArchwayStarBadge extends ArchwayElement {
  static readonly observedAttributes = ["product-id", "rating", "count"];
  protected readonly css = CSS;
  private run = 0;
  private queued = false;

  connectedCallback(): void {
    this.refresh();
  }

  attributeChangedCallback(): void {
    this.refresh();
  }

  /** One load per microtask, so three attribute changes do not make three loads. */
  private refresh(): void {
    if (this.queued || !this.isConnected) return;
    this.queued = true;
    queueMicrotask(() => {
      this.queued = false;
      void this.load();
    });
  }

  private async load(): Promise<void> {
    const run = ++this.run;
    const rating = Number.parseFloat(this.getAttribute("rating") ?? "");
    const count = Number.parseInt(this.getAttribute("count") ?? "", 10);
    if (Number.isFinite(rating) && Number.isFinite(count)) {
      this.paint({
        count: Math.max(0, count),
        average: rating >= 1 && rating <= 5 ? rating : null,
      });
      return;
    }
    const api = this.api;
    const id = this.getAttribute("product-id");
    this.mount(h("slot"));
    if (!api || !id) return;
    const badge = await requestRating(api, id);
    if (run === this.run && badge) this.paint(badge);
  }

  private paint({ count, average }: RatingBadge): void {
    this.hidden = count === 0 && boolAttr(this, "hide-empty", false);
    const value = average === null ? null : average.toFixed(1);
    const label =
      count === 0
        ? "No reviews yet"
        : `${value === null ? "" : `${value} out of 5 stars, `}${plural(count, "review", "reviews")}`;
    const content = [
      stars(average, { shape: starShape(this) }),
      value !== null && boolAttr(this, "show-value", true)
        ? h("span", { class: "ar-num" }, value)
        : null,
      boolAttr(this, "show-count", true)
        ? h(
            "span",
            { class: "ar-muted ar-num" },
            count === 0 ? "No reviews yet" : `(${plural(count, "review", "reviews")})`,
          )
        : null,
    ];
    const attrs = { class: "ar-sb", part: "badge", "aria-label": label };
    const href = safeUrl(this.getAttribute("href"), "link");
    const reviews = () => this.ownerDocument.querySelector("archway-reviews");
    this.mount(
      href
        ? h("a", { ...attrs, href }, content)
        : reviews()
          ? h(
              "button",
              {
                ...attrs,
                type: "button",
                onClick: () => reviews()?.scrollIntoView?.({ behavior: "smooth", block: "start" }),
              },
              content,
            )
          : h("span", { ...attrs, role: "img" }, content),
    );
  }
}
