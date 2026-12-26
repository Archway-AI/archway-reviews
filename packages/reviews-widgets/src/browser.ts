// Entry for `dist/archway-reviews.js`: the storefront loader. It registers every element, adds
// the floating tab when the page config asks for one, and exposes `window.ArchwayReviews` for
// headless storefronts.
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
  openLightbox,
  readPageConfig,
} from "./elements/index.ts";

declare global {
  interface Window {
    ArchwayReviews?: {
      readonly version: string;
      readonly configure: (config: { publicKey?: string; apiOrigin?: string }) => void;
      readonly openLightbox: typeof openLightbox;
    };
  }
}

function readFloatingTab(): Record<string, string> | null {
  const { floatingTab, theme } = readPageConfig(document);
  if (typeof floatingTab !== "object" || floatingTab === null) return null;
  const { position, label } = floatingTab as Record<string, unknown>;
  return {
    position: position === "left" ? "left" : "right",
    ...(typeof label === "string" && label ? { label } : {}),
    ...(theme === "dark" || theme === "auto" ? { theme } : {}),
  };
}

function addFloatingTab(): void {
  const attrs = readFloatingTab();
  if (!attrs || document.querySelector("archway-floating-tab")) return;
  const tab = document.createElement("archway-floating-tab");
  for (const [name, value] of Object.entries(attrs)) tab.setAttribute(name, value);
  document.body.append(tab);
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
    openLightbox,
  };
