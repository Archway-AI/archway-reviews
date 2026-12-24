// Entry for `dist/archway-reviews.js`: the storefront loader. It registers every element, adds
// the floating tab when the page config asks for one, and exposes `window.ArchwayReviews` for
// headless storefronts.
//
// Page config (written by the Shopify `reviews-core` app embed):
//   <script type="application/json" id="archway-reviews-config">
//     {"publicKey":"pk_…","apiOrigin":"https://…","theme":"auto",
//      "floatingTab":{"position":"right","label":"Reviews"}}
//   </script>

import { ArchwayElement, defineArchwayElements, openLightbox } from "./elements/index.ts";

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
  try {
    const raw = document.getElementById("archway-reviews-config")?.textContent;
    const config: unknown = raw ? JSON.parse(raw) : null;
    if (typeof config !== "object" || config === null) return null;
    const { floatingTab, theme } = config as Record<string, unknown>;
    if (typeof floatingTab !== "object" || floatingTab === null) return null;
    const { position, label } = floatingTab as Record<string, unknown>;
    return {
      position: position === "left" ? "left" : "right",
      ...(typeof label === "string" && label ? { label } : {}),
      ...(theme === "dark" || theme === "auto" ? { theme } : {}),
    };
  } catch {
    return null;
  }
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

window.ArchwayReviews ??= {
  version: "0.2.0",
  configure(config) {
    ArchwayElement.defaults = { ...ArchwayElement.defaults, ...config };
  },
  openLightbox,
};
