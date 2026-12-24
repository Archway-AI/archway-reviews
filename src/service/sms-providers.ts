/**
 * SMS transports. None of them logs a phone number, a message body or a credential; errors carry
 * only a status. Shadow Mode uses the shadow sink and never reaches a real provider.
 */
import { createHash, randomUUID } from "node:crypto";
import { isRecord } from "../domain/policy.ts";
import { phoneHmac, type E164Phone } from "../domain/sms.ts";
import type { SmsRequestSettings } from "../domain/sms-settings.ts";
import { validateHttpsMediaUrl } from "../domain/ssrf.ts";
import { canonicalUuid } from "../domain/uuid.ts";
import { createPinnedAiFetch, type AiFetch } from "./ai-providers.ts";
import { cancelBody, readBoundedJson } from "./bounded-response.ts";
import { parseWebEndpoint } from "./host-rating-adapters.ts";
import { recordShadowAction, type ShadowSinkOptions } from "./shadow-fence.ts";

export interface SmsSendInput {
  readonly tenantId: string;
  readonly idempotencyKey: string;
  readonly to: E164Phone;
  readonly from: string | null;
  readonly body: string;
  readonly statusCallbackUrl?: string;
}

export type SmsSendResult =
  | { readonly ok: true; readonly providerMessageId: string }
  | {
      readonly ok: false;
      readonly reason: "opted_out" | "invalid_number" | "failed";
      readonly retryable: boolean;
    };

export interface SmsProvider {
  readonly name: SmsRequestSettings["provider"];
  send(input: SmsSendInput): Promise<SmsSendResult>;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 64 * 1024;
const FAILED: SmsSendResult = { ok: false, reason: "failed", retryable: false };
const RETRYABLE: SmsSendResult = { ok: false, reason: "failed", retryable: true };

/** Keeps every message in memory. For development and tests. */
export class CaptureSmsProvider implements SmsProvider {
  readonly name = "capture" as const;
  readonly sent: SmsSendInput[] = [];

  async send(input: SmsSendInput): Promise<SmsSendResult> {
    this.sent.push(input);
    return { ok: true, providerMessageId: `capture_sms_${randomUUID()}` };
  }
}

/** One token per tenant and send: order ids repeat across tenants on one Twilio account. */
function providerIdempotencyToken(input: SmsSendInput): string {
  return createHash("sha256")
    .update(`${input.tenantId}:${input.idempotencyKey}`)
    .digest("base64url");
}

const TWILIO_OPTED_OUT = new Set([21610]);
const TWILIO_INVALID_NUMBER = new Set([21211, 21614]);

export function createTwilioSmsProvider(options: {
  readonly accountSid: string;
  readonly authToken: string;
  readonly timeoutMs?: number;
  /** Replaces the DNS-pinned HTTPS transport. */
  readonly fetchImpl?: AiFetch;
}): SmsProvider {
  const { accountSid, authToken, timeoutMs = DEFAULT_TIMEOUT_MS } = options;
  if (!/^AC[0-9a-fA-F]{32}$/.test(accountSid) || !authToken) {
    throw new Error("Invalid Twilio credentials");
  }
  const fetchImpl = options.fetchImpl ?? createPinnedAiFetch();
  const endpoint = `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`;
  const authorization = `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString("base64")}`;
  return {
    name: "twilio",
    async send(input) {
      if (!input.from) return FAILED;
      const form = new URLSearchParams({ To: input.to, From: input.from, Body: input.body });
      if (input.statusCallbackUrl) form.set("StatusCallback", input.statusCallbackUrl);
      let response: Response;
      try {
        response = await fetchImpl(endpoint, {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(timeoutMs),
          headers: {
            authorization,
            accept: "application/json",
            "content-type": "application/x-www-form-urlencoded",
            "I-Twilio-Idempotency-Token": providerIdempotencyToken(input),
          },
          body: form.toString(),
        });
      } catch {
        return RETRYABLE;
      }
      const result = await readBoundedJson(response, MAX_RESPONSE_BYTES);
      if (response.status === 200 || response.status === 201) {
        const sid = isRecord(result) ? result.sid : undefined;
        return typeof sid === "string" && sid.trim()
          ? { ok: true, providerMessageId: sid }
          : FAILED;
      }
      const code = isRecord(result) && typeof result.code === "number" ? result.code : null;
      if (code !== null && TWILIO_OPTED_OUT.has(code)) {
        return { ok: false, reason: "opted_out", retryable: false };
      }
      if (code !== null && TWILIO_INVALID_NUMBER.has(code)) {
        return { ok: false, reason: "invalid_number", retryable: false };
      }
      return response.status === 429 || response.status >= 500 ? RETRYABLE : FAILED;
    },
  };
}

/** Forwards to archway-campaigns' internal transactional SMS endpoint, like the Campaigns mail provider. */
export function createCampaignsSmsProvider(options: {
  readonly baseUrl: string;
  readonly adminKey: string;
  readonly workspaceIdsByTenant: ReadonlyMap<string, string>;
  readonly allowLoopbackHttp?: boolean;
  readonly timeoutMs?: number;
  readonly fetch?: typeof fetch;
}): SmsProvider {
  const { baseUrl, adminKey, timeoutMs = DEFAULT_TIMEOUT_MS, fetch: fetchImpl = fetch } = options;
  const checked = validateHttpsMediaUrl(baseUrl);
  const url = checked.ok
    ? checked.url
    : options.allowLoopbackHttp === true && process.env.NODE_ENV !== "production"
      ? parseWebEndpoint(baseUrl)
      : null;
  if (!url || (!checked.ok && url.protocol !== "http:") || url.href !== `${url.origin}/`) {
    throw new Error("Invalid Campaigns API origin");
  }
  const endpoint = `${url.origin}/internal/v1/transactional/sms`;
  return {
    name: "campaigns",
    async send(input) {
      const workspaceId = options.workspaceIdsByTenant.get(canonicalUuid(input.tenantId));
      if (workspaceId === undefined) return FAILED;
      let response: Response;
      try {
        response = await fetchImpl(endpoint, {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(timeoutMs),
          headers: { authorization: `Bearer ${adminKey}`, "content-type": "application/json" },
          body: JSON.stringify({
            workspace_id: workspaceId,
            tenant_key: input.tenantId,
            source_app: "reviews",
            stream: "reviews_request",
            idempotency_key: providerIdempotencyToken(input),
            to_phone: input.to,
            ...(input.from ? { from_phone: input.from } : {}),
            body: input.body,
            ...(input.statusCallbackUrl ? { status_callback_url: input.statusCallbackUrl } : {}),
          }),
        });
      } catch {
        return RETRYABLE;
      }
      if (response.status !== 200) {
        await cancelBody(response);
        return response.status === 429 || response.status >= 500 ? RETRYABLE : FAILED;
      }
      const result = await readBoundedJson(response, MAX_RESPONSE_BYTES);
      if (!isRecord(result)) return FAILED;
      if (result.ok === true && (result.status === "sent" || result.status === "queued")) {
        const id = result.provider_message_id ?? result.delivery_id;
        if (typeof id === "string" && id.trim()) return { ok: true, providerMessageId: id };
      }
      if (result.ok === false && result.status === "suppressed") {
        return { ok: false, reason: "opted_out", retryable: false };
      }
      if (result.ok === false && result.status === "invalid_number") {
        return { ok: false, reason: "invalid_number", retryable: false };
      }
      return FAILED;
    },
  };
}

/**
 * Shadow Mode transport. It never contacts a provider: it logs, or posts to the shadow sink, a
 * redacted record with a phone hash prefix and the body length.
 */
export function createShadowSinkSmsProvider(
  options: ShadowSinkOptions & { readonly hmacSecret: string },
): SmsProvider {
  const { hmacSecret, ...sink } = options;
  return {
    name: "shadow_sink",
    async send(input) {
      const providerMessageId = `shdw_rev_sms_${randomUUID()}`;
      await recordShadowAction({
        ...sink,
        action: "sms_send",
        payload: {
          tenantId: input.tenantId,
          idempotencyKey: input.idempotencyKey,
          phoneHmacPrefix: phoneHmac(hmacSecret, input.tenantId, input.to).slice(0, 12),
          bodyLength: input.body.length,
          providerMessageId,
        },
      });
      return { ok: true, providerMessageId };
    },
  };
}

export type SmsRuntimeConfig =
  | { readonly provider: "capture" }
  | { readonly provider: "shadow_sink"; readonly sinkUrl?: string }
  | {
      readonly provider: "twilio";
      readonly accountSid: string;
      readonly authToken: string;
      /** Canonical tenant UUID to the sender numbers it may use on the shared account. */
      readonly senderBindings: ReadonlyMap<string, ReadonlySet<string>>;
    }
  | {
      readonly provider: "campaigns";
      readonly baseUrl: string;
      readonly adminKey: string;
      readonly allowLoopbackHttp: boolean;
      readonly workspaceIdsByTenant: ReadonlyMap<string, string>;
    };

/**
 * Picks the transport. Shadow Mode always gets the shadow sink. Returns `undefined` when nothing is
 * configured, so the request service falls back to the capture provider, as mail does.
 */
export function createSmsProvider(
  config: SmsRuntimeConfig | undefined,
  options: {
    readonly shadowMode: boolean;
    readonly shadow: ShadowSinkOptions;
    readonly hmacSecret: string;
    readonly twilioFetch?: AiFetch;
    readonly campaignsFetch?: typeof fetch;
  },
): SmsProvider | undefined {
  if (options.shadowMode) {
    return createShadowSinkSmsProvider({ ...options.shadow, hmacSecret: options.hmacSecret });
  }
  switch (config?.provider) {
    case undefined:
      return undefined;
    case "capture":
      return new CaptureSmsProvider();
    case "shadow_sink":
      return createShadowSinkSmsProvider({
        ...options.shadow,
        ...(config.sinkUrl ? { sinkUrl: config.sinkUrl } : {}),
        hmacSecret: options.hmacSecret,
      });
    case "twilio":
      return createTwilioSmsProvider({
        accountSid: config.accountSid,
        authToken: config.authToken,
        ...(options.twilioFetch ? { fetchImpl: options.twilioFetch } : {}),
      });
    case "campaigns":
      return createCampaignsSmsProvider({
        ...config,
        ...(options.campaignsFetch ? { fetch: options.campaignsFetch } : {}),
      });
  }
}
