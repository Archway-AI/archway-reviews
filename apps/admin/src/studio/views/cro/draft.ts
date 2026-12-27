import type {
  CheckoutBlockSlot,
  CheckoutCroBlockSpec,
  CheckoutCroConfig,
  CheckoutCroExperimentConfig,
  ProfileExport,
  StaticCheckoutBlockEntry,
} from "../../../../../../src/domain/reviews-profile.ts";
import { type ExperimentStatus, slotLabel } from "./model.ts";

/**
 * The Checkout CRO draft. Every edit in the editor is one of these actions, and the reducer is the
 * only code that changes a draft. It keeps the draft in the order the profile stores it, so a draft
 * equals the live config exactly when nothing changed.
 */
export type CroDraftAction =
  | {
      readonly type: "addBlock";
      readonly id: string;
      readonly slot: CheckoutBlockSlot;
      readonly block: CheckoutCroBlockSpec;
    }
  | { readonly type: "updateBlock"; readonly id: string; readonly block: CheckoutCroBlockSpec }
  | { readonly type: "placeBlock"; readonly id: string; readonly target: string }
  | { readonly type: "moveBlock"; readonly id: string; readonly direction: "up" | "down" }
  | { readonly type: "toggleBlock"; readonly id: string; readonly enabled: boolean }
  | { readonly type: "removeBlock"; readonly id: string }
  | {
      readonly type: "upsertExperiment";
      readonly experiment: CheckoutCroExperimentConfig;
      /** The id the experiment had before this edit, when the edit renames it. */
      readonly replaces?: string;
    }
  | { readonly type: "removeExperiment"; readonly experimentId: string }
  | {
      readonly type: "setExperimentStatus";
      readonly experimentId: string;
      readonly change: StatusChange;
    }
  | { readonly type: "reset"; readonly config: CheckoutCroConfig };

export type StatusChange =
  | { readonly status: "running" | "paused" }
  | { readonly status: "concluded"; readonly winnerVariantKey: string };

const ALLOWED_FROM: Readonly<Record<StatusChange["status"], readonly ExperimentStatus[]>> = {
  running: ["draft", "paused"],
  paused: ["running"],
  concluded: ["running", "paused"],
};

const NOT_ALLOWED: Readonly<Record<StatusChange["status"], string>> = {
  running: "Only a draft or paused experiment can start.",
  paused: "Only a running experiment can pause.",
  concluded: "Only a running or paused experiment can conclude.",
};

/** Why `change` cannot happen to this experiment, or null when it can. */
export function statusChangeProblem(
  config: CheckoutCroConfig,
  experimentId: string,
  change: StatusChange,
): string | null {
  const experiment = config.experiments.find((e) => e.experimentId === experimentId);
  if (!experiment) return "Apply your changes first. This experiment is not live yet.";
  if (!ALLOWED_FROM[change.status].includes(experiment.status)) return NOT_ALLOWED[change.status];
  if (change.status === "running") {
    const other = config.experiments.find(
      (e) =>
        e.status === "running" && e.slot === experiment.slot && e.experimentId !== experimentId,
    );
    if (other)
      return `"${other.name}" is already running ${slotLabel(experiment.slot).toLowerCase()}. Pause or conclude it first.`;
  }
  if (
    change.status === "concluded" &&
    !experiment.variants.some((v) => v.variantKey === change.winnerVariantKey)
  )
    return "Pick the winning variant.";
  return null;
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** The order the profile stores checkout config in. */
export function sortConfig(config: CheckoutCroConfig): CheckoutCroConfig {
  return {
    blocks: config.blocks.toSorted(
      (a, b) =>
        compareCodeUnits(a.slot, b.slot) || a.order - b.order || compareCodeUnits(a.id, b.id),
    ),
    experiments: config.experiments
      .map((experiment) => ({
        ...experiment,
        variants: experiment.variants
          .map((variant) => ({
            ...variant,
            blocks: variant.blocks.toSorted(
              (a, b) => a.order - b.order || compareCodeUnits(a.id, b.id),
            ),
          }))
          .toSorted((a, b) => compareCodeUnits(a.variantKey, b.variantKey)),
      }))
      .toSorted((a, b) => compareCodeUnits(a.experimentId, b.experimentId)),
  };
}

/** JSON with sorted keys, so two configs compare equal whatever order their keys were set in. */
export function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .toSorted(([a], [b]) => compareCodeUnits(a, b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
}

export function sameConfig(a: CheckoutCroConfig, b: CheckoutCroConfig): boolean {
  return stableJson(sortConfig(a)) === stableJson(sortConfig(b));
}

/** A domain-scoped proposal: the API merges it onto the live profile, so other sections stay put. */
export function croProposal(exported: ProfileExport, config: CheckoutCroConfig) {
  return { schemaVersion: exported.profile.schemaVersion, checkoutCro: config } as const;
}

function moveBlock(
  blocks: readonly StaticCheckoutBlockEntry[],
  id: string,
  action: Extract<CroDraftAction, { type: "moveBlock" | "placeBlock" }>,
): readonly StaticCheckoutBlockEntry[] {
  const entry = blocks.find((b) => b.id === id);
  if (!entry) return blocks;
  const slot = blocks.filter((b) => b.slot === entry.slot);
  const from = slot.indexOf(entry);
  const to =
    action.type === "placeBlock"
      ? slot.findIndex((b) => b.id === action.target)
      : action.direction === "up"
        ? from - 1
        : from + 1;
  if (from === to || to < 0 || to >= slot.length) return blocks;
  const reordered = [...slot];
  reordered.splice(from, 1);
  reordered.splice(to, 0, entry);
  const order = new Map(reordered.map((b, index) => [b.id, index + 1]));
  return blocks.map((b) => (order.has(b.id) ? { ...b, order: order.get(b.id)! } : b));
}

function apply(state: CheckoutCroConfig, action: CroDraftAction): CheckoutCroConfig {
  switch (action.type) {
    case "addBlock": {
      if (state.blocks.some((b) => b.id === action.id)) return state;
      const last = Math.max(
        0,
        ...state.blocks.filter((b) => b.slot === action.slot).map((b) => b.order),
      );
      const entry = {
        id: action.id,
        slot: action.slot,
        order: Math.min(100, last + 1),
        enabled: true,
        block: action.block,
      };
      return { ...state, blocks: [...state.blocks, entry] };
    }
    case "updateBlock":
      return {
        ...state,
        blocks: state.blocks.map((b) => (b.id === action.id ? { ...b, block: action.block } : b)),
      };
    case "placeBlock":
    case "moveBlock": {
      const blocks = moveBlock(state.blocks, action.id, action);
      return blocks === state.blocks ? state : { ...state, blocks };
    }
    case "toggleBlock":
      return {
        ...state,
        blocks: state.blocks.map((b) =>
          b.id === action.id ? { ...b, enabled: action.enabled } : b,
        ),
      };
    case "removeBlock":
      return { ...state, blocks: state.blocks.filter((b) => b.id !== action.id) };
    case "upsertExperiment": {
      const previousId = action.replaces ?? action.experiment.experimentId;
      const existing = state.experiments.find((e) => e.experimentId === previousId);
      if (existing && existing.status !== "draft") return state;
      const clash = state.experiments.some(
        (e) => e.experimentId === action.experiment.experimentId && e.experimentId !== previousId,
      );
      if (clash) return state;
      const next = { ...action.experiment, status: "draft" as const, winnerVariantKey: null };
      return {
        ...state,
        experiments: [...state.experiments.filter((e) => e.experimentId !== previousId), next],
      };
    }
    case "removeExperiment": {
      const target = state.experiments.find((e) => e.experimentId === action.experimentId);
      if (target?.status !== "draft") return state;
      return { ...state, experiments: state.experiments.filter((e) => e !== target) };
    }
    case "setExperimentStatus": {
      if (statusChangeProblem(state, action.experimentId, action.change)) return state;
      const { change } = action;
      return {
        ...state,
        experiments: state.experiments.map((e) =>
          e.experimentId !== action.experimentId
            ? e
            : {
                ...e,
                status: change.status,
                winnerVariantKey: change.status === "concluded" ? change.winnerVariantKey : null,
              },
        ),
      };
    }
    case "reset":
      return action.config;
  }
}

export function croDraftReducer(
  state: CheckoutCroConfig,
  action: CroDraftAction,
): CheckoutCroConfig {
  const next = apply(state, action);
  return next === state ? state : sortConfig(next);
}
