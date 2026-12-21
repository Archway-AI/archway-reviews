import type { OutboundWebhookTopic } from "./outbound-webhooks.ts";
import type { FlagCheck, ScreeningState } from "./screening.ts";

export const MODERATION_ALERT_KINDS = ["decision_sla", "flagged_day_3", "flagged_day_10"] as const;
export type ModerationAlertKind = (typeof MODERATION_ALERT_KINDS)[number];

export const FLAGGED_ALERT_DAYS = [3, 10] as const;

export const MODERATION_ALERT_TOPIC_BY_KIND = {
  decision_sla: "moderation.sla_breached",
  flagged_day_3: "moderation.flagged_day_3",
  flagged_day_10: "moderation.flagged_day_10",
} as const satisfies Record<ModerationAlertKind, OutboundWebhookTopic>;

const FLAGGED_DAY_BY_KIND: Record<ModerationAlertKind, (typeof FLAGGED_ALERT_DAYS)[number] | null> =
  { decision_sla: null, flagged_day_3: 3, flagged_day_10: 10 };

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** True for the kinds that fire only while the waiting revision has a flag nobody cleared. */
export function moderationAlertNeedsOpenFlag(kind: ModerationAlertKind): boolean {
  return FLAGGED_DAY_BY_KIND[kind] !== null;
}

/** How long after the waiting revision was submitted (DEADLINE_CLOCK) the alert falls due. */
export function moderationAlertDelayMs(
  kind: ModerationAlertKind,
  decisionSlaHours: number,
): number {
  const day = FLAGGED_DAY_BY_KIND[kind];
  return day === null ? decisionSlaHours * HOUR_MS : day * DAY_MS;
}

export function dueAtForModerationAlert(
  submittedAt: Date,
  kind: ModerationAlertKind,
  decisionSlaHours: number,
): Date {
  return new Date(submittedAt.getTime() + moderationAlertDelayMs(kind, decisionSlaHours));
}

/**
 * The webhook event id of an alert. It names the alert row alone, so a delivery log that outlives
 * the review cannot be joined back to it.
 */
export function moderationAlertEventId(alertId: string): string {
  return `moderation_alert:${alertId}`;
}

/** An alert as the admin API and the webhook show it: no rating, text, flag span or identity. */
export interface ModerationAlertRecord {
  readonly id: string;
  readonly kind: ModerationAlertKind;
  readonly reviewId: string;
  readonly revisionN: number;
  readonly subjectKind: "product" | "store";
  readonly productId: string | null;
  readonly screening: ScreeningState;
  readonly flagChecks: readonly FlagCheck[];
  readonly submittedAt: Date;
  readonly dueAt: Date;
  readonly deadlineAt: Date;
  readonly decisionSlaHours: number;
  readonly deadlineDays: number;
  readonly policyVersion: number;
  readonly triggeredAt: Date;
  readonly active: boolean;
}
