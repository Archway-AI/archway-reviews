import type {
  CheckoutCroConfig,
  CheckoutCroExperimentConfig,
  StaticCheckoutBlockEntry,
} from "../../../../../../src/domain/reviews-profile.ts";
import { stableJson } from "./draft.ts";
import { describeBlock, slotLabel } from "./model.ts";

function blockName(entry: StaticCheckoutBlockEntry): string {
  const info = describeBlock(entry.block);
  const detail = entry.block.type === "callout_banner" ? ` "${info.detail}"` : "";
  return `${info.kind}${detail} ${slotLabel(entry.slot).toLowerCase()}`;
}

function blockChanges(
  before: readonly StaticCheckoutBlockEntry[],
  after: readonly StaticCheckoutBlockEntry[],
): string[] {
  const prior = new Map(before.map((b) => [b.id, b]));
  const next = new Map(after.map((b) => [b.id, b]));
  const lines: string[] = [];
  for (const entry of after) {
    const old = prior.get(entry.id);
    if (!old) {
      lines.push(`Add ${blockName(entry)}${entry.enabled ? "" : ", turned off"}`);
      continue;
    }
    if (stableJson(old.block) !== stableJson(entry.block)) lines.push(`Edit ${blockName(entry)}`);
    if (old.enabled !== entry.enabled)
      lines.push(`Turn ${entry.enabled ? "on" : "off"} ${blockName(entry)}`);
    if (old.slot !== entry.slot || old.order !== entry.order)
      lines.push(`Move ${blockName(entry)} to position ${entry.order}`);
  }
  for (const entry of before) if (!next.has(entry.id)) lines.push(`Delete ${blockName(entry)}`);
  return lines;
}

function statusLine(experiment: CheckoutCroExperimentConfig, from: string): string {
  const name = `"${experiment.name}"`;
  switch (experiment.status) {
    case "running":
      return from === "paused" ? `Resume ${name}` : `Start ${name}`;
    case "paused":
      return `Pause ${name}`;
    case "concluded":
      return `Conclude ${name} with variant ${experiment.winnerVariantKey ?? "none"} as the winner`;
    case "draft":
      return `Move ${name} back to draft`;
  }
}

function experimentChanges(
  before: readonly CheckoutCroExperimentConfig[],
  after: readonly CheckoutCroExperimentConfig[],
): string[] {
  const prior = new Map(before.map((e) => [e.experimentId, e]));
  const next = new Map(after.map((e) => [e.experimentId, e]));
  const lines: string[] = [];
  for (const experiment of after) {
    const old = prior.get(experiment.experimentId);
    if (!old) {
      lines.push(`Add experiment "${experiment.name}" as a draft`);
      continue;
    }
    const { status, winnerVariantKey, ...rest } = experiment;
    const { status: oldStatus, winnerVariantKey: oldWinner, ...oldRest } = old;
    if (stableJson(rest) !== stableJson(oldRest))
      lines.push(`Edit experiment "${experiment.name}"`);
    if (status !== oldStatus || winnerVariantKey !== oldWinner)
      lines.push(statusLine(experiment, oldStatus));
  }
  for (const experiment of before)
    if (!next.has(experiment.experimentId)) lines.push(`Delete experiment "${experiment.name}"`);
  return lines;
}

/** What moving from `before` to `after` does, one plain sentence per change. */
export function describeCroChanges(
  before: CheckoutCroConfig,
  after: CheckoutCroConfig,
): readonly string[] {
  return [
    ...blockChanges(before.blocks, after.blocks),
    ...experimentChanges(before.experiments, after.experiments),
  ];
}
