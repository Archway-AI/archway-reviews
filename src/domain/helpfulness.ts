import { createHmac } from "node:crypto";
import type { Keyring } from "./keyring.ts";
import { isRecord } from "./policy.ts";

export const HELPFUL_VOTES = ["yes", "no"] as const;
export type HelpfulVote = (typeof HELPFUL_VOTES)[number];

export const ABUSE_REASONS = ["spam", "abusive", "personal_info", "fake", "unrelated"] as const;
export type AbuseReason = (typeof ABUSE_REASONS)[number];

/**
 * Distinct shoppers whose reports raise one moderation alert for a review. A report never
 * unpublishes a review: a crowd of reports could otherwise bury a fair negative review (465.7).
 */
export const DEFAULT_ABUSE_REPORT_THRESHOLD = 3;
export const MAX_ABUSE_NOTE_LENGTH = 500;
const MAX_USER_AGENT_LENGTH = 512;

/** What a public request tells apart one shopper from another. Never stored. */
export interface ShopperFingerprint {
  readonly ip: string;
  readonly userAgent: string;
}

export interface AbuseReportInput {
  readonly reason: AbuseReason;
  readonly note: string | null;
}

/**
 * A keyed HMAC of the shopper's address and user agent, under a key derived for the tenant, so
 * the same shopper hashes differently in every shop and the address cannot be recovered. A key
 * rotation lets each shopper vote or report once more.
 */
export function shopperHmac(
  keyring: Keyring,
  tenantId: string,
  shopper: ShopperFingerprint,
): string {
  const key = keyring.tenantKey(tenantId, keyring.currentKeyId(tenantId), "shopper_signal");
  return createHmac("sha256", key)
    .update(`${shopper.ip}\n${shopper.userAgent.slice(0, MAX_USER_AGENT_LENGTH)}`, "utf8")
    .digest("hex");
}

function isOneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (values as readonly string[]).includes(value);
}

/** `{ vote: "yes" | "no" }`, else null. */
export function parseHelpfulVote(body: unknown): HelpfulVote | null {
  return isRecord(body) && isOneOf(HELPFUL_VOTES, body.vote) ? body.vote : null;
}

/** `{ reason, note? }`. A blank note is no note. Null for anything else. */
export function parseAbuseReport(body: unknown): AbuseReportInput | null {
  if (!isRecord(body) || !isOneOf(ABUSE_REASONS, body.reason)) return null;
  if (body.note === undefined || body.note === null) return { reason: body.reason, note: null };
  if (typeof body.note !== "string" || body.note.includes("\0")) return null;
  const note = body.note.trim();
  if (note.length > MAX_ABUSE_NOTE_LENGTH) return null;
  return { reason: body.reason, note: note === "" ? null : note };
}

/** The webhook event id of an abuse alert. It names the alert row alone, never the review. */
export function abuseAlertEventId(alertId: string): string {
  return `abuse_alert:${alertId}`;
}

/** An abuse alert as the webhook shows it: no rating, text, note or shopper. */
export interface AbuseAlertRecord {
  readonly id: string;
  readonly reviewId: string;
  readonly subjectKind: "product" | "store";
  readonly productId: string | null;
  readonly reportCount: number;
  readonly threshold: number;
  readonly reasons: Readonly<Record<AbuseReason, number>>;
  readonly triggeredAt: Date;
}
