// Entry for `dist/archway-reviews.js`: the storefront loader. It registers every element and
// exposes the API on `window.ArchwayReviews` for headless storefronts.

import { ArchwayElement, defineArchwayElements, openLightbox } from "./elements/index.ts";

defineArchwayElements();

declare global {
  interface Window {
    ArchwayReviews?: {
      readonly version: string;
      readonly configure: (config: { publicKey?: string; apiOrigin?: string }) => void;
      readonly openLightbox: typeof openLightbox;
    };
  }
}

window.ArchwayReviews ??= {
  version: "0.2.0",
  configure(config) {
    ArchwayElement.defaults = { ...ArchwayElement.defaults, ...config };
  },
  openLightbox,
};
