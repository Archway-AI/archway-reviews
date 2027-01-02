// JSX types for the Archway custom elements, with nothing else. Import once in a JSX or TSX project:
//   import type {} from "@archwayai/reviews-widgets/jsx";    (global `JSX`: Preact, Solid, React 18)
//   import type {} from "@archwayai/reviews-widgets/react";  (React 19 `React.JSX`)
// Attribute docs live in `archway-reviews.d.ts`. This file can be combined with the
// `@archwayai/reviews-widgets/elements` module types because it declares no DOM tag map.

/** Attributes shared by every Archway element. */
export interface ArchwayCommonAttributes {
  "public-key"?: string;
  "api-origin"?: string;
  theme?: "light" | "dark" | "auto";
  "star-style"?: "star" | "heart" | "circle";
  locale?: string;
}

/** A boolean attribute: on unless the value is "false". */
type Flag = "true" | "false";

export interface ArchwayStarBadgeAttributes extends ArchwayCommonAttributes {
  "product-id"?: string;
  rating?: string | number;
  count?: string | number;
  "hide-empty"?: Flag;
  "show-count"?: Flag;
  "show-value"?: Flag;
  href?: string;
}

export interface ArchwayReviewsAttributes extends ArchwayCommonAttributes {
  "product-id": string;
  "product-name"?: string;
  "product-url"?: string;
  /** JSON-LD `@id` of the page's own Product node. Default: `product-url` + `#product`. */
  "product-schema-id"?: string;
  "product-sku"?: string;
  /** Absolute https image URL for the JSON-LD Product. */
  "product-image"?: string;
  "store-name"?: string;
  "page-size"?: string | number;
  /** list | grid | cards. Default: the Studio theme layout. */
  layout?: "list" | "grid" | "cards";
  "show-histogram"?: Flag;
  "show-ai-summary"?: Flag;
  "show-attributes"?: Flag;
  "show-qa"?: Flag;
  "show-media-strip"?: Flag;
  "show-write-review"?: Flag;
  "show-group"?: Flag;
  "show-topics"?: Flag;
  /** Offer video uploads in the review form. Off unless "true". */
  "allow-video"?: Flag;
  /** Append Product and FAQPage JSON-LD. Off unless "true". */
  jsonld?: Flag;
  translate?: Flag;
  telemetry?: Flag;
}

export interface ArchwayCarouselAttributes extends ArchwayCommonAttributes {
  "product-id"?: string;
  scope?: "product" | "store" | "all";
  "per-view"?: string | number;
  "media-only"?: Flag;
  limit?: string | number;
  heading?: string;
}

export interface ArchwayUgcGalleryAttributes extends ArchwayCommonAttributes {
  "product-id"?: string;
  scope?: "product" | "store" | "all";
  limit?: string | number;
  columns?: string | number;
  layout?: "grid" | "masonry";
  heading?: string;
}

export interface ArchwayFloatingTabAttributes extends ArchwayCommonAttributes {
  position?: "left" | "right";
  label?: string;
  "product-id"?: string;
}

export interface ArchwayAllReviewsAttributes extends ArchwayCommonAttributes {
  "page-size"?: string | number;
  heading?: string;
  scope?: "product" | "store" | "all";
}

/** What JSX may pass besides the element's own attributes. */
export interface ArchwayJsxBase {
  id?: string;
  class?: string;
  className?: string;
  slot?: string;
  style?: unknown;
  hidden?: boolean;
  children?: unknown;
  key?: string | number | null;
  ref?: unknown;
  [data: `data-${string}`]: string | number | boolean | undefined;
}

/** The elements as JSX intrinsic elements, keyed by tag. */
export interface ArchwayIntrinsicElements {
  "archway-star-badge": ArchwayJsxBase & ArchwayStarBadgeAttributes;
  "archway-reviews": ArchwayJsxBase & ArchwayReviewsAttributes;
  "archway-reviews-carousel": ArchwayJsxBase & ArchwayCarouselAttributes;
  "archway-ugc-gallery": ArchwayJsxBase & ArchwayUgcGalleryAttributes;
  "archway-floating-tab": ArchwayJsxBase & ArchwayFloatingTabAttributes;
  "archway-all-reviews": ArchwayJsxBase & ArchwayAllReviewsAttributes;
  "archway-media-lightbox": ArchwayJsxBase & ArchwayCommonAttributes;
}

declare global {
  namespace JSX {
    interface IntrinsicElements extends ArchwayIntrinsicElements {}
  }
}
