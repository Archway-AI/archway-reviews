// The shopper forms (Write a review, Ask a question, Report). Here they are bundled in, so the ESM build,
// the showcase and the tests open them at once. The storefront IIFE build swaps this module for
// lazy-forms-remote.ts, which loads them from a sibling script on first use, so the main script
// stays inside its gzip budget.

import { formActions } from "./form-actions.ts";
import { openAskQuestion } from "./ask-question.ts";
import { openReport } from "./report.ts";
import { openWriteReview } from "./write-review.ts";

export interface Forms {
  readonly formActions: typeof formActions;
  readonly openWriteReview: typeof openWriteReview;
  readonly openAskQuestion: typeof openAskQuestion;
  readonly openReport: typeof openReport;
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

export const FORMS: Forms = { formActions, openWriteReview, openAskQuestion, openReport };

/** Runs `use` with the forms: at once here, or after the chunk loads (else `failed`). */
export function withForms<K extends keyof Forms>(
  name: K,
  use: (open: Forms[K]) => void,
  _failed: () => void,
): void {
  use(FORMS[name]);
}
