// Base for the elements that call the API. Kept out of base.ts so the media lightbox, which ships
// in the on-demand forms chunk, does not pull in the storefront API client.
//
// Configuration, first match wins for each of `publicKey` and `apiOrigin`:
//   1. `public-key` and `api-origin` attributes on the element;
//   2. `<script type="application/json" id="archway-reviews-config">{"publicKey","apiOrigin"}</script>`
//      (written by the Shopify `reviews-core` app embed);
//   3. `window.ArchwayReviewsConfig = { publicKey, apiOrigin }`, set before the script loads;
//   4. `ArchwayElement.defaults` (set by tests, the showcase, or headless storefronts).
// There is no default origin: without both values the element keeps its server-rendered HTML and
// sends nothing anywhere.

import { createStorefrontApi, type StorefrontApi } from "./api.ts";
import { ArchwayElement, readPageConfig, text } from "./base.ts";

export abstract class ArchwayApiElement extends ArchwayElement {
  #apiCache: { key: string; api: StorefrontApi } | null = null;

  /** The API client, or null without a public key and an API origin. */
  get api(): StorefrontApi | null {
    const page = readPageConfig(this.ownerDocument);
    const preset = window.ArchwayReviewsConfig;
    const defaults = ArchwayElement.defaults;
    const pick = (attr: string, key: "publicKey" | "apiOrigin") =>
      this.getAttribute(attr) || text(page[key]) || text(preset?.[key]) || defaults[key];
    const publicKey = pick("public-key", "publicKey");
    const apiOrigin = pick("api-origin", "apiOrigin");
    if (!publicKey || !apiOrigin) return null;
    const key = `${apiOrigin}\n${publicKey}`;
    if (this.#apiCache?.key !== key) {
      const fetchImpl = defaults.fetchImpl;
      this.#apiCache = {
        key,
        api: createStorefrontApi({ apiOrigin, publicKey, ...(fetchImpl ? { fetchImpl } : {}) }),
      };
    }
    return this.#apiCache.api;
  }
}
