// Entry for `archway-reviews-forms.js`: the review, question and report forms,
// loaded by the storefront script on the first click that needs one (see
// src/elements/lazy-forms-remote.ts).

import { FORMS } from "./elements/lazy-forms.ts";

// Always set: an element with id `ArchwayReviewsForms` would otherwise block the forms.
window.ArchwayReviewsForms = FORMS;
