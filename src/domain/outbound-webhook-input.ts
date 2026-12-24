import { isRecord } from "./policy.ts";
import { err, ok, type Result } from "./result.ts";
import { validateHttpsMediaUrl } from "./ssrf.ts";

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
  "moderation.abuse_reported",
] as const;
export type OutboundWebhookTopic = (typeof OUTBOUND_WEBHOOK_TOPICS)[number];

export const MAX_WEBHOOK_ENDPOINTS_PER_TENANT = 10;
export const MAX_WEBHOOK_URL_LENGTH = 2048;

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
  if (checked.url.href.length > MAX_WEBHOOK_URL_LENGTH) return err("url_too_long");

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
