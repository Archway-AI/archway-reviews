// Storefront chrome strings from the theme's locale files. The Shopify `reviews-core` app embed
// writes them once per page:
//   <script type="application/json" data-archway-i18n>{"reviews":"Avis",…}</script>
// Elements call `t(key, englishFallback)`. Only `I18N_KEYS` are ever read, only own non-empty
// string values count, and callers put the result in text nodes or attributes, never in markup.

import type { I18nKey } from "../locales.ts";

let source: string | null | undefined;
let strings: object = {};

/** The theme string for `key`, else `fallback`. Parses the page dictionary again only when it changes. */
export function t(key: I18nKey, fallback: string): string {
  const text = document.querySelector("script[data-archway-i18n]")?.textContent;
  if (text !== source) {
    source = text;
    try {
      // `Object()` turns null and other non-objects into something `hasOwn` accepts.
      strings = Object(JSON.parse(text!));
    } catch {
      strings = {};
    }
  }
  const value = Object.hasOwn(strings, key) && (strings as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim() ? value : fallback;
}
