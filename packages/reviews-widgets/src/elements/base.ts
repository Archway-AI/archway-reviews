// Shared base for every Archway storefront element: an open shadow root, the theme tokens, the
// API client and idempotent registration.
//
// Configuration, first match wins:
//   1. `public-key` and `api-origin` attributes on the element;
//   2. `<script type="application/json" id="archway-reviews-config">{"publicKey","apiOrigin"}</script>`
//      (written by the Shopify `reviews-core` app embed);
//   3. `window.ArchwayReviewsConfig = { publicKey, apiOrigin }`, set before the script loads;
//   4. `ArchwayElement.defaults` (set by tests, the showcase, or headless storefronts).

import { BASE_CSS } from "./styles.ts";
import { createApi, type ApiConfig, type ReviewsApi } from "./api.ts";
import { append, languageTag, type Child } from "./dom.ts";
import type { StarShape } from "./types.ts";

declare global {
  interface Window {
    ArchwayReviewsConfig?: { publicKey?: string; apiOrigin?: string };
  }
}

export const CANONICAL_API_ORIGIN = "https://api.reviews.archwayai.com";

export { BASE_CSS } from "./styles.ts";

/** Present and not `"false"` is on; absent is `fallback`. Liquid can always write `="false"`. */
export function boolAttr(el: Element, name: string, fallback: boolean): boolean {
  const value = el.getAttribute(name);
  return value === null ? fallback : value !== "false";
}

export function intAttr(
  el: Element,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const n = Number.parseInt(el.getAttribute(name) ?? "", 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

export function starShape(el: Element): StarShape {
  const value = el.getAttribute("star-style");
  return value === "heart" || value === "circle" ? value : "star";
}

/** The page JSON config as an untyped record; `{}` when it is missing or not valid JSON. */
export function readPageConfig(doc: Document): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(
      doc.getElementById("archway-reviews-config")?.textContent ?? "",
    );
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export const text = (value: unknown): string | undefined =>
  typeof value === "string" && value ? value : undefined;

export abstract class ArchwayElement extends HTMLElement {
  /** Page-wide fallback config for headless storefronts, tests and the showcase. */
  static defaults: Partial<ApiConfig> = {};

  /** Element CSS appended after `BASE_CSS`. */
  protected abstract readonly css: string;

  /** Prefer the storefront override to the document language, including in overlays. */
  protected get widgetLocale(): string | null {
    return languageTag(this.getAttribute("locale") || this.ownerDocument.documentElement.lang);
  }

  protected readonly root: ShadowRoot;
  #apiCache: { key: string; api: ReviewsApi } | null = null;

  constructor() {
    super();
    this.root = this.shadowRoot ?? this.attachShadow({ mode: "open" });
  }

  /** The API client, or null when no public key is configured (the element then keeps its SSR). */
  get api(): ReviewsApi | null {
    const page = readPageConfig(this.ownerDocument);
    const preset = window.ArchwayReviewsConfig;
    const defaults = ArchwayElement.defaults;
    const publicKey =
      this.getAttribute("public-key") ||
      text(page.publicKey) ||
      text(preset?.publicKey) ||
      defaults.publicKey;
    const apiOrigin =
      this.getAttribute("api-origin") ||
      text(page.apiOrigin) ||
      text(preset?.apiOrigin) ||
      defaults.apiOrigin ||
      CANONICAL_API_ORIGIN;
    if (!publicKey) return null;
    const key = `${apiOrigin}\n${publicKey}`;
    if (this.#apiCache?.key !== key) {
      const fetchImpl = defaults.fetchImpl;
      this.#apiCache = {
        key,
        api: createApi({ apiOrigin, publicKey, ...(fetchImpl ? { fetchImpl } : {}) }),
      };
    }
    return this.#apiCache.api;
  }

  /** Replaces the shadow content, keeping the stylesheet first. */
  protected mount(...children: Child[]): void {
    const style = document.createElement("style");
    style.textContent = BASE_CSS + this.css;
    this.root.replaceChildren(style);
    append(this.root, children);
  }

  /**
   * Loads again from the current config; `configure()` calls it on every connected element. An
   * element that loads from the network sets it (once per microtask), so a burst of calls is one
   * fetch.
   */
  declare readonly reload?: () => void;

  /** Fires a composed, bubbling `archway:<name>` event so storefront analytics can listen. */
  protected emit(name: string, detail: unknown): void {
    this.dispatchEvent(
      new CustomEvent(`archway:${name}`, { detail, bubbles: true, composed: true }),
    );
  }
}

/** Idempotent: a second bundle on the page, or a re-run, never throws. */
export function define(name: string, ctor: CustomElementConstructor): void {
  if (!customElements.get(name)) customElements.define(name, ctor);
}
