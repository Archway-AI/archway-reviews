import type { ActorKind } from "./actor.ts";
import { type Row, transition, type TransitionResult } from "./machine.ts";

export const SCREENING_STATES = ["not_run", "clean", "flagged", "not_applicable"] as const;
export type ScreeningState = (typeof SCREENING_STATES)[number];
export type ScreeningFrom = ScreeningState | "none";

export const SCREENING_EVENTS = [
  "create",
  "create_not_applicable",
  "finish_clean",
  "finish_flagged",
] as const;
export type ScreeningEvent = (typeof SCREENING_EVENTS)[number];

const SCREENING_ROWS: readonly Row<ScreeningFrom, ScreeningEvent, ActorKind>[] = [
  { from: ["none"], event: "create", to: "not_run" },
  { from: ["none"], event: "create_not_applicable", to: "not_applicable" },
  { from: ["not_run"], event: "finish_clean", to: "clean" },
  { from: ["not_run"], event: "finish_flagged", to: "flagged" },
];

export function screeningTransition(
  from: ScreeningFrom,
  event: ScreeningEvent,
): TransitionResult<ScreeningState> {
  return transition(SCREENING_ROWS, from, event) as TransitionResult<ScreeningState>;
}

export const FLAG_CHECKS = ["profanity", "personal_info", "spam_links", "duplicate"] as const;
export type FlagCheck = (typeof FLAG_CHECKS)[number];

export const FLAG_STATUSES = ["open", "cleared", "upheld"] as const;
export type FlagStatus = (typeof FLAG_STATUSES)[number];
export type FlagEvent = "clear" | "uphold";

const FLAG_ROWS: readonly Row<FlagStatus, FlagEvent, ActorKind>[] = [
  { from: ["open"], event: "clear", actors: ["person"], to: "cleared" },
  { from: ["open"], event: "uphold", actors: ["person"], to: "upheld" },
];

/** A flag moves from `open` to `cleared` or `upheld` only by a person. */
export function flagTransition(
  from: FlagStatus,
  event: FlagEvent,
  actor: ActorKind,
): TransitionResult<FlagStatus> {
  return transition(FLAG_ROWS, from, event, actor);
}

export interface ScreeningInput {
  readonly title: string | null;
  readonly body: string;
  readonly authorName: string | null;
}

export interface ScreeningFinding {
  readonly check: FlagCheck;
  /** The text that tripped the check; null for a check that has no span, such as a duplicate. */
  readonly span: string | null;
}

const PROFANITY = /\b(?:shit\w*|fuck\w*|bitch\w*|asshole\w*|cunt\w*|bastard\w*)\b/gi;
const EMAIL = /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24}/g;
/**
 * A phone number needs at least 7 digits and phone formatting: a leading `+`, grouping separators
 * or parentheses, or a bare run of exactly 10 digits. A bare 8-9 digit run is an order or SKU
 * number, and so is any run after `#`, `SKU` or `Order`. ISO dates are blanked before the scan.
 */
const PHONE =
  /(?<![\w#])(?<!\b(?:sku|order|ord|item|ref|id|no|number)\s*[:#.-]?\s*)(?:\+\d[\d\s().-]{6,}\d|\(\d{2,4}\)[\s.-]*\d[\d\s.-]{4,}\d|\d{2,4}(?:[\s.-]\d{2,4}){2,}(?![\w-])|\d{10}(?!\w))/gi;
const ISO_DATE = /(?<!\d)\d{4}-\d{2}-\d{2}(?!\d)/g;
const MIN_PHONE_DIGITS = 7;
const LINK = /\bhttps?:\/\/\S+|\bwww\.\S+/gi;

const MAX_CUSTOM_WORDS = 200;
const MAX_CUSTOM_WORD_CHARS = 40;

export const MAX_SPANS_PER_CHECK = 5;
export const MAX_FINDINGS_PER_REVISION = 20;
export const MAX_SPAN_CHARS = 200;

/** Whole-word, case-insensitive pattern over a tenant's own words; null when there are none. */
function customProfanityPattern(words: readonly string[] | undefined): RegExp | null {
  const usable = (words ?? [])
    .slice(0, MAX_CUSTOM_WORDS)
    .map((word) => word.trim().slice(0, MAX_CUSTOM_WORD_CHARS))
    .filter((word) => word !== "")
    .map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (usable.length === 0) return null;
  return new RegExp(`(?<![\\p{L}\\p{N}_])(?:${usable.join("|")})(?![\\p{L}\\p{N}_])`, "giu");
}

export function runScreening(
  input: ScreeningInput,
  enabled: Readonly<Record<FlagCheck, boolean>>,
  context: { readonly duplicate: boolean; readonly customProfanityWords?: readonly string[] },
): ScreeningFinding[] {
  const text = [input.title, input.body, input.authorName]
    .filter((part) => part !== null && part !== "")
    .join("\n");
  const found: ScreeningFinding[] = [];
  const spans = new Map<FlagCheck, Set<string>>();
  const scan = (check: FlagCheck, pattern: RegExp, source = text, minDigits = 0): void => {
    const seen = spans.get(check) ?? new Set<string>();
    spans.set(check, seen);
    for (const match of source.matchAll(pattern)) {
      if (found.length >= MAX_FINDINGS_PER_REVISION || seen.size >= MAX_SPANS_PER_CHECK) return;
      if (match[0].replace(/\D/g, "").length < minDigits) continue;
      const span = match[0].slice(0, MAX_SPAN_CHARS);
      if (seen.has(span)) continue;
      seen.add(span);
      found.push({ check, span });
    }
  };
  if (enabled.personal_info) {
    scan("personal_info", EMAIL);
    scan("personal_info", PHONE, text.replace(ISO_DATE, "\n"), MIN_PHONE_DIGITS);
  }
  if (enabled.spam_links) scan("spam_links", LINK);
  if (enabled.profanity) {
    scan("profanity", PROFANITY);
    const custom = customProfanityPattern(context.customProfanityWords);
    if (custom) scan("profanity", custom);
  }
  if (enabled.duplicate && context.duplicate && found.length < MAX_FINDINGS_PER_REVISION)
    found.push({ check: "duplicate", span: null });
  return found;
}
