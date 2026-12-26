// Outbound webhooks: topic catalog, endpoint input validation, signing, verification, retry
// schedule and FTC-safe payload shaping. Pure: only node:crypto and sibling domain modules.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  MAX_WEBHOOK_ENDPOINTS_PER_TENANT,
  MAX_WEBHOOK_URL_LENGTH,
  OUTBOUND_WEBHOOK_TOPICS,
  isOutboundWebhookTopic,
  validateOutboundWebhookInput,
  type OutboundWebhookInput,
  type OutboundWebhookInputError,
  type OutboundWebhookTopic,
} from "./outbound-webhook-input.ts";
import { isRecord } from "./policy.ts";
import { err, ok, type Result } from "./result.ts";
import { isPrivateOrReservedIp } from "./ssrf.ts";

export {
  MAX_WEBHOOK_ENDPOINTS_PER_TENANT,
  MAX_WEBHOOK_URL_LENGTH,
  OUTBOUND_WEBHOOK_TOPICS,
  isOutboundWebhookTopic,
  validateOutboundWebhookInput,
  type OutboundWebhookInput,
  type OutboundWebhookInputError,
  type OutboundWebhookTopic,
};

export const MAX_DELIVERY_ATTEMPTS = 6;
/** Seconds to wait after attempt N fails (1m, 5m, 30m, 2h, 12h). */
export const WEBHOOK_RETRY_BACKOFF_SECONDS = [60, 300, 1800, 7200, 43200] as const;
export const WEBHOOK_SIGNATURE_TOLERANCE_SECONDS = 300;
export const MAX_WEBHOOK_PAYLOAD_BYTES = 64 * 1024;
export const WEBHOOK_SECRET_PREFIX = "whsec_";

/** True when every resolved address is public; an empty answer is refused (fail closed). */
export function allResolvedIpsArePublic(ips: readonly string[]): boolean {
  return ips.length > 0 && ips.every((ip) => !isPrivateOrReservedIp(ip));
}

export function generateWebhookSigningSecret(): string {
  return WEBHOOK_SECRET_PREFIX + randomBytes(32).toString("base64url");
}

export interface SignOutboundWebhookInput {
  readonly secret: string;
  readonly timestampSec: number;
  readonly eventId: string;
  readonly topic: string;
  readonly rawBody: string;
}

/** `v1=<hex HMAC-SHA256(secret, "${timestampSec}.${eventId}.${topic}.${rawBody}")>`. */
export function signOutboundWebhookPayload(input: SignOutboundWebhookInput): string {
  const mac = createHmac("sha256", input.secret)
    .update(`${input.timestampSec}.${input.eventId}.${input.topic}.${input.rawBody}`, "utf8")
    .digest("hex");
  return `v1=${mac}`;
}

export interface VerifyOutboundWebhookInput extends SignOutboundWebhookInput {
  readonly signature: string;
  readonly nowSec: number;
  readonly toleranceSec?: number;
}

/**
 * Receiver-side check (exported for SDK docs and tests): constant-time compare and a ±300s clock
 * skew window so a captured request cannot be replayed later.
 */
export function verifyOutboundWebhookSignature(input: VerifyOutboundWebhookInput): boolean {
  const tolerance = input.toleranceSec ?? WEBHOOK_SIGNATURE_TOLERANCE_SECONDS;
  if (!Number.isSafeInteger(input.timestampSec) || !Number.isFinite(input.nowSec)) return false;
  if (Math.abs(input.nowSec - input.timestampSec) > tolerance) return false;
  const expected = Buffer.from(signOutboundWebhookPayload(input), "utf8");
  const given = Buffer.from(input.signature, "utf8");
  return given.byteLength === expected.byteLength && timingSafeEqual(given, expected);
}

export type RetryAfter = { readonly seconds: number } | { readonly atMs: number };

/** Keep only a single, unambiguous server delay. Never store the response header. */
export function deliveryRetryAfter(values?: readonly string[]): RetryAfter | undefined {
  if (values?.length !== 1) return;
  const value = values[0]!.trim();
  if (/^\d+$/.test(value))
    return { seconds: Math.min(Number(value), WEBHOOK_RETRY_BACKOFF_SECONDS.at(-1)!) };
  if (value.length !== 29) return;
  const date = new Date(value);
  if (Number.isFinite(date.getTime()) && date.toUTCString() === value)
    return { atMs: date.getTime() };
}

/**
 * When to retry after `attempts` failed deliveries, or `null` once the attempt budget is spent
 * (the delivery moves to `dead_letter`).
 */
export function nextWebhookRetryAt(
  attempts: number,
  now: Date,
  status?: number | null,
  retryAfter?: unknown,
): Date | null {
  if (!Number.isSafeInteger(attempts) || attempts < 1) {
    return new Date(now.getTime() + WEBHOOK_RETRY_BACKOFF_SECONDS[0] * 1000);
  }
  if (attempts >= MAX_DELIVERY_ATTEMPTS) return null;
  const delay =
    WEBHOOK_RETRY_BACKOFF_SECONDS[
      Math.min(attempts - 1, WEBHOOK_RETRY_BACKOFF_SECONDS.length - 1)
    ]!;
  const backoff = now.getTime() + delay * 1000;
  if ((status !== 429 && status !== 503) || !isRecord(retryAfter)) return new Date(backoff);
  const hasSeconds = Object.hasOwn(retryAfter, "seconds");
  if (hasSeconds === Object.hasOwn(retryAfter, "atMs")) return new Date(backoff);
  const value = hasSeconds ? retryAfter.seconds : retryAfter.atMs;
  if (typeof value !== "number" || !Number.isSafeInteger(value)) return new Date(backoff);
  const requested = hasSeconds ? now.getTime() + value * 1000 : value;
  const ceiling = now.getTime() + WEBHOOK_RETRY_BACKOFF_SECONDS.at(-1)! * 1000;
  return new Date(Math.max(backoff, Math.min(requested, ceiling)));
}

/**
 * Topics about content that is not (or not yet) public. FTC 16 CFR 465.7 forbids suppressing
 * reviews by rating, so we never hand a receiver the star rating of unpublished content: a Flow or
 * webhook consumer cannot build "only publish 4-5 stars" gating on top of these events.
 */
export const RATING_REDACTED_TOPICS: ReadonlySet<OutboundWebhookTopic> = new Set([
  "review.submitted",
  "review.rejected",
  "question.submitted",
  "moderation.sla_breached",
  "moderation.flagged_day_3",
  "moderation.flagged_day_10",
  "moderation.abuse_reported",
]);

const RATING_KEY_TOKENS = new Set([
  "rating",
  "ratings",
  "ratingvalue",
  "star",
  "stars",
  "starrating",
  "score",
  "scores",
  "sentiment",
  "sentiments",
]);

function isRatingLikeKey(key: string): boolean {
  const parts = key
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  return parts.some((part) => RATING_KEY_TOKENS.has(part));
}

function stripRatings(value: unknown, depth: number): unknown {
  if (depth > 16) return null;
  if (Array.isArray(value)) return value.map((item) => stripRatings(item, depth + 1));
  if (!isRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (isRatingLikeKey(key)) continue;
    out[key] = stripRatings(child, depth + 1);
  }
  return out;
}

export type OutboundPayloadError = "payload_not_object" | "payload_too_large";

/**
 * Shapes an event payload for delivery: must be a JSON object under 64 KiB, and rating-like keys
 * are removed at every depth for topics about unpublished content.
 */
export function prepareOutboundPayload(
  topic: OutboundWebhookTopic,
  payload: unknown,
): Result<Record<string, unknown>, OutboundPayloadError> {
  if (!isRecord(payload)) return err("payload_not_object");
  let shaped: Record<string, unknown>;
  try {
    shaped = JSON.parse(JSON.stringify(payload)) as Record<string, unknown>;
  } catch {
    return err("payload_not_object");
  }
  if (RATING_REDACTED_TOPICS.has(topic)) {
    shaped = stripRatings(shaped, 0) as Record<string, unknown>;
  }
  if (Buffer.byteLength(JSON.stringify(shaped), "utf8") > MAX_WEBHOOK_PAYLOAD_BYTES) {
    return err("payload_too_large");
  }
  return ok(shaped);
}

/** The envelope POSTed to receivers. The signature covers exactly this serialized body. */
export function buildOutboundEnvelope(input: {
  readonly eventId: string;
  readonly topic: OutboundWebhookTopic;
  readonly createdAt: Date;
  readonly data: Record<string, unknown>;
}): string {
  return JSON.stringify({
    id: input.eventId,
    topic: input.topic,
    created_at: input.createdAt.toISOString(),
    data: input.data,
  });
}

export const MAX_EVENT_ID_LENGTH = 200;
const EVENT_ID = /^[A-Za-z0-9._:-]+$/;

export function isValidEventId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_EVENT_ID_LENGTH &&
    EVENT_ID.test(value)
  );
}
