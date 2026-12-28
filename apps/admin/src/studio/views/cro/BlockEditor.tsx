import { SelectField as Choice } from "@archwayai/ui";
import { Button, Checkbox, Switch } from "@archwayai/ui";
import { useId } from "react";
import { BUILTIN_TRUST_ICONS } from "../../../../../../src/domain/checkout-cro-spec.ts";
import type {
  CalloutBannerBlockSpec,
  CheckoutCroBlockSpec,
  QuoteCardBlockSpec,
  RatingBannerBlockSpec,
  TrustGridBlockSpec,
  TrustGridItemSpec,
} from "../../../../../../src/domain/reviews-profile.ts";
import { Field, inputClass } from "../../ui.tsx";
import type { FieldErrors } from "./validate.ts";

export function TextField(props: {
  readonly label: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly error?: string | undefined;
  readonly hint?: string;
  readonly multiline?: boolean;
  readonly mono?: boolean;
}) {
  const className = `${inputClass} ${props.mono ? "font-mono text-xs" : ""}`;
  return (
    <Field
      label={props.label}
      error={props.error ?? null}
      {...(props.hint ? { hint: props.hint } : {})}
    >
      {(id) =>
        props.multiline ? (
          <textarea
            aria-invalid={!!props.error}
            id={id}
            rows={3}
            className={className}
            value={props.value}
            onChange={(event) => props.onChange(event.currentTarget.value)}
          />
        ) : (
          <input
            aria-invalid={!!props.error}
            id={id}
            className={className}
            value={props.value}
            onChange={(event) => props.onChange(event.currentTarget.value)}
          />
        )
      }
    </Field>
  );
}

export function NumberField(props: {
  readonly unit?: string;
  readonly label: string;
  readonly value: number;
  readonly onChange: (value: number) => void;
  readonly error?: string | undefined;
  readonly hint?: string;
}) {
  return (
    <Field
      label={props.label}
      error={props.error ?? null}
      {...(props.hint ? { hint: props.hint } : {})}
    >
      {(id) => (
        <span className="flex items-center gap-2">
          <input
            id={id}
            type="number"
            inputMode="numeric"
            className={`${inputClass} tabular-nums sm:max-w-32`}
            value={Number.isFinite(props.value) ? props.value : ""}
            onChange={(event) => {
              const raw = event.currentTarget.value;
              props.onChange(raw === "" ? Number.NaN : Number(raw));
            }}
          />
          {props.unit}
        </span>
      )}
    </Field>
  );
}

export function SelectField<T extends string>(props: {
  readonly label: string;
  readonly value: T;
  readonly options: readonly { readonly value: T; readonly label: string }[];
  readonly onChange: (value: T) => void;
  readonly error?: string | undefined;
  readonly hint?: string;
}) {
  return (
    <Field
      label={props.label}
      error={props.error ?? null}
      {...(props.hint ? { hint: props.hint } : {})}
    >
      {(id) => (
        <Choice
          id={id}
          value={props.value}
          options={props.options}
          onValueChange={(v) => props.onChange(v as T)}
        />
      )}
    </Field>
  );
}

export function ToggleField(props: {
  readonly label: string;
  readonly description?: string;
  readonly checked: boolean;
  readonly onChange: (checked: boolean) => void;
}) {
  const id = useId();
  return (
    <div className="flex min-w-0 items-start justify-between gap-3">
      <div className="min-w-0">
        <label htmlFor={id} className="text-sm font-medium text-ds-foreground">
          {props.label}
        </label>
        {props.description ? <p className="text-xs text-ds-muted">{props.description}</p> : null}
      </div>
      <Switch id={id} checked={props.checked} onCheckedChange={props.onChange} />
    </div>
  );
}

function ColorField(props: {
  readonly label: string;
  readonly value: string;
  readonly onChange: (value: `#${string}`) => void;
  readonly error?: string | undefined;
}) {
  return (
    <Field label={props.label} error={props.error ?? null}>
      {(id) => (
        <div className="flex min-w-0 items-center gap-2">
          <span
            aria-hidden="true"
            className="size-6 shrink-0 rounded-ds-sm border border-ds-line"
            style={{ backgroundColor: props.value }}
          />
          <input
            id={id}
            className={`${inputClass} sm:max-w-32`}
            value={props.value}
            onChange={(event) => props.onChange(event.currentTarget.value as `#${string}`)}
          />
        </div>
      )}
    </Field>
  );
}

function RatingBannerFields(props: {
  readonly block: RatingBannerBlockSpec;
  readonly errors: FieldErrors;
  readonly onChange: (block: RatingBannerBlockSpec) => void;
}) {
  const { block, errors, onChange } = props;
  return (
    <>
      <TextField
        label="Text"
        hint="Use {count} for the number of reviews and {score} for the rating."
        value={block.labelTemplate}
        error={errors.labelTemplate}
        onChange={(labelTemplate) => onChange({ ...block, labelTemplate })}
      />
      <div className="grid min-w-0 grid-cols-[repeat(auto-fit,minmax(min(145px,100%),1fr))] gap-3">
        <SelectField
          label="Stars"
          value={block.starStyle}
          options={[
            { value: "stars", label: "Stars" },
            { value: "trustpilot", label: "Boxed stars" },
          ]}
          onChange={(starStyle) => onChange({ ...block, starStyle })}
        />
        <SelectField
          label="Count"
          value={block.countFormat}
          options={[
            { value: "exact", label: "Exact" },
            { value: "rounded_floor_plus", label: "Rounded down, like 1,200+" },
          ]}
          onChange={(countFormat) => onChange({ ...block, countFormat })}
        />
        <ColorField
          label="Star color"
          value={block.starColor}
          error={errors.starColor}
          onChange={(starColor) => onChange({ ...block, starColor })}
        />
        <ColorField
          label="Background"
          value={block.backgroundColor}
          error={errors.backgroundColor}
          onChange={(backgroundColor) => onChange({ ...block, backgroundColor })}
        />
      </div>
      <NumberField
        label="Fewest reviews to show it"
        hint="Hidden until you have this many."
        value={block.minReviewsToShow}
        error={errors.minReviewsToShow}
        onChange={(minReviewsToShow) => onChange({ ...block, minReviewsToShow })}
      />
      <label className="flex items-center gap-2 text-sm">
        <Checkbox
          checked={block.verifiedOnly === true}
          onCheckedChange={(value) => onChange({ ...block, verifiedOnly: value === true })}
        />
        Count verified buyers only
      </label>
    </>
  );
}

const ICON_LABELS: Readonly<Record<(typeof BUILTIN_TRUST_ICONS)[number], string>> = {
  book: "Book",
  "shield-check": "Shield",
  truck: "Truck",
  sparkles: "Sparkles",
  star: "Star",
  lock: "Lock",
  gift: "Gift",
  heart: "Heart",
};

const ICON_OPTIONS = [
  ...BUILTIN_TRUST_ICONS.map((icon) => ({ value: icon as string, label: ICON_LABELS[icon] })),
  { value: "custom", label: "Your own image" },
];

function TrustItemFields(props: {
  readonly index: number;
  readonly item: TrustGridItemSpec;
  readonly errors: FieldErrors;
  readonly canRemove: boolean;
  readonly onChange: (item: TrustGridItemSpec) => void;
  readonly onRemove: () => void;
}) {
  const { index, item, errors, onChange } = props;
  const n = index + 1;
  const custom = typeof item.icon === "string" ? null : item.icon;
  return (
    <li
      data-trust-item=""
      className="min-w-0 space-y-3 rounded-ds-sm border border-ds-line bg-ds-card p-3"
    >
      <div className="flex min-w-0 items-center justify-between gap-2">
        <p className="text-[15px] font-semibold text-ds-foreground">Item {n}</p>
        <Button
          size="sm"
          variant="ghost"
          aria-label={`Remove item ${n}`}
          disabled={!props.canRemove}
          onClick={props.onRemove}
        >
          Remove item
        </Button>
      </div>
      <SelectField
        label="Icon"
        value={custom ? "custom" : (item.icon as string)}
        options={ICON_OPTIONS}
        onChange={(icon) =>
          onChange({
            ...item,
            icon:
              icon === "custom"
                ? (custom ?? { url: "", alt: "" })
                : (icon as (typeof BUILTIN_TRUST_ICONS)[number]),
          })
        }
      />
      {custom ? (
        <div className="grid min-w-0 gap-3">
          <TextField
            label="Image address"
            mono
            value={custom.url}
            error={errors[`items.${index}.iconUrl`]}
            onChange={(url) => onChange({ ...item, icon: { ...custom, url } })}
          />
          <TextField
            label="Image description"
            value={custom.alt}
            error={errors[`items.${index}.iconAlt`]}
            onChange={(alt) => onChange({ ...item, icon: { ...custom, alt } })}
          />
        </div>
      ) : null}
      <TextField
        label="Title"
        value={item.title}
        error={errors[`items.${index}.title`]}
        onChange={(title) => onChange({ ...item, title })}
      />
      <TextField
        label="Subtitle"
        value={item.subtitle}
        error={errors[`items.${index}.subtitle`]}
        onChange={(subtitle) => onChange({ ...item, subtitle })}
      />
    </li>
  );
}

function TrustGridFields(props: {
  readonly block: TrustGridBlockSpec;
  readonly errors: FieldErrors;
  readonly onChange: (block: TrustGridBlockSpec) => void;
}) {
  const { block, errors, onChange } = props;
  const setItems = (items: readonly TrustGridItemSpec[]) => onChange({ ...block, items });
  return (
    <>
      <SelectField
        label="Columns"
        value={String(block.columns) as "1" | "2"}
        options={[
          { value: "2", label: "Two columns" },
          { value: "1", label: "One column" },
        ]}
        onChange={(columns) => onChange({ ...block, columns: columns === "1" ? 1 : 2 })}
      />
      <TextField
        label="Heading (optional)"
        hint="Optional. Leave empty for no heading."
        value={block.heading ?? ""}
        error={errors.heading}
        onChange={(heading) => {
          const { heading: _old, ...rest } = block;
          onChange(heading === "" ? rest : { ...rest, heading });
        }}
      />
      <ol className="min-w-0 space-y-3">
        {block.items.map((item, index) => (
          <TrustItemFields
            key={index}
            index={index}
            item={item}
            errors={errors}
            canRemove={block.items.length > 2}
            onChange={(next) => setItems(block.items.map((it, i) => (i === index ? next : it)))}
            onRemove={() => setItems(block.items.filter((_, i) => i !== index))}
          />
        ))}
      </ol>
      {errors.items ? (
        <p role="alert" className="text-xs text-ds-danger">
          {errors.items}
        </p>
      ) : null}
      <Button
        size="sm"
        variant="secondary"
        disabled={block.items.length >= 6}
        onClick={() => setItems([...block.items, { icon: "star", title: "", subtitle: "" }])}
      >
        Add item
      </Button>
    </>
  );
}

function QuoteCardFields(props: {
  readonly block: QuoteCardBlockSpec;
  readonly errors: FieldErrors;
  readonly onChange: (block: QuoteCardBlockSpec) => void;
}) {
  const { block, errors, onChange } = props;
  return (
    <>
      <TextField
        label="Heading"
        hint="Optional. Leave empty for no heading."
        value={block.heading ?? ""}
        error={errors.heading}
        onChange={(heading) => {
          const { heading: _old, ...rest } = block;
          onChange(heading === "" ? rest : { ...rest, heading });
        }}
      />
      <div className="grid min-w-0 gap-4">
        <SelectField
          label="Which review to quote"
          value={block.matchMode}
          options={[
            { value: "cart_product_first", label: "A product in the cart, else a store review" },
            { value: "store_top", label: "A top store review" },
          ]}
          onChange={(matchMode) => onChange({ ...block, matchMode })}
        />
        <SelectField
          label="Lowest rating to quote"
          value={String(block.minRating) as "4" | "5"}
          options={[
            { value: "5", label: "5 stars only" },
            { value: "4", label: "4 stars and up" },
          ]}
          onChange={(minRating) => onChange({ ...block, minRating: minRating === "4" ? 4 : 5 })}
        />
      </div>
      <NumberField
        label="Longest quote, in characters"
        hint="From 40 to 280."
        value={block.maxBodyChars}
        error={errors.maxBodyChars}
        onChange={(maxBodyChars) => onChange({ ...block, maxBodyChars })}
      />
      <label className="flex items-start gap-2 text-sm">
        <Checkbox
          checked={block.verifiedOnly}
          onCheckedChange={(checked) => onChange({ ...block, verifiedOnly: checked === true })}
        />
        <span>
          Verified buyers only
          <span className="block text-[13px] text-ds-muted">
            Quote only reviews from customers who bought.
          </span>
        </span>
      </label>
    </>
  );
}

function CalloutFields(props: {
  readonly block: CalloutBannerBlockSpec;
  readonly errors: FieldErrors;
  readonly onChange: (block: CalloutBannerBlockSpec) => void;
}) {
  const { block, errors, onChange } = props;
  return (
    <>
      <SelectField
        label="Style"
        value={block.tone}
        options={[
          { value: "info", label: "Info" },
          { value: "success", label: "Success" },
          { value: "warning", label: "Warning" },
          { value: "neutral", label: "Plain" },
        ]}
        onChange={(tone) => onChange({ ...block, tone })}
      />
      <TextField
        label="Title"
        value={block.title}
        error={errors.title}
        onChange={(title) => onChange({ ...block, title })}
      />
      <TextField
        label="Message"
        multiline
        value={block.body}
        error={errors.body}
        onChange={(body) => onChange({ ...block, body })}
      />
    </>
  );
}

/** One typed editor per block type. Every change goes straight back to the caller's draft. */
export function BlockFields(props: {
  readonly block: CheckoutCroBlockSpec;
  readonly errors: FieldErrors;
  readonly onChange: (block: CheckoutCroBlockSpec) => void;
}) {
  const { block, errors, onChange } = props;
  return (
    <div
      data-block-editor={block.type}
      className="min-w-0 space-y-4 pb-5 [scroll-margin-bottom:5rem] [&_button]:scroll-mb-24"
    >
      {block.type === "rating_banner" ? (
        <RatingBannerFields block={block} errors={errors} onChange={onChange} />
      ) : block.type === "trust_grid" ? (
        <TrustGridFields block={block} errors={errors} onChange={onChange} />
      ) : block.type === "quote_card" ? (
        <QuoteCardFields block={block} errors={errors} onChange={onChange} />
      ) : block.type === "callout_banner" ? (
        <CalloutFields block={block} errors={errors} onChange={onChange} />
      ) : (
        <p className="text-sm text-ds-muted">
          This block shows nothing. Use it as the control in an experiment, to measure what the
          other blocks add.
        </p>
      )}
      {errors.form ? (
        <p role="alert" className="text-xs text-ds-danger">
          {errors.form}
        </p>
      ) : null}
    </div>
  );
}
