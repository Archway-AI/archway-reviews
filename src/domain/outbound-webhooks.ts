// Outbound webhooks: topic catalog, endpoint input validation, signing, verification, retry
// schedule and FTC-safe payload shaping. Pure: only node:crypto and sibling domain modules.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { isRecord } from "./policy.ts";
import { err, ok, type Result } from "./result.ts";
import { isPrivateOrReservedIp, validateHttpsMediaUrl } from "./ssrf.ts";

export const OUTBOUND_WEBHOOK_TOPICS = [
  "review.submitted",
  "review.published",
  "review.rejected",
  "question.submitted",
  "question.published",
  "answer.published",
  "checkout.experiment_converted",
  "incentive.issued",
  "moderation.sla_breached",
  "moderation.flagged_day_3",
  "moderation.flagged_day_10",
] as const;
export type OutboundWebhookTopic = (typeof OUTBOUND_WEBHOOK_TOPICS)[number];

export const MAX_WEBHOOK_ENDPOINTS_PER_TENANT = 10;
export const MAX_DELIVERY_ATTEMPTS = 6;
/** Seconds to wait after attempt N fails (1m, 5m, 30m, 2h, 12h). */
export const WEBHOOK_RETRY_BACKOFF_SECONDS = [60, 300, 1800, 7200, 43200] as const;
export const WEBHOOK_SIGNATURE_TOLERANCE_SECONDS = 300;
export const MAX_WEBHOOK_URL_LENGTH = 2048;
export const MAX_WEBHOOK_PAYLOAD_BYTES = 64 * 1024;
export const WEBHOOK_SECRET_PREFIX = "whsec_";

export function isOutboundWebhookTopic(value: unknown): value is OutboundWebhookTopic {
  return (
    typeof value === "string" && (OUTBOUND_WEBHOOK_TOPICS as readonly string[]).includes(value)
  );
}

export interface OutboundWebhookInput {
  readonly url: string;
  readonly topics: readonly OutboundWebhookTopic[];
  readonly enabled: boolean;
}

export type OutboundWebhookInputError =
  | "invalid_body"
  | "invalid_url"
  | "https_only"
  | "credentials_in_url"
  | "forbidden_host"
  | "private_ip"
  | "url_too_long"
  | "fragment_not_allowed"
  | "topics_required"
  | "unknown_topic"
  | "invalid_enabled";

/**
 * Validates an endpoint registration: a public HTTPS URL (same SSRF rules as media import, plus no
 * fragment and a length cap), a non-empty de-duplicated subset of the topic catalog, and an
 * optional `enabled` flag. Unknown keys are refused so a typo never silently disables a field.
 */
export function validateOutboundWebhookInput(
  raw: unknown,
): Result<OutboundWebhookInput, OutboundWebhookInputError> {
  if (!isRecord(raw)) return err("invalid_body");
  for (const key of Object.keys(raw)) {
    if (key !== "url" && key !== "topics" && key !== "enabled") return err("invalid_body");
  }
  if (typeof raw.url !== "string" || raw.url.trim() === "") return err("invalid_url");
  const rawUrl = raw.url.trim();
  if (rawUrl.length > MAX_WEBHOOK_URL_LENGTH) return err("url_too_long");
  const checked = validateHttpsMediaUrl(rawUrl);
  if (!checked.ok) return err(checked.reason as OutboundWebhookInputError);
  if (checked.url.hash) return err("fragment_not_allowed");

  if (!Array.isArray(raw.topics) || raw.topics.length === 0) return err("topics_required");
  const topics: OutboundWebhookTopic[] = [];
  for (const topic of raw.topics) {
    if (!isOutboundWebhookTopic(topic)) return err("unknown_topic");
    if (!topics.includes(topic)) topics.push(topic);
  }

  if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") {
    return err("invalid_enabled");
  }
  return ok({ url: checked.url.href, topics, enabled: raw.enabled ?? true });
}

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

/**
 * When to retry after `attempts` failed deliveries, or `null` once the attempt budget is spent
 * (the delivery moves to `dead_letter`).
 */
export function nextWebhookRetryAt(attempts: number, now: Date): Date | null {
  if (!Number.isSafeInteger(attempts) || attempts < 1) {
    return new Date(now.getTime() + WEBHOOK_RETRY_BACKOFF_SECONDS[0] * 1000);
  }
  if (attempts >= MAX_DELIVERY_ATTEMPTS) return null;
  const delay =
    WEBHOOK_RETRY_BACKOFF_SECONDS[
      Math.min(attempts - 1, WEBHOOK_RETRY_BACKOFF_SECONDS.length - 1)
    ]!;
  return new Date(now.getTime() + delay * 1000);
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
