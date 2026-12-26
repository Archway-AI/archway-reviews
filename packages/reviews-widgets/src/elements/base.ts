// Shared base for every Archway storefront element: an open shadow root, the theme tokens, the
// API client and idempotent registration.
//
// Configuration, first match wins:
//   1. `public-key` and `api-origin` attributes on the element;
//   2. `<script type="application/json" id="archway-reviews-config">{"publicKey","apiOrigin"}</script>`
//      (written by the Shopify `reviews-core` app embed);
//   3. `window.ArchwayReviewsConfig = { publicKey, apiOrigin }`, set before the script loads;
//   4. `ArchwayElement.defaults` (set by tests, the showcase, or headless storefronts).

import { createApi, type ApiConfig, type ReviewsApi } from "./api.ts";
import { append, type Child } from "./dom.ts";
import type { StarShape } from "./types.ts";

declare global {
  interface Window {
    ArchwayReviewsConfig?: { publicKey?: string; apiOrigin?: string };
  }
}

export const CANONICAL_API_ORIGIN = "https://api.reviews.archwayai.com";

const DARK_TOKENS = `--_bg:var(--ar-bg,#16161a);--_surface:var(--ar-surface,#212127);--_border:var(--ar-border,#34343d);
  --_text:var(--ar-text,#f1f1f4);--_muted:var(--ar-muted,#a4a6b4);--_star-empty:var(--ar-star-empty,#4a4a55)`;

/**
 * Public theme tokens (`--ar-*`) feed private ones (`--_*`). Dark mode swaps only the defaults,
 * so a merchant value always wins. The W0 `--archway-star-color` and `--archway-accent-color`
 * block variables still apply as fallbacks.
 */
export const BASE_CSS = `
:host{
  --_font:var(--ar-font-family,inherit);
  --_accent:var(--ar-accent,var(--archway-accent-color,#2c6ecb));
  --_accent-text:var(--ar-accent-text,#fff);
  --_star:var(--ar-star-color,var(--archway-star-color,#f5a623));
  --_star-empty:var(--ar-star-empty,#d9d9de);
  --_bg:var(--ar-bg,#fff);
  --_surface:var(--ar-surface,#f6f6f8);
  --_border:var(--ar-border,#e3e3e8);
  --_text:var(--ar-text,#1c1c21);
  --_muted:var(--ar-muted,#5f6170);
  --_radius:var(--ar-radius,10px);
  --_overlay:rgba(10,10,14,.72);
  display:block;font-family:var(--_font);color:var(--_text);line-height:1.5;box-sizing:border-box
}
:host([hidden]){display:none!important}
:host([theme=dark]){${DARK_TOKENS}}
@media (prefers-color-scheme:dark){:host([theme=auto]){${DARK_TOKENS}}}
*,*::before,*::after{box-sizing:inherit}
[hidden]{display:none!important}
button,input,select,textarea{font:inherit;color:inherit}
button{cursor:pointer}
:focus-visible{outline:2px solid var(--_accent);outline-offset:2px}
.ar-sr{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
.ar-stars{position:relative;display:inline-flex;vertical-align:middle;line-height:0;direction:ltr;width:max-content}
.ar-stars-empty{display:inline-flex;color:var(--_star-empty)}
.ar-stars-fill{position:absolute;inset:0 auto 0 0;display:inline-flex;overflow:hidden;color:var(--_star);white-space:nowrap}
.ar-stars svg{flex:none}
.ar-btn{display:inline-flex;align-items:center;justify-content:center;gap:.4em;min-height:40px;padding:.5em 1.1em;border-radius:var(--_radius);border:1px solid var(--_border);background:var(--_bg);font-weight:600}
.ar-btn:hover{border-color:var(--_text)}
.ar-btn-primary{background:var(--_accent);border-color:var(--_accent);color:var(--_accent-text)}
.ar-btn-primary:hover{filter:brightness(1.08);border-color:var(--_accent)}
.ar-btn:disabled{opacity:.55;cursor:default}
.ar-flip{transform:scaleX(-1)}
.ar-turn{transform:rotate(180deg)}
.ar-icon-btn{display:inline-grid;place-items:center;width:40px;height:40px;border-radius:999px;border:1px solid var(--_border);background:var(--_bg)}
.ar-muted{color:var(--_muted)}
.ar-num{font-variant-numeric:tabular-nums}
.ar-badges{display:inline-flex;flex-wrap:wrap;gap:.3rem}
.ar-badge{display:inline-flex;align-items:center;gap:.25em;padding:.05rem .5rem;border-radius:999px;font-size:.75rem;font-weight:600;line-height:1.6;border:1px solid currentColor;overflow-wrap:anywhere}
.ar-badge svg{width:12px;height:12px}
.ar-badge-verified{border-color:var(--_accent)}
.ar-badge-insider,.ar-badge-incentive{color:var(--_text);background:var(--_surface);border-color:var(--_border)}
.ar-error,.ar-empty{padding:1rem;border-radius:var(--_radius);background:var(--_surface);color:var(--_muted);margin:0}
.ar-skeleton{height:6rem;border-radius:var(--_radius);background:linear-gradient(90deg,var(--_surface),var(--_border),var(--_surface));background-size:200% 100%;animation:ar-pulse 1.4s ease infinite}
@keyframes ar-pulse{to{background-position:-200% 0}}
@media (prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important;scroll-behavior:auto!important}}
`;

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

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value ? value : undefined;

export abstract class ArchwayElement extends HTMLElement {
  /** Page-wide fallback config for headless storefronts, tests and the showcase. */
  static defaults: Partial<ApiConfig> = {};

  /** Element CSS appended after `BASE_CSS`. */
  protected abstract readonly css: string;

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
