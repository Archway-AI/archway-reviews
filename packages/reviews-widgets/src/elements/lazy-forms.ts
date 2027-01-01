// The on-demand code: the shopper forms (Write a review, Ask a question, Report), the media
// lightbox and the opt-in client JSON-LD. Here they are bundled in, so the ESM build, the showcase
// and the tests use them at once. The storefront IIFE build swaps this module for
// lazy-forms-remote.ts, which loads them from a sibling script on first use, so the main script
// stays inside its gzip budget.

import { openAskQuestion } from "./ask-question.ts";
import { reviewsJsonLd } from "./jsonld.ts";
import {
  ArchwayMediaLightbox,
  LIGHTBOX_TAG,
  openLightbox,
  type LightboxOptions,
} from "./lightbox.ts";
import type { MediaItem } from "./types.ts";
import { openReport } from "./report.ts";
import { openWriteReview } from "./write-review.ts";

export interface Forms {
  readonly openWriteReview: typeof openWriteReview;
  readonly openAskQuestion: typeof openAskQuestion;
  readonly openReport: typeof openReport;
  readonly reviewsJsonLd: typeof reviewsJsonLd;
  readonly openLightbox: typeof openLightbox;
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

export const FORMS: Forms = {
  openWriteReview,
  openAskQuestion,
  openReport,
  reviewsJsonLd,
  openLightbox,
};

/** Elements defined with the rest. The storefront script leaves the lightbox to the chunk. */
export const LAZY_ELEMENTS: readonly (readonly [string, CustomElementConstructor])[] = [
  [LIGHTBOX_TAG, ArchwayMediaLightbox],
];

/** Opens the shared media lightbox: at once here, after the chunk loads in the storefront script. */
export function showLightbox(
  items: readonly MediaItem[],
  index: number,
  options?: LightboxOptions,
): void {
  openLightbox(items, index, options);
}

/** Runs `use` with the forms: at once here, or after the chunk loads (else `failed`). */
export function withForms<K extends keyof Forms>(
  name: K,
  use: (open: Forms[K]) => void,
  _failed: () => void,
): void {
  use(FORMS[name]);
}
