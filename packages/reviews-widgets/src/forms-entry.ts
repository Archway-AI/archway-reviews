// Entry for `archway-reviews-forms.js`: the Write-a-Review modal and the Ask-a-Question form,
// loaded by the storefront script on the first click that needs one (see
// src/elements/lazy-forms-remote.ts).

import { FORMS } from "./elements/lazy-forms.ts";

// Always set: an element with id `ArchwayReviewsForms` would otherwise block the forms.
window.ArchwayReviewsForms = FORMS;
