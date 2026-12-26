// Storefront IIFE build only: scripts/build.ts resolves `./lazy-forms.ts` to this file. The forms
// ship as `archway-reviews-forms.js` beside the main script (src/forms-entry.ts), which sets
// `window.ArchwayReviewsForms`. It is fetched on the first click that needs a form. A failed
// load is forgotten, so the next click tries again.
//
// A page can clobber both `document.currentScript` and `window.ArchwayReviewsForms` with named
// elements (`<img name="currentScript">`, `<div id="ArchwayReviewsForms">`), so neither is trusted.

import type { Forms } from "./lazy-forms.ts";

export const FORMS_SCRIPT = "archway-reviews-forms.js";

/**
 * The chunk's URL beside the running script, or "" when that script is not a real `<script>` of
 * this document, or the URL is neither https nor same-origin.
 */
function chunkUrl(): string {
  const cur = document.currentScript;
  if (!(cur instanceof HTMLScriptElement) || cur.ownerDocument !== document) return "";
  try {
    const url = new URL(FORMS_SCRIPT, cur.src);
    return url.protocol === "https:" || url.origin === location.origin ? url.href : "";
  } catch {
    return "";
  }
}

// Read while the main script runs: `currentScript` is null once it has finished.
const src = chunkUrl();
let pending: Promise<Forms> | null = null;

function isFormsApi(v: unknown): v is Forms {
  return (
    v !== null &&
    typeof v === "object" &&
    typeof (v as Partial<Forms>).openWriteReview === "function" &&
    typeof (v as Partial<Forms>).openAskQuestion === "function"
  );
}

function load(): Promise<Forms> {
  if (!src) return Promise.reject(new Error("The forms script has no trusted location"));
  pending ??= new Promise<Forms>((resolve, reject) => {
    const fail = () => {
      pending = null;
      reject(new Error("The forms could not load"));
    };
    const script = document.createElement("script");
    script.src = src;
    script.async = true;
    script.addEventListener(
      "load",
      () => {
        const forms = window.ArchwayReviewsForms;
        if (isFormsApi(forms)) resolve(forms);
        else fail();
      },
      { once: true },
    );
    script.addEventListener(
      "error",
      () => {
        script.remove();
        fail();
      },
      { once: true },
    );
    document.head.append(script);
  });
  return pending;
}

export function withForms(use: (forms: Forms) => void, failed: () => void): void {
  const ready = window.ArchwayReviewsForms;
  if (isFormsApi(ready)) use(ready);
  else load().then(use, failed);
}
