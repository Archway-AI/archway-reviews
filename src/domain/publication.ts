import type { ActorKind } from "./actor.ts";
import { type Row, transition, type TransitionResult } from "./machine.ts";

/** Machine 1 (§2.3). Only `published` is readable on any public surface. */
export const PUBLICATION_STATES = [
  "received",
  "pending",
  "published",
  "rejected",
  "unpublished",
  "erased",
] as const;
export type PublicationState = (typeof PUBLICATION_STATES)[number];
export type PublicationFrom = PublicationState | "none";

/** The states a moderator has decided: the only ones the decided list and detail return. */
export const DECIDED_STATES = [
  "published",
  "rejected",
  "unpublished",
] as const satisfies readonly PublicationState[];
export type DecidedState = (typeof DECIDED_STATES)[number];

/** How another app kept a review off its pages. An import keeps it off ours until a person decides. */
export const HELD_BACK_AS = ["rejected", "hidden", "archived"] as const;
export type HeldBackAs = (typeof HELD_BACK_AS)[number];
export const heldBackAs = (sourceStatus: string): HeldBackAs | null =>
  HELD_BACK_AS.find((value) => value === sourceStatus) ?? null;

/**
 * Where a review stands against an overlapping export: on the store, waiting for its deadline, or
 * held offline until a person decides. A waiting review the import held back counts as held.
 */
export type Placement = "published" | "pending" | "held";
export function placementOf(
  state: PublicationState,
  held: HeldBackAs | null | undefined,
): Placement {
  if (state === "published") return "published";
  return (state === "pending" || state === "received") && held == null ? "pending" : "held";
}

/**
 * An export's placement a person must resolve against the review's. Every pair of different
 * places conflicts except a held review the export calls pending: accepting never starts the
 * deadline on a held review, so there is nothing to accept.
 */
export const placementConflicts = (live: Placement, incoming: Placement): boolean =>
  live !== incoming && !(live === "held" && incoming === "pending");

export const PUBLICATION_EVENTS = [
  "submit",
  "finish_screening",
  "import_published",
  "publish",
  "reject",
  "unpublish",
  "revert",
  "submit_revision",
  "publish_revision",
  "reject_revision",
  "release_hold",
  "erase",
] as const;
export type PublicationEvent = (typeof PUBLICATION_EVENTS)[number];

const LIVE: readonly PublicationFrom[] = [
  "received",
  "pending",
  "published",
  "rejected",
  "unpublished",
];

export const PUBLICATION_ROWS: readonly Row<PublicationFrom, PublicationEvent, ActorKind>[] = [
  { from: ["none"], event: "submit", actors: ["reviewer", "import"], to: "received" },
  // Screening runs first so the queue shows flags.
  { from: ["received"], event: "finish_screening", actors: ["system"], to: "pending" },
  { from: ["received"], event: "import_published", actors: ["import"], to: "published" },
  // A rule publishes at the decision deadline (D8), or for clean reviews once R7b turns it on.
  { from: ["pending"], event: "publish", actors: ["person", "rule"], to: "published" },
  { from: ["pending"], event: "reject", actors: ["person"], to: "rejected" },
  { from: ["published"], event: "unpublish", actors: ["person"], to: "unpublished" },
  // Undo returns to the state before the reverted decision. Reject only leaves `pending` and
  // unpublish only leaves `published`, so each revert has one possible target.
  { from: ["rejected"], event: "revert", actors: ["person"], to: "pending" },
  { from: ["unpublished"], event: "revert", actors: ["person"], to: "published" },
  // A source hold writes no decision, so no revert can undo it. A person's publish releases it.
  { from: ["unpublished"], event: "release_hold", actors: ["person"], to: "published" },
  // The public keeps `published_revision` until the new revision is decided.
  { from: ["published"], event: "submit_revision", actors: ["reviewer"], to: "published" },
  // Addition to the spec's table: the same edit before the first publish (R3's second submit).
  { from: ["pending"], event: "submit_revision", actors: ["reviewer"], to: "pending" },
  { from: ["published"], event: "publish_revision", actors: ["person", "rule"], to: "published" },
  { from: ["published"], event: "reject_revision", actors: ["person"], to: "published" },
  // Not a moderation decision: no reason code, never reverted. Terminal.
  { from: LIVE, event: "erase", actors: ["system"], to: "erased" },
];

export function publicationTransition(
  from: PublicationFrom,
  event: PublicationEvent,
  actor: ActorKind,
): TransitionResult<PublicationState> {
  return transition(PUBLICATION_ROWS, from, event, actor) as TransitionResult<PublicationState>;
}
