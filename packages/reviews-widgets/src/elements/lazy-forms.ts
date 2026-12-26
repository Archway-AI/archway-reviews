// The shopper forms (Write a review, Ask a question). Here they are bundled in, so the ESM build,
// the showcase and the tests open them at once. The storefront IIFE build swaps this module for
// lazy-forms-remote.ts, which loads them from a sibling script on first use, so the main script
// stays inside its gzip budget.

import { openAskQuestion } from "./ask-question.ts";
import { openWriteReview } from "./write-review.ts";

export interface Forms {
  readonly openWriteReview: typeof openWriteReview;
  readonly openAskQuestion: typeof openAskQuestion;
}

declare global {
  interface Window {
    /**
     * Set by the `archway-reviews-forms.js` chunk (src/forms-entry.ts). `unknown`, because a page
     * element with this id or name can stand in for it.
     */
    ArchwayReviewsForms?: unknown;
  }
}

export const FORMS: Forms = { openWriteReview, openAskQuestion };

/** Runs `use` with the forms: at once here, or after the chunk loads (else `failed`). */
export function withForms(use: (forms: Forms) => void, _failed: () => void): void {
  use(FORMS);
}
