// Shadow-DOM storefront elements. Importing this module defines nothing; call
// `defineArchwayElements()` (the browser bundle does it on load).

import { define } from "./base.ts";
import { ArchwayAllReviews, ALL_REVIEWS_TAG } from "./all-reviews.ts";
import {
  ArchwayFeaturedReviews,
  ArchwayReviewsCarousel,
  CAROUSEL_TAG,
  FEATURED_TAG,
} from "./carousel.ts";
import { ArchwayFloatingTab, FLOATING_TAB_TAG } from "./floating-tab.ts";
import { ArchwayMediaLightbox, LIGHTBOX_TAG } from "./lightbox.ts";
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
  [LIGHTBOX_TAG, ArchwayMediaLightbox],
  [FEATURED_TAG, ArchwayFeaturedReviews],
];

/** Idempotent: safe to call from several bundles or more than once. */
export function defineArchwayElements(): void {
  for (const [name, ctor] of ELEMENTS) {
    // A previously loaded storefront owns its lightbox and configuration. An older
    // renderer cannot disclose the selection or close it when the store changes.
    if (name === FEATURED_TAG && customElements.get(LIGHTBOX_TAG) !== ArchwayMediaLightbox)
      continue;
    define(name, ctor);
  }
}

export { ArchwayElement, CANONICAL_API_ORIGIN, readPageConfig } from "./base.ts";
export { ApiError, createApi, type ApiConfig, type ReviewsApi } from "./api.ts";
export { openLightbox } from "./lightbox.ts";
export {
  ArchwayAllReviews,
  ArchwayFeaturedReviews,
  ArchwayFloatingTab,
  ArchwayMediaLightbox,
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
    "archway-featured-reviews": ArchwayFeaturedReviews;
    "archway-ugc-gallery": ArchwayUgcGallery;
    "archway-floating-tab": ArchwayFloatingTab;
    "archway-all-reviews": ArchwayAllReviews;
    "archway-media-lightbox": ArchwayMediaLightbox;
  }
}
