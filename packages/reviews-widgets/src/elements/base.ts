// Shared base for every Archway storefront element: an open shadow root, the theme tokens and
// idempotent registration. Elements that call the API extend `ArchwayApiElement` (api-element.ts),
// so the media lightbox in the forms chunk does not carry the API client.
//
// Look, first match wins: the element's own `theme` / `star-style` attributes, then the page
// config's `theme` / `starStyle`, then the merchant's Studio theme from the API, then the defaults.

import { BASE_CSS, DARK_TOKENS } from "./styles.ts";
import type { ApiConfig } from "./api.ts";
import { append, langDir, languageTag, type Child } from "./dom.ts";
import type { StarShape, StudioTheme } from "./types.ts";

declare global {
  interface Window {
    ArchwayReviewsConfig?: { publicKey?: string; apiOrigin?: string };
  }
}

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
  const value =
    el.getAttribute("star-style") ||
    text(readPageConfig(el.ownerDocument).starStyle) ||
    (el as Partial<ArchwayElement>).studioStar;
  return value === "heart" || value === "circle" ? value : "star";
}

/**
 * The Studio theme as shadow CSS. `:host` rules lose to page CSS on the host, so the merchant's
 * custom CSS and the embed's settings still win; an explicit `theme` attribute keeps its scheme.
 */
function studioCss({ vars, darkVars, colorScheme }: StudioTheme): string {
  const dark = `:host(:not([theme=light]):not([theme=dark])){${DARK_TOKENS};${darkVars}}`;
  return `:host{${vars}}${
    colorScheme === "dark"
      ? `:host(:not([theme])){${DARK_TOKENS}}`
      : colorScheme === "auto"
        ? `@media (prefers-color-scheme:dark){${dark}}`
        : ""
  }`;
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

/** Server renders have no DOM: a plain class stands in so importing this module never throws. */
const BaseElement: typeof HTMLElement =
  typeof HTMLElement === "function" ? HTMLElement : (class {} as unknown as typeof HTMLElement);

export abstract class ArchwayElement extends BaseElement {
  /** Page-wide fallback config for headless storefronts, tests and the showcase. */
  static defaults: Partial<ApiConfig> = {};

  /** Element CSS appended after `BASE_CSS`. */
  protected abstract readonly css: string;

  /** Prefer the storefront override to the document language, including in overlays. */
  protected get widgetLocale(): string | null {
    return languageTag(this.getAttribute("locale") || this.ownerDocument.documentElement.lang);
  }

  protected readonly root: ShadowRoot;
  #studio = "";
  /** The Studio star style, used when neither the element nor the page sets one. */
  studioStar?: StarShape | undefined;

  constructor() {
    super();
    this.root = this.shadowRoot ?? this.attachShadow({ mode: "open" });
  }

  /**
   * Replaces the shadow content, keeping the stylesheet first. Also applies the page config's
   * `theme` and the widget locale's `lang` and `dir`, unless the element sets its own.
   */
  protected mount(...children: Child[]): void {
    const style = document.createElement("style");
    style.textContent = BASE_CSS + this.css + this.#studio;
    this.root.replaceChildren(style);
    append(this.root, children);
    const { theme } = readPageConfig(this.ownerDocument);
    if (!this.hasAttribute("theme") && (theme === "dark" || theme === "auto"))
      this.setAttribute("theme", theme);
    const locale = this.widgetLocale;
    if (locale && !this.hasAttribute("dir")) {
      const { lang, dir } = langDir(locale);
      this.lang ||= lang;
      this.dir = dir;
    }
  }

  /** Applies the Studio theme from an API response as defaults (see `studioCss`). */
  protected studio(theme: StudioTheme | null | undefined): void {
    this.#studio = theme ? studioCss(theme) : "";
    this.studioStar = theme?.starStyle;
    const style = this.root.querySelector("style");
    if (style) style.textContent = BASE_CSS + this.css + this.#studio;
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
  if (typeof customElements !== "undefined" && !customElements.get(name))
    customElements.define(name, ctor);
}
