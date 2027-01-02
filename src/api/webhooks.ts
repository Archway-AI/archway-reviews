import type { WebhookReceiver } from "@archwayai/host-kit";
import { createHmac, timingSafeEqual } from "node:crypto";
import {
  parseSesEventPayload,
  verifyAndParseResendWebhook,
  type ParsedMailWebhookEvent,
} from "@archwayai/sender-port";
import type pg from "pg";
import { trimTrailingSlashes } from "../domain/base-url.ts";
import { systemClock, type Clock } from "../domain/deadline.ts";
import { isTenantInactiveError, ReviewError, type ReviewErrorCode } from "../domain/errors.ts";
import { isRecord } from "../domain/policy.ts";
import { verifyTwilioSignature } from "../domain/sms.ts";
import { canonicalUuid } from "../domain/uuid.ts";
import { isEmailOptOutEvent, receiveEmailOptOut } from "../service/email-opt-out.ts";
import type { RequestService } from "../service/requests.ts";
import { applyTwilioSmsEvent, parseTwilioSmsEvent } from "../service/sms-inbound.ts";
import type { VideoProcessingService } from "../service/video-processing.ts";
import type { TenantSmsCredential } from "../store/sms.ts";
import { findActiveTenantByPublicKey } from "../store/tenants.ts";

interface TwilioSmsWebhookDeps {
  readonly pool: pg.Pool;
  /** The signed URL is APP_BASE_URL + path + query, never the Host header. */
  readonly appBaseUrl: string;
  readonly senderHmacSecret: string;
  /** The shared account's token. Without it, and without a tenant account, every request gets 403. */
  readonly authToken?: string;
  /**
   * The `?t=` tenant's own Twilio account. An event whose `AccountSid` or merchant number is that
   * account's is verified with its token and must come from one of its numbers.
   */
  readonly resolveTenantCredential?: (tenantId: string) => Promise<TenantSmsCredential | undefined>;
  /**
   * Canonical tenant UUID to its numbers on the shared Twilio account. An event whose merchant
   * number is not bound to the `?t=` tenant gets 403, so one tenant's number cannot write another
   * tenant's opt-outs. Fails closed: without bindings every event gets 403.
   */
  readonly senderBindings?: ReadonlyMap<string, ReadonlySet<string>>;
}

interface EmailOptOutBinding {
  readonly tenantId: string;
  readonly workspaceId: string;
}

interface EmailOptOutWebhookDeps {
  readonly pool: pg.Pool;
  readonly secret: string;
  readonly resolveOptOutBinding: (
    request: Request,
    workspaceId: string,
  ) => EmailOptOutBinding | null | Promise<EmailOptOutBinding | null>;
}

export interface WebhooksHandlerDeps {
  readonly shopify?: WebhookReceiver;
  readonly commerce?: WebhookReceiver;
  /** `recordEngagementByMessageId` stamps provider delivery, open and click events on requests. */
  readonly requests: Pick<RequestService, "sender"> &
    Partial<Pick<RequestService, "recordEngagementByMessageId" | "recordBounceByMessageId">>;
  readonly resendSecrets?: readonly string[];
  readonly resolveMailWorkspaceId?: (
    request: Request,
    rawBody?: Uint8Array,
  ) => Promise<string | null>;
  readonly sesWebhookSecret?: string;
  /** Caller-provided SES/SNS authenticity check (for example SNS message signature verification). */
  readonly verifySesFeedback?: (request: Request, rawBody: Uint8Array) => Promise<boolean>;
  readonly emailOptOut?: EmailOptOutWebhookDeps;
  /** Enables `POST /v1/webhooks/sms/twilio?t=<tenant public key>`. */
  readonly twilioSms?: TwilioSmsWebhookDeps;
  /** Enables the signed Cloudflare Stream and Mux status webhooks. */
  readonly videoProcessing?: Pick<VideoProcessingService, "handleProviderWebhook">;
  readonly clock?: Clock;
}

export const SES_SIGNATURE_HEADER = "x-archway-ses-signature";
export const SES_TIMESTAMP_HEADER = "x-archway-ses-timestamp";
export const SES_REPLAY_SKEW_SECONDS = 300;
const EMAIL_OPT_OUT_REPLAY_SKEW_SECONDS = 300;
const EMAIL_OPT_OUT_ERROR_STATUS: Partial<Record<ReviewErrorCode, number>> = {
  invalid_reference: 400,
  not_found: 404,
  command_conflict: 409,
};

export function signSesFeedback(
  secret: string,
  rawBody: Uint8Array | string,
  timestampSec: number,
): string {
  return `v1=${createHmac("sha256", secret).update(`${timestampSec}.`).update(rawBody).digest("hex")}`;
}

export function sesFeedbackSignatureValid(
  secret: string,
  rawBody: Uint8Array | string,
  headers: Headers,
  now: Date,
): boolean {
  const timestamp = headers.get(SES_TIMESTAMP_HEADER);
  const header = headers.get(SES_SIGNATURE_HEADER);
  if (!timestamp || !header || !/^[1-9]\d{0,11}$/.test(timestamp)) return false;
  const timestampSec = Number(timestamp);
  if (Math.abs(Math.floor(now.getTime() / 1000) - timestampSec) > SES_REPLAY_SKEW_SECONDS)
    return false;
  const expected = Buffer.from(signSesFeedback(secret, rawBody, timestampSec), "utf8");
  return header
    .split(/[\s,]+/)
    .filter(Boolean)
    .some((candidate) => {
      const given = Buffer.from(candidate, "utf8");
      return given.length === expected.length && timingSafeEqual(given, expected);
    });
}

async function sesFeedbackAuthentic(
  deps: WebhooksHandlerDeps,
  request: Request,
  rawBody: Uint8Array,
): Promise<boolean> {
  if (
    deps.sesWebhookSecret &&
    sesFeedbackSignatureValid(
      deps.sesWebhookSecret,
      rawBody,
      request.headers,
      deps.clock?.now() ?? new Date(),
    )
  ) {
    return true;
  }
  if (deps.verifySesFeedback) {
    return deps.verifySesFeedback(request, rawBody).catch(() => false);
  }
  return false;
}

const HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
} as const;

function respond(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: HEADERS });
}

interface EngagementEvent {
  readonly kind: "opened" | "clicked";
  readonly providerMessageId: string;
}

function jsonObject(rawBody: Uint8Array): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(rawBody));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** `email.opened` / `email.clicked` from a Resend body whose signature was already verified. */
function resendEngagement(rawBody: Uint8Array): EngagementEvent | null {
  const body = jsonObject(rawBody);
  const kind =
    body?.type === "email.opened" ? "opened" : body?.type === "email.clicked" ? "clicked" : null;
  const data = body && isRecord(body.data) ? body.data : null;
  const id = data?.email_id;
  return kind && typeof id === "string" && id.length > 0 ? { kind, providerMessageId: id } : null;
}

/** SES v2 event publishing `Open` / `Click` from an authenticated body. */
function sesEngagement(rawBody: Uint8Array): EngagementEvent | null {
  const body = jsonObject(rawBody);
  const type = body?.eventType ?? body?.notificationType;
  const kind = type === "Open" ? "opened" : type === "Click" ? "clicked" : null;
  const mail = body && isRecord(body.mail) ? body.mail : null;
  const id = mail?.messageId;
  return kind && typeof id === "string" && id.length > 0 ? { kind, providerMessageId: id } : null;
}

// Sender feedback owns suppression and telemetry for every recipient. Only a
// single-recipient bounce can be attributed to one review invitation.
async function recordBounce(
  deps: WebhooksHandlerDeps,
  tenantId: string,
  event: ParsedMailWebhookEvent,
) {
  if (event.kind !== "hard_bounce" && event.kind !== "soft_bounce") return;
  if (event.recipients.length !== 1) return;
  await deps.requests.recordBounceByMessageId?.(
    tenantId,
    event.provider === "ses" ? "ses_tenant" : "resend",
    event.providerMessageId,
    event.recipients[0]!,
  );
}

async function recordEngagement(
  deps: WebhooksHandlerDeps,
  tenantId: string,
  event: EngagementEvent,
): Promise<Response> {
  const recorded =
    (await deps.requests.recordEngagementByMessageId?.(
      tenantId,
      event.providerMessageId,
      event.kind,
    )) ?? false;
  return respond(200, { ok: true, kind: event.kind, recorded });
}

/**
 * Runs a bounce, complaint or delivery event's feedback. Once shop/redact has begun the feedback
 * store refuses it before any write: the provider still gets 200, so it stops retrying.
 */
async function feedbackResponse(kind: string, handle: () => Promise<void>): Promise<Response> {
  try {
    await handle();
  } catch (error) {
    if (isTenantInactiveError(error)) return respond(200, { ok: true, skipped: "redacted" });
    throw error;
  }
  return respond(200, { ok: true, kind });
}

function emailOptOutSignatureValid(
  secret: string,
  rawBody: Uint8Array,
  header: string,
  now: Date,
): boolean {
  const [stamp, ...signatures] = header.split(",").map((part) => part.trim());
  const timestamp = stamp?.match(/^t=([1-9]\d{0,11})$/)?.[1];
  if (
    !timestamp ||
    signatures.length < 1 ||
    signatures.length > 2 ||
    signatures.some((s) => !/^v1=[0-9a-fA-F]{64}$/.test(s))
  ) {
    return false;
  }
  if (
    Math.abs(Math.floor(now.getTime() / 1000) - Number(timestamp)) >
    EMAIL_OPT_OUT_REPLAY_SKEW_SECONDS
  ) {
    return false;
  }
  const expected = createHmac("sha256", secret).update(`${timestamp}.`).update(rawBody).digest();
  return signatures.some((s) => timingSafeEqual(Buffer.from(s.slice(3), "hex"), expected));
}

async function receiveEmailOptOutRequest(
  deps: EmailOptOutWebhookDeps,
  request: Request,
  clock: Clock,
): Promise<Response> {
  const header = request.headers.get("x-archway-signature-v2");
  if (!header) return respond(401, { error: "invalid_signature" });
  const rawBody = new Uint8Array(await request.arrayBuffer());
  if (!emailOptOutSignatureValid(deps.secret, rawBody, header, clock.now())) {
    return respond(401, { error: "invalid_signature" });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(rawBody));
  } catch {
    return respond(400, { error: "invalid_reference" });
  }
  if (!isEmailOptOutEvent(parsed)) return respond(400, { error: "invalid_reference" });
  const binding = await deps.resolveOptOutBinding(request, parsed.workspaceId);
  if (!binding) return respond(401, { error: "unknown_workspace" });
  const { tenantId, workspaceId } = binding;
  try {
    const status = await receiveEmailOptOut(deps.pool, { tenantId, workspaceId }, parsed, clock);
    return respond(200, { ok: true, status });
  } catch (error) {
    if (error instanceof ReviewError) {
      const status = EMAIL_OPT_OUT_ERROR_STATUS[error.code];
      if (status !== undefined) return respond(status, { error: error.code });
    }
    throw error;
  }
}

const TWILIO_MAX_BODY_BYTES = 16 * 1024;

function twimlOk(): Response {
  return new Response("<Response/>", {
    status: 200,
    headers: {
      "content-type": "text/xml; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

/**
 * Twilio inbound messages and status callbacks. Answers an empty TwiML document and never
 * auto-replies: Twilio sends the STOP confirmation itself.
 */
async function receiveTwilioSmsRequest(
  deps: TwilioSmsWebhookDeps,
  request: Request,
  clock: Clock,
): Promise<Response> {
  const signature = request.headers.get("x-twilio-signature");
  if ((!deps.authToken && !deps.resolveTenantCredential) || !signature) {
    return respond(403, { error: "invalid_signature" });
  }
  if (Number(request.headers.get("content-length")) > TWILIO_MAX_BODY_BYTES) {
    return respond(413, { error: "payload_too_large" });
  }
  const contentType = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (contentType !== "application/x-www-form-urlencoded") {
    return respond(415, { error: "unsupported_media_type" });
  }
  const rawBody = new Uint8Array(await request.arrayBuffer());
  if (rawBody.byteLength > TWILIO_MAX_BODY_BYTES) {
    return respond(413, { error: "payload_too_large" });
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(rawBody);
  } catch {
    return respond(400, { error: "invalid_body" });
  }
  const params: Record<string, string> = Object.create(null);
  for (const [key, value] of new URLSearchParams(text)) {
    if (Object.hasOwn(params, key)) return respond(400, { error: "invalid_body" });
    params[key] = value;
  }
  const url = new URL(request.url);
  const signedUrl = `${trimTrailingSlashes(deps.appBaseUrl)}${url.pathname}${url.search}`;
  const publicKey = url.searchParams.get("t");
  const tenant = publicKey ? await findActiveTenantByPublicKey(deps.pool, publicKey) : undefined;
  const event = parseTwilioSmsEvent(params);
  const tenantAccount = tenant && (await deps.resolveTenantCredential?.(tenant.id));
  const own =
    tenantAccount &&
    (params.AccountSid === tenantAccount.accountSid ||
      (event.merchantNumber !== null && tenantAccount.senderNumbers.includes(event.merchantNumber)))
      ? tenantAccount
      : undefined;
  const authToken = own ? own.authToken : deps.authToken;
  if (!authToken || !verifyTwilioSignature({ authToken, url: signedUrl, params, signature })) {
    return respond(403, { error: "invalid_signature" });
  }
  if (!tenant) return respond(404, { error: "not_found" });
  const bound =
    event.merchantNumber !== null &&
    (own
      ? own.senderNumbers.includes(event.merchantNumber)
      : deps.senderBindings?.get(canonicalUuid(tenant.id))?.has(event.merchantNumber));
  if (!bound) return respond(403, { error: "sender_not_bound" });
  const applied = await applyTwilioSmsEvent(deps.pool, {
    tenantId: tenant.id,
    senderHmacSecret: deps.senderHmacSecret,
    event,
    now: clock.now(),
  });
  // The tenant went inactive after the lookup: the same 404 as a tenant that was never active.
  return applied ? twimlOk() : respond(404, { error: "not_found" });
}

/**
 * Unified HTTP webhook entrypoint:
 *   POST /v1/webhooks/shopify        -> `@archwayai/host-kit` Shopify webhook receiver
 *   POST /v1/webhooks/commerce       -> `@archwayai/host-kit` Archway Commerce webhook receiver
 *   POST /v1/webhooks/mail/resend    -> `@archwayai/sender-port` Standard Webhooks feedback parser
 *   POST /v1/webhooks/mail/ses       -> `@archwayai/sender-port` SES v2 feedback parser, after an
 *                                       HMAC `X-Archway-Ses-Signature` or `verifySesFeedback` check
 *   Both mail routes also stamp delivery, open (`email.opened` / `Open`) and click
 *   (`email.clicked` / `Click`) times on the request with that provider message id.
 *   POST /v1/webhooks/video/cloudflare_stream, /v1/webhooks/video/mux
 *                                    -> signed video provider status events (`videoProcessing`)
 *   POST /v1/webhooks/sms/twilio?t=  -> Twilio inbound STOP and status callbacks, after an
 *                                       `X-Twilio-Signature` check (`twilioSms`)
 */
export function createWebhooksHandler(
  deps: WebhooksHandlerDeps,
): (request: Request) => Promise<Response> {
  return async (request) => {
    if (request.method !== "POST") return respond(404, { error: "not_found" });
    const url = new URL(request.url);
    const path = trimTrailingSlashes(url.pathname);

    if (deps.videoProcessing) {
      if (path === "/v1/webhooks/video/cloudflare_stream") {
        return deps.videoProcessing.handleProviderWebhook("cloudflare_stream", request);
      }
      if (path === "/v1/webhooks/video/mux") {
        return deps.videoProcessing.handleProviderWebhook("mux", request);
      }
    }

    if (path === "/v1/webhooks/shopify" && deps.shopify) {
      const rawBody = new Uint8Array(await request.arrayBuffer());
      const res = await deps.shopify.receive({ rawBody, headers: request.headers });
      return respond(res.status, { outcome: res.outcome });
    }

    if (path === "/v1/webhooks/commerce" && deps.commerce) {
      const rawBody = new Uint8Array(await request.arrayBuffer());
      const res = await deps.commerce.receive({ rawBody, headers: request.headers });
      return respond(res.status, { outcome: res.outcome });
    }

    if (path === "/v1/webhooks/mail/opt-out" && deps.emailOptOut) {
      return receiveEmailOptOutRequest(deps.emailOptOut, request, deps.clock ?? systemClock);
    }

    if (path === "/v1/webhooks/sms/twilio" && deps.twilioSms) {
      return receiveTwilioSmsRequest(deps.twilioSms, request, deps.clock ?? systemClock);
    }

    if (path === "/v1/webhooks/mail/resend" && deps.resendSecrets && deps.resolveMailWorkspaceId) {
      const rawBody = new Uint8Array(await request.arrayBuffer());
      const verified = verifyAndParseResendWebhook({
        rawBody,
        headers: request.headers,
        secrets: deps.resendSecrets,
        ...(deps.clock ? { nowSec: Math.floor(deps.clock.now().getTime() / 1000) } : {}),
      });
      // sender-port checks the signature before the event type, so `unsupported_event_type` is
      // only ever returned for a body that passed verification.
      const engagement =
        !verified.ok && verified.reason === "unsupported_event_type"
          ? resendEngagement(rawBody)
          : null;
      if (!verified.ok && !engagement) return respond(401, { error: verified.reason });
      const workspaceId = await deps.resolveMailWorkspaceId(request, rawBody);
      if (!workspaceId) return respond(401, { error: "unknown_workspace" });
      if (!verified.ok) return recordEngagement(deps, workspaceId, engagement!);
      if (verified.event.kind === "delivery") {
        await deps.requests.recordEngagementByMessageId?.(
          workspaceId,
          verified.event.providerMessageId,
          "delivered",
        );
      }
      const { event } = verified;
      return feedbackResponse(event.kind, async () => {
        for (const email of event.recipients) {
          await deps.requests.sender.handleFeedback({
            workspaceId,
            email,
            kind: event.kind,
            provider: "resend",
            providerMessageId: event.providerMessageId,
            ...(event.occurredAt ? { occurredAt: event.occurredAt } : {}),
          });
        }
        await recordBounce(deps, workspaceId, event);
      });
    }

    if (path === "/v1/webhooks/mail/ses" && deps.resolveMailWorkspaceId) {
      if (!deps.sesWebhookSecret && !deps.verifySesFeedback) {
        return respond(401, { error: "ses_feedback_unauthenticated" });
      }
      const rawBody = new Uint8Array(await request.arrayBuffer());
      if (!(await sesFeedbackAuthentic(deps, request, rawBody))) {
        return respond(401, { error: "invalid_signature" });
      }
      const workspaceId = await deps.resolveMailWorkspaceId(request, rawBody);
      if (!workspaceId) return respond(401, { error: "unknown_workspace" });
      const parsed = parseSesEventPayload(rawBody);
      if (!parsed.ok) {
        const engagement =
          parsed.reason === "unsupported_event_type" ? sesEngagement(rawBody) : null;
        if (!engagement) return respond(400, { error: parsed.reason });
        return recordEngagement(deps, workspaceId, engagement);
      }
      if (parsed.event.kind === "delivery") {
        await deps.requests.recordEngagementByMessageId?.(
          workspaceId,
          parsed.event.providerMessageId,
          "delivered",
        );
      }
      const { event } = parsed;
      return feedbackResponse(event.kind, async () => {
        for (const email of event.recipients) {
          await deps.requests.sender.handleSesFeedback({
            workspaceId,
            email,
            kind: event.kind,
            provider: "ses_tenant",
            providerMessageId: event.providerMessageId,
            ...(event.occurredAt ? { occurredAt: event.occurredAt } : {}),
          });
        }
        await recordBounce(deps, workspaceId, event);
      });
    }

    return respond(404, { error: "not_found" });
  };
}
