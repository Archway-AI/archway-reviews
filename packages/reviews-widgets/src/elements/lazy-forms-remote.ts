// Storefront IIFE build only: scripts/build.ts resolves `./lazy-forms.ts` to this file. The forms
// ship as `archway-reviews-forms.js` beside the main script (src/forms-entry.ts), which sets
// `window.ArchwayReviewsForms`. It is fetched on the first click that needs a form. A failed
// load is forgotten, so the next click tries again.

import type { Forms } from "./lazy-forms.ts";

export const FORMS_SCRIPT = "archway-reviews-forms.js";

// Read while the main script runs: `currentScript` is null once it has finished.
const base = (document.currentScript as HTMLScriptElement | null)?.src ?? "";
let pending: Promise<Forms> | null = null;

function load(): Promise<Forms> {
  pending ??= new Promise<Forms>((resolve, reject) => {
    const fail = () => {
      pending = null;
      reject(new Error("The forms could not load"));
    };
    if (!base) return fail();
    const script = document.createElement("script");
    script.src = new URL(FORMS_SCRIPT, base).href;
    script.async = true;
    script.onload = () => {
      const forms = window.ArchwayReviewsForms;
      if (forms) resolve(forms);
      else fail();
    };
    script.onerror = () => {
      script.remove();
      fail();
    };
    document.head.append(script);
  });
  return pending;
}

export function withForms(use: (forms: Forms) => void, failed: () => void): void {
  const ready = window.ArchwayReviewsForms;
  if (ready) use(ready);
  else load().then(use, failed);
}
