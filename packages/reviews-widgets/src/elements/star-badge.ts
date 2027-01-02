// <archway-star-badge>: "★★★★★ 4.9 (142 reviews)". With `rating` and `count` attributes it renders
// at once with no network call (server-rendered path). Otherwise every badge on the page asks the
// batcher, so a 48-product grid makes one ratings-batch request.

import { STAR_BADGE_CSS } from "./styles.ts";
import { once } from "./all-reviews.ts";
import { ArchwayApiElement } from "./api-element.ts";
import { boolAttr, starShape } from "./base.ts";
import { requestRating } from "./batch.ts";
import { h, ratingLabel, reviewCount, safeUrl, stars } from "./dom.ts";
import { t } from "./i18n.ts";
import type { RatingBadge } from "./types.ts";

export const STAR_BADGE_TAG = "archway-star-badge";

export class ArchwayStarBadge extends ArchwayApiElement {
  static readonly observedAttributes = ["product-id", "rating", "count"];
  protected readonly css = STAR_BADGE_CSS;
  #run = 0;

  /** One load per microtask, so three attribute changes do not make three loads. */
  override readonly reload = once(() => {
    if (this.isConnected) void this.#load();
  });

  connectedCallback(): void {
    this.reload();
  }

  attributeChangedCallback(): void {
    this.reload();
  }

  async #load(): Promise<void> {
    const run = ++this.#run;
    const rating = Number.parseFloat(this.getAttribute("rating") ?? "");
    const count = Number.parseInt(this.getAttribute("count") ?? "", 10);
    if (Number.isFinite(rating) && Number.isFinite(count)) {
      this.#paint({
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
    if (run === this.#run && badge) this.#paint(badge);
  }

  #paint({ count, average }: RatingBadge): void {
    this.hidden = count === 0 && boolAttr(this, "hide-empty", false);
    const value = average === null ? null : average.toFixed(1);
    const noReviews = t("no_reviews", "No reviews yet");
    const text = reviewCount(count);
    const label =
      count === 0 ? noReviews : `${value === null ? "" : `${ratingLabel(value)}, `}${text}`;
    const showValue = value !== null && boolAttr(this, "show-value", true);
    const content = [
      stars(average, { shape: starShape(this) }),
      showValue ? h("span", { class: "ar-num" }, value) : null,
      boolAttr(this, "show-count", true)
        ? h(
            "span",
            { class: "ar-muted ar-num" },
            count === 0 ? noReviews : showValue ? `· ${text}` : text,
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
