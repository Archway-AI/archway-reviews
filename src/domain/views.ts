import type { PublicationState } from "./publication.ts";
import type { FlagCheck, FlagStatus, ScreeningState } from "./screening.ts";

// Rating-blind moderation (RV2 §0.4): a decision screen shows stars only after a decision. So the
// types for an undecided review and an undecided revision have no rating field at all.

export interface FlagView {
  readonly id: string;
  readonly check: FlagCheck;
  readonly span: string | null;
  readonly status: FlagStatus;
}

/** A revision that waits for a decision. No rating. */
export interface BlindRevisionView {
  readonly n: number;
  readonly title: string | null;
  readonly body: string;
  readonly submittedAt: Date;
  readonly screening: ScreeningState;
  readonly flags: readonly FlagView[];
}

/** A review as the moderation queue shows it before any decision. No rating anywhere in it. */
export interface BlindReviewView {
  readonly id: string;
  readonly subjectKind: "product" | "store";
  readonly productId: string | null;
  readonly authorDisplayName: string | null;
  readonly state: PublicationState;
  readonly submittedAt: Date;
  readonly pending: BlindRevisionView;
}

/** The revision the public sees. It has a rating because a person or a rule has decided on it. */
export interface DecidedRevisionView {
  readonly n: number;
  readonly title: string | null;
  readonly body: string;
  readonly rating: number;
}

/**
 * The published revision shown beside a pending edit, for context. It has no rating either: the
 * old rating is public, but beside an angry edit it invites rejecting the edit to keep the stars
 * (J5). The rating of a revision appears only once that revision has a decision.
 */
export interface PublishedContextView {
  readonly n: number;
  readonly title: string | null;
  readonly body: string;
}

/** One queue item: the pending revision, blind, beside the published text when there is one. */
export interface ModerationItem {
  readonly review: BlindReviewView;
  readonly published: PublishedContextView | null;
}
