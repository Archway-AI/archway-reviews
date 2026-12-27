import { AsyncLocalStorage } from "node:async_hooks";
import type {
  MailProviderDispatch,
  MailProviderSendPayload,
  SendEmailResult,
  SenderPort,
} from "@archwayai/sender-port";
import { createHash, randomUUID } from "node:crypto";
import { signAwsV4Request } from "../domain/aws-sigv4.ts";
import { isSingleEmailAddress } from "../domain/email.ts";
import { systemClock, type Clock } from "../domain/deadline.ts";
import { isRecord } from "../domain/policy.ts";
import { validateHttpsMediaUrl } from "../domain/ssrf.ts";
import { canonicalUuid } from "../domain/uuid.ts";
import { parseWebEndpoint } from "./host-rating-adapters.ts";
import {
  createPinnedHttpsTransport,
  defaultResolveHostIps,
  selectPinnedIp,
  type PinnedHttpsTransport,
} from "./pinned-https.ts";

const RESERVED_HEADERS = new Set([
  "from",
  "to",
  "cc",
  "bcc",
  "reply-to",
  "subject",
  "date",
  "mime-version",
  "content-type",
  "content-transfer-encoding",
]);

const CAMPAIGNS_RESERVED_HEADERS = new Set([
  ...RESERVED_HEADERS,
  "dkim-signature",
  "list-unsubscribe",
  "list-unsubscribe-post",
  "message-id",
  "received",
  "return-path",
  "sender",
]);

function clean(value: string) {
  return value.replaceAll("\0", "").replace(/[\r\n]/g, "");
}

function addrSpec(value: string) {
  if (!isSingleEmailAddress(value)) throw new Error("Invalid mail address");
  return value;
}

function validateAddresses(payload: MailProviderSendPayload) {
  addrSpec(payload.toEmail);
  addrSpec(payload.fromEmail);
  if (payload.replyTo) addrSpec(payload.replyTo);
}

function quotedName(name: string) {
  return `"${name.replace(/["\\]/g, "\\$&")}"`;
}

function customHeaders(payload: MailProviderSendPayload, provider?: "campaigns") {
  const isCampaigns = provider === "campaigns";
  const headers: [string, string][] = [];
  for (const [key, value] of Object.entries(payload.headers)) {
    const name = clean(key);
    const lowerName = name.toLowerCase();
    if (isCampaigns && CAMPAIGNS_RESERVED_HEADERS.has(lowerName)) continue;
    const headerValue = clean(value);
    const valid = isCampaigns
      ? /^[A-Za-z0-9-]{1,64}$/.test(key) && headerValue.length <= 998 && headers.length < 20
      : /^[!-9;-~]+$/.test(name) && !RESERVED_HEADERS.has(lowerName);
    if (!valid) throw new Error("Invalid mail header");
    headers.push([name, headerValue]);
  }
  return headers;
}

const DEFAULT_MAIL_TIMEOUT_MS = 15_000;

/** `refused`: the mail service did not take the email. `unknown`: it may be on its way. */
export type FailedMailOutcome = "refused" | "unknown";

export class MailDeliveryError extends Error {
  readonly outcome: FailedMailOutcome;

  constructor(message: string, outcome: FailedMailOutcome) {
    super(message);
    this.name = "MailDeliveryError";
    this.outcome = outcome;
  }
}

/**
 * Only a clear no is a refusal. A 2xx we cannot read, a 408 or a 5xx can follow an accepted email,
 * and a 409 says the service already has this idempotency key.
 */
function outcomeOf(status: number): FailedMailOutcome {
  const refused = status >= 300 && status < 500 && status !== 408 && status !== 409;
  return refused ? "refused" : "unknown";
}

/** The connection never opened, so the mail service saw nothing. `fetch` puts the code on the cause. */
const NEVER_CONNECTED = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "UND_ERR_CONNECT_TIMEOUT",
]);

function outcomeOfThrown(error: unknown): FailedMailOutcome {
  const codes = [error, isRecord(error) ? error.cause : null].map((e) => isRecord(e) && e.code);
  return codes.some((code) => typeof code === "string" && NEVER_CONNECTED.has(code))
    ? "refused"
    : "unknown";
}

async function postMail(
  fetchImpl: typeof fetch,
  url: string,
  headers: Record<string, string>,
  body: string,
  timeoutMs = DEFAULT_MAIL_TIMEOUT_MS,
) {
  try {
    return await fetchImpl(url, {
      method: "POST",
      headers,
      body,
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new MailDeliveryError("Mail delivery failed", outcomeOfThrown(error));
  }
}

async function dispatch(
  fetchImpl: typeof fetch,
  url: string,
  headers: Record<string, string>,
  body: string,
  idField: "id" | "MessageId",
  timeoutMs?: number,
) {
  const response = await postMail(fetchImpl, url, headers, body, timeoutMs);
  // Provider errors and malformed responses may contain addresses or credentials.
  if (response.ok) {
    const result: unknown = await response.json().catch(() => null);
    const id = isRecord(result) && result[idField];
    if (typeof id === "string" && id.trim()) return { providerMessageId: id };
  }
  throw new MailDeliveryError(
    `Mail delivery failed (${response.status})`,
    outcomeOf(response.status),
  );
}

export function createResendMailProvider(options: {
  apiKey: string;
  apiOrigin?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): MailProviderDispatch {
  const { apiKey, apiOrigin = "https://api.resend.com", timeoutMs, fetchImpl = fetch } = options;
  const checked = validateHttpsMediaUrl(apiOrigin);
  if (!checked.ok || checked.url.href !== `${checked.url.origin}/`) {
    throw new Error("Invalid Resend API origin");
  }
  const endpoint = `${checked.url.origin}/emails`;
  return {
    provider: "resend",
    async sendRaw(payload) {
      validateAddresses(payload);
      const body = JSON.stringify({
        from: `${quotedName(clean(payload.fromName))} <${clean(payload.fromEmail)}>`,
        to: [clean(payload.toEmail)],
        ...(payload.replyTo ? { reply_to: clean(payload.replyTo) } : {}),
        subject: clean(payload.subject),
        html: payload.html,
        text: payload.text,
        headers: Object.fromEntries(customHeaders(payload)),
        tags: [{ name: "workspace_id", value: clean(payload.workspaceId) }],
      });
      return dispatch(
        fetchImpl,
        endpoint,
        {
          authorization: `Bearer ${apiKey}`,
          "idempotency-key": clean(payload.idempotencyKey),
          "content-type": "application/json",
        },
        body,
        "id",
        timeoutMs,
      );
    },
  };
}

export class CampaignsMailSuppressedError extends MailDeliveryError {
  readonly reason: string | undefined;

  constructor(reason: string | undefined) {
    super("Campaigns suppressed mail delivery", "refused");
    this.name = "CampaignsMailSuppressedError";
    this.reason = reason;
  }
}

export class CampaignsWorkspaceNotMappedError extends MailDeliveryError {
  constructor() {
    super("No Campaigns workspace configured for the Reviews tenant", "refused");
    this.name = "CampaignsWorkspaceNotMappedError";
  }
}

// The shared sender maps any accepted transport to "sent". Preserve an explicit
// Campaigns queue receipt for this call without changing its retry or storage contract.
const supportOutcome = new AsyncLocalStorage<{ key: string; queued: boolean }>();

export async function sendSupportEmail(
  sender: Pick<SenderPort, "send">,
  request: Parameters<SenderPort["send"]>[0],
): Promise<SendEmailResult> {
  const outcome = { key: `${request.workspaceId}:${request.idempotencyKey}`, queued: false };
  const result = await supportOutcome.run(outcome, () => sender.send(request));
  return result.ok && result.status === "sent" && outcome.queued
    ? { ...result, status: "queued" }
    : result;
}

export function createCampaignsMailProvider(options: {
  baseUrl: string;
  adminKey: string;
  stream: "reviews_request" | "support";
  workspaceIdsByTenant: ReadonlyMap<string, string>;
  hasMarketingConsent?: boolean;
  allowLoopbackHttp?: boolean;
  fetch?: typeof fetch;
}): MailProviderDispatch {
  const { baseUrl, adminKey, stream, hasMarketingConsent, fetch: fetchImpl = fetch } = options;
  const checked = validateHttpsMediaUrl(baseUrl);
  const url = checked.ok
    ? checked.url
    : options.allowLoopbackHttp === true && process.env.NODE_ENV !== "production"
      ? parseWebEndpoint(baseUrl)
      : null;
  if (!url || (!checked.ok && url.protocol !== "http:") || url.href !== `${url.origin}/`) {
    throw new Error("Invalid Campaigns API origin");
  }
  const endpoint = `${url.origin}/internal/transactional/send`;
  return {
    provider: "resend",
    async sendRaw(payload) {
      validateAddresses(payload);
      const workspaceId = options.workspaceIdsByTenant.get(canonicalUuid(payload.tenantKey));
      if (workspaceId === undefined) throw new CampaignsWorkspaceNotMappedError();
      const headers = customHeaders(payload, "campaigns");
      const body = JSON.stringify({
        workspace_id: workspaceId,
        tenant_key: payload.tenantKey,
        source_app: "reviews",
        stream,
        idempotency_key: payload.idempotencyKey,
        to_email: payload.toEmail,
        from_name: clean(payload.fromName),
        from_email: payload.fromEmail,
        ...(payload.replyTo ? { reply_to: payload.replyTo } : {}),
        has_marketing_consent: hasMarketingConsent,
        subject: clean(payload.subject),
        html: payload.html,
        text: payload.text,
        ...(headers.length ? { headers: Object.fromEntries(headers) } : {}),
      });
      const response = await postMail(
        fetchImpl,
        endpoint,
        { authorization: `Bearer ${adminKey}`, "content-type": "application/json" },
        body,
      );
      if (response.status === 200) {
        const result: unknown = await response.json().catch(() => null);
        if (isRecord(result)) {
          if (result.ok === true && (result.status === "sent" || result.status === "queued")) {
            const id = result.provider_message_id ?? result.delivery_id;
            if (typeof id === "string" && id.trim()) {
              const receipt = supportOutcome.getStore();
              if (
                stream === "support" &&
                result.status === "queued" &&
                receipt &&
                receipt.key === payload.idempotencyKey
              )
                receipt.queued = true;
              return { providerMessageId: id };
            }
          }
          if (result.ok === false && result.status === "suppressed") {
            throw new CampaignsMailSuppressedError(
              typeof result.suppress_reason === "string" ? result.suppress_reason : undefined,
            );
          }
        }
      }
      throw new MailDeliveryError(
        `Campaigns mail delivery failed (${response.status})`,
        outcomeOf(response.status),
      );
    },
  };
}

function base64(text: string) {
  return Buffer.from(text, "utf8").toString("base64");
}

// Keep each RFC 2047 encoded word below 75 characters without splitting UTF-8 sequences.
function encodeWords(text: string) {
  const words: string[] = [];
  let chunk = "";
  for (const char of text) {
    if (Buffer.byteLength(chunk + char) > 45) {
      words.push(`=?UTF-8?B?${base64(chunk)}?=`);
      chunk = "";
    }
    chunk += char;
  }
  words.push(`=?UTF-8?B?${base64(chunk)}?=`);
  return words.join("\r\n ");
}

function displayName(name: string) {
  if (/[^ -~]/.test(name)) return encodeWords(name);
  return /^[\w -]+$/.test(name) ? name : quotedName(name);
}

function rawMime(payload: MailProviderSendPayload, now: Date) {
  validateAddresses(payload);
  const boundary = `reviews-${randomUUID()}`;
  const subject = clean(payload.subject);
  function part(type: string, content: string) {
    return [
      `--${boundary}`,
      `Content-Type: text/${type}; charset=UTF-8`,
      "Content-Transfer-Encoding: base64",
      "",
      base64(content)
        .match(/.{1,76}/g)
        ?.join("\r\n") ?? "",
    ];
  }
  return [
    `Date: ${now.toUTCString().replace("GMT", "+0000")}`,
    `From: ${displayName(clean(payload.fromName))} <${clean(payload.fromEmail)}>`,
    `To: ${clean(payload.toEmail)}`,
    ...(payload.replyTo ? [`Reply-To: ${clean(payload.replyTo)}`] : []),
    `Subject: ${/[^ -~]/.test(subject) || subject.length > 989 ? encodeWords(subject) : subject}`,
    "MIME-Version: 1.0",
    ...customHeaders(payload).map(([name, value]) => `${name}: ${value}`),
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    "",
    ...part("plain", payload.text),
    ...part("html", payload.html),
    `--${boundary}--`,
    "",
  ].join("\r\n");
}

export function createSesMailProvider(options: {
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  configurationSetName?: string;
  endpoint?: string;
  timeoutMs?: number;
  clock?: Clock;
  fetchImpl?: typeof fetch;
}): MailProviderDispatch {
  const {
    region,
    accessKeyId,
    secretAccessKey,
    configurationSetName,
    endpoint = `https://email.${region}.amazonaws.com`,
    timeoutMs,
    clock = systemClock,
    fetchImpl = fetch,
  } = options;
  return {
    provider: "ses_tenant",
    async sendRaw(payload) {
      const now = clock.now();
      const body = JSON.stringify({
        Content: { Raw: { Data: base64(rawMime(payload, now)) } },
        ...(configurationSetName ? { ConfigurationSetName: configurationSetName } : {}),
      });
      const { url, headers } = signAwsV4Request({
        service: "ses",
        method: "POST",
        url: `${endpoint.replace(/\/$/, "")}/v2/email/outbound-emails`,
        region,
        accessKeyId,
        secretAccessKey,
        contentType: "application/json",
        body,
        now,
      });
      return dispatch(fetchImpl, url, headers, body, "MessageId", timeoutMs);
    },
  };
}

/**
 * Structured context for senders that start a flow instead of delivering the rendered email
 * (Klaviyo). Only those providers ever receive these headers; SMTP-style providers never do.
 */
export type ArchwayMailEvent =
  "review_requested" | "coupon_issued" | "reply_posted" | "sampling_invited";
const EVENT_HEADER = "x-archway-event";
const PROPERTY_HEADER_PREFIX = "x-archway-prop-";
const contextProviders = new WeakSet<MailProviderDispatch>();

/** Whether `provider` reads `archwayContextHeaders`. Every other provider must not be sent them. */
export function acceptsArchwayContext(provider: MailProviderDispatch | undefined): boolean {
  return provider !== undefined && contextProviders.has(provider);
}

/** Headers carrying `event` and `properties` (keys in snake_case) to a context-reading provider. */
export function archwayContextHeaders(
  event: ArchwayMailEvent,
  properties: Readonly<Record<string, string>>,
): Record<string, string> {
  const headers: Record<string, string> = { [EVENT_HEADER]: event };
  for (const [key, value] of Object.entries(properties)) {
    headers[PROPERTY_HEADER_PREFIX + key.replaceAll("_", "-")] = clean(value);
  }
  return headers;
}

const KLAVIYO_METRICS: Readonly<Record<ArchwayMailEvent, string>> = {
  review_requested: "Archway Review Requested",
  coupon_issued: "Archway Review Coupon Issued",
  reply_posted: "Archway Review Reply Posted",
  sampling_invited: "Archway Review Sampling Invited",
};
export const KLAVIYO_API_REVISION = "2024-10-15";
const DEFAULT_KLAVIYO_ORIGIN = "https://a.klaviyo.com";

/** A failed Klaviyo event. `retryable` is true for 429, 5xx and transport failures. */
export class KlaviyoEventError extends MailDeliveryError {
  readonly status: number | null;
  readonly retryable: boolean;

  constructor(
    message: string,
    status: number | null,
    retryable: boolean,
    outcome: FailedMailOutcome,
  ) {
    super(message, outcome);
    this.name = "KlaviyoEventError";
    this.status = status;
    this.retryable = retryable;
  }
}

function klaviyoContext(payload: MailProviderSendPayload) {
  let event: string | undefined;
  let unsubscribeUrl: string | undefined;
  const properties: Record<string, string> = {};
  for (const [name, value] of Object.entries(payload.headers)) {
    const lower = name.toLowerCase();
    if (lower === EVENT_HEADER) event = value;
    else if (lower === "list-unsubscribe") unsubscribeUrl = /^<([^>]+)>$/.exec(value.trim())?.[1];
    else if (lower.startsWith(PROPERTY_HEADER_PREFIX)) {
      properties[lower.slice(PROPERTY_HEADER_PREFIX.length).replaceAll("-", "_")] = value;
    }
  }
  const metric =
    event !== undefined && Object.hasOwn(KLAVIYO_METRICS, event)
      ? KLAVIYO_METRICS[event as ArchwayMailEvent]
      : undefined;
  return {
    metric,
    properties: {
      ...properties,
      from_name: clean(payload.fromName),
      subject: clean(payload.subject),
      ...(unsubscribeUrl ? { unsubscribe_url: unsubscribeUrl } : {}),
      source_app: "reviews",
    },
  };
}

/**
 * The `klaviyo_event` sender adapter. Instead of mailing the rendered email, it records an event
 * on the buyer's Klaviyo profile (`POST /api/events/`) and the merchant's Klaviyo flow sends it.
 * Calls go over DNS-pinned HTTPS to a public address only. `unique_id` is a hash of the sender's
 * idempotency key, so a retried send records one event. 429, 5xx and transport failures retry up
 * to `maxAttempts` times; any other status fails at once.
 */
export function createKlaviyoEventMailProvider(options: {
  apiKey: string;
  baseUrl?: string;
  timeoutMs?: number;
  maxAttempts?: number;
  retryDelayMs?: number;
  transport?: PinnedHttpsTransport;
  resolveHostIps?: (hostname: string) => Promise<readonly string[]>;
  sleep?: (ms: number) => Promise<void>;
}): MailProviderDispatch {
  const {
    apiKey,
    baseUrl = DEFAULT_KLAVIYO_ORIGIN,
    timeoutMs = DEFAULT_MAIL_TIMEOUT_MS,
    maxAttempts = 3,
    retryDelayMs = 500,
    transport = createPinnedHttpsTransport(),
    resolveHostIps = defaultResolveHostIps,
    sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  } = options;
  const checked = validateHttpsMediaUrl(baseUrl);
  if (!checked.ok || checked.url.href !== `${checked.url.origin}/`) {
    throw new Error("Invalid Klaviyo API origin");
  }
  if (!apiKey.trim() || clean(apiKey) !== apiKey) throw new Error("Invalid Klaviyo API key");
  const url = new URL("/api/events/", checked.url.origin);
  const headers = {
    authorization: `Klaviyo-API-Key ${apiKey}`,
    revision: KLAVIYO_API_REVISION,
    accept: "application/vnd.api+json",
    "content-type": "application/vnd.api+json",
  };

  const provider: MailProviderDispatch = {
    // sender-port names three transports. Klaviyo is an HTTPS API like Resend, and the tenant
    // gate compares `senderAdapter` with "klaviyo_event", not with this name.
    provider: "resend",
    async sendRaw(payload) {
      validateAddresses(payload);
      const { metric, properties } = klaviyoContext(payload);
      if (!metric) {
        throw new KlaviyoEventError("Message has no Klaviyo event", null, false, "refused");
      }
      const uniqueId = createHash("sha256").update(payload.idempotencyKey).digest("hex");
      const body = JSON.stringify({
        data: {
          type: "event",
          attributes: {
            properties,
            metric: { data: { type: "metric", attributes: { name: metric } } },
            profile: { data: { type: "profile", attributes: { email: payload.toEmail } } },
            unique_id: uniqueId,
          },
        },
      });
      const ips = await resolveHostIps(url.hostname).catch(() => []);
      const pinnedIp = selectPinnedIp(ips);
      if (!pinnedIp) {
        throw new KlaviyoEventError("Klaviyo host is not public", null, false, "refused");
      }

      let lastStatus: number | null = null;
      // One try in doubt leaves the event in doubt, whatever the later ones answer.
      let outcome: FailedMailOutcome = "refused";
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        if (attempt > 1) await sleep(retryDelayMs * 2 ** (attempt - 2));
        let status: number;
        try {
          ({ status } = await transport({ url, pinnedIp, headers, body, timeoutMs }));
        } catch (error) {
          lastStatus = null;
          if (outcomeOfThrown(error) === "unknown") outcome = "unknown";
          continue;
        }
        if (status >= 200 && status < 300) return { providerMessageId: `klaviyo:${uniqueId}` };
        lastStatus = status;
        if (outcomeOf(status) === "unknown") outcome = "unknown";
        if (status !== 429 && status < 500) {
          throw new KlaviyoEventError(
            `Klaviyo refused the event (${status})`,
            status,
            false,
            outcome,
          );
        }
      }
      const suffix = lastStatus === null ? "" : ` (${lastStatus})`;
      throw new KlaviyoEventError(
        `Klaviyo event failed after ${maxAttempts} attempts${suffix}`,
        lastStatus,
        true,
        outcome,
      );
    },
  };
  contextProviders.add(provider);
  return provider;
}
