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
const PHONE = /\+?\d(?:[\s().-]*\d){7,}/g;
const LINK = /\bhttps?:\/\/\S+|\bwww\.\S+/gi;

export const MAX_SPANS_PER_CHECK = 5;
export const MAX_FINDINGS_PER_REVISION = 20;
export const MAX_SPAN_CHARS = 200;

export function runScreening(
  input: ScreeningInput,
  enabled: Readonly<Record<FlagCheck, boolean>>,
  context: { readonly duplicate: boolean },
): ScreeningFinding[] {
  const text = [input.title, input.body, input.authorName]
    .filter((part) => part !== null && part !== "")
    .join("\n");
  const found: ScreeningFinding[] = [];
  const spans = new Map<FlagCheck, Set<string>>();
  const scan = (check: FlagCheck, pattern: RegExp): void => {
    const seen = spans.get(check) ?? new Set<string>();
    spans.set(check, seen);
    for (const match of text.matchAll(pattern)) {
      if (found.length >= MAX_FINDINGS_PER_REVISION || seen.size >= MAX_SPANS_PER_CHECK) return;
      const span = match[0].slice(0, MAX_SPAN_CHARS);
      if (seen.has(span)) continue;
      seen.add(span);
      found.push({ check, span });
    }
  };
  if (enabled.personal_info) {
    scan("personal_info", EMAIL);
    scan("personal_info", PHONE);
  }
  if (enabled.spam_links) scan("spam_links", LINK);
  if (enabled.profanity) scan("profanity", PROFANITY);
  if (enabled.duplicate && context.duplicate && found.length < MAX_FINDINGS_PER_REVISION)
    found.push({ check: "duplicate", span: null });
  return found;
}
