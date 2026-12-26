import { type Row, transition, type TransitionResult } from "./machine.ts";
import type { RequestPolicyConfig } from "./reviews-profile.ts";

/** Machine 4 (§4.4). Opens, clicks and mail delivery are timestamps, not states. */
export const REQUEST_STATES = [
  "waiting_for_trigger",
  "scheduled",
  "sent",
  "submitted",
  "bounced",
  "complained",
  "not_requested",
] as const;
export type RequestState = (typeof REQUEST_STATES)[number];
export type RequestFrom = RequestState | "none";

/**
 * One request row per order per step, sent in this order. `reminder` is the first reminder (its
 * name predates a second one), and `reminder_2` the second.
 */
export const REQUEST_STEPS = ["first", "reminder", "reminder_2"] as const;
export type RequestStep = (typeof REQUEST_STEPS)[number];

/** Queued steps can outlive the policy that scheduled them. */
export function requestStepEnabled(policy: RequestPolicyConfig, step: RequestStep): boolean {
  const index = REQUEST_STEPS.indexOf(step);
  return policy.enabled && index >= 0 && index <= policy.reminders;
}

/** The step to schedule after `step` is accepted, or null once `reminders` reminders are used. */
export function nextRequestStep(step: RequestStep, reminders: number): RequestStep | null {
  const next = REQUEST_STEPS.indexOf(step) + 1;
  return next <= reminders ? (REQUEST_STEPS[next] ?? null) : null;
}

export const REQUEST_EXIT_REASONS = [
  "no_consent",
  "suppressed",
  "recent_request",
  "already_reviewed",
  "no_email",
  "product_excluded",
  // Historical only: reminders no longer wait for an open or a click, which privacy proxies hide.
  "no_engagement",
  "order_cancelled",
  "test_order",
  "paused",
  "send_failed",
] as const;
export type RequestExitReason = (typeof REQUEST_EXIT_REASONS)[number];

/** `not_requested` always carries its reason; no other state may. */
export type RequestStatus =
  | { readonly state: Exclude<RequestState, "not_requested"> }
  | { readonly state: "not_requested"; readonly exitReason: RequestExitReason };

export const REQUEST_EVENTS = [
  "create_waiting",
  "create_reminder",
  "trigger_seen",
  "eligibility_failed",
  "sender_accepted",
  "sender_refused",
  "review_submitted",
  "hard_bounce",
  "complaint",
] as const;
export type RequestEvent = (typeof REQUEST_EVENTS)[number];

const REQUEST_ROWS: readonly Row<RequestFrom, RequestEvent, never>[] = [
  { from: ["none"], event: "create_waiting", to: "waiting_for_trigger" },
  // A reminder is its own row, created once the first step reaches `sent` (§4.4).
  { from: ["none"], event: "create_reminder", to: "scheduled" },
  { from: ["waiting_for_trigger"], event: "trigger_seen", to: "scheduled" },
  { from: ["waiting_for_trigger", "scheduled"], event: "eligibility_failed", to: "not_requested" },
  { from: ["scheduled"], event: "sender_accepted", to: "sent" },
  { from: ["scheduled"], event: "sender_refused", to: "not_requested" },
  { from: ["sent"], event: "review_submitted", to: "submitted" },
  { from: ["sent"], event: "hard_bounce", to: "bounced" },
  { from: ["sent"], event: "complaint", to: "complained" },
];

export function requestTransition(
  from: RequestFrom,
  event: RequestEvent,
): TransitionResult<RequestState> {
  return transition(REQUEST_ROWS, from, event) as TransitionResult<RequestState>;
}
