import type { MailProviderDispatch, MailProviderSendPayload } from "@archwayai/sender-port";
import { randomUUID } from "node:crypto";
import { signAwsV4Request } from "../domain/aws-sigv4.ts";
import { isSingleEmailAddress } from "../domain/email.ts";
import { systemClock, type Clock } from "../domain/deadline.ts";
import { isRecord } from "../domain/policy.ts";
import { validateHttpsMediaUrl } from "../domain/ssrf.ts";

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

function customHeaders(payload: MailProviderSendPayload) {
  return Object.entries(payload.headers).map(([key, value]) => {
    const name = clean(key);
    if (!/^[!-9;-~]+$/.test(name) || RESERVED_HEADERS.has(name.toLowerCase())) {
      throw new Error("Invalid mail header");
    }
    return [name, clean(value)] as const;
  });
}

const DEFAULT_MAIL_TIMEOUT_MS = 15_000;

async function dispatch(
  fetchImpl: typeof fetch,
  url: string,
  headers: Record<string, string>,
  body: string,
  idField: "id" | "MessageId",
  timeoutMs = DEFAULT_MAIL_TIMEOUT_MS,
) {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers,
      body,
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new Error("Mail delivery failed");
  }
  // Provider errors and malformed responses may contain addresses or credentials.
  if (response.ok) {
    const result: unknown = await response.json().catch(() => null);
    const id = isRecord(result) && result[idField];
    if (typeof id === "string" && id.trim()) return { providerMessageId: id };
  }
  throw new Error(`Mail delivery failed (${response.status})`);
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
