import { Badge, Button, Switch } from "@archwayai/ui";
import { useId, useState } from "react";
import { CUSTOM_QUESTION_LIMITS } from "../../../../../../src/domain/custom-questions.ts";
import { isSafeKey } from "../../../../../../src/domain/safe-key.ts";
import {
  type CustomQuestion,
  type CustomQuestionInput,
  type CustomQuestionKind,
  type CustomQuestionPatch,
  ReviewsAdminApiError,
  type ReviewsAdminClient,
} from "../../../client.ts";
import { tenantBlock, useAction, useResource, useStudio, useTenant } from "../../runtime.tsx";
import {
  Empty,
  Field,
  inputClass,
  Mono,
  ResourceView,
  SectionCard,
  useShellDisplay,
} from "../../ui.tsx";

export const QUESTIONS_KEY = "listCustomQuestions";
/** The API refuses a 26th enabled question. */
export const MAX_ENABLED_QUESTIONS = 25;
const MIN_OPTIONS = 2;
const MAX_OPTIONS = 12;
const MAX_SELECTIONS = 5;
const MAX_SORT_ORDER = 10_000;

const KIND_LABELS: Readonly<Record<CustomQuestionKind, string>> = {
  scale_1_5: "Scale from 1 to 5",
  single_choice: "Single choice",
  multi_choice: "Multiple choice",
  profile_attribute: "Reviewer trait",
};

/** The form's working copy of a question. Numbers and lists stay as typed until save. */
export interface QuestionDraft {
  readonly kind: CustomQuestionKind;
  readonly attributeKey: string;
  readonly label: string;
  readonly helpText: string;
  readonly required: boolean;
  readonly enabled: boolean;
  readonly scope: CustomQuestion["scope"];
  readonly variantProductId: string;
  readonly variantIds: string;
  readonly productIds: string;
  readonly lowLabel: string;
  readonly midLabel: string;
  readonly highLabel: string;
  readonly options: readonly string[];
  readonly maxSelections: string;
  readonly displayOnReviewCard: boolean;
}

export function blankDraft(kind: CustomQuestionKind = "scale_1_5", enabled = true): QuestionDraft {
  return {
    kind,
    attributeKey: "",
    label: "",
    helpText: "",
    required: false,
    enabled,
    scope: "store",
    productIds: "",
    variantProductId: "",
    variantIds: "",
    lowLabel: "",
    midLabel: "",
    highLabel: "",
    options: ["", ""],
    maxSelections: "2",
    displayOnReviewCard: false,
  };
}

export interface QuestionTemplate {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly draft: Partial<QuestionDraft> & { readonly kind: CustomQuestionKind };
}

/** None of these name a rating or stars: the API refuses those words (FTC 16 CFR 465). */
export const QUESTION_TEMPLATES: readonly QuestionTemplate[] = [
  {
    id: "apparel-fit",
    title: "Apparel fit",
    description: "A 1 to 5 scale from Runs Small to Runs Large.",
    draft: {
      kind: "scale_1_5",
      attributeKey: "fit",
      label: "Fit",
      helpText: "How did it fit?",
      lowLabel: "Runs Small",
      midLabel: "True to Size",
      highLabel: "Runs Large",
    },
  },
  {
    id: "skin-type",
    title: "Beauty skin type",
    description: "A trait shown on the review card.",
    draft: {
      kind: "profile_attribute",
      attributeKey: "skin-type",
      label: "Skin type",
      helpText: "What is your skin type?",
      options: ["Oily", "Dry", "Combination", "Sensitive", "Normal"],
      displayOnReviewCard: true,
    },
  },
  {
    id: "quality",
    title: "Quality",
    description: "A 1 to 5 scale from Poor to Excellent.",
    draft: {
      kind: "scale_1_5",
      attributeKey: "quality",
      label: "Quality",
      helpText: "How is the quality?",
      lowLabel: "Poor",
      midLabel: "As expected",
      highLabel: "Excellent",
    },
  },
  {
    id: "usage",
    title: "Product usage",
    description: "Shoppers pick up to two ways they use it.",
    draft: {
      kind: "multi_choice",
      attributeKey: "usage",
      label: "Usage",
      helpText: "How do you use it?",
      options: ["Daily", "Travel", "Gifting", "Work"],
      maxSelections: "2",
    },
  },
];

export function draftFromQuestion(question: CustomQuestion): QuestionDraft {
  const base: QuestionDraft = {
    ...blankDraft(question.kind, question.enabled),
    attributeKey: question.attributeKey,
    label: question.label,
    helpText: question.helpText ?? "",
    required: question.required,
    scope: question.scope,
    productIds: question.productIds.join("\n"),
    variantProductId: question.variantProductId ?? "",
    variantIds: question.variantIds?.join("\n") ?? "",
  };
  switch (question.kind) {
    case "scale_1_5":
      return {
        ...base,
        lowLabel: question.lowLabel,
        midLabel: question.midLabel,
        highLabel: question.highLabel,
      };
    case "single_choice":
      return { ...base, options: question.options };
    case "multi_choice":
      return { ...base, options: question.options, maxSelections: String(question.maxSelections) };
    case "profile_attribute":
      return {
        ...base,
        options: question.options,
        displayOnReviewCard: question.displayOnReviewCard,
      };
  }
}

const slug = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 49);

/** `base`, or `base-2`, `base-3`, ... when another question already uses the key. */
export function freeKey(base: string, questions: readonly CustomQuestion[]): string {
  const taken = new Set(questions.map((question) => question.attributeKey));
  let key = base;
  for (let n = 2; taken.has(key); n++) key = `${base}-${n}`;
  return key;
}

export function parseProductIds(text: string): string[] {
  return text.split(/[\s,]+/).filter((id) => id !== "");
}

function commonFields(draft: QuestionDraft) {
  const helpText = draft.helpText.trim();
  return {
    label: draft.label.trim(),
    helpText: helpText === "" ? null : helpText,
    required: draft.required,
    enabled: draft.enabled,
    scope: draft.scope,
    productIds: draft.scope === "products" ? parseProductIds(draft.productIds) : [],
    ...(draft.scope === "variants"
      ? {
          variantProductId: draft.variantProductId.trim(),
          variantIds: parseProductIds(draft.variantIds),
        }
      : {}),
  };
}

const cleanOptions = (draft: QuestionDraft): string[] =>
  draft.options.map((option) => option.trim()).filter((option) => option !== "");

const scaleLabels = (draft: QuestionDraft) => ({
  lowLabel: draft.lowLabel.trim(),
  midLabel: draft.midLabel.trim(),
  highLabel: draft.highLabel.trim(),
});

export function toInput(draft: QuestionDraft, sortOrder: number): CustomQuestionInput {
  const base = { attributeKey: draft.attributeKey.trim(), ...commonFields(draft), sortOrder };
  switch (draft.kind) {
    case "scale_1_5":
      return { ...base, kind: draft.kind, ...scaleLabels(draft) };
    case "single_choice":
      return { ...base, kind: draft.kind, options: cleanOptions(draft) };
    case "multi_choice":
      return {
        ...base,
        kind: draft.kind,
        options: cleanOptions(draft),
        maxSelections: Number(draft.maxSelections),
      };
    case "profile_attribute":
      return {
        ...base,
        kind: draft.kind,
        options: cleanOptions(draft),
        displayOnReviewCard: draft.displayOnReviewCard,
      };
  }
}

/** Every mutable field for the question's kind. Order is changed with the arrows, not here. */
export function toPatch(draft: QuestionDraft): CustomQuestionPatch {
  const base = commonFields(draft);
  switch (draft.kind) {
    case "scale_1_5":
      return { ...base, ...scaleLabels(draft) };
    case "single_choice":
      return { ...base, options: cleanOptions(draft) };
    case "multi_choice":
      return { ...base, options: cleanOptions(draft), maxSelections: Number(draft.maxSelections) };
    case "profile_attribute":
      return {
        ...base,
        options: cleanOptions(draft),
        displayOnReviewCard: draft.displayOnReviewCard,
      };
  }
}

const byOrder = (a: CustomQuestion, b: CustomQuestion): number =>
  a.sortOrder - b.sortOrder || a.createdAt.getTime() - b.createdAt.getTime();

// ---- What the API says when it refuses a question ----

const FIELD_NAMES: Readonly<Record<string, string>> = {
  attributeKey: "Key",
  label: "Label",
  helpText: "Question",
  options: "Options",
  maxSelections: "Most choices",
  lowLabel: "Low end",
  midLabel: "Middle",
  highLabel: "High end",
  scope: "Where it shows",
  productIds: "Product IDs",
  variantProductId: "Product ID",
  variantIds: "Variant IDs",
  required: "Required",
  enabled: "On",
  sortOrder: "Order",
  displayOnReviewCard: "Show on review card",
  kind: "Type",
};

const ISSUE_COPY: Readonly<Record<string, string>> = {
  required: "This is required.",
  invalid_type: "This value isn't the right type.",
  too_short: "This is too short.",
  too_long: "This is too long.",
  invalid_pattern: "Use lowercase letters, numbers, - and _, starting with a letter or number.",
  unknown_field: "This field isn't allowed.",
  immutable_field: "This can't change after the question is created.",
  too_few_options: `Add at least ${MIN_OPTIONS} options.`,
  too_many_options: `Use at most ${MAX_OPTIONS} options.`,
  duplicate_option: "This option appears more than once.",
  out_of_range: "This number is out of range.",
  too_many_product_ids: "Use at most 500 products.",
  duplicate_product_id: "A product is listed more than once.",
  too_many_variant_ids: "Use at most 500 variants.",
  duplicate_variant_id: "A variant is listed more than once.",
  invalid_target_id:
    "Use 1 to 128 letters, digits, underscores, colons, periods, slashes or hyphens.",
  forbidden_signal:
    "Questions can't mention ratings, stars, sentiment, returns, refunds, tickets or satisfaction.",
  email_not_allowed: "Remove the email address.",
};

const REASON_COPY: Readonly<Record<string, string>> = {
  too_many_active_questions: `You already have ${MAX_ENABLED_QUESTIONS} questions turned on. Turn one off first.`,
  too_many_questions: "You have reached the limit of 100 questions. Delete one first.",
  attribute_key_taken: "Another question already uses this key.",
};

export interface QuestionFailure {
  /** Messages that belong to one form field, by field name. */
  readonly byField: ReadonlyMap<string, readonly string[]>;
  /** Everything else: limits, a refused key, fields the form does not show. */
  readonly general: readonly string[];
}

const isObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const issueCopy = (code: string): string => ISSUE_COPY[code] ?? `Refused (${code}).`;

/** Reads the API's structured 400/409 detail: `{ reason, issues: [{ field, code }] }`. */
export function questionFailure(error: unknown): QuestionFailure | null {
  if (!(error instanceof ReviewsAdminApiError) || !isObject(error.detail)) return null;
  const { detail } = error;
  const byField = new Map<string, string[]>();
  const general: string[] = [];
  if (
    typeof detail.reason === "string" &&
    detail.reason !== "invalid_question" &&
    detail.reason !== "invalid_answers"
  )
    general.push(REASON_COPY[detail.reason] ?? `Refused (${detail.reason}).`);
  for (const item of Array.isArray(detail.issues) ? (detail.issues as unknown[]) : []) {
    if (!isObject(item) || typeof item.field !== "string" || typeof item.code !== "string")
      continue;
    const name = item.field.replace(/\[\d+\]$/, "");
    const index = /\[(\d+)\]$/.exec(item.field)?.[1];
    const copy = issueCopy(item.code);
    const text = index === undefined ? copy : `Option ${Number(index) + 1}: ${copy}`;
    if (name in FIELD_NAMES) byField.set(name, [...(byField.get(name) ?? []), text]);
    else general.push(`${name}: ${copy}`);
  }
  for (const item of Array.isArray(detail.errors) ? (detail.errors as unknown[]) : []) {
    if (!isObject(item) || typeof item.code !== "string") continue;
    const key = typeof item.attributeKey === "string" ? `${item.attributeKey}: ` : "";
    general.push(`${key}${issueCopy(item.code)}`);
  }
  if (byField.size === 0 && general.length === 0) return null;
  return { byField, general };
}

const fieldError = (failure: QuestionFailure | null, name: string): string | null => {
  const messages = failure?.byField.get(name);
  return messages ? messages.join(" ") : null;
};

// ---- Shopper preview ----

/** How the question reads to a shopper: a 5-point scale, a radio list or a checkbox list. */
export function QuestionPreview(props: { readonly draft: QuestionDraft }) {
  const { draft } = props;
  const name = useId();
  const [picked, setPicked] = useState<readonly string[]>([]);
  const options = cleanOptions(draft);
  const prompt = draft.helpText.trim() || draft.label.trim() || "Your question";
  const limit = Math.min(
    MAX_SELECTIONS,
    Math.max(1, Number.parseInt(draft.maxSelections, 10) || 1),
  );
  const pick = (value: string, on: boolean) =>
    setPicked(on ? [...picked, value] : picked.filter((item) => item !== value));

  let body;
  if (draft.kind === "scale_1_5") {
    body = (
      <div className="min-w-0 space-y-1.5">
        <div className="grid grid-cols-5 gap-2">
          {[1, 2, 3, 4, 5].map((n) => (
            <label key={n} className="flex flex-col items-center gap-1 text-xs tabular-nums">
              <input
                type="radio"
                name={name}
                value={n}
                checked={picked[0] === String(n)}
                onChange={() => setPicked([String(n)])}
                aria-label={`${n} of 5`}
              />
              {n}
            </label>
          ))}
        </div>
        <div className="grid grid-cols-3 gap-2 text-xs text-ds-muted">
          <span data-scale-anchor="low" className="text-left">
            {draft.lowLabel.trim() || "Low end"}
          </span>
          <span data-scale-anchor="mid" className="text-center">
            {draft.midLabel.trim() || "Middle"}
          </span>
          <span data-scale-anchor="high" className="text-right">
            {draft.highLabel.trim() || "High end"}
          </span>
        </div>
      </div>
    );
  } else if (options.length === 0) {
    body = <p className="text-xs text-ds-muted">Add options to see them here.</p>;
  } else if (draft.kind === "multi_choice") {
    body = (
      <ul className="min-w-0 space-y-1.5">
        {options.map((option) => (
          <li key={option}>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={picked.includes(option)}
                disabled={!picked.includes(option) && picked.length >= limit}
                onChange={(event) => pick(option, event.target.checked)}
              />
              {option}
            </label>
          </li>
        ))}
      </ul>
    );
  } else {
    body = (
      <ul className="min-w-0 space-y-1.5">
        {options.map((option) => (
          <li key={option}>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="radio"
                name={name}
                checked={picked[0] === option}
                onChange={() => setPicked([option])}
              />
              {option}
            </label>
          </li>
        ))}
      </ul>
    );
  }

  return (
    <div
      data-question-preview=""
      className="min-w-0 space-y-3 rounded-ds-md border border-ds-line bg-ds-card p-4"
    >
      <p className="text-xs font-medium text-ds-muted">Shopper preview</p>
      <fieldset className="min-w-0 space-y-2">
        <legend className="text-sm font-medium text-ds-foreground">
          {prompt}
          {draft.required ? (
            <span className="ml-1 text-xs font-normal text-ds-muted">(required)</span>
          ) : null}
        </legend>
        {body}
      </fieldset>
      {draft.kind === "multi_choice" ? (
        <p className="text-xs text-ds-muted">Shoppers can choose up to {limit}.</p>
      ) : null}
      {draft.kind === "profile_attribute" && draft.displayOnReviewCard ? (
        <p className="text-xs text-ds-muted">
          Shown on the review card as {draft.label.trim() || "your label"}: the shopper&apos;s
          answer.
        </p>
      ) : null}
      <p className="text-xs text-ds-dim">Shoppers can answer on any review they write.</p>
    </div>
  );
}

// ---- Editor ----

function OptionsEditor(props: {
  readonly options: readonly string[];
  readonly error: string | null;
  readonly onChange: (options: readonly string[]) => void;
}) {
  const { options, onChange } = props;
  return (
    <fieldset className="min-w-0 space-y-2">
      <legend className="text-[0.8125rem] font-medium text-ds-foreground">Options</legend>
      <ul className="min-w-0 space-y-2">
        {options.map((option, index) => (
          <li key={index} className="flex min-w-0 gap-2">
            <input
              aria-label={`Option ${index + 1}`}
              maxLength={40}
              className={inputClass}
              value={option}
              onChange={(event) =>
                onChange(options.map((item, at) => (at === index ? event.target.value : item)))
              }
            />
            <Button
              size="sm"
              variant="ghost"
              aria-label={`Remove option ${index + 1}`}
              disabled={options.length <= MIN_OPTIONS}
              onClick={() => onChange(options.filter((_, at) => at !== index))}
            >
              Remove
            </Button>
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap items-center gap-3">
        <Button
          size="sm"
          variant="secondary"
          disabled={options.length >= MAX_OPTIONS}
          onClick={() => onChange([...options, ""])}
        >
          Add option
        </Button>
        <span className="text-xs text-ds-muted">
          {MIN_OPTIONS} to {MAX_OPTIONS} options, up to 40 characters each.
        </span>
      </div>
      {props.error ? (
        <p role="alert" className="text-xs text-ds-danger">
          {props.error}
        </p>
      ) : null}
    </fieldset>
  );
}

function SwitchRow(props: {
  readonly label: string;
  readonly hint?: string;
  readonly checked: boolean;
  readonly onChange: (checked: boolean) => void;
}) {
  const id = useId();
  return (
    <div className="flex min-w-0 items-start gap-3">
      <Switch id={id} checked={props.checked} onCheckedChange={props.onChange} />
      <label htmlFor={id} className="min-w-0 text-sm text-ds-foreground">
        {props.label}
        {props.hint ? <span className="block text-xs text-ds-muted">{props.hint}</span> : null}
      </label>
    </div>
  );
}

function groupAddition(text: string, members: readonly string[]) {
  const { maxProductId, maxProductIds } = CUSTOM_QUESTION_LIMITS;
  if (!members.length) return { message: "This group has no products." };
  if (members.length > maxProductIds)
    return { message: `This group exceeds the ${maxProductIds} product limit.` };
  if (members.some((id) => !isSafeKey(id)) || new Set(members).size !== members.length)
    return { message: "Check this group for invalid or duplicate product IDs." };
  const typed = parseProductIds(text);
  const current = new Set(typed);
  if (
    current.size !== typed.length ||
    typed.some((id) => id.length > maxProductId || /\p{Cc}/u.test(id))
  )
    return { message: "Correct invalid or duplicate product IDs in the draft first." };
  const extra = members.filter((id) => !current.has(id));
  if (!extra.length) return { message: "All products in this group are already in the draft." };
  const total = current.size + extra.length;
  if (total > maxProductIds)
    return { message: `That would target ${total} products. The limit is ${maxProductIds}.` };
  return {
    message: `${extra.length} to add, ${total} in total.`,
    text: (text && !text.endsWith("\n") ? text + "\n" : text) + extra.join("\n"),
  };
}

function GroupProducts(props: {
  readonly store: string;
  readonly text: string;
  readonly onCopy: (text: string) => void;
}) {
  const { client } = useStudio();
  const groups = useResource(`listProductGroups:questions:${props.store}`, async () => ({
    client,
    items: await client.listProductGroups(),
  }));
  const [choice, setChoice] = useState<{ id: string; fetch: number }>();
  if (groups.refreshing || groups.status === "loading")
    return <p role="status">Loading product groups…</p>;
  const reload = (
    <Button type="button" size="sm" variant="ghost" onClick={groups.reload}>
      Refresh groups
    </Button>
  );
  if (groups.status === "error" || groups.stale || groups.data.client !== client)
    return (
      <div>
        <p role="alert">Could not load current groups for this store.</p>
        {reload}
      </div>
    );
  if (!groups.settledFetchId) return <p role="status">Loading product groups…</p>;
  const items = groups.data.items;
  if (!items.length) return <div>No product groups in this store. {reload}</div>;
  const selected =
    choice?.fetch === groups.settledFetchId
      ? items.find((group) => group.id === choice.id)
      : undefined;
  const addition = selected && groupAddition(props.text, selected.productIds);
  return (
    <div className="min-w-0 space-y-2 rounded-ds-md border border-ds-line p-3">
      <Field
        label="Product group"
        hint="Copy the current IDs into this draft. Later changes to the group won’t change the question."
      >
        {(id) => (
          <select
            id={id}
            className={inputClass}
            value={selected?.id ?? ""}
            onChange={(event) =>
              setChoice({ id: event.target.value, fetch: groups.settledFetchId })
            }
          >
            <option value="">Select a group</option>
            {items.map((group) => (
              <option key={group.id} value={group.id}>
                {group.title} ({group.groupKey}) · {group.productIds.length}
              </option>
            ))}
          </select>
        )}
      </Field>
      <p className="text-xs text-ds-muted" role="status">
        {addition?.message}
      </p>
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          variant="secondary"
          size="sm"
          disabled={!addition?.text}
          onClick={() => addition?.text && props.onCopy(addition.text)}
        >
          Add products to draft
        </Button>
        {reload}
      </div>
    </div>
  );
}

export function QuestionEditor(props: {
  readonly initial: QuestionDraft;
  readonly suspended: boolean;
  /** The question being edited, or null when this adds a new one. */
  readonly editing: CustomQuestion | null;
  readonly nextSortOrder: number;
  readonly onDone: () => void;
}) {
  const { client } = useStudio();
  const tenant = useTenant();
  const { shadowMode } = useShellDisplay();
  const store =
    tenant.state === "verified" ? tenant.tenantId : tenant.state === "sample" ? "sample" : null;
  type GroupOwner = { client: ReviewsAdminClient; store: string };
  const [pickerFor, setPickerFor] = useState<GroupOwner>();
  const [copiedFor, setCopiedFor] = useState<GroupOwner>();
  const showGroups = pickerFor?.client === client && pickerFor.store === store;
  const { editing } = props;
  const [draft, setDraft] = useState(props.initial);
  const [keyTouched, setKeyTouched] = useState(
    editing !== null || props.initial.attributeKey !== "",
  );
  const set = (next: Partial<QuestionDraft>) => setDraft({ ...draft, ...next });
  const save = useAction(
    () =>
      editing
        ? client.updateCustomQuestion(editing.id, toPatch(draft))
        : client.createCustomQuestion(toInput(draft, props.nextSortOrder)),
    { success: editing ? "Question saved" : "Question added", onSuccess: props.onDone },
  );
  const failure = questionFailure(save.error);
  if (props.suspended) return null;
  if (copiedFor && (copiedFor.client !== client || copiedFor.store !== store || shadowMode))
    return (
      <SectionCard title="Question draft unavailable">
        <p role="alert">Return to the original store to use the copied product IDs.</p>
        <Button type="button" variant="ghost" size="sm" onClick={props.onDone}>
          Discard draft
        </Button>
      </SectionCard>
    );
  const scaleField = (
    field: "lowLabel" | "midLabel" | "highLabel",
    label: string,
    hint: string,
  ) => (
    <Field label={label} hint={hint} error={fieldError(failure, field)}>
      {(id) => (
        <input
          id={id}
          maxLength={36}
          className={inputClass}
          value={draft[field]}
          onChange={(event) => set({ [field]: event.target.value })}
        />
      )}
    </Field>
  );

  return (
    <SectionCard
      title={editing ? `Edit ${editing.label}` : "New question"}
      description="Questions are neutral and never depend on a review's star rating."
    >
      <form
        className="grid min-w-0 gap-6 lg:grid-cols-2"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void save.run();
        }}
      >
        <div className="min-w-0 space-y-4">
          {failure && failure.general.length > 0 ? (
            <div
              role="alert"
              data-question-errors=""
              className="min-w-0 space-y-1 rounded-ds-md border border-ds-danger bg-ds-card p-3 text-sm"
            >
              <p className="font-medium text-ds-foreground">This question was not saved.</p>
              <ul className="list-disc pl-5 text-ds-muted">
                {failure.general.map((message) => (
                  <li key={message}>{message}</li>
                ))}
              </ul>
            </div>
          ) : null}
          <Field
            label="Type"
            hint={
              editing
                ? "The type can't change after a question is created."
                : "Pick how shoppers answer."
            }
            error={fieldError(failure, "kind")}
          >
            {(id) => (
              <select
                id={id}
                className={inputClass}
                value={draft.kind}
                disabled={editing !== null}
                onChange={(event) => set({ kind: event.target.value as CustomQuestionKind })}
              >
                {Object.entries(KIND_LABELS).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            )}
          </Field>
          <Field
            label="Label"
            hint="The short name on the review card, like Fit or Skin type."
            error={fieldError(failure, "label")}
          >
            {(id) => (
              <input
                id={id}
                maxLength={60}
                className={inputClass}
                value={draft.label}
                onChange={(event) =>
                  set({
                    label: event.target.value,
                    ...(keyTouched ? {} : { attributeKey: slug(event.target.value) }),
                  })
                }
              />
            )}
          </Field>
          <Field
            label="Question"
            hint="What shoppers are asked, like How did it fit?"
            error={fieldError(failure, "helpText")}
          >
            {(id) => (
              <input
                id={id}
                maxLength={200}
                className={inputClass}
                value={draft.helpText}
                onChange={(event) => set({ helpText: event.target.value })}
              />
            )}
          </Field>
          <Field
            label="Key"
            hint={
              editing
                ? "The key can't change after a question is created."
                : "Letters, numbers, - and _. It can't change later."
            }
            error={fieldError(failure, "attributeKey")}
          >
            {(id) => (
              <input
                id={id}
                maxLength={49}
                className={`${inputClass} font-mono text-xs`}
                value={draft.attributeKey}
                disabled={editing !== null}
                onChange={(event) => {
                  setKeyTouched(true);
                  set({ attributeKey: event.target.value });
                }}
              />
            )}
          </Field>
          {draft.kind === "scale_1_5" ? (
            <div className="grid min-w-0 gap-4 sm:grid-cols-3">
              {scaleField("lowLabel", "Low end", "Point 1, like Runs Small.")}
              {scaleField("midLabel", "Middle", "Point 3, like True to Size.")}
              {scaleField("highLabel", "High end", "Point 5, like Runs Large.")}
            </div>
          ) : (
            <OptionsEditor
              options={draft.options}
              error={fieldError(failure, "options")}
              onChange={(options) => set({ options })}
            />
          )}
          {draft.kind === "multi_choice" ? (
            <Field
              label="Most choices"
              hint={`How many options a shopper can pick. 1 to ${MAX_SELECTIONS}, and no more than the options.`}
              error={fieldError(failure, "maxSelections")}
            >
              {(id) => (
                <input
                  id={id}
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={MAX_SELECTIONS}
                  className={`${inputClass} tabular-nums`}
                  value={draft.maxSelections}
                  onChange={(event) => set({ maxSelections: event.target.value })}
                />
              )}
            </Field>
          ) : null}
          {draft.kind === "profile_attribute" ? (
            <SwitchRow
              label="Show the answer on the review card"
              hint="For example, Skin type: Dry next to the reviewer's name."
              checked={draft.displayOnReviewCard}
              onChange={(displayOnReviewCard) => set({ displayOnReviewCard })}
            />
          ) : null}
          <Field
            label="Where it shows"
            hint="Choose all products, selected products or specific variants of one product."
            error={fieldError(failure, "scope")}
          >
            {(id) => (
              <select
                id={id}
                className={inputClass}
                value={draft.scope}
                onChange={(event) => {
                  setPickerFor(undefined);
                  set({ scope: event.target.value as QuestionDraft["scope"] });
                }}
              >
                <option value="store">Every product</option>
                <option value="products">Only these products</option>
                <option value="variants">Only these purchased variants</option>
              </select>
            )}
          </Field>
          {draft.scope === "variants" ? (
            <>
              <Field
                label="Product ID"
                hint="Use the product ID from your store."
                error={fieldError(failure, "variantProductId")}
              >
                {(id) => (
                  <input
                    id={id}
                    className={`${inputClass} font-mono text-xs`}
                    value={draft.variantProductId}
                    onChange={(event) => set({ variantProductId: event.target.value })}
                  />
                )}
              </Field>
              <Field
                label="Variant IDs"
                hint="List up to 500 IDs, separated by commas or line breaks. Buyers see this question through their review link only when the order identifies one variant of this product."
                error={fieldError(failure, "variantIds")}
              >
                {(id) => (
                  <textarea
                    id={id}
                    rows={4}
                    className={`${inputClass} font-mono text-xs`}
                    value={draft.variantIds}
                    onChange={(event) => set({ variantIds: event.target.value })}
                  />
                )}
              </Field>
            </>
          ) : null}
          {draft.scope === "products" ? (
            <Field
              label="Product IDs"
              hint="One per line, or separated by commas. At most 500."
              error={fieldError(failure, "productIds")}
            >
              {(id) => (
                <textarea
                  id={id}
                  rows={4}
                  className={`${inputClass} font-mono text-xs`}
                  value={draft.productIds}
                  onChange={(event) => set({ productIds: event.target.value })}
                />
              )}
            </Field>
          ) : null}
          {draft.scope === "products" && store && !shadowMode && !save.disabled ? (
            <>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                aria-expanded={showGroups}
                onClick={() => setPickerFor(showGroups ? undefined : { client, store })}
              >
                Choose product group
              </Button>
              {showGroups ? (
                <GroupProducts
                  key={store}
                  store={store}
                  text={draft.productIds}
                  onCopy={(productIds) => {
                    setCopiedFor({ client, store });
                    set({ productIds });
                  }}
                />
              ) : null}
            </>
          ) : null}
          <SwitchRow
            label="Required"
            hint="Buyers must answer it when they add details to a review."
            checked={draft.required}
            onChange={(required) => set({ required })}
          />
          <SwitchRow
            label="Turned on"
            hint={`Up to ${MAX_ENABLED_QUESTIONS} questions can be on at once.`}
            checked={draft.enabled}
            onChange={(enabled) => set({ enabled })}
          />
          <p className="text-xs text-ds-muted">
            Questions can&apos;t mention ratings, stars, sentiment, returns, refunds, tickets or
            satisfaction. This keeps them neutral under FTC rules.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button type="submit" variant="primary" size="sm" disabled={save.disabled}>
              {save.pending ? "Saving…" : editing ? "Save question" : "Add question"}
            </Button>
            <Button type="button" variant="ghost" size="sm" onClick={props.onDone}>
              Cancel
            </Button>
          </div>
        </div>
        <div className="min-w-0">
          <QuestionPreview draft={draft} />
        </div>
      </form>
    </SectionCard>
  );
}

// ---- List ----

function describeScope(question: CustomQuestion): string {
  if (question.scope === "store") return "Every product";
  if (question.scope === "variants") {
    const count = question.variantIds.length;
    return count === 1 ? "1 purchased variant" : `${count} purchased variants`;
  }
  const count = question.productIds.length;
  return count === 1 ? "1 product" : `${count} products`;
}

function QuestionRow(props: {
  readonly question: CustomQuestion;
  readonly position: number;
  readonly count: number;
  readonly busy: boolean;
  readonly canEnable: boolean;
  readonly onMove: (direction: -1 | 1) => void;
  readonly onEdit: () => void;
}) {
  const { client } = useStudio();
  const { question } = props;
  const [confirming, setConfirming] = useState(false);
  const toggle = useAction(
    (enabled: boolean) => client.updateCustomQuestion(question.id, { enabled }),
    { success: (result) => (result.enabled ? "Question turned on" : "Question turned off") },
  );
  const remove = useAction(() => client.deleteCustomQuestion(question.id), {
    success: "Question deleted",
  });
  const failure = questionFailure(toggle.error);
  return (
    <li
      data-question-id={question.id}
      className="min-w-0 space-y-2 rounded-ds-md border border-ds-line bg-ds-card p-3"
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <p className="text-sm font-medium text-ds-foreground">{question.label}</p>
          {question.helpText ? <p className="text-sm text-ds-muted">{question.helpText}</p> : null}
        </div>
        <div className="flex items-center gap-2">
          <Switch
            aria-label={`Turn ${question.label} on`}
            checked={question.enabled}
            disabled={toggle.disabled || (!question.enabled && !props.canEnable)}
            onCheckedChange={(enabled) => void toggle.run(enabled)}
          />
          <Badge tone={question.enabled ? "ok" : "neutral"}>
            {question.enabled ? "On" : "Off"}
          </Badge>
        </div>
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs text-ds-muted">
        <Badge tone="neutral">{KIND_LABELS[question.kind]}</Badge>
        <Badge tone="neutral">{describeScope(question)}</Badge>
        {question.required ? <Badge tone="neutral">Required</Badge> : null}
        {question.kind === "profile_attribute" && question.displayOnReviewCard ? (
          <Badge tone="neutral">On review card</Badge>
        ) : null}
        <Mono>{question.attributeKey}</Mono>
      </div>
      {failure ? (
        <p role="alert" className="text-xs text-ds-danger">
          {[...failure.general, ...[...failure.byField.values()].flat()].join(" ")}
        </p>
      ) : null}
      {confirming ? (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span className="text-ds-foreground">
            Delete this question? Shoppers will no longer be asked it.
          </span>
          <Button
            size="sm"
            variant="danger"
            disabled={remove.disabled}
            onClick={() => void remove.run()}
          >
            {remove.pending ? "Deleting…" : "Delete question"}
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setConfirming(false)}>
            Keep it
          </Button>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            variant="secondary"
            aria-label={`Move ${question.label} up`}
            disabled={props.busy || props.position === 0}
            onClick={() => props.onMove(-1)}
          >
            Move up
          </Button>
          <Button
            size="sm"
            variant="secondary"
            aria-label={`Move ${question.label} down`}
            disabled={props.busy || props.position === props.count - 1}
            onClick={() => props.onMove(1)}
          >
            Move down
          </Button>
          <Button size="sm" variant="secondary" onClick={props.onEdit}>
            Edit
          </Button>
          <Button size="sm" variant="secondary" onClick={() => setConfirming(true)}>
            Delete
          </Button>
        </div>
      )}
    </li>
  );
}

type EditorState =
  | { readonly mode: "new"; readonly id: number; readonly draft: QuestionDraft }
  | { readonly mode: "edit"; readonly id: number; readonly question: CustomQuestion };

function QuestionsWorkspace({ store }: { readonly store: string | null }) {
  const { client, invalidate } = useStudio();
  const blocked = tenantBlock(useTenant());
  const resource = useResource(`${QUESTIONS_KEY}:${store}`, async () =>
    store ? client.listCustomQuestions() : [],
  );
  const ready =
    !blocked && resource.status === "ready" && !resource.stale && resource.settledFetchId > 0;
  const questions = ready ? resource.data.toSorted(byOrder) : [];
  const [editor, setEditor] = useState<EditorState | null>(null);
  const enabledCount = questions.filter((question) => question.enabled).length;
  const atLimit = enabledCount >= MAX_ENABLED_QUESTIONS;
  const nextSortOrder = questions.length
    ? Math.min(MAX_SORT_ORDER, Math.max(...questions.map((question) => question.sortOrder)) + 1)
    : 0;
  const reorder = useAction(
    async (ordered: readonly CustomQuestion[]) => {
      try {
        for (const [index, question] of ordered.entries())
          if (question.sortOrder !== index)
            await client.updateCustomQuestion(question.id, { sortOrder: index });
      } finally {
        invalidate();
      }
    },
    { success: "Order updated", invalidate: false },
  );
  const move = (from: number, direction: -1 | 1) => {
    const ordered = [...questions];
    const [moved] = ordered.splice(from, 1);
    if (moved === undefined) return;
    ordered.splice(from + direction, 0, moved);
    void reorder.run(ordered);
  };
  const start = (draft: QuestionDraft) =>
    setEditor({ mode: "new", id: (editor?.id ?? 0) + 1, draft });
  const startTemplate = (template: QuestionTemplate) =>
    start({
      ...blankDraft(template.draft.kind, !atLimit),
      ...template.draft,
      attributeKey: freeKey(template.draft.attributeKey ?? "", questions),
    });
  const form = editor && (
    <QuestionEditor
      key={editor.id}
      suspended={!ready}
      initial={editor.mode === "edit" ? draftFromQuestion(editor.question) : editor.draft}
      editing={editor.mode === "edit" ? editor.question : null}
      nextSortOrder={nextSortOrder}
      onDone={() => setEditor(null)}
    />
  );
  if (!ready)
    return (
      <>
        {blocked ? (
          <Empty {...blocked} />
        ) : (
          <ResourceView
            resource={
              resource.stale
                ? { status: "error", error: resource.refreshError, reload: resource.reload }
                : resource
            }
            label="custom questions"
          >
            {() => <p role="status">Loading custom questions…</p>}
          </ResourceView>
        )}
        {form}
      </>
    );

  return (
    <>
      <SectionCard
        title="Custom questions"
        description="Ask verified buyers about fit, quality, or who they are. Answers can go on any review, whatever its star rating."
        badge={
          <Badge tone={atLimit ? "warn" : "neutral"}>
            {enabledCount} of {MAX_ENABLED_QUESTIONS} questions on
          </Badge>
        }
      >
        {questions.length === 0 ? (
          <Empty
            title="No custom questions yet"
            description="Start from a template below, or build your own."
          />
        ) : (
          <ul className="min-w-0 space-y-2">
            {questions.map((question, index) => (
              <QuestionRow
                key={question.id}
                question={question}
                position={index}
                count={questions.length}
                busy={reorder.disabled}
                canEnable={!atLimit}
                onMove={(direction) => move(index, direction)}
                onEdit={() => setEditor({ mode: "edit", id: (editor?.id ?? 0) + 1, question })}
              />
            ))}
          </ul>
        )}
        {atLimit ? (
          <p className="text-xs text-ds-muted">
            {MAX_ENABLED_QUESTIONS} questions are on. Turn one off to add or turn on another.
          </p>
        ) : null}
      </SectionCard>
      {form ?? (
        <SectionCard
          title="Add a question"
          description="Start from a template and change anything, or begin with a blank question."
        >
          <div className="grid min-w-0 gap-2 sm:grid-cols-2">
            {QUESTION_TEMPLATES.map((template) => (
              <div
                key={template.id}
                className="min-w-0 space-y-2 rounded-ds-md border border-ds-line bg-ds-card p-3"
              >
                <p className="text-sm font-medium text-ds-foreground">{template.title}</p>
                <p className="text-sm text-ds-muted">{template.description}</p>
                <Button
                  size="sm"
                  variant="secondary"
                  aria-label={`Use the ${template.title} template`}
                  onClick={() => startTemplate(template)}
                >
                  Use template
                </Button>
              </div>
            ))}
          </div>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => start(blankDraft("scale_1_5", !atLimit))}
          >
            Blank question
          </Button>
        </SectionCard>
      )}
    </>
  );
}

export function CustomQuestionsPanel() {
  const { client } = useStudio();
  const tenant = useTenant();
  const store =
    tenant.state === "verified" ? tenant.tenantId : tenant.state === "sample" ? "sample" : null;
  // A setup refresh may temporarily hide the same store. A new identity must start clean.
  const [owner, setOwner] = useState({ client, store, generation: 0 });
  if (owner.client !== client || (store !== null && owner.store !== store)) {
    setOwner({ client, store, generation: owner.generation + 1 });
    return null;
  }
  return <QuestionsWorkspace key={owner.generation} store={store} />;
}
