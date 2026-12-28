// Storefront IIFE build only: scripts/build.ts resolves `./lazy-forms.ts` to this file. The forms
// ship as `archway-reviews-forms.js` beside the main script (src/forms-entry.ts), which sets
// `window.ArchwayReviewsForms`. It is fetched on the first click that needs a form. A failed
// load is forgotten, so the next click tries again.
//
// A page can clobber both `document.currentScript` and `window.ArchwayReviewsForms` with named
// elements (`<img name="currentScript">`, `<div id="ArchwayReviewsForms">`), so neither is trusted.

import type { FormTransport, FormActions } from "./form-actions.ts";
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
let pending: Promise<void> | null = null;

function load(): Promise<void> {
  if (!src) return Promise.resolve();
  // Completion only signals that callers can recheck their own form method.
  pending ??= new Promise<void>((resolve) => {
    const script = document.createElement("script");
    script.src = src;
    script.async = true;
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

// Keep the element API callable before the first form opens. Only load its implementation
// on use. A stale chunk that lacks the method must not submit anything.
export function formActions(transport: FormTransport): FormActions {
  async function actions() {
    const make = await new Promise<Forms["formActions"]>((resolve, reject) =>
      withForms("formActions", resolve, () => reject(new Error("Forms unavailable"))),
    );
    return make(transport);
  }
  return {
    customQuestions: async (...args) => (await actions()).customQuestions(...args),
    submitReview: async (...args) => (await actions()).submitReview(...args),
    askQuestion: async (...args) => (await actions()).askQuestion(...args),
    uploadReviewMedia: async (...args) => (await actions()).uploadReviewMedia(...args),
  };
}
