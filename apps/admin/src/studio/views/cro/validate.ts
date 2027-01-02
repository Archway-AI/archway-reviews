import {
  isCheckoutBlockSpec,
  isCheckoutExperiment,
  isRatingBannerLabel,
  MAX_STATIC_CHECKOUT_BLOCKS,
} from "../../../../../../src/domain/checkout-cro-spec.ts";
import type {
  CheckoutCroBlockSpec,
  CheckoutCroConfig,
  CheckoutCroExperimentConfig,
} from "../../../../../../src/domain/reviews-profile.ts";
import { isExperimentSlot } from "./model.ts";

/**
 * Plain-English field errors for the editor, keyed by field path (`title`, `items.0.title`,
 * `variants.1.weight`). They mirror the rules in checkout-cro-spec.ts, and each check ends with
 * that module's own test, so a value the spec rejects never looks valid here. `form` holds a
 * problem that no single field explains. The server plan stays the final authority.
 */
export type FieldErrors = Readonly<Record<string, string>>;

const EMAIL = /[\w.%+-]+@[\w.-]+\.[a-z]{2,}/i;
const HEX_COLOR = /^#[0-9A-Fa-f]{6}$/;
const SLUG_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export const SLUG_HINT = "Use letters, numbers, - and _ only, starting with a letter or number.";

function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if ((code < 32 && code !== 9 && code !== 10 && code !== 13) || code === 127) return true;
  }
  return false;
}

function textProblem(value: string | undefined, min: number, max: number): string | null {
  const text = (value ?? "").trim();
  if (text.length < min) return "Required.";
  if (text.length > max) return `Use ${max} characters or fewer.`;
  if (hasControlChars(text)) return "Remove hidden control characters.";
  if (EMAIL.test(text)) return "Remove the email address.";
  return null;
}

function intProblem(value: number, min: number, max: number): string | null {
  return Number.isInteger(value) && value >= min && value <= max
    ? null
    : `Enter a whole number from ${min.toLocaleString("en-US")} to ${max.toLocaleString("en-US")}.`;
}

function hexProblem(value: string | undefined): string | null {
  return value !== undefined && HEX_COLOR.test(value) ? null : "Use a color like #C8892B.";
}

function httpsProblem(value: string): string | null {
  const url = URL.parse(value);
  return url && url.protocol === "https:" && !value.includes("#") && url.username === ""
    ? null
    : "Use an https:// image address.";
}

function collect(entries: readonly (readonly [string, string | null])[]): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const [key, problem] of entries) if (problem) errors[key] = problem;
  return errors;
}

function fieldProblems(block: CheckoutCroBlockSpec): Record<string, string> {
  switch (block.type) {
    case "rating_banner":
      return collect([
        [
          "labelTemplate",
          textProblem(block.labelTemplate, 1, 120) ??
            (isRatingBannerLabel(block.labelTemplate.trim())
              ? null
              : "Include {count}, and no digits. Use {score} to show the rating."),
        ],
        ["starColor", hexProblem(block.starColor)],
        ["backgroundColor", hexProblem(block.backgroundColor)],
        ["minReviewsToShow", intProblem(block.minReviewsToShow, 1, 100_000)],
        [
          "countFloorStep",
          block.countFloorStep === undefined ? null : intProblem(block.countFloorStep, 10, 100_000),
        ],
        [
          "backgroundEndColor",
          block.backgroundEndColor === undefined ? null : hexProblem(block.backgroundEndColor),
        ],
        ["borderColor", block.borderColor === undefined ? null : hexProblem(block.borderColor)],
        ["textColor", block.textColor === undefined ? null : hexProblem(block.textColor)],
      ]);
    case "trust_grid":
      return collect([
        ["heading", block.heading === undefined ? null : textProblem(block.heading, 1, 80)],
        ["items", block.items.length >= 2 && block.items.length <= 6 ? null : "Add 2 to 6 items."],
        ...block.items.flatMap((item, i) => [
          [`items.${i}.title`, textProblem(item.title, 1, 60)] as const,
          [`items.${i}.subtitle`, textProblem(item.subtitle, 1, 120)] as const,
          ...(typeof item.icon === "string"
            ? []
            : ([
                [`items.${i}.iconUrl`, httpsProblem(item.icon.url)],
                [`items.${i}.iconAlt`, textProblem(item.icon.alt, 1, 60)],
              ] as const)),
        ]),
      ]);
    case "quote_card":
      return collect([
        ["heading", block.heading === undefined ? null : textProblem(block.heading, 1, 80)],
        ["maxBodyChars", intProblem(block.maxBodyChars, 40, 280)],
        [
          "backgroundColor",
          block.backgroundColor === undefined ? null : hexProblem(block.backgroundColor),
        ],
        ["borderColor", block.borderColor === undefined ? null : hexProblem(block.borderColor)],
        ["textColor", block.textColor === undefined ? null : hexProblem(block.textColor)],
      ]);
    case "callout_banner":
      return collect([
        ["title", textProblem(block.title, 1, 80)],
        ["body", textProblem(block.body, 1, 240)],
      ]);
    case "control_holdout":
      return {};
  }
}

const FORM_PROBLEM = "Something in this block is not valid. Check each field.";

export function blockErrors(block: CheckoutCroBlockSpec): FieldErrors {
  const errors = fieldProblems(block);
  if (Object.keys(errors).length === 0 && !isCheckoutBlockSpec(block)) errors.form = FORM_PROBLEM;
  return errors;
}

export function blockCountProblem(config: CheckoutCroConfig): string | null {
  return config.blocks.length > MAX_STATIC_CHECKOUT_BLOCKS
    ? `Use at most ${MAX_STATIC_CHECKOUT_BLOCKS} blocks. Delete one to continue.`
    : null;
}

export function weightTotal(experiment: CheckoutCroExperimentConfig): number {
  return experiment.variants.reduce(
    (sum, v) => sum + (Number.isFinite(v.weight) ? v.weight : 0),
    0,
  );
}

/** `takenIds` are the ids of every other experiment, so a new id must not clash with one. */
export function experimentErrors(
  experiment: CheckoutCroExperimentConfig,
  takenIds: readonly string[],
): FieldErrors {
  const keys = experiment.variants.map((v) => v.variantKey);
  const total = weightTotal(experiment);
  const errors = collect([
    ["name", textProblem(experiment.name, 1, 120)],
    [
      "slot",
      isExperimentSlot(experiment.slot)
        ? null
        : "Experiments cannot run on the Thank You or Order Status pages. Choose a pre-purchase slot, or use a static block.",
    ],
    [
      "experimentId",
      !SLUG_ID.test(experiment.experimentId)
        ? SLUG_HINT
        : takenIds.includes(experiment.experimentId)
          ? "Another experiment already uses this ID."
          : null,
    ],
    [
      "variants",
      experiment.variants.length < 1 || experiment.variants.length > 6
        ? "Add 1 to 6 variants."
        : total !== 100
          ? `Weights add up to ${total}. They must add up to 100.`
          : null,
    ],
    ...experiment.variants.flatMap((v, i) => [
      [
        `variants.${i}.variantKey`,
        !SLUG_ID.test(v.variantKey)
          ? SLUG_HINT
          : keys.indexOf(v.variantKey) !== i
            ? "Another variant already uses this key."
            : null,
      ] as const,
      [`variants.${i}.weight`, intProblem(v.weight, 1, 100)] as const,
      [
        `variants.${i}.blocks`,
        v.blocks.length < 1 || v.blocks.length > 4
          ? "Choose what this variant shows."
          : v.blocks.every((b) => isCheckoutBlockSpec(b.block))
            ? null
            : "This block is not valid. Fix it on the Blocks tab, then choose it again.",
      ] as const,
    ]),
  ]);
  if (Object.keys(errors).length === 0 && !isCheckoutExperiment(experiment))
    errors.form = "Something in this experiment is not valid. Check each field.";
  return errors;
}

export function hasFieldErrors(errors: FieldErrors): boolean {
  return Object.keys(errors).length > 0;
}
