// Types for the Archway Reviews storefront bundle (`archway-reviews.js`) and the custom elements
// from `@archwayai/reviews-widgets/elements`. Load the script (or call `defineArchwayElements()`),
// then use the elements in HTML, JSX or TSX. This file types the script-tag bundle: the DOM elements,
// `window.ArchwayReviews`, and (through `jsx.d.ts`) the JSX intrinsic elements. Projects that import
// `@archwayai/reviews-widgets/elements` already get the DOM types and add only
// `import type {} from "@archwayai/reviews-widgets/jsx";` (or `/react` for React 19) once.
//
// Every element takes these attributes. Booleans are on unless the value is "false".
//   public-key   Your public key. Falls back to the page config script, then to window defaults.
//   api-origin   API origin. Required: without it the element keeps its server-rendered HTML.
//   theme        light | dark | auto. Falls back to the page config `theme`, then the Studio theme.
//   star-style   star | heart | circle. Falls back to the page config `starStyle`, then the Studio theme.
//   locale       BCP 47 tag; default: the page's <html lang>. Sets `lang`, and `dir="rtl"` for ar and he.
//
// Theme tokens (set on :root, any ancestor or the element). Both naming sets work; the first wins:
//   --ar-font-family | --ar-font    --ar-star-color | --ar-star    --ar-text | --ar-fg
//   --ar-accent --ar-accent-text --ar-star-empty --ar-bg --ar-surface --ar-border --ar-muted --ar-radius
// The merchant's Studio theme from the API applies as defaults under all of these.

/** One photo or video and the review it came from. */
export interface ArchwayMediaItem {
  readonly media: {
    readonly id: string;
    readonly kind: "image" | "video";
    readonly url: string | null;
    /** HLS playlist (`.m3u8`). */
    readonly playbackUrl: string | null;
    /** Progressive MP4, which Chrome, Edge and Firefox play without HLS support. */
    readonly mp4Url?: string | null;
    readonly posterUrl: string | null;
    readonly width: number | null;
    readonly height: number | null;
  };
  readonly review: Readonly<Record<string, unknown>>;
}

export * from "./jsx.js";

/**
 * `<archway-star-badge product-id rating count hide-empty show-count show-value href>`
 * With `rating` and `count` set, no network call is made.
 */
export interface ArchwayStarBadgeElement extends HTMLElement {}

/**
 * `<archway-reviews product-id product-name product-url product-schema-id product-sku product-image
 * page-size layout show-histogram show-ai-summary show-attributes show-qa show-media-strip
 * show-write-review show-group show-topics allow-video jsonld locale translate telemetry>`
 * Server-rendered children stay visible until the element upgrades. `locale` (default: the page's
 * `<html lang>`) sets `lang`, and `dir="rtl"` for Arabic and Hebrew, and asks for disclosed machine
 * translations unless `translate="false"`. `telemetry="false"` turns the engagement beacons off.
 * For a variant picker, include a child `<template data-review-variants="PRODUCT_ID">`
 * containing `<option value="VARIANT_ID">Display name</option>` for each variant.
 * The storefront script loads the Write-a-Review, Ask-a-Question and Report forms, the media
 * lightbox and the `jsonld` builder from `archway-reviews-forms.js` on first use: the page config's
 * `formsUrl`, else the file beside the script. The injected script carries the script's CSP nonce.
 * A `#review-<id>` URL hash scrolls to that review once the list loads.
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
      /** Opens the lightbox on a list of photos and videos (loading it on first use). */
      readonly openLightbox: (items: readonly ArchwayMediaItem[], index: number) => void;
    };
  }
}
