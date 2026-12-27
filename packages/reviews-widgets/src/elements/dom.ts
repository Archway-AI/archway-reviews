// Safe DOM builders. Text always goes through text nodes and attributes through setAttribute, so
// no review field can ever become markup. URL attributes pass `safeUrl` first. Nothing in the
// elements uses innerHTML.

import { widgetDirection } from "../locales.ts";
import { t } from "./i18n.ts";
import type { Star, StarShape } from "./types.ts";

export type Child = Node | string | number | null | undefined | false | readonly Child[];
type AttrValue = string | number | boolean | null | undefined;
type Listener = (event: Event) => void;
export type Attrs = Readonly<Record<string, AttrValue | Listener>>;

/**
 * True only in the offline showcase bundle, whose demo art is `blob:` images. The build defines it
 * as `false` for the storefront and ESM bundles, so the branch it guards is not in them at all.
 */
declare const __ARCHWAY_DEMO__: boolean | undefined;

/** Allows https URLs and same-origin paths only. Returns null for anything else, `data:` included. */
export function safeUrl(
  url: string | null | undefined,
  kind: "media" | "image" | "link",
): string | null {
  if (!url || /[\\\p{Cc}\s]/u.test(url)) return null;
  if (url.startsWith("/") && !url.startsWith("//")) return url;
  if (typeof __ARCHWAY_DEMO__ === "boolean" && __ARCHWAY_DEMO__ && kind === "image") {
    if (url.startsWith("blob:")) return url;
  }
  if (!/^https:\/\/[^/]/i.test(url)) return null;
  // `URL.canParse` needs Safari 17 / Chrome 120, so ask the constructor instead.
  try {
    return new URL(url).protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

export function append(parent: ParentNode, child: Child): void {
  if (child === null || child === undefined || child === false) return;
  if (Array.isArray(child)) {
    for (const item of child as readonly Child[]) append(parent, item);
  } else {
    parent.append(typeof child === "number" ? String(child) : (child as Node | string));
  }
}

function setAttrs(el: Element, attrs: Attrs | null | undefined): void {
  if (!attrs) return;
  for (const [name, value] of Object.entries(attrs)) {
    if (typeof value === "function") {
      el.addEventListener(name.slice(2).toLowerCase(), value);
    } else if (value === true) {
      el.setAttribute(name, "");
    } else if (value !== false && value !== null && value !== undefined) {
      const text = String(value);
      if (name === "src" || name === "poster" || name === "href") {
        const kind =
          name === "href"
            ? "link"
            : el.localName === "img" || name === "poster"
              ? "image"
              : "media";
        const url = safeUrl(text, kind);
        if (url !== null) el.setAttribute(name, url);
      } else {
        el.setAttribute(name, text);
      }
    }
  }
}

/** `h("p", { class: "x", onClick }, "text", child)`. Keys starting with `on` add listeners. */
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs?: Attrs | null,
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  setAttrs(el, attrs);
  append(el, children);
  return el;
}

const SVG_NS = "http://www.w3.org/2000/svg";

export function svg(
  tag: string,
  attrs: Readonly<Record<string, string>>,
  ...children: Element[]
): SVGElement {
  const el = document.createElementNS(SVG_NS, tag) as SVGElement;
  setAttrs(el, attrs);
  el.append(...children);
  return el;
}

const SHAPES: Readonly<Record<StarShape, string>> = {
  star: "M12 2.6l2.9 6.1 6.6.8-4.9 4.6 1.3 6.6L12 17.4l-5.9 3.3 1.3-6.6-4.9-4.6 6.6-.8z",
  heart: "M12 21C-7 7 7-2 12 6 17-2 31 7 12 21z",
  circle: "M12 3a9 9 0 1 0 0 18 9 9 0 1 0 0-18z",
};

export function ratingLabel(rating: string): string {
  return t("stars_label", "{rating} out of 5 stars").replace("{rating}", rating);
}

export function starLabel(n: Star): string {
  const keys = ["star_one", "star_two", "star_three", "star_four", "star_five"] as const;
  return t(keys[n - 1]!, plural(n, "star", "stars"));
}

export function reviewCount(n: number, prefix = ""): string {
  const label = t("reviews", "");
  return label ? `${label} · ${n}` : prefix + plural(n, "review", "reviews");
}

/** `flip` is `ar-flip` (mirror) or `ar-turn` (180°), so one path serves both directions. */
export function icon(path: string, size = 16, flip = ""): SVGElement {
  return svg(
    "svg",
    {
      viewBox: "0 0 24 24",
      width: String(size),
      height: String(size),
      "aria-hidden": "true",
      focusable: "false",
      ...(flip ? { class: flip } : {}),
    },
    svg("path", { d: path, fill: "currentColor" }),
  );
}

export const ICONS = {
  chevronLeft: "M16 6l-2-2-8 8 8 8 2-2-6-6z",
  close: "M5 7l2-2 5 5 5-5 2 2-5 5 5 5-2 2-5-5-5 5-2-2 5-5z",
  thumbUp: "M2 9h3v12H2zM6 9l7-8 2 2-1 5h6q3 0 2 3l-4 10H6z",
  play: "M8 5v14l11-7z",
  check: "M3 13l2-2 4 4L19 5l2 2L9 19z",
} as const;

/**
 * Visual rating: five empty shapes with a filled copy clipped to `value / 5` on top. The wrapper
 * carries the accessible label; the shapes are hidden from assistive tech.
 */
export function stars(
  value: number | null,
  options: { size?: number; shape?: StarShape } = {},
): HTMLSpanElement {
  const size = options.size ?? 16;
  const shape = SHAPES[options.shape ?? "star"];
  const rating = value === null ? 0 : Math.min(5, Math.max(0, value));
  const row = (cls: string) =>
    h(
      "span",
      { class: cls, "aria-hidden": "true" },
      [1, 2, 3, 4, 5].map(() => icon(shape, size)),
    );
  const fill = row("ar-stars-fill");
  fill.style.width = `${(rating / 5) * 100}%`;
  return h(
    "span",
    {
      class: "ar-stars",
      part: "stars",
      role: "img",
      "aria-label": ratingLabel(rating.toFixed(rating % 1 ? 1 : 0)),
    },
    row("ar-stars-empty"),
    fill,
  );
}

export function formatDate(
  iso: string,
  locale: string | null = document.documentElement.lang,
): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const options = { dateStyle: "medium", timeZone: "UTC" } as const;
  try {
    return date.toLocaleDateString(locale || "en-US", options);
  } catch {
    return date.toLocaleDateString("en-US", options);
  }
}

/**
 * Keeps Tab inside a modal. From the last node (or with nothing focused) Tab wraps to the first;
 * Shift+Tab does the reverse.
 */
export function wrapTab(
  event: KeyboardEvent,
  nodes: readonly HTMLElement[],
  active: Element | null,
): void {
  const edge = nodes[event.shiftKey ? 0 : nodes.length - 1];
  if (edge && (!active || active === edge)) {
    event.preventDefault();
    nodes[event.shiftKey ? nodes.length - 1 : 0]?.focus();
  }
}

/** The focused element inside a shadow root. Some DOMs throw when the page focus is detached. */
export function activeIn(root: ShadowRoot): Element | null {
  try {
    return root.activeElement;
  } catch {
    return null;
  }
}

export function plural(n: number, one: string, other: string): string {
  return `${n.toLocaleString("en-US")} ${n === 1 ? one : other}`;
}

/** A BCP-47 tag the API accepts (`normalizeLanguageTag` in src/domain/locales.ts), else null. */
export function languageTag(value: string | null | undefined): string | null {
  const tag = value?.trim().replaceAll("_", "-") ?? "";
  return /^[A-Za-z]{2}(?:-[A-Za-z0-9]{1,8})*$/.test(tag) && tag.length <= 35 ? tag : null;
}

/** `lang`, plus `dir` (rtl for Arabic and Hebrew), for text in this language. */
export function langDir(tag: string): { lang: string; dir: "rtl" | "ltr" } {
  return { lang: tag, dir: widgetDirection(tag.split("-")[0]!.toLowerCase()) };
}

/** "French" for "fr", in English like the rest of the element chrome. Falls back to the tag. */
export function languageName(tag: string): string {
  try {
    return new Intl.DisplayNames(["en"], { type: "language" }).of(tag) ?? tag;
  } catch {
    return tag;
  }
}
