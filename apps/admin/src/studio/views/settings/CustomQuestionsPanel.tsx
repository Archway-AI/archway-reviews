import { ProductPicker } from "../reviews/ProductPicker.tsx";
import { useCatalogProducts, catalogName } from "../catalog/products.ts";
import { PageActions } from "@archwayai/ui/frame";
import { Disclosure, Checkbox, RadioGroup } from "@archwayai/ui";
import { DraftGuard, useLeaveDraft } from "../../DraftGuard.tsx";
import {
  SidePanel,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@archwayai/ui";
import { SelectField } from "@archwayai/ui";
import { Badge, Button, Switch } from "@archwayai/ui";
import { useEffect, useId, useRef, useState } from "react";
import {
  type CustomQuestion,
  type CustomQuestionInput,
  type CustomQuestionKind,
  type CustomQuestionPatch,
  ReviewsAdminApiError,
} from "../../../client.ts";
import { useAction, useResource, useStudio } from "../../runtime.tsx";
import { Empty, Field, inputClass, ResourceView } from "../../ui.tsx";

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
  profile_attribute: "Profile attribute",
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
        <div className="question-scale">
          <RadioGroup
            legend={<span className="sr-only">Rating out of five</span>}
            name={name}
            value={picked[0] ?? ""}
            onValueChange={(value) => setPicked([value])}
            options={["1", "2", "3", "4", "5"].map((value) => ({ value, label: value }))}
          />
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
      <ul className="flex min-w-0 flex-wrap gap-x-4 gap-y-2">
        {options.map((option) => (
          <li key={option}>
            <label className="flex items-center gap-2 text-sm">
              <Checkbox
                checked={picked.includes(option)}
                disabled={!picked.includes(option) && picked.length >= limit}
                onCheckedChange={(checked) => pick(option, checked === true)}
              />
              {option}
            </label>
          </li>
        ))}
      </ul>
    );
  } else {
    body = (
      <RadioGroup
        legend={<span className="sr-only">Choose one</span>}
        name={name}
        value={picked[0] ?? ""}
        onValueChange={(value) => setPicked([value])}
        options={options.map((value) => ({ value, label: value }))}
      />
    );
  }

  return (
    <div
      data-question-preview=""
      className="min-w-0 space-y-3 rounded-ds-md border border-ds-line bg-ds-card p-4"
    >
      <p
        className={
          draft.kind === "single_choice"
            ? "text-[13px] text-ds-muted"
            : "text-sm font-medium text-ds-foreground"
        }
      >
        {draft.kind === "single_choice" ? "What shoppers see" : "Preview"}
      </p>
      <fieldset className="min-w-0 space-y-2 [&_.aui-radio-group]:flex [&_.aui-radio-group]:flex-wrap [&_.aui-radio-group]:gap-3">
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
      <p className="text-xs text-ds-dim">
        {draft.scope === "variants"
          ? "Only orders for a selected variant can include this question."
          : draft.scope === "products"
            ? "Only reviews of selected products include this question."
            : "Shoppers can answer on any review they write."}
      </p>
    </div>
  );
}

// ---- Editor ----

function OptionsEditor(props: {
  readonly options: readonly string[];
  readonly error: string | null;
  readonly onChange: (options: readonly string[]) => void;
}) {
  const [lineMode] = useState(() => props.options.some((option) => option.includes(",")));
  const delimiter = lineMode ? "\n" : ",";
  const [text, setText] = useState(() =>
    props.options.filter(Boolean).join(lineMode ? "\n" : ", "),
  );
  return (
    <Field
      label="Choices"
      hint={`${MIN_OPTIONS} to ${MAX_OPTIONS} choices, up to 40 characters each. ${lineMode ? "One per line." : "Separate choices with commas."}`}
      error={props.error}
    >
      {(id) => (
        <textarea
          id={id}
          rows={2}
          className={inputClass}
          aria-invalid={!!props.error}
          value={text}
          onChange={(event) => {
            setText(event.target.value);
            props.onChange(event.target.value.split(delimiter));
          }}
        />
      )}
    </Field>
  );
}

function QuestionProducts(props: {
  value: string;
  error: string | null;
  onChange: (value: string) => void;
}) {
  const products = useCatalogProducts();
  const [names, setNames] = useState<Record<string, string>>({});
  const ids = parseProductIds(props.value);
  return (
    <>
      <Field label="Products" hint="Choose up to 500 products." error={props.error}>
        {(id) => (
          <div className="space-y-1">
            {ids.map((key, i) => (
              <div key={i} className="flex items-center justify-between gap-2 text-sm">
                {names[key] || catalogName(products, key) || key}
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => props.onChange(ids.filter((_, at) => at !== i).join("\n"))}
                >
                  Remove
                </Button>
              </div>
            ))}
            {ids.length < 500 ? (
              <ProductPicker
                id={id}
                placeholder="Choose a product"
                value={null}
                pageReviews={[]}
                onChange={(product) => {
                  if (!product || ids.includes(product.id)) return;
                  if (product.name)
                    setNames((current) => ({ ...current, [product.id]: product.name! }));
                  props.onChange([...ids, product.id].join("\n"));
                }}
              />
            ) : null}
          </div>
        )}
      </Field>
      <Disclosure summary="For developers" openOnError>
        <Field
          label="Product IDs"
          hint="One per line, or separated by commas. At most 500."
          error={props.error}
        >
          {(id) => (
            <textarea
              id={id}
              rows={2}
              className={inputClass}
              aria-invalid={!!props.error}
              value={props.value}
              onChange={(event) => props.onChange(event.target.value)}
            />
          )}
        </Field>
      </Disclosure>
    </>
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
      <Checkbox
        id={id}
        checked={props.checked}
        onCheckedChange={(v) => props.onChange(v === true)}
      />
      <label htmlFor={id} className="min-w-0 text-[13px] leading-[18px] text-ds-muted">
        {props.label}
        {props.hint ? (
          <span className="block text-[0.8125rem] leading-[1.125rem] text-ds-muted">
            {props.hint}
          </span>
        ) : null}
      </label>
    </div>
  );
}

export function QuestionEditor(props: {
  readonly initial: QuestionDraft;
  /** The question being edited, or null when this adds a new one. */
  readonly editing: CustomQuestion | null;
  readonly nextSortOrder: number;
  readonly onDone: () => void;
}) {
  const { client } = useStudio();
  const formId = useId();
  const form = useRef<HTMLFormElement>(null);
  const catalog = useCatalogProducts();
  const leave = useLeaveDraft();
  const { editing } = props;
  const [confirming, setConfirming] = useState(false);
  const remove = useAction((id: string) => client.deleteCustomQuestion(id), {
    success: "Question deleted",
    onSuccess: props.onDone,
  });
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
  useEffect(() => {
    if (save.error)
      form.current?.querySelector<HTMLElement>('[aria-invalid="true"]:not([disabled])')?.focus();
  }, [save.error]);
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
          aria-invalid={!!fieldError(failure, field)}
          value={draft[field]}
          onChange={(event) => set({ [field]: event.target.value })}
        />
      )}
    </Field>
  );

  return (
    <SidePanel
      title={editing ? editing.helpText || editing.label : "New question"}
      onClose={() => leave(props.onDone)}
      footer={
        <div className="flex gap-2">
          <Button
            form={formId}
            type="submit"
            variant="primary"
            size="sm"
            disabled={save.disabled || remove.pending}
          >
            {save.pending ? "Saving…" : "Save question"}
          </Button>
          {editing ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={save.pending || remove.disabled}
              onClick={() => setConfirming(true)}
            >
              Delete
            </Button>
          ) : (
            <Button type="button" variant="ghost" size="sm" onClick={() => leave(props.onDone)}>
              Cancel
            </Button>
          )}{" "}
        </div>
      }
    >
      {editing && confirming ? (
        <Dialog open onOpenChange={setConfirming}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Delete this buyer question?</DialogTitle>
              <DialogDescription>
                {editing.label} · It will stop appearing on the review form.
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button size="sm" variant="ghost" onClick={() => setConfirming(false)}>
                Cancel
              </Button>{" "}
              <Button
                size="sm"
                variant="danger"
                disabled={remove.disabled}
                onClick={() => void remove.run(editing.id)}
              >
                {remove.pending ? "Deleting…" : "Delete question"}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
      <DraftGuard
        dirty={JSON.stringify(draft) !== JSON.stringify(props.initial)}
        discard={props.onDone}
      />
      <form
        ref={form}
        id={formId}
        className="grid min-w-0 gap-3"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void save.run();
        }}
      >
        <div className="min-w-0 space-y-3">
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
            label="Question"
            hint="Leave out ratings, stars, sentiment, returns, refunds, tickets and satisfaction."
            error={fieldError(failure, "helpText")}
          >
            {(id) => (
              <input
                id={id}
                maxLength={200}
                className={inputClass}
                aria-invalid={!!fieldError(failure, "helpText")}
                value={draft.helpText}
                onChange={(event) => set({ helpText: event.target.value })}
              />
            )}
          </Field>
          <Field
            label={draft.kind === "single_choice" ? "Short name" : "Label"}

            error={fieldError(failure, "label")}
          >
            {(id) => (
              <input
                id={id}
                maxLength={60}
                className={inputClass}
                aria-invalid={!!fieldError(failure, "label")}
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
            label="Attribute key"
            hint={
              editing
                ? "Fixed once the question is saved."
                : "Letters, numbers, - and _. It can't change later."
            }
            error={fieldError(failure, "attributeKey")}
          >
            {(id) => (
              <input
                id={id}
                maxLength={49}
                className={`${inputClass} font-mono text-xs`}
                aria-invalid={!!fieldError(failure, "attributeKey")}
                value={draft.attributeKey}
                disabled={editing !== null}
                onChange={(event) => {
                  setKeyTouched(true);
                  set({ attributeKey: event.target.value });
                }}
              />
            )}
          </Field>
          <Field
            label="Answers"
            hint={
              editing
                ? "The type can't change after a question is created."
                : "Pick how shoppers answer."
            }
            error={fieldError(failure, "kind")}
          >
            {(id) => (
              <SelectField
                id={id}
                disabled={editing !== null}
                value={draft.kind}
                onValueChange={(v) => set({ kind: v as CustomQuestionKind })}
                options={Object.entries(KIND_LABELS).map(([value, label]) => ({ value, label }))}
              />
            )}
          </Field>
          {draft.kind === "scale_1_5" ? (
            <div className="grid min-w-0 gap-3">
              {scaleField("lowLabel", "Lowest label", "Point 1, like Runs Small.")}
              {scaleField("midLabel", "Middle label", "Point 3, like True to Size.")}
              {scaleField("highLabel", "Highest label", "Point 5, like Runs Large.")}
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
              label="Maximum selections"
              hint={`1 to ${MAX_SELECTIONS}, up to the number of choices.`}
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
                  aria-invalid={!!fieldError(failure, "maxSelections")}
                  value={draft.maxSelections}
                  onChange={(event) => set({ maxSelections: event.target.value })}
                />
              )}
            </Field>
          ) : null}
          {draft.kind === "profile_attribute" ? (
            <SwitchRow
              label="Show the answer on the review card"

              checked={draft.displayOnReviewCard}
              onChange={(displayOnReviewCard) => set({ displayOnReviewCard })}
            />
          ) : null}
          <Field
            label={draft.kind === "single_choice" ? "Ask on" : "Where it shows"}

            error={fieldError(failure, "scope")}
          >
            {(id) => (
              <SelectField
                id={id}
                value={draft.scope}
                onValueChange={(v) => set({ scope: v as QuestionDraft["scope"] })}
                options={[
                  { value: "store", label: "Every product" },
                  { value: "products", label: "Only these products" },
                  { value: "variants", label: "Only these purchased variants" },
                ]}
              />
            )}
          </Field>
          {draft.scope === "variants" ? (
            <>
              <Field label="Product">
                {(id) => (
                  <ProductPicker
                    id={id}
                    placeholder="Choose a product"
                    value={
                      draft.variantProductId
                        ? {
                            id: draft.variantProductId,
                            name: catalogName(catalog, draft.variantProductId) ?? null,
                          }
                        : null
                    }
                    pageReviews={[]}
                    onChange={(product) => set({ variantProductId: product?.id ?? "" })}
                  />
                )}
              </Field>
              <Field
                label="Product ID"
                hint="Use the product ID from your store."
                error={fieldError(failure, "variantProductId")}
              >
                {(id) => (
                  <input
                    id={id}
                    className={`${inputClass} font-mono text-xs`}
                    aria-required="true"
                    aria-invalid={!!fieldError(failure, "variantProductId")}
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
                    aria-required="true"
                    aria-invalid={!!fieldError(failure, "variantIds")}
                    value={draft.variantIds}
                    onChange={(event) => set({ variantIds: event.target.value })}
                  />
                )}
              </Field>
            </>
          ) : null}
          {draft.scope === "products" ? (
            <QuestionProducts
              error={fieldError(failure, "productIds")}
              value={draft.productIds}
              onChange={(productIds) => set({ productIds })}
            />
          ) : null}
          <SwitchRow
            label={draft.kind === "single_choice" ? "Buyers must answer" : "Required"}
            hint="Buyers must answer it when they add details to a review."
            checked={draft.required}
            onChange={(required) => set({ required })}
          />
          <SwitchRow
            label="Enabled"
            hint={`Up to ${MAX_ENABLED_QUESTIONS} enabled questions.`}
            checked={draft.enabled}
            onChange={(enabled) => set({ enabled })}
          />
        </div>
        <div className="min-w-0">
          <QuestionPreview draft={draft} />
        </div>
      </form>
    </SidePanel>
  );
}

// ---- List ----

function describeScope(
  question: CustomQuestion,
  products: ReturnType<typeof useCatalogProducts>,
): string {
  if (question.scope === "store") return "All";
  if (question.scope === "variants") {
    const count = question.variantIds.length;
    return count === 1 ? "1 purchased variant" : `${count} purchased variants`;
  }
  const count = question.productIds.length;
  return count === 1
    ? catalogName(products, question.productIds[0]!) || "1 product"
    : `${count} products`;
}

function QuestionRow(props: {
  readonly products: ReturnType<typeof useCatalogProducts>;
  readonly question: CustomQuestion;
  readonly position: number;
  readonly count: number;
  readonly busy: boolean;
  readonly canEnable: boolean;
  readonly onMove: (direction: -1 | 1) => void;
  readonly onEdit: () => void;
}) {
  const { client } = useStudio();
  const { products, question } = props;
  const toggle = useAction(
    (enabled: boolean) => client.updateCustomQuestion(question.id, { enabled }),
    { success: (result) => (result.enabled ? "Question turned on" : "Question turned off") },
  );
  const failure = questionFailure(toggle.error);
  return (
    <tr data-question-id={question.id} className="border-b border-ds-line text-sm">
      <td className="py-3 pr-3">
        <button type="button" className="text-left font-medium" onClick={props.onEdit}>
          {question.helpText || question.label}
        </button>
        <p className="text-[13px] leading-[18px] text-ds-muted">
          On the review card as {question.label}
        </p>
      </td>
      <td>{KIND_LABELS[question.kind]}</td>
      <td>{describeScope(question, products)}</td>
      <td>
        {" "}
        <Switch
          aria-label={`Turn ${question.label} on`}
          checked={question.enabled}
          disabled={toggle.disabled || (!question.enabled && !props.canEnable)}
          onCheckedChange={(enabled) => void toggle.run(enabled)}
        />
      </td>
      <td>
        {failure ? (
          <p role="alert" className="text-xs text-ds-danger">
            {[...failure.general, ...[...failure.byField.values()].flat()].join(" ")}
          </p>
        ) : null}
        <div className="flex items-center gap-1">
          {question.required ? <Badge tone="neutral">Required</Badge> : null}
          {question.kind === "profile_attribute" && question.displayOnReviewCard ? (
            <Badge tone="neutral">On review card</Badge>
          ) : null}

          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="secondary"
              aria-label={`Move ${question.label} up`}
              disabled={props.busy || props.position === 0}
              onClick={() => props.onMove(-1)}
            >
              ↑
            </Button>
            <Button
              size="sm"
              variant="secondary"
              aria-label={`Move ${question.label} down`}
              disabled={props.busy || props.position === props.count - 1}
              onClick={() => props.onMove(1)}
            >
              ↓
            </Button>
          </div>
        </div>
      </td>
    </tr>
  );
}

type EditorState =
  | { readonly mode: "new"; readonly id: number; readonly draft: QuestionDraft }
  | { readonly mode: "edit"; readonly id: number; readonly question: CustomQuestion };

function QuestionsWorkspace(props: { readonly questions: readonly CustomQuestion[] }) {
  const leave = useLeaveDraft();
  const { client, invalidate } = useStudio();
  const products = useCatalogProducts();
  const questions = props.questions.toSorted(byOrder);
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

  return (
    <>
      <PageActions>
        <Button
          size="sm"
          variant="primary"
          onClick={() => start(blankDraft("scale_1_5", !atLimit))}
        >
          New question
        </Button>
      </PageActions>
      <div className="min-w-0 space-y-3">
        {questions.length === 0 ? (
          <Empty
            title="No custom questions yet"
            description="Start from a template below, or build your own."
          />
        ) : (
          <div className="overflow-x-auto rounded-ds-lg border border-ds-line px-4">
            <table className="w-full text-left">
              <thead className="text-xs text-ds-dim [&_th]:py-3 [&_th]:font-normal">
                <tr>
                  <th>Question</th>
                  <th>Answers</th>
                  <th>Asked about</th>
                  <th>On</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {questions.map((question, index) => (
                  <QuestionRow
                    products={products}
                    key={question.id}
                    question={question}
                    position={index}
                    count={questions.length}
                    busy={reorder.disabled}
                    canEnable={!atLimit}
                    onMove={(direction) => move(index, direction)}
                    onEdit={() =>
                      leave(() => setEditor({ mode: "edit", id: (editor?.id ?? 0) + 1, question }))
                    }
                  />
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="text-[13px] leading-[18px] text-ds-dim">
          {enabledCount} of {MAX_ENABLED_QUESTIONS} questions on. Questions cannot mention ratings,
          returns or refunds.
        </p>
        {atLimit ? (
          <p className="text-xs text-ds-muted">
            {MAX_ENABLED_QUESTIONS} questions are on. Turn one off to add or turn on another.
          </p>
        ) : null}
      </div>
      {editor ? (
        <QuestionEditor
          key={editor.id}
          initial={editor.mode === "edit" ? draftFromQuestion(editor.question) : editor.draft}
          editing={editor.mode === "edit" ? editor.question : null}
          nextSortOrder={nextSortOrder}
          onDone={() => setEditor(null)}
        />
      ) : (
        <details>
          <summary>Templates</summary>
          <div className="grid min-w-0 gap-2 sm:grid-cols-2">
            {QUESTION_TEMPLATES.map((template) => (
              <div
                key={template.id}
                className="min-w-0 space-y-2 border-b border-ds-line py-3 last:border-0"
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
        </details>
      )}
    </>
  );
}

export function CustomQuestionsPanel() {
  const { client } = useStudio();
  const resource = useResource(QUESTIONS_KEY, () => client.listCustomQuestions());
  return (
    <ResourceView resource={resource} label="custom questions">
      {(questions) => <QuestionsWorkspace questions={questions} />}
    </ResourceView>
  );
}
