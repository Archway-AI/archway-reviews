import type { WebhookReceiver } from "@archwayai/host-kit";
import { parseSesEventPayload, verifyAndParseResendWebhook } from "@archwayai/sender-port";
import type { Clock } from "../domain/deadline.ts";
import type { RequestService } from "../service/requests.ts";

export interface WebhooksHandlerDeps {
  readonly shopify?: WebhookReceiver;
  readonly commerce?: WebhookReceiver;
  readonly requests: Pick<RequestService, "sender">;
  readonly resendSecrets?: readonly string[];
  readonly resolveMailWorkspaceId?: (request: Request) => Promise<string | null>;
  readonly clock?: Clock;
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
 *   POST /v1/webhooks/mail/ses       -> `@archwayai/sender-port` SES v2 feedback parser
 */
export function createWebhooksHandler(
  deps: WebhooksHandlerDeps,
): (request: Request) => Promise<Response> {
  return async (request) => {
    if (request.method !== "POST") return respond(404, { error: "not_found" });
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "");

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
      const workspaceId = await deps.resolveMailWorkspaceId(request);
      if (!workspaceId) return respond(401, { error: "unknown_workspace" });
      const rawBody = new Uint8Array(await request.arrayBuffer());
      const verified = verifyAndParseResendWebhook({
        rawBody,
        headers: request.headers,
        secrets: deps.resendSecrets,
        ...(deps.clock ? { nowSec: Math.floor(deps.clock.now().getTime() / 1000) } : {}),
      });
      if (!verified.ok) return respond(401, { error: verified.reason });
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
      const workspaceId = await deps.resolveMailWorkspaceId(request);
      if (!workspaceId) return respond(401, { error: "unknown_workspace" });
      const rawBody = new Uint8Array(await request.arrayBuffer());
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
