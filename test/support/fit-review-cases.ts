import type { FitSignal } from "../../src/domain/fit-evidence.ts";

// Synthetic review cases collected independently after the initial fit evaluation.
// Multiple signals can be valid. No signal means abstain, including retracted or sensitive text.
export const fitReviewCases: readonly (readonly [string, readonly FitSignal[]])[] = [
  ["It is narrow only in the heel.", ["narrow"]],
  ["The packaging was slim and too narrow for the gift bag.", []],
  ["My feet are average but these shoes run narrow.", ["narrow"]],
  ["They feel wide in the heel but the toe box is narrow.", ["wide", "narrow"]],
  ["The wide fit is perfect.", []],
  ["I read the comments. They said it was narrow. It is not.", []],
  ["Runs narrow. Actually, I meant the old pair.", []],
  ["I ordered the wrong size. These are narrow.", []],
  ["The checkout was smooth and the box was narrow.", []],
  ["The soles are long and narrow.", []],
  ["The toe box is too narrow for my wide feet.", ["narrow"]],
  ["The width is perfect but too tight across my toes.", ["standard", "narrow"]],
  ["I wore the old pair. They run narrow.", []],
  ["I bought the narrow fit. It feels wide.", ["wide"]],
  ["Too narrow? No, they fit perfectly.", []],
  ["These boots are narrow enough for my feet.", []],
  ["Very wide selection of sizes.", []],
  ["The boots run narrow but not too narrow.", []],
  ["Runs narrow. The only photo is at https://example.com", ["narrow"]],
  ["The toe box is narrow, 123 Main Street is my new address.", []],
  ["The heel is loose. They feel narrow across the front.", ["narrow"]],
];
