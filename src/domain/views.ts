import type { HeldBackAs, PublicationState } from "./publication.ts";
import { err, ok, type Result } from "./result.ts";
import type { FlagCheck, FlagStatus, ScreeningState } from "./screening.ts";

// Rating-blind moderation (RV2 §0.4): a decision screen shows stars only after a decision. So the
// types for an undecided review and an undecided revision have no rating field at all.

export const MEDIA_STATUSES = ["pending", "published", "rejected"] as const;
export type MediaStatus = (typeof MEDIA_STATUSES)[number];

/** One attached buyer photo or video as shown in the rating-blind moderation queue. */
export interface ModerationMediaView {
  readonly id: string;
  readonly kind: "image" | "video";
  readonly status: MediaStatus;
  readonly width: number | null;
  readonly height: number | null;
}

export const MEDIA_MODERATION_ACTIONS = ["reject", "restore"] as const;
export type MediaModerationAction = (typeof MEDIA_MODERATION_ACTIONS)[number];

/** Per-media moderation command. Strictly rating-blind; unknown fields are refused at runtime. */
export interface MediaModerationCommand {
  readonly action: MediaModerationAction;
}

export type MediaModerationParseError = {
  readonly code: "invalid_command" | "unknown_action" | "unknown_field";
  readonly field: string;
};

export function parseMediaModerationCommand(
  input: unknown,
): Result<MediaModerationCommand, MediaModerationParseError> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return err({ code: "invalid_command", field: "" });
  }
  const record = input as Record<string, unknown>;
  const extra = Object.keys(record).find((key) => key !== "action");
  if (extra !== undefined) return err({ code: "unknown_field", field: extra });
  if (record.action === "reject" || record.action === "restore") {
    return ok({ action: record.action });
  }
  return err({ code: "unknown_action", field: "action" });
}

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
  /** Set when the app it came from kept it off its pages. The deadline does not publish it. */
  readonly heldBackAs?: HeldBackAs;
  readonly pending: BlindRevisionView;
  readonly media?: readonly ModerationMediaView[];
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
  readonly escalation?: { readonly version: number; readonly escalated: boolean };
  readonly review: BlindReviewView;
  readonly published: PublishedContextView | null;
}
