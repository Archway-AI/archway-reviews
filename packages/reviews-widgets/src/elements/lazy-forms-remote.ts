// Storefront IIFE build only: scripts/build.ts resolves `./lazy-forms.ts` to this file. The forms,
// the media lightbox and the client JSON-LD ship as `archway-reviews-forms.js` (src/forms-entry.ts),
// which sets `window.ArchwayReviewsForms`. It is fetched on the first click that needs it. A failed
// load is forgotten, so the next click tries again.
//
// The chunk URL is the page config's `formsUrl` (the Shopify embed writes the theme asset URL),
// else the file beside the running script. The injected script carries the running script's
// `nonce`, so a nonce-based Content-Security-Policy allows it.
//
// A page can clobber both `document.currentScript` and `window.ArchwayReviewsForms` with named
// elements (`<img name="currentScript">`, `<div id="ArchwayReviewsForms">`), so neither is trusted.

import { readPageConfig } from "./base.ts";
import { safeUrl } from "./dom.ts";
import type { Forms } from "./lazy-forms.ts";
import type { LightboxOptions } from "./lightbox.ts";
import type { MediaItem } from "./types.ts";

export const FORMS_SCRIPT = "archway-reviews-forms.js";

/**
 * The chunk's URL beside the running script, or "" when that script is not a real `<script>` of
 * this document, or the URL is neither https nor same-origin.
 */
function chunkUrl(cur: HTMLOrSVGScriptElement | null): string {
  if (!(cur instanceof HTMLScriptElement) || cur.ownerDocument !== document) return "";
  try {
    const { formsUrl } = readPageConfig(document);
    const url = new URL(typeof formsUrl === "string" ? formsUrl : FORMS_SCRIPT, cur.src);
    return url.protocol === "https:" || url.origin === location.origin ? url.href : "";
  } catch {
    return "";
  }
}

// Read while the main script runs: `currentScript` is null once it has finished.
const cur = document.currentScript;
const src = chunkUrl(cur);
const nonce = (cur as HTMLScriptElement | null)?.nonce;
let pending: Promise<void> | null = null;

function load(): Promise<void> {
  if (!src) return Promise.resolve();
  // Completion only signals that callers can recheck their own form method.
  pending ??= new Promise<void>((resolve) => {
    const script = document.createElement("script");
    script.src = src;
    script.async = true;
    if (nonce) script.nonce = nonce;
    const finish = () => {
      clearTimeout(timeout);
      script.remove();
      resolve();
    };
    const timeout = setTimeout(finish, 15_000);
    script.addEventListener("load", finish);
    script.addEventListener("error", finish);
    document.head.append(script);
  }).finally(() => {
    pending = null;
  });
  return pending;
}

function hasForm<K extends keyof Forms>(value: unknown, name: K): value is Pick<Forms, K> {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as Partial<Forms>)[name] === "function"
  );
}

export function withForms<K extends keyof Forms>(
  name: K,
  use: (open: Forms[K]) => void,
  failed: () => void,
): void {
  // A cached chunk may still support writing a review while lacking a newer form.
  const ready = () => {
    const forms = window.ArchwayReviewsForms;
    if (!hasForm(forms, name)) return false;
    use(forms[name]);
    return true;
  };
  if (!ready()) void load().then(() => ready() || failed(), failed);
}

export const LAZY_ELEMENTS: readonly (readonly [string, CustomElementConstructor])[] = [];

/**
 * Opens the lightbox from the chunk. If the chunk cannot load, the photo or video opens in a new
 * tab instead, so the click still shows it. A blocked script usually fails at once, inside the
 * click's user activation, so the browser allows the new tab.
 */
export function showLightbox(
  items: readonly MediaItem[],
  index: number,
  options?: LightboxOptions,
): void {
  const url = safeUrl(items[index]?.media.url, "media");
  withForms(
    "openLightbox",
    (open) => void open(items, index, options),
    () => {
      if (url) open(url, "_blank", "noopener");
    },
  );
}
