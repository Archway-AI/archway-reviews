// Entry for `dist/archway-reviews.js`: the storefront loader. It registers every element, adds
// the floating tab when the page config asks for one, and exposes `window.ArchwayReviews` for
// headless storefronts. Every element takes the page config's `theme` and `starStyle` (base.ts).
//
// Page config (written by the Shopify `reviews-core` app embed):
//   <script type="application/json" id="archway-reviews-config">
//     {"publicKey":"pk_…","apiOrigin":"https://…","theme":"auto",
//      "floatingTab":{"position":"right","label":"Reviews"}}
//   </script>

import {
  ArchwayElement,
  ELEMENTS,
  defineArchwayElements,
  readPageConfig,
} from "./elements/index.ts";
import { showLightbox } from "./elements/lazy-forms.ts";
import { h } from "./elements/dom.ts";
import { text } from "./elements/base.ts";
import { FLOATING_TAB_TAG } from "./elements/floating-tab.ts";

declare global {
  interface Window {
    ArchwayReviews?: {
      readonly version: string;
      readonly configure: (config: { publicKey?: string; apiOrigin?: string }) => void;
      readonly openLightbox: typeof showLightbox;
    };
  }
}

function addFloatingTab(): void {
  const { floatingTab } = readPageConfig(document);
  if (!floatingTab || typeof floatingTab !== "object" || document.querySelector(FLOATING_TAB_TAG))
    return;
  const { position, label } = floatingTab as Record<string, unknown>;
  document.body.append(
    h(FLOATING_TAB_TAG, {
      position: position === "left" ? "left" : "right",
      label: text(label),
    }),
  );
}

defineArchwayElements();

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", addFloatingTab, { once: true });
} else {
  addFloatingTab();
}

// An element with id="ArchwayReviews" (or two: a collection) is a named property of `window`, so
// `??=` would keep it. Only an earlier copy of this script leaves a `configure` function there.
if (typeof window.ArchwayReviews?.configure !== "function")
  window.ArchwayReviews = {
    version: "0.2.0",
    // Elements upgrade before page code can call this, so each connected one loads again.
    configure(config) {
      ArchwayElement.defaults = { ...ArchwayElement.defaults, ...config };
      const tags = ELEMENTS.map(([tag]) => tag).join();
      document.querySelectorAll<ArchwayElement>(tags).forEach((el) => el.reload?.());
    },
    // Loads the forms chunk on first use, so the lightbox stays out of this script.
    openLightbox: showLightbox,
  };
