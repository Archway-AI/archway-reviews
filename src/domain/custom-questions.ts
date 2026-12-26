import { findForbiddenSignals, isRecord } from "./policy.ts";
import { err, ok, type Result } from "./result.ts";
import {
  choiceListText,
  containsEmail,
  REVIEW_ATTRIBUTE_LIMITS,
  type ReviewAttribute,
} from "./review-attributes.ts";
import { isSafeKey } from "./safe-key.ts";
import { foldForChecks } from "./text-fold.ts";

/**
 * Merchant custom questions (W1-C). A question is neutral by construction: no field can name or
 * gate on the star rating (FTC 16 CFR 465), and every answer attaches to any 1-5 star review.
 */
export const CUSTOM_QUESTION_KINDS = [
  "scale_1_5",
  "single_choice",
  "multi_choice",
  "profile_attribute",
] as const;
export type CustomQuestionKind = (typeof CUSTOM_QUESTION_KINDS)[number];
export type CustomQuestionTarget =
  | {
      readonly scope: "store" | "products";
      readonly variantProductId?: never;
      readonly variantIds?: never;
    }
  | {
      readonly scope: "variants";
      readonly variantProductId: string;
      readonly variantIds: readonly string[];
    };
export type CustomQuestionScope = CustomQuestionTarget["scope"];

/**
 * The key, label and choice limits come from `REVIEW_ATTRIBUTE_LIMITS`, so every answer stored is
 * a row the admin attribute PUT takes back unchanged. A scale answer stores at most two scale
 * labels joined by " – ", 75 characters, within `maxValueLength`.
 */
export const CUSTOM_QUESTION_LIMITS = {
  maxEnabled: 25,
  maxTotal: 100,
  keyPattern: REVIEW_ATTRIBUTE_LIMITS.keyPattern,
  maxLabel: REVIEW_ATTRIBUTE_LIMITS.maxLabelLength,
  maxHelpText: 200,
  maxScaleLabel: 36,
  minOptions: 2,
  maxOptions: 12,
  maxOption: REVIEW_ATTRIBUTE_LIMITS.maxChoiceLength,
  maxSelections: REVIEW_ATTRIBUTE_LIMITS.maxChoices,
  maxSortOrder: 10_000,
  maxProductIds: 500,
  maxVariantIds: 500,
  maxProductId: 512,
} as const;

type QuestionCommon = CustomQuestionTarget & {
  readonly attributeKey: string;
  readonly label: string;
  readonly helpText: string | null;
  readonly required: boolean;
  readonly enabled: boolean;
  readonly sortOrder: number;
  readonly productIds: readonly string[];
};

/** What a merchant defines: the admin JSON minus the stored id and timestamps. */
export type CustomQuestionDefinition =
  | (QuestionCommon & {
      readonly kind: "scale_1_5";
      readonly lowLabel: string;
      readonly midLabel: string;
      readonly highLabel: string;
    })
  | (QuestionCommon & { readonly kind: "single_choice"; readonly options: readonly string[] })
  | (QuestionCommon & {
      readonly kind: "multi_choice";
      readonly options: readonly string[];
      readonly maxSelections: number;
    })
  | (QuestionCommon & {
      readonly kind: "profile_attribute";
      readonly options: readonly string[];
      readonly displayOnReviewCard: boolean;
    });

export type CustomQuestion = CustomQuestionDefinition & {
  readonly id: string;
  readonly createdAt: string;
  readonly updatedAt: string;
};

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** What the storefront sees. */
export type PublicQuestion = DistributiveOmit<
  CustomQuestion,
  | "id"
  | "enabled"
  | "scope"
  | "productIds"
  | "variantProductId"
  | "variantIds"
  | "createdAt"
  | "updatedAt"
>;

export type QuestionIssueCode =
  | "required"
  | "invalid_type"
  | "too_short"
  | "too_long"
  | "invalid_pattern"
  | "unknown_field"
  | "immutable_field"
  | "too_few_options"
  | "too_many_options"
  | "duplicate_option"
  | "out_of_range"
  | "too_many_product_ids"
  | "duplicate_product_id"
  | "too_many_variant_ids"
  | "duplicate_variant_id"
  | "invalid_target_id"
  | "forbidden_signal"
  | "email_not_allowed";

export interface QuestionIssue {
  readonly field: string;
  readonly code: QuestionIssueCode;
}

/** The fields each kind adds to the common ones. Any other field is unknown for that kind. */
const KIND_FIELDS: Readonly<Record<CustomQuestionKind, readonly string[]>> = {
  scale_1_5: ["lowLabel", "midLabel", "highLabel"],
  single_choice: ["options"],
  multi_choice: ["options", "maxSelections"],
  profile_attribute: ["options", "displayOnReviewCard"],
};
const MUTABLE_COMMON_FIELDS = [
  "label",
  "helpText",
  "required",
  "enabled",
  "sortOrder",
  "scope",
  "productIds",
  "variantProductId",
  "variantIds",
];
const IMMUTABLE_FIELDS = new Set(["id", "kind", "attributeKey", "createdAt", "updatedAt"]);

const isKind = (value: unknown): value is CustomQuestionKind =>
  (CUSTOM_QUESTION_KINDS as readonly unknown[]).includes(value);

/** Answers and options match after trimming, ignoring case. */
const optionKey = (text: string): string => text.trim().toLowerCase();

const matchOption = (options: readonly string[], value: string): string | undefined => {
  const key = optionKey(value);
  return options.find((option) => optionKey(option) === key);
};

type Issues = QuestionIssue[];

/** Records an issue; the reader then returns undefined for the field. */
function fail(issues: Issues, field: string, code: QuestionIssueCode): undefined {
  issues.push({ field, code });
  return undefined;
}

function readText(issues: Issues, field: string, raw: unknown, max: number): string | undefined {
  if (raw === undefined) return fail(issues, field, "required");
  if (typeof raw !== "string") return fail(issues, field, "invalid_type");
  if (/\p{Cc}/u.test(raw)) return fail(issues, field, "invalid_pattern");
  const text = raw.trim();
  if (text.length === 0) return fail(issues, field, "too_short");
  if (text.length > max) return fail(issues, field, "too_long");
  if (containsEmail(foldForChecks(text))) return fail(issues, field, "email_not_allowed");
  return text;
}

function readBoolean(issues: Issues, field: string, raw: unknown): boolean | undefined {
  if (typeof raw === "boolean") return raw;
  return fail(issues, field, raw === undefined ? "required" : "invalid_type");
}

function readInt(
  issues: Issues,
  field: string,
  raw: unknown,
  min: number,
  max: number,
): number | undefined {
  if (typeof raw !== "number") return fail(issues, field, "invalid_type");
  if (!Number.isInteger(raw) || raw < min || raw > max) {
    return fail(issues, field, "out_of_range");
  }
  return raw;
}

function readHelpText(issues: Issues, raw: unknown): string | null | undefined {
  if (raw === null || (typeof raw === "string" && raw.trim() === "")) return null;
  return readText(issues, "helpText", raw, CUSTOM_QUESTION_LIMITS.maxHelpText);
}

function readScope(issues: Issues, raw: unknown): CustomQuestionScope | undefined {
  if (raw === "store" || raw === "products" || raw === "variants") return raw;
  return fail(issues, "scope", "invalid_type");
}

function readProductIds(
  issues: Issues,
  raw: unknown,
  scope: CustomQuestionScope | undefined,
): readonly string[] | undefined {
  const field = "productIds";
  if (!Array.isArray(raw)) return fail(issues, field, "invalid_type");
  if (raw.length > CUSTOM_QUESTION_LIMITS.maxProductIds) {
    return fail(issues, field, "too_many_product_ids");
  }
  const before = issues.length;
  const seen = new Set<string>();
  raw.forEach((id: unknown, index) => {
    const at = `${field}[${index}]`;
    if (typeof id !== "string") issues.push({ field: at, code: "invalid_type" });
    else if (id.length === 0) issues.push({ field: at, code: "too_short" });
    else if (id.length > CUSTOM_QUESTION_LIMITS.maxProductId) {
      issues.push({ field: at, code: "too_long" });
    } else if (/\p{Cc}/u.test(id)) issues.push({ field: at, code: "invalid_pattern" });
    else if (seen.has(id)) issues.push({ field: at, code: "duplicate_product_id" });
    else seen.add(id);
  });
  if (scope !== "products" && raw.length > 0) issues.push({ field, code: "too_many_product_ids" });
  if (scope === "products" && raw.length === 0) issues.push({ field, code: "required" });
  return issues.length === before ? (raw as string[]) : undefined;
}

function readVariantTarget(issues: Issues, input: Record<string, unknown>) {
  const { variantProductId, variantIds } = input;
  if (input.scope !== "variants") {
    for (const field of ["variantProductId", "variantIds"]) {
      if (Object.hasOwn(input, field)) issues.push({ field, code: "unknown_field" });
    }
    return {};
  }
  if (typeof variantProductId !== "string" || !isSafeKey(variantProductId))
    issues.push({ field: "variantProductId", code: "invalid_target_id" });
  if (!Array.isArray(variantIds) || variantIds.length === 0)
    return fail(issues, "variantIds", "required");
  if (variantIds.length > CUSTOM_QUESTION_LIMITS.maxVariantIds)
    return fail(issues, "variantIds", "too_many_variant_ids");
  if (variantIds.some((id) => typeof id !== "string" || !isSafeKey(id)))
    return fail(issues, "variantIds", "invalid_target_id");
  if (new Set(variantIds).size !== variantIds.length)
    return fail(issues, "variantIds", "duplicate_variant_id");
  return { variantProductId, variantIds };
}

function readOptions(issues: Issues, raw: unknown): readonly string[] | undefined {
  const field = "options";
  if (raw === undefined) return fail(issues, field, "required");
  if (!Array.isArray(raw)) return fail(issues, field, "invalid_type");
  if (raw.length < CUSTOM_QUESTION_LIMITS.minOptions) {
    return fail(issues, field, "too_few_options");
  }
  if (raw.length > CUSTOM_QUESTION_LIMITS.maxOptions) {
    return fail(issues, field, "too_many_options");
  }
  const before = issues.length;
  const seen = new Set<string>();
  const options = raw.map((item: unknown, index) => {
    const at = `${field}[${index}]`;
    const option = readText(issues, at, item, CUSTOM_QUESTION_LIMITS.maxOption);
    if (option === undefined) return "";
    if (seen.has(optionKey(option))) issues.push({ field: at, code: "duplicate_option" });
    seen.add(optionKey(option));
    return option;
  });
  return issues.length === before ? options : undefined;
}

/** Per kind: read the kind's own fields from the merged input. */
const KIND_READERS: {
  readonly [K in CustomQuestionKind]: (
    issues: Issues,
    input: Record<string, unknown>,
  ) => Record<string, unknown>;
} = {
  scale_1_5: (issues, input) => ({
    lowLabel: readText(issues, "lowLabel", input.lowLabel, CUSTOM_QUESTION_LIMITS.maxScaleLabel),
    midLabel: readText(issues, "midLabel", input.midLabel, CUSTOM_QUESTION_LIMITS.maxScaleLabel),
    highLabel: readText(issues, "highLabel", input.highLabel, CUSTOM_QUESTION_LIMITS.maxScaleLabel),
  }),
  single_choice: (issues, input) => ({ options: readOptions(issues, input.options) }),
  multi_choice: (issues, input) => {
    const options = readOptions(issues, input.options);
    const max = Math.min(
      CUSTOM_QUESTION_LIMITS.maxSelections,
      options?.length ?? CUSTOM_QUESTION_LIMITS.maxSelections,
    );
    const raw = input.maxSelections ?? (options ? max : undefined);
    return {
      options,
      maxSelections: raw === undefined ? undefined : readInt(issues, "maxSelections", raw, 1, max),
    };
  },
  profile_attribute: (issues, input) => ({
    options: readOptions(issues, input.options),
    displayOnReviewCard: readBoolean(
      issues,
      "displayOnReviewCard",
      input.displayOnReviewCard ?? false,
    ),
  }),
};

/** Paths of the merchant text that names the star rating or a stand-in for it. */
function lintSignals(question: Record<string, unknown>): Issues {
  const text: Record<string, unknown> = {};
  for (const field of ["attributeKey", "label", "helpText", "lowLabel", "midLabel", "highLabel"]) {
    const value = question[field];
    if (typeof value === "string") text[field] = foldForChecks(value);
  }
  if (Array.isArray(question.options)) {
    text.options = question.options.map((option: string) => foldForChecks(option));
  }
  return findForbiddenSignals(text).map((field) => ({ field, code: "forbidden_signal" }));
}

/** Validates a whole definition (create input with defaults, or a stored one with a patch). */
function readDefinition(
  issues: Issues,
  kind: CustomQuestionKind,
  attributeKey: string,
  input: Record<string, unknown>,
): Result<CustomQuestionDefinition, readonly QuestionIssue[]> {
  const scope = readScope(issues, input.scope);
  const question: Record<string, unknown> = {
    attributeKey,
    kind,
    label: readText(issues, "label", input.label, CUSTOM_QUESTION_LIMITS.maxLabel),
    helpText: readHelpText(issues, input.helpText),
    required: readBoolean(issues, "required", input.required),
    enabled: readBoolean(issues, "enabled", input.enabled),
    sortOrder: readInt(
      issues,
      "sortOrder",
      input.sortOrder,
      0,
      CUSTOM_QUESTION_LIMITS.maxSortOrder,
    ),
    scope,
    productIds: readProductIds(issues, input.productIds, scope),
    ...readVariantTarget(issues, input),
    ...KIND_READERS[kind](issues, input),
  };
  issues.push(...lintSignals(question));
  // Every reader that returns undefined records an issue, so no issues means every field is set.
  return issues.length > 0 ? err(issues) : ok(question as unknown as CustomQuestionDefinition);
}

const CREATE_DEFAULTS = {
  helpText: null,
  required: false,
  enabled: true,
  sortOrder: 0,
  scope: "store",
  productIds: [],
} as const;

/** Parses a create body. Unknown fields are refused, so no gating field (`minRating`) gets in. */
export function parseCustomQuestionCreate(
  raw: unknown,
): Result<CustomQuestionDefinition, readonly QuestionIssue[]> {
  if (!isRecord(raw)) return err([{ field: "body", code: "invalid_type" }]);
  const issues: Issues = [];
  const kind = isKind(raw.kind) ? raw.kind : undefined;
  if (!kind)
    issues.push({ field: "kind", code: raw.kind === undefined ? "required" : "invalid_type" });
  const allowed = new Set([
    "kind",
    "attributeKey",
    ...MUTABLE_COMMON_FIELDS,
    ...(kind ? KIND_FIELDS[kind] : Object.values(KIND_FIELDS).flat()),
  ]);
  for (const field of Object.keys(raw)) {
    if (!allowed.has(field)) issues.push({ field, code: "unknown_field" });
  }
  let attributeKey: string | undefined;
  if (raw.attributeKey === undefined) issues.push({ field: "attributeKey", code: "required" });
  else if (typeof raw.attributeKey !== "string") {
    issues.push({ field: "attributeKey", code: "invalid_type" });
  } else if (!CUSTOM_QUESTION_LIMITS.keyPattern.test(raw.attributeKey)) {
    issues.push({ field: "attributeKey", code: "invalid_pattern" });
  } else attributeKey = raw.attributeKey;
  if (!kind) return err(issues);
  return readDefinition(issues, kind, attributeKey ?? "", { ...CREATE_DEFAULTS, ...raw });
}

/**
 * Applies a patch to a stored definition and validates the result as a whole. `kind`,
 * `attributeKey`, `id` and the timestamps never change. Switching to store scope without naming
 * `productIds` clears them.
 */
export function parseCustomQuestionPatch(
  existing: CustomQuestionDefinition,
  raw: unknown,
): Result<CustomQuestionDefinition, readonly QuestionIssue[]> {
  if (!isRecord(raw)) return err([{ field: "body", code: "invalid_type" }]);
  const issues: Issues = [];
  const mutable = new Set([...MUTABLE_COMMON_FIELDS, ...KIND_FIELDS[existing.kind]]);
  const input: Record<string, unknown> = { ...existing };
  for (const [field, value] of Object.entries(raw)) {
    if (IMMUTABLE_FIELDS.has(field)) issues.push({ field, code: "immutable_field" });
    else if (!mutable.has(field)) issues.push({ field, code: "unknown_field" });
    else input[field] = value;
  }
  if ((raw.scope === "store" || raw.scope === "variants") && raw.productIds === undefined)
    input.productIds = [];
  if (existing.scope === "variants" && input.scope !== "variants") {
    if (!Object.hasOwn(raw, "variantProductId")) delete input.variantProductId;
    if (!Object.hasOwn(raw, "variantIds")) delete input.variantIds;
  }
  return readDefinition(issues, existing.kind, existing.attributeKey, input);
}

export type QuestionLimitReason = "too_many_questions" | "too_many_active_questions";

/** Refuses a change that would pass 100 questions or 25 enabled ones. */
export function questionLimitReason(
  current: { readonly total: number; readonly enabled: number },
  change: { readonly addsQuestion: boolean; readonly enablesQuestion: boolean },
): QuestionLimitReason | null {
  if (change.addsQuestion && current.total >= CUSTOM_QUESTION_LIMITS.maxTotal) {
    return "too_many_questions";
  }
  if (change.enablesQuestion && current.enabled >= CUSTOM_QUESTION_LIMITS.maxEnabled) {
    return "too_many_active_questions";
  }
  return null;
}

/** Variant questions need unambiguous purchase evidence from a signed order. */
export function isApplicable(
  question: CustomQuestionDefinition,
  productId: string | null,
  purchasedVariantId?: string,
): boolean {
  if (!question.enabled) return false;
  if (question.scope === "store") return true;
  if (question.scope === "products")
    return productId !== null && question.productIds.includes(productId);
  return (
    question.variantProductId === productId &&
    purchasedVariantId !== undefined &&
    question.variantIds.includes(purchasedVariantId)
  );
}

/**
 * Occupied keys stay editable when applicable. Other rows (including hidden
 * answers) consume capacity. Give free slots to required questions first,
 * breaking ties by merchant display order. Never evict a saved answer.
 */
export function questionsForReview(
  definitions: readonly CustomQuestion[],
  productId: string | null,
  variantId?: string,
  storedKeys: readonly string[] = [],
) {
  const eligible = definitions.filter((question) => isApplicable(question, productId, variantId));
  if (storedKeys.length === 0 && eligible.length <= REVIEW_ATTRIBUTE_LIMITS.maxCount)
    return { questions: eligible, otherRows: 0 };
  const occupied = new Set(storedKeys);
  const otherRows = occupied.size - eligible.filter((q) => occupied.has(q.attributeKey)).length;
  if (eligible.length + otherRows <= REVIEW_ATTRIBUTE_LIMITS.maxCount)
    return { questions: eligible, otherRows };
  for (const required of [true, false]) {
    for (const question of eligible) {
      if (occupied.size >= REVIEW_ATTRIBUTE_LIMITS.maxCount) break;
      if (question.required === required) occupied.add(question.attributeKey);
    }
  }
  return { questions: eligible.filter((q) => occupied.has(q.attributeKey)), otherRows };
}

export function toPublicQuestion(question: CustomQuestion): PublicQuestion {
  const {
    id: _id,
    enabled: _enabled,
    scope: _scope,
    productIds: _productIds,
    variantProductId: _variantProductId,
    variantIds: _variantIds,
    createdAt: _createdAt,
    updatedAt: _updatedAt,
    ...shown
  } = question;
  return shown as PublicQuestion;
}

/** `value_text` for a scale answer: 1 low, 2 low – mid, 3 mid, 4 mid – high, 5 high. */
export function scaleValueText(
  question: Extract<CustomQuestionDefinition, { kind: "scale_1_5" }>,
  value: number,
): string {
  const { lowLabel: low, midLabel: mid, highLabel: high } = question;
  return [low, `${low} – ${mid}`, mid, `${mid} – ${high}`, high][value - 1] ?? mid;
}

export type AnswerErrorCode =
  | "unknown_attribute_key"
  | "invalid_option"
  | "scale_out_of_range"
  | "invalid_value_type"
  | "too_many_selections"
  | "duplicate_selection"
  | "required_answer_missing"
  | "too_many_answers";

export interface AnswerError {
  /** `*` for `too_many_answers`, which is about the review, not one key. */
  readonly attributeKey: string;
  readonly code: AnswerErrorCode;
}

function readAnswer(
  question: CustomQuestionDefinition,
  value: unknown,
): ReviewAttribute | AnswerErrorCode {
  const stored = { attributeKey: question.attributeKey, attributeLabel: question.label };
  switch (question.kind) {
    case "scale_1_5":
      if (typeof value !== "number") return "invalid_value_type";
      if (!Number.isInteger(value) || value < 1 || value > 5) return "scale_out_of_range";
      return { ...stored, valueText: scaleValueText(question, value), numericScale: value };
    case "single_choice":
    case "profile_attribute": {
      if (typeof value !== "string") return "invalid_value_type";
      const option = matchOption(question.options, value);
      return option === undefined ? "invalid_option" : { ...stored, valueText: option };
    }
    case "multi_choice": {
      if (!Array.isArray(value) || value.length === 0) return "invalid_value_type";
      if (value.length > question.maxSelections) return "too_many_selections";
      const picked = new Set<string>();
      for (const item of value as unknown[]) {
        if (typeof item !== "string") return "invalid_value_type";
        const option = matchOption(question.options, item);
        if (option === undefined) return "invalid_option";
        if (picked.has(option)) return "duplicate_selection";
        picked.add(option);
      }
      const inOrder = question.options.filter((option) => picked.has(option));
      return { ...stored, valueText: choiceListText(inOrder) };
    }
  }
}

/**
 * Turns a buyer's answers into `review_attribute` rows. `applicable` is every question asked on
 * the review's product. `otherRows` counts the review's rows outside the questions asked, which
 * a submit keeps, so the review never passes the 10-row cap. The star rating is never an input.
 */
export function parseAnswers(
  applicable: readonly CustomQuestionDefinition[],
  answers: Readonly<Record<string, unknown>>,
  otherRows: number,
): Result<ReviewAttribute[], readonly AnswerError[]> {
  const keys = Object.keys(answers);
  const tooMany: AnswerError = { attributeKey: "*", code: "too_many_answers" };
  if (keys.length + otherRows > REVIEW_ATTRIBUTE_LIMITS.maxCount) return err([tooMany]);
  const asked = new Set(applicable.map((question) => question.attributeKey));
  const errors: AnswerError[] = keys
    .filter((key) => !asked.has(key))
    .map((attributeKey) => ({ attributeKey, code: "unknown_attribute_key" }));
  const rows: ReviewAttribute[] = [];
  for (const question of applicable) {
    const { attributeKey } = question;
    if (!Object.hasOwn(answers, attributeKey)) {
      if (question.required) errors.push({ attributeKey, code: "required_answer_missing" });
      continue;
    }
    const row = readAnswer(question, answers[attributeKey]);
    if (typeof row === "string") errors.push({ attributeKey, code: row });
    else rows.push(row);
  }
  return errors.length > 0 ? err(errors) : ok(rows);
}

/** Published answers for one product, grouped by key and stored value. */
export interface AttributeValueCount {
  readonly attributeKey: string;
  readonly valueText: string;
  readonly numericScale: number | null;
  readonly count: number;
}

export interface OptionCount {
  readonly option: string;
  readonly count: number;
  readonly percent: number;
}

export type AttributeRollup =
  | {
      readonly attributeKey: string;
      readonly label: string;
      readonly kind: "scale_1_5";
      readonly scaleLabels: { readonly low: string; readonly mid: string; readonly high: string };
      readonly totalResponses: number;
      readonly averageScale: number | null;
      readonly scaleHistogram: readonly [number, number, number, number, number];
    }
  | {
      readonly attributeKey: string;
      readonly label: string;
      readonly kind: "single_choice" | "multi_choice" | "profile_attribute";
      readonly options: readonly string[];
      readonly totalResponses: number;
      readonly optionCounts: readonly OptionCount[];
      readonly displayOnReviewCard?: boolean;
    };

function selectedOptions(question: CustomQuestionDefinition, valueText: string): Set<string> {
  if (question.kind === "scale_1_5") return new Set();
  if (question.kind !== "multi_choice") {
    const option = matchOption(question.options, valueText);
    return new Set(option === undefined ? [] : [option]);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(valueText);
  } catch {
    return new Set();
  }
  if (!Array.isArray(parsed)) return new Set();
  const picked = new Set<string>();
  for (const item of parsed as unknown[]) {
    const option = typeof item === "string" ? matchOption(question.options, item) : undefined;
    if (option !== undefined) picked.add(option);
  }
  return picked;
}

/**
 * One rollup per question, in the order given, zero responses included. Values that are no
 * longer among a question's options are ignored.
 */
export function buildAttributeRollups(
  questions: readonly CustomQuestionDefinition[],
  counts: readonly AttributeValueCount[],
): AttributeRollup[] {
  const byKey = new Map<string, AttributeValueCount[]>();
  for (const row of counts)
    byKey.set(row.attributeKey, [...(byKey.get(row.attributeKey) ?? []), row]);
  return questions.map((question): AttributeRollup => {
    const rows = byKey.get(question.attributeKey) ?? [];
    const { attributeKey, label } = question;
    if (question.kind === "scale_1_5") {
      const histogram = [1, 2, 3, 4, 5].map((scale) =>
        rows.reduce((sum, row) => (row.numericScale === scale ? sum + row.count : sum), 0),
      ) as [number, number, number, number, number];
      const total = histogram.reduce((sum, n) => sum + n, 0);
      const points = histogram.reduce((sum, n, index) => sum + n * (index + 1), 0);
      return {
        attributeKey,
        label,
        kind: question.kind,
        scaleLabels: { low: question.lowLabel, mid: question.midLabel, high: question.highLabel },
        totalResponses: total,
        averageScale: total === 0 ? null : Math.round((points / total) * 100) / 100,
        scaleHistogram: histogram,
      };
    }
    const optionTotals = new Map(question.options.map((option) => [option, 0]));
    let total = 0;
    for (const { valueText, count } of rows) {
      const picked = selectedOptions(question, valueText);
      if (picked.size === 0) continue;
      total += count;
      for (const option of picked)
        optionTotals.set(option, (optionTotals.get(option) ?? 0) + count);
    }
    return {
      attributeKey,
      label,
      kind: question.kind,
      options: question.options,
      totalResponses: total,
      optionCounts: question.options.map((option) => {
        const count = optionTotals.get(option) ?? 0;
        return { option, count, percent: total === 0 ? 0 : Math.round((100 * count) / total) };
      }),
      ...(question.kind === "profile_attribute"
        ? { displayOnReviewCard: question.displayOnReviewCard }
        : {}),
    };
  });
}
