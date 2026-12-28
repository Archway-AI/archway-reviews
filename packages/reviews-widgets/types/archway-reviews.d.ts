// Types for the Archway Reviews storefront bundle (`archway-reviews.js`).
// Load the script, then use the custom elements in HTML. This file types them for TypeScript.
//
// Every element takes these attributes. Booleans are on unless the value is "false".
//   public-key   Your public key. Falls back to the page config script, then to window defaults.
//   api-origin   API origin. Defaults to https://api.reviews.archwayai.com.
//   theme        light | dark | auto
//   star-style   star | heart | circle
//
// Theme tokens (set on :root or any ancestor): --ar-font-family --ar-accent --ar-star-color
// --ar-star-empty --ar-bg --ar-surface --ar-border --ar-text --ar-muted --ar-radius.

export {};

/** One photo or video and the review it came from. */
export interface ArchwayMediaItem {
  readonly media: {
    readonly id: string;
    readonly kind: "image" | "video";
    readonly url: string | null;
    readonly playbackUrl: string | null;
    readonly posterUrl: string | null;
    readonly width: number | null;
    readonly height: number | null;
  };
  readonly review: Readonly<Record<string, unknown>>;
}

/** Attributes shared by every Archway element. */
export interface ArchwayCommonAttributes {
  "public-key"?: string;
  "api-origin"?: string;
  theme?: "light" | "dark" | "auto";
  "star-style"?: "star" | "heart" | "circle";
}

/**
 * `<archway-star-badge product-id rating count hide-empty show-count show-value href>`
 * With `rating` and `count` set, no network call is made.
 */
export interface ArchwayStarBadgeElement extends HTMLElement {}

/**
 * `<archway-reviews product-id product-name product-url page-size show-histogram show-ai-summary
 * show-attributes show-qa show-media-strip show-write-review show-group show-topics jsonld
 * locale translate telemetry>`
 * Server-rendered children stay visible until the element upgrades. `locale` (default: the page's
 * `<html lang>`) sets `lang`, and `dir="rtl"` for Arabic and Hebrew, and asks for disclosed machine
 * translations unless `translate="false"`. `telemetry="false"` turns the engagement beacons off.
 * For a variant picker, include a child `<template data-review-variants="PRODUCT_ID">`
 * containing `<option value="VARIANT_ID">Display name</option>` for each variant.
 * The storefront script loads the Write-a-Review, Ask-a-Question and Report forms from
 * `archway-reviews-forms.js`, beside it, on first use.
 */
export interface ArchwayReviewsElement extends HTMLElement {}

/** `<archway-reviews-carousel product-id scope per-view media-only limit heading>` */
export interface ArchwayReviewsCarouselElement extends HTMLElement {}

/** `<archway-ugc-gallery product-id scope limit columns layout heading>` where layout is grid or masonry. */
export interface ArchwayUgcGalleryElement extends HTMLElement {}

/** `<archway-floating-tab position label product-id>` where position is left or right. */
export interface ArchwayFloatingTabElement extends HTMLElement {}

/** `<archway-all-reviews page-size heading scope>` */
export interface ArchwayAllReviewsElement extends HTMLElement {}

/** `<archway-media-lightbox>`. Opened by the other elements or by `window.ArchwayReviews.openLightbox`. */
export interface ArchwayMediaLightboxElement extends HTMLElement {
  readonly isOpen: boolean;
  readonly currentIndex: number;
  open(items: readonly ArchwayMediaItem[], index?: number): void;
  close(): void;
}

declare global {
  interface HTMLElementTagNameMap {
    "archway-star-badge": ArchwayStarBadgeElement;
    "archway-reviews": ArchwayReviewsElement;
    "archway-reviews-carousel": ArchwayReviewsCarouselElement;
    "archway-featured-reviews": ArchwayReviewsCarouselElement;
    "archway-ugc-gallery": ArchwayUgcGalleryElement;
    "archway-floating-tab": ArchwayFloatingTabElement;
    "archway-all-reviews": ArchwayAllReviewsElement;
    "archway-media-lightbox": ArchwayMediaLightboxElement;
  }

  interface Window {
    /** Optional config read on load; set it before the script runs. */
    ArchwayReviewsConfig?: { publicKey?: string; apiOrigin?: string };
    ArchwayReviews?: {
      readonly version: string;
      /** Sets page-wide defaults for headless storefronts and reloads connected elements. */
      readonly configure: (config: { publicKey?: string; apiOrigin?: string }) => void;
      /** Opens the lightbox on a list of photos and videos. */
      readonly openLightbox: (items: readonly ArchwayMediaItem[], index: number) => unknown;
    };
  }
}
