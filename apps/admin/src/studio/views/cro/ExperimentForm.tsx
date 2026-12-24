import { Button } from "@archwayai/ui";
import { useState } from "react";
import { CHECKOUT_BLOCK_SLOTS } from "../../../../../../src/domain/checkout-cro-spec.ts";
import type {
  CheckoutBlockSlot,
  CheckoutCroExperimentConfig,
  CheckoutCroVariantConfig,
  StaticCheckoutBlockEntry,
} from "../../../../../../src/domain/reviews-profile.ts";
import { SectionCard } from "../../ui.tsx";
import { NumberField, SelectField, TextField } from "./BlockEditor.tsx";
import { stableJson } from "./draft.ts";
import { describeBlock, HOLDOUT_BLOCKS, nextId, slotLabel } from "./model.ts";
import { experimentErrors, hasFieldErrors, weightTotal } from "./validate.ts";

const SLOT_OPTIONS = CHECKOUT_BLOCK_SLOTS.map((slot) => ({ value: slot, label: slotLabel(slot) }));

/** Which choice of the "Shows" list a variant's blocks match. */
function variantSource(
  variant: CheckoutCroVariantConfig,
  blocks: readonly StaticCheckoutBlockEntry[],
): string {
  if (variant.isHoldout) return "holdout";
  if (variant.blocks.length === 0) return "";
  const only = variant.blocks.length === 1 ? variant.blocks[0]!.block : null;
  const match = only && blocks.find((entry) => stableJson(entry.block) === stableJson(only));
  return match ? `block:${match.id}` : "current";
}

function withSource(
  variant: CheckoutCroVariantConfig,
  source: string,
  blocks: readonly StaticCheckoutBlockEntry[],
): CheckoutCroVariantConfig {
  const { isHoldout: _holdout, ...rest } = variant;
  if (source === "holdout") return { ...rest, isHoldout: true, blocks: HOLDOUT_BLOCKS };
  const entry = blocks.find((b) => `block:${b.id}` === source);
  return entry ? { ...rest, blocks: [{ id: "block-1", order: 1, block: entry.block }] } : variant;
}

function VariantFields(props: {
  readonly index: number;
  readonly variant: CheckoutCroVariantConfig;
  readonly errors: Readonly<Record<string, string>>;
  readonly blocks: readonly StaticCheckoutBlockEntry[];
  readonly canRemove: boolean;
  readonly onChange: (variant: CheckoutCroVariantConfig) => void;
  readonly onRemove: () => void;
}) {
  const { index, variant, errors, blocks, onChange } = props;
  const n = index + 1;
  const source = variantSource(variant, blocks);
  const options = [
    ...(source === "" ? [{ value: "", label: "Choose a block" }] : []),
    ...(source === "current" ? [{ value: "current", label: "Keep the current blocks" }] : []),
    ...blocks.map((entry) => {
      const info = describeBlock(entry.block);
      return { value: `block:${entry.id}`, label: `${info.kind}: ${info.detail}` };
    }),
    { value: "holdout", label: "Nothing (holdout)" },
  ];
  return (
    <li
      data-variant=""
      className="min-w-0 space-y-3 rounded-ds-sm border border-ds-line bg-ds-card p-3"
    >
      <div className="flex min-w-0 items-center justify-between gap-2">
        <p className="text-sm font-medium text-ds-foreground">Variant {n}</p>
        <Button
          size="sm"
          variant="ghost"
          aria-label={`Remove variant ${n}`}
          disabled={!props.canRemove}
          onClick={props.onRemove}
        >
          Remove
        </Button>
      </div>
      <div className="grid min-w-0 gap-4 sm:grid-cols-2">
        <TextField
          label={`Variant ${n} key`}
          mono
          value={variant.variantKey}
          error={errors[`variants.${index}.variantKey`]}
          onChange={(variantKey) => onChange({ ...variant, variantKey })}
        />
        <NumberField
          label={`Variant ${n} weight`}
          hint="Share of shoppers, in percent."
          value={variant.weight}
          error={errors[`variants.${index}.weight`]}
          onChange={(weight) => onChange({ ...variant, weight })}
        />
      </div>
      <SelectField
        label={`Variant ${n} shows`}
        hint="Pick a block from the Blocks tab. The variant keeps its own copy."
        value={source}
        options={options}
        error={errors[`variants.${index}.blocks`]}
        onChange={(next) => onChange(withSource(variant, next, blocks))}
      />
    </li>
  );
}

/** Create or edit a draft experiment. Saving puts it in the draft; nothing goes live here. */
export function ExperimentForm(props: {
  readonly initial: CheckoutCroExperimentConfig;
  readonly isNew: boolean;
  readonly blocks: readonly StaticCheckoutBlockEntry[];
  readonly takenIds: readonly string[];
  readonly onSave: (experiment: CheckoutCroExperimentConfig) => void;
  readonly onCancel: () => void;
}) {
  const [experiment, setExperiment] = useState(props.initial);
  const errors = experimentErrors(experiment, props.takenIds);
  const total = weightTotal(experiment);
  const setVariants = (variants: readonly CheckoutCroVariantConfig[]) =>
    setExperiment({ ...experiment, variants });
  const keys = experiment.variants.map((v) => v.variantKey);
  return (
    <div data-experiment-form="">
      <SectionCard
        title={props.isNew ? "New experiment" : "Edit experiment"}
        description="Split shoppers between variants and compare orders."
      >
        <TextField
          label="Experiment name"
          value={experiment.name}
          error={errors.name}
          onChange={(name) => setExperiment({ ...experiment, name })}
        />
        <div className="grid min-w-0 gap-4 sm:grid-cols-2">
          {props.isNew ? (
            <TextField
              label="Experiment ID"
              hint="Used in reports. It cannot change later."
              mono
              value={experiment.experimentId}
              error={errors.experimentId}
              onChange={(experimentId) => setExperiment({ ...experiment, experimentId })}
            />
          ) : null}
          <SelectField
            label="Where it shows"
            value={experiment.slot}
            options={SLOT_OPTIONS}
            onChange={(slot: CheckoutBlockSlot) => setExperiment({ ...experiment, slot })}
          />
        </div>
        <ol className="min-w-0 space-y-3">
          {experiment.variants.map((variant, index) => (
            <VariantFields
              key={index}
              index={index}
              variant={variant}
              errors={errors}
              blocks={props.blocks}
              canRemove={experiment.variants.length > 1}
              onChange={(next) =>
                setVariants(experiment.variants.map((v, i) => (i === index ? next : v)))
              }
              onRemove={() => setVariants(experiment.variants.filter((_, i) => i !== index))}
            />
          ))}
        </ol>
        <p
          data-weight-total=""
          role={errors.variants ? "alert" : undefined}
          className={`text-sm tabular-nums ${errors.variants ? "text-ds-danger" : "text-ds-muted"}`}
        >
          {errors.variants ?? `Weights add up to ${total}.`}
        </p>
        <div className="flex min-w-0 flex-wrap gap-2">
          <Button
            size="sm"
            variant="secondary"
            disabled={experiment.variants.length >= 6}
            onClick={() =>
              setVariants([
                ...experiment.variants,
                { variantKey: nextId("variant", keys), weight: 0, blocks: [] },
              ])
            }
          >
            Add variant
          </Button>
          <Button
            size="sm"
            variant="secondary"
            disabled={
              experiment.variants.length >= 6 || experiment.variants.some((v) => v.isHoldout)
            }
            onClick={() =>
              setVariants([
                ...experiment.variants,
                {
                  variantKey: keys.includes("holdout") ? nextId("holdout", keys) : "holdout",
                  weight: 0,
                  isHoldout: true,
                  blocks: HOLDOUT_BLOCKS,
                },
              ])
            }
          >
            Add holdout variant
          </Button>
        </div>
        {errors.form ? (
          <p role="alert" className="text-xs text-ds-danger">
            {errors.form}
          </p>
        ) : null}
        <div className="flex min-w-0 flex-wrap gap-2 border-t border-ds-line pt-4">
          <Button
            size="sm"
            variant="primary"
            disabled={hasFieldErrors(errors)}
            onClick={() => props.onSave(experiment)}
          >
            {props.isNew ? "Add to changes" : "Save to changes"}
          </Button>
          <Button size="sm" variant="ghost" onClick={props.onCancel}>
            Cancel
          </Button>
        </div>
      </SectionCard>
    </div>
  );
}
