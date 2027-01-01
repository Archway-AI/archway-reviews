// Shadow-DOM storefront elements. Importing this module defines nothing; call
// `defineArchwayElements()` (the browser bundle does it on load).

import { define } from "./base.ts";
import { ArchwayAllReviews, ALL_REVIEWS_TAG } from "./all-reviews.ts";
import { ArchwayReviewsCarousel, CAROUSEL_TAG } from "./carousel.ts";
import { ArchwayFloatingTab, FLOATING_TAB_TAG } from "./floating-tab.ts";
import { LAZY_ELEMENTS } from "./lazy-forms.ts";
import type { ArchwayMediaLightbox } from "./lightbox.ts";
import { ArchwayReviews, REVIEWS_TAG } from "./reviews.ts";
import { ArchwayStarBadge, STAR_BADGE_TAG } from "./star-badge.ts";
import { ArchwayUgcGallery, UGC_GALLERY_TAG } from "./ugc-gallery.ts";

export const ELEMENTS: readonly (readonly [string, CustomElementConstructor])[] = [
  [STAR_BADGE_TAG, ArchwayStarBadge],
  [REVIEWS_TAG, ArchwayReviews],
  [CAROUSEL_TAG, ArchwayReviewsCarousel],
  [UGC_GALLERY_TAG, ArchwayUgcGallery],
  [FLOATING_TAB_TAG, ArchwayFloatingTab],
  [ALL_REVIEWS_TAG, ArchwayAllReviews],
  // The media lightbox here; the storefront script defines it from the on-demand chunk.
  ...LAZY_ELEMENTS,
];

/** Idempotent: safe to call from several bundles or more than once, and a no-op on the server. */
export function defineArchwayElements(): void {
  if (typeof customElements === "undefined" || typeof HTMLElement === "undefined") return;
  for (const [name, ctor] of ELEMENTS) define(name, ctor);
}

export { ArchwayElement, readPageConfig } from "./base.ts";
export { ArchwayApiElement } from "./api-element.ts";
export {
  ApiError,
  createApi,
  createStorefrontApi,
  type ApiConfig,
  type ReviewsApi,
  type StorefrontApi,
} from "./api.ts";
// ESM and npm callers get the lightbox at once, with a handle to close it. The storefront script
// (browser.ts) exposes the lazy `showLightbox` instead, which loads the forms chunk first.
export { ArchwayMediaLightbox, openLightbox, type LightboxOptions } from "./lightbox.ts";
export {
  ArchwayAllReviews,
  ArchwayFloatingTab,
  ArchwayReviews,
  ArchwayReviewsCarousel,
  ArchwayStarBadge,
  ArchwayUgcGallery,
};
export * from "./types.ts";

declare global {
  interface HTMLElementTagNameMap {
    "archway-star-badge": ArchwayStarBadge;
    "archway-reviews": ArchwayReviews;
    "archway-reviews-carousel": ArchwayReviewsCarousel;
    "archway-ugc-gallery": ArchwayUgcGallery;
    "archway-floating-tab": ArchwayFloatingTab;
    "archway-all-reviews": ArchwayAllReviews;
    "archway-media-lightbox": ArchwayMediaLightbox;
  }
}
