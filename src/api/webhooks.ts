import type { WebhookReceiver } from "@archwayai/host-kit";
import { createHmac, timingSafeEqual } from "node:crypto";
import { parseSesEventPayload, verifyAndParseResendWebhook } from "@archwayai/sender-port";
import type { Clock } from "../domain/deadline.ts";
import type { RequestService } from "../service/requests.ts";
import type { VideoProcessingService } from "../service/video-processing.ts";

export interface WebhooksHandlerDeps {
  readonly shopify?: WebhookReceiver;
  readonly commerce?: WebhookReceiver;
  readonly requests: Pick<RequestService, "sender">;
  readonly resendSecrets?: readonly string[];
  readonly resolveMailWorkspaceId?: (
    request: Request,
    rawBody?: Uint8Array,
  ) => Promise<string | null>;
  /**
   * Shared secret for `X-Archway-Ses-Signature: v1=<hex HMAC-SHA256(rawBody)>` on the SES feedback
   * route (set by the SNS -> HTTPS relay). The SES route fails closed without this or a verifier.
   */
  readonly sesWebhookSecret?: string;
  /** Caller-provided SES/SNS authenticity check (for example SNS message signature verification). */
  readonly verifySesFeedback?: (request: Request, rawBody: string) => Promise<boolean>;
  /** Enables the signed Cloudflare Stream and Mux status webhooks. */
  readonly videoProcessing?: Pick<VideoProcessingService, "handleProviderWebhook">;
  readonly clock?: Clock;
}

export const SES_SIGNATURE_HEADER = "x-archway-ses-signature";

/** Computes the `v1=<hex>` SES feedback signature for a raw body. */
export function signSesFeedback(secret: string, rawBody: Uint8Array | string): string {
  return `v1=${createHmac("sha256", secret).update(rawBody).digest("hex")}`;
}

function sesSignatureMatches(secret: string, rawBody: Uint8Array, header: string | null): boolean {
  if (!header) return false;
  const expected = Buffer.from(signSesFeedback(secret, rawBody), "utf8");
  // Accept a comma/space separated list so the relay can rotate secrets.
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
    sesSignatureMatches(deps.sesWebhookSecret, rawBody, request.headers.get(SES_SIGNATURE_HEADER))
  ) {
    return true;
  }
  if (deps.verifySesFeedback) {
    return deps.verifySesFeedback(request, new TextDecoder().decode(rawBody)).catch(() => false);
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

/**
 * Unified HTTP webhook entrypoint:
 *   POST /v1/webhooks/shopify        -> `@archwayai/host-kit` Shopify webhook receiver
 *   POST /v1/webhooks/commerce       -> `@archwayai/host-kit` Archway Commerce webhook receiver
 *   POST /v1/webhooks/mail/resend    -> `@archwayai/sender-port` Standard Webhooks feedback parser
 *   POST /v1/webhooks/mail/ses       -> `@archwayai/sender-port` SES v2 feedback parser, after an
 *                                       HMAC `X-Archway-Ses-Signature` or `verifySesFeedback` check
 *   POST /v1/webhooks/video/cloudflare_stream, /v1/webhooks/video/mux
 *                                    -> signed video provider status events (`videoProcessing`)
 */
export function createWebhooksHandler(
  deps: WebhooksHandlerDeps,
): (request: Request) => Promise<Response> {
  return async (request) => {
    if (request.method !== "POST") return respond(404, { error: "not_found" });
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "");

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

    if (path === "/v1/webhooks/mail/resend" && deps.resendSecrets && deps.resolveMailWorkspaceId) {
      const rawBody = new Uint8Array(await request.arrayBuffer());
      const verified = verifyAndParseResendWebhook({
        rawBody,
        headers: request.headers,
        secrets: deps.resendSecrets,
        ...(deps.clock ? { nowSec: Math.floor(deps.clock.now().getTime() / 1000) } : {}),
      });
      if (!verified.ok) return respond(401, { error: verified.reason });
      const workspaceId = await deps.resolveMailWorkspaceId(request, rawBody);
      if (!workspaceId) return respond(401, { error: "unknown_workspace" });
      for (const email of verified.event.recipients) {
        await deps.requests.sender.handleFeedback({
          workspaceId,
          email,
          kind: verified.event.kind,
          provider: "resend",
          providerMessageId: verified.event.providerMessageId,
          ...(verified.event.occurredAt ? { occurredAt: verified.event.occurredAt } : {}),
        });
      }
      return respond(200, { ok: true, kind: verified.event.kind });
    }

    if (path === "/v1/webhooks/mail/ses" && deps.resolveMailWorkspaceId) {
      // Fail closed: unauthenticated feedback could suppress (or un-suppress) any recipient.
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
      if (!parsed.ok) return respond(400, { error: parsed.reason });
      for (const email of parsed.event.recipients) {
        await deps.requests.sender.handleSesFeedback({
          workspaceId,
          email,
          kind: parsed.event.kind,
          provider: "ses_tenant",
          providerMessageId: parsed.event.providerMessageId,
          ...(parsed.event.occurredAt ? { occurredAt: parsed.event.occurredAt } : {}),
        });
      }
      return respond(200, { ok: true, kind: parsed.event.kind });
    }

    return respond(404, { error: "not_found" });
  };
}
