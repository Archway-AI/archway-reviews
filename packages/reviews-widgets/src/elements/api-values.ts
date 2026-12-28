import type { CustomQuestion } from "./types.ts";

type Rec = Record<string, unknown>;

export function isRec(value: unknown): value is Rec {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function str(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

export function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function count(value: unknown): number {
  const n = num(value);
  return n !== null && n > 0 ? Math.floor(n) : 0;
}

export function list<T>(value: unknown, parse: (item: unknown) => T | null): T[] {
  if (!Array.isArray(value)) return [];
  const out: T[] = [];
  for (const item of value) {
    const parsed = parse(item);
    if (parsed !== null) out.push(parsed);
  }
  return out;
}

/** A W1-C `PublicQuestion`. An unknown kind, or a choice with no options, is dropped. */
export function parseCustomQuestion(value: unknown): CustomQuestion | null {
  if (!isRec(value)) return null;
  const attributeKey = str(value.attributeKey);
  const label = str(value.label);
  if (!attributeKey || !label) return null;
  const base = {
    attributeKey,
    label,
    helpText: str(value.helpText) || null,
    required: value.required === true,
  };
  const { kind } = value;
  if (kind === "scale_1_5") {
    const lowLabel = str(value.lowLabel);
    const midLabel = str(value.midLabel);
    const highLabel = str(value.highLabel);
    return lowLabel && midLabel && highLabel
      ? { ...base, kind, lowLabel, midLabel, highLabel }
      : null;
  }
  const options = list(value.options, str);
  if (options.length === 0) return null;
  if (kind === "multi_choice") {
    return { ...base, kind, options, maxSelections: count(value.maxSelections) || options.length };
  }
  return kind === "single_choice" || kind === "profile_attribute"
    ? { ...base, kind, options }
    : null;
}
