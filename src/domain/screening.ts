import type { ActorKind } from "./actor.ts";
import { type Row, transition, type TransitionResult } from "./machine.ts";

/** Machine 2 (§2.3). The state belongs to a revision: a new revision starts at `not_run`. */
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
  // Imported rows published at the source are not re-screened.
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
