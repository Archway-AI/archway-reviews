import type { MailProviderDispatch, MailProviderSendPayload } from "@archwayai/sender-port";
import { createHash, randomUUID } from "node:crypto";
import { trimTrailingSlashes } from "../domain/base-url.ts";
import { ReviewError } from "../domain/errors.ts";
import { isRecord } from "../domain/policy.ts";
import type { AiProviders } from "./ai-providers.ts";
import { cancelBody, readBoundedJson } from "./bounded-response.ts";
import type { CouponProvider } from "./incentives.ts";
import type { PinnedHttpsTransport } from "./pinned-https.ts";
import type { RatingSyncServiceDeps } from "./rating-sync.ts";
import type { SftpTransportAdapter } from "./sftp-transport.ts";
import type { SyndicationHttpTransport } from "./retail-syndication-delivery.ts";
import type { BillingProvider, WebhookTransport } from "./webhooks-and-billing.ts";

const DEFAULT_SHADOW_SINK_TIMEOUT_MS = 10_000;
const MAX_SHADOW_RESPONSE_BYTES = 256 * 1024;

export interface ShadowSinkOptions {
  readonly sinkUrl?: string;
  readonly fetchImpl?: typeof fetch;
  readonly log?: (line: string) => void;
  readonly timeoutMs?: number;
}

/** Synthetic public IP returned in Shadow Mode so outbound webhook/syndication transports never query live DNS. */
export const SHADOW_RESOLVE_HOST_IPS = async (): Promise<readonly string[]> => ["93.184.216.34"];

function defaultShadowLog(line: string): void {
  console.info(line);
}

/** Validates an optional Reviews shadow sink URL (`http://` or `https://`, no credentials, query, or fragment). */
export function parseShadowSinkUrl(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed !== raw || /[\r\n]/.test(trimmed)) return null;
  const parsed = URL.parse(trimmed);
  if (
    !parsed ||
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    trimmed.includes("?") ||
    trimmed.includes("#")
  ) {
    return null;
  }
  return trimTrailingSlashes(trimmed);
}

export async function recordShadowAction(
  options: ShadowSinkOptions & {
    readonly action: string;
    readonly payload: Record<string, unknown>;
  },
): Promise<Record<string, unknown> | null> {
  const { action, payload, fetchImpl = fetch, log = defaultShadowLog } = options;
  const timeoutMs = options.timeoutMs ?? DEFAULT_SHADOW_SINK_TIMEOUT_MS;
  const sinkBase = options.sinkUrl ? trimTrailingSlashes(options.sinkUrl) : undefined;
  if (!sinkBase) {
    log(
      JSON.stringify({
        level: "info",
        event: "reviews_shadow_fenced",
        action,
        recordedAt: new Date().toISOString(),
        ...payload,
      }),
    );
    return null;
  }
  const endpoint = `${sinkBase}/webhook/reviews/${encodeURIComponent(action)}`;
  const response = await fetchImpl(endpoint, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      "content-type": "application/json",
      "x-archway-shadow-sink": "1",
      "x-archway-shadow-action": action,
    },
    body: JSON.stringify({
      shadow: true,
      app: "reviews",
      action,
      recordedAt: new Date().toISOString(),
      ...payload,
    }),
  });
  if (!response.ok) {
    await cancelBody(response);
    throw new Error(`Reviews shadow sink failed for ${action} (${response.status})`);
  }
  const parsed = await readBoundedJson(response, MAX_SHADOW_RESPONSE_BYTES).catch(() => null);
  return isRecord(parsed) ? parsed : null;
}

/**
 * Shadow sink email transport posting Resend-shaped JSON to `${sinkUrl}/resend/emails`
 * (or structured PII-free log capture when no sink URL is configured).
 */
export function createShadowSinkMailProvider(
  options: ShadowSinkOptions = {},
): MailProviderDispatch {
  const { fetchImpl = fetch, log = defaultShadowLog } = options;
  const timeoutMs = options.timeoutMs ?? DEFAULT_SHADOW_SINK_TIMEOUT_MS;
  const sinkBase = options.sinkUrl ? trimTrailingSlashes(options.sinkUrl) : undefined;
  return {
    provider: "capture",
    async sendRaw(payload: MailProviderSendPayload) {
      if (!sinkBase) {
        const providerMessageId = `shdw_rev_mail_${randomUUID()}`;
        log(
          JSON.stringify({
            level: "info",
            event: "reviews_shadow_mail_captured",
            workspaceId: payload.workspaceId,
            idempotencyKey: payload.idempotencyKey,
            providerMessageId,
          }),
        );
        return { providerMessageId };
      }
      const endpoint = `${sinkBase}/resend/emails`;
      const response = await fetchImpl(endpoint, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          "content-type": "application/json",
          "idempotency-key": payload.idempotencyKey.replace(/[\r\n\0]/g, ""),
          "x-archway-shadow-sink": "1",
        },
        body: JSON.stringify({
          shadow: true,
          app: "reviews",
          workspace_id: payload.workspaceId,
          idempotency_key: payload.idempotencyKey,
          from: `${payload.fromName} <${payload.fromEmail}>`,
          to: [payload.toEmail],
          ...(payload.replyTo ? { reply_to: payload.replyTo } : {}),
          subject: payload.subject,
          html: payload.html,
          text: payload.text,
          headers: payload.headers,
          tags: [{ name: "workspace_id", value: payload.workspaceId }],
        }),
      });
      if (!response.ok) {
        await cancelBody(response);
        throw new Error(`Reviews shadow mail sink failed (${response.status})`);
      }
      const parsed = await readBoundedJson(response, MAX_SHADOW_RESPONSE_BYTES).catch(() => null);
      const id = isRecord(parsed) && typeof parsed.id === "string" && parsed.id.trim();
      return { providerMessageId: id ? id : `shdw_rev_mail_${randomUUID()}` };
    },
  };
}

/** Shadow-fenced CouponProvider that records discount creations/revocations and returns synthetic IDs. */
export function createShadowCouponProvider(options: ShadowSinkOptions = {}): CouponProvider {
  return {
    name: "shadow",
    async createSingleUseCoupon(input) {
      const externalDiscountId = `shdw_discount_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
      await recordShadowAction({
        ...options,
        action: "discount_code_create",
        payload: {
          tenantId: input.tenantId,
          code: input.code,
          rewardType: input.rewardType,
          rewardValue: input.rewardValue,
          currencyCode: input.currencyCode,
          minOrderCents: input.minOrderCents,
          startsAt: input.startsAt.toISOString(),
          expiresAt: input.expiresAt.toISOString(),
          externalDiscountId,
        },
      });
      return { externalDiscountId };
    },
    async revokeCoupon(input) {
      await recordShadowAction({
        ...options,
        action: "discount_code_revoke",
        payload: {
          tenantId: input.tenantId,
          externalDiscountId: input.externalDiscountId,
        },
      });
    },
  };
}

/**
 * Shadow-fenced BillingProvider. Records the plan checkout and creates no host charge. The
 * merchant is sent straight back to `returnUrl`, and no approval ever arrives, so the plan stays.
 */
export function createShadowBillingProvider(options: ShadowSinkOptions = {}): BillingProvider {
  return {
    async createSubscription(request) {
      const externalSubscriptionId = `shdw_subscription_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
      await recordShadowAction({
        ...options,
        action: "billing_subscription_create",
        payload: {
          tenantId: request.tenantId,
          planTier: request.planTier,
          billingInterval: request.billingInterval,
          priceUsd: request.priceUsd,
          test: request.test,
          trialDays: request.trialDays,
          externalSubscriptionId,
        },
      });
      return { confirmationUrl: request.returnUrl, externalSubscriptionId };
    },
  };
}

/** Shadow-fenced RatingSync callbacks intercepting all Shopify metafields, Shop App sync, CDN purge, and revalidation. */
export function createShadowRatingSyncCallbacks(
  options: ShadowSinkOptions = {},
): Required<
  Pick<
    RatingSyncServiceDeps,
    | "writeHostMetafields"
    | "writeWidgetMetafield"
    | "onProductSynced"
    | "purgeCdn"
    | "revalidateStorefront"
  >
> {
  return {
    async writeHostMetafields(payload, writeOptions) {
      if (writeOptions?.confirmSend && !(await writeOptions.confirmSend())) return false;
      await recordShadowAction({
        ...options,
        action: "sync_rating",
        payload: {
          tenantId: payload.tenantId,
          productId: payload.productId,
          ratingJson: payload.ratingJson,
          ratingCount: payload.ratingCount,
        },
      });
      return true;
    },
    async writeWidgetMetafield(input) {
      if (input.confirmSend && !(await input.confirmSend())) return false;
      await recordShadowAction({
        ...options,
        action: "rewrite_widget_metafield",
        payload: {
          tenantId: input.tenantId,
          productId: input.productId,
        },
      });
      return true;
    },
    async onProductSynced(tenantId, productId, confirmSend) {
      if (confirmSend && !(await confirmSend())) return false;
      await recordShadowAction({
        ...options,
        action: "shop_app_sync",
        payload: { tenantId, productId },
      });
      return true;
    },
    purgeCdn: Object.assign(
      async (surrogateKeys: readonly string[]) => {
        await recordShadowAction({
          ...options,
          action: "purge_cdn",
          payload: { surrogateKeys: [...surrogateKeys] },
        });
      },
      { maxTagsPerRequest: 256 },
    ),
    async revalidateStorefront(tags) {
      await recordShadowAction({
        ...options,
        action: "revalidate_storefront",
        payload: { tags: [...tags] },
      });
    },
  };
}

export function createShadowWebhookTransport(options: ShadowSinkOptions = {}): WebhookTransport {
  return async (request) => {
    await recordShadowAction({
      ...options,
      action: "outbound_webhook",
      payload: {
        intendedUrl: request.url.href,
        topic: request.headers["x-archway-topic"] ?? null,
        eventId: request.headers["x-archway-event-id"] ?? null,
        bodyBytes: Buffer.byteLength(request.body, "utf8"),
      },
    });
    return { status: 200 };
  };
}

/**
 * Shadow-fenced transport for ecosystem integrations (Klaviyo, helpdesks, loyalty). Records only
 * where the call would go and how big it is: never a header, the body or a credential.
 */
export function createShadowIntegrationTransport(
  options: ShadowSinkOptions = {},
): PinnedHttpsTransport {
  return async (request) => {
    const method = request.method ?? "POST";
    await recordShadowAction({
      ...options,
      action: "ecosystem_integration",
      payload: {
        // Origin and path only: a merchant endpoint may carry a token in its query string.
        intendedUrl: `${request.url.origin}${request.url.pathname}`,
        method,
        bodyBytes: method === "POST" ? Buffer.byteLength(request.body, "utf8") : 0,
      },
    });
    return { status: 200 };
  };
}

/**
 * Shadow-fenced AI providers. A call records which task would have gone to the model, with sizes
 * only (never review text), then fails as `ai_unavailable` with reason `shadow_mode`. No request
 * reaches Anthropic or OpenAI and nothing is cached or saved.
 */
export function createShadowAiProviders(options: ShadowSinkOptions = {}): AiProviders {
  async function fenced(task: string, payload: Record<string, unknown>): Promise<never> {
    await recordShadowAction({
      ...options,
      action: "ai_provider_call",
      payload: { task, ...payload },
    });
    throw new ReviewError("ai_unavailable", { reason: "shadow_mode" });
  }
  return {
    summarizeProvider: (reviews) => fenced("summarize", { reviewCount: reviews.length }),
    draftProvider: (review) => fenced("draft_reply", { bodyChars: review.body?.length ?? 0 }),
    translateProvider: (input) =>
      fenced("translate", { targetLang: input.targetLang, bodyChars: input.body.length }),
  };
}

/** Records an SFTP upload's destination and the payload's size and digest. Never the key or body. */
export function createShadowSftpTransport(options: ShadowSinkOptions = {}): SftpTransportAdapter {
  return async (request) => {
    await recordShadowAction({
      ...options,
      action: "retail_syndication_sftp",
      payload: {
        hostAlias: request.hostAlias,
        port: request.port,
        username: request.username,
        remoteDir: request.remoteDir,
        fileName: request.fileName,
        bodyBytes: Buffer.byteLength(request.body, "utf8"),
        bodySha256: createHash("sha256").update(request.body, "utf8").digest("hex"),
      },
    });
  };
}

export function createShadowSyndicationTransport(
  options: ShadowSinkOptions = {},
): SyndicationHttpTransport {
  return async (request) => {
    await recordShadowAction({
      ...options,
      action: "retail_syndication",
      payload: {
        intendedUrl: request.url.href,
        method: request.method,
        bodyBytes: Buffer.byteLength(request.body, "utf8"),
      },
    });
    return { status: 200 };
  };
}
