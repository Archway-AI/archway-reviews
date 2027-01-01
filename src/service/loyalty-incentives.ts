// The `loyalty.award` delivery: tells the merchant's loyalty platform to credit the points an
// incentive issuance granted. One signed-webhook shape serves every provider (LoyaltyLion, Smile,
// Yotpo Loyalty, Archway Loyalty or a custom relay); `provider` only labels the target.
//
// FTC 16 CFR 465: the body never carries a rating, title or text, so the platform cannot scale
// or withhold points by what the reviewer said. The disclosure travels with every award.
//
// Smile.io and LoyaltyLion also have a native path: when the connector's sealed credential is a
// native envelope (`NATIVE_CREDENTIAL_PREFIX`), the award goes to the provider's own API instead
// of the signed webhook. Every other connector, including old rows, keeps the webhook.
import { createHash } from "node:crypto";
import type {
  LoyaltyProvider,
  LoyaltySettings,
  NativeApiLoyaltyProvider,
} from "../domain/ecosystem-integrations.ts";
import { signOutboundWebhookPayload } from "../domain/outbound-webhooks.ts";
import { getIssuance } from "../store/incentives.ts";
import type {
  DeliveryContext,
  DeliveryHandler,
  DeliveryHttpCall,
  ReviewSubject,
} from "./integration-handlers.ts";

export const LOYALTY_AWARD_TOPIC = "loyalty.points_awarded";
export const LOYALTY_USER_AGENT = "ArchwayReviews-Loyalty/1";
/** A sealed credential that starts with this holds JSON native API credentials, not a signing secret. */
export const NATIVE_CREDENTIAL_PREFIX = "archway-native:v1:";

export interface LoyaltyAwardInput {
  readonly provider: LoyaltyProvider;
  readonly issuanceId: string;
  readonly reviewId: string;
  readonly productId: string | null;
  readonly points: number;
  readonly host: ReviewSubject["host"];
  readonly customerId: string | null;
  readonly email: string | null;
  readonly occurredAt: Date;
}

export interface LoyaltyAwardBody {
  readonly type: typeof LOYALTY_AWARD_TOPIC;
  readonly provider: LoyaltyProvider;
  readonly issuanceId: string;
  readonly reviewId: string;
  readonly productId: string | null;
  readonly points: number;
  readonly reason: "product_review";
  readonly customer: {
    readonly shopifyCustomerId: string | null;
    readonly commerceCustomerId?: string | null;
    readonly email: string | null;
  };
  readonly disclosure: { readonly kind: "points"; readonly disclosed: true };
  readonly occurredAt: string;
}

export function buildLoyaltyAwardBody(input: LoyaltyAwardInput): LoyaltyAwardBody {
  return {
    type: LOYALTY_AWARD_TOPIC,
    provider: input.provider,
    issuanceId: input.issuanceId,
    reviewId: input.reviewId,
    productId: input.productId,
    points: input.points,
    reason: "product_review",
    customer:
      input.host === "shopify"
        ? { shopifyCustomerId: input.customerId, email: input.email }
        : { shopifyCustomerId: null, commerceCustomerId: input.customerId, email: input.email },
    disclosure: { kind: "points", disclosed: true },
    occurredAt: input.occurredAt.toISOString(),
  };
}

export interface NativeAwardInput {
  readonly idempotencyKey: string;
  readonly issuanceId: string;
  readonly reviewId: string;
  readonly points: number;
  /** Provider customer id, only when the host's customer id is the one the provider knows. */
  readonly customerId: string | null;
  readonly email: string | null;
}

interface NativeLoyaltyProviderSpec {
  readonly url: string;
  /** The `Authorization` value, or null when the credential lacks a field this provider needs. */
  authorization(fields: Readonly<Record<string, string>>): string | null;
  body(input: NativeAwardInput, fields: Readonly<Record<string, string>>): unknown;
}

const REVIEW_ACTIVITY_NAME = "review";

/**
 * The providers with a native API. Add a row to support one more; `custom`, `yotpo_loyalty` and
 * `archway_loyalty` stay on the signed webhook. Rating-neutral: no body carries review content.
 * LoyaltyLion credits the points its own `review` rule defines, not `points`.
 */
const NATIVE_LOYALTY_PROVIDERS: Readonly<
  Record<NativeApiLoyaltyProvider, NativeLoyaltyProviderSpec>
> = {
  smile: {
    url: "https://api.smile.io/v1/points_transactions",
    authorization: (f) => (f.apiKey ? `Bearer ${f.apiKey}` : null),
    body: (input) => ({
      points_transaction: {
        ...(input.customerId ? { customer_id: input.customerId } : {}),
        ...(input.email ? { customer_email: input.email } : {}),
        points_change: input.points,
        description: "Points for a product review",
        internal_note: `Archway Reviews award ${input.issuanceId} for review ${input.reviewId}`,
      },
    }),
  },
  loyaltylion: {
    url: "https://api.loyaltylion.com/v2/activities",
    authorization: (f) =>
      f.token && f.secret
        ? `Basic ${Buffer.from(`${f.token}:${f.secret}`, "utf8").toString("base64")}`
        : null,
    body: (input, f) => ({
      name: f.activityName || REVIEW_ACTIVITY_NAME,
      ...(input.customerId ? { customer_id: input.customerId } : {}),
      ...(input.email ? { customer_email: input.email } : {}),
      merchant_id: input.idempotencyKey,
    }),
  },
};

/** Stable across retries and replays, and distinct per tenant. */
export function nativeLoyaltyIdempotencyKey(tenantId: string, issuanceId: string): string {
  const digest = createHash("sha256").update(`${tenantId}\0${issuanceId}`, "utf8").digest("hex");
  return `arw_${digest.slice(0, 40)}`;
}

const SAFE_CREDENTIAL_VALUE = /^[\x21-\x7e]{1,512}$/;

type NativeCredential =
  | { readonly kind: "webhook" }
  | { readonly kind: "invalid" }
  | { readonly kind: "native"; readonly fields: Readonly<Record<string, string>> };

function parseNativeCredential(credential: string): NativeCredential {
  if (!credential.startsWith(NATIVE_CREDENTIAL_PREFIX)) return { kind: "webhook" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(credential.slice(NATIVE_CREDENTIAL_PREFIX.length));
  } catch {
    return { kind: "invalid" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { kind: "invalid" };
  }
  const fields: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value !== "string" || !SAFE_CREDENTIAL_VALUE.test(value)) return { kind: "invalid" };
    fields[key] = value;
  }
  return { kind: "native", fields };
}

function nativeAwardCall(
  ctx: DeliveryContext,
  provider: LoyaltyProvider,
  fields: Readonly<Record<string, string>>,
  input: Omit<NativeAwardInput, "idempotencyKey">,
): DeliveryHttpCall | null {
  const spec = Object.hasOwn(NATIVE_LOYALTY_PROVIDERS, provider)
    ? NATIVE_LOYALTY_PROVIDERS[provider as NativeApiLoyaltyProvider]
    : null;
  if (!spec) return null;
  const authorization = spec.authorization(fields);
  if (!authorization) return null;
  const idempotencyKey = nativeLoyaltyIdempotencyKey(ctx.tenantId, input.issuanceId);
  return {
    url: spec.url,
    method: "POST",
    headers: {
      authorization,
      "content-type": "application/json",
      accept: "application/json",
      "user-agent": LOYALTY_USER_AGENT,
      "idempotency-key": idempotencyKey,
    },
    body: JSON.stringify(spec.body({ ...input, idempotencyKey }, fields)),
  };
}

/** A provider 409 on a native award means it already saw the idempotency key: delivered. */
export function isNativeLoyaltyAwardUrl(url: string): boolean {
  return Object.values(NATIVE_LOYALTY_PROVIDERS).some((spec) => spec.url === url);
}

/**
 * Builds the award POST from live state. Skips when the review was erased, the issuance
 * is no longer `issued` (erased or revoked since it was queued), or the connector has no secret.
 */
export const prepareLoyaltyAward: DeliveryHandler = async (ctx) => {
  const { delivery } = ctx;
  const subject = delivery.reviewId ? await ctx.loadReviewSubject(delivery.reviewId) : null;
  if (!subject || subject.erased) return { kind: "skip", reason: "erased" };

  const issuance = await getIssuance(ctx.db, ctx.tenantId, subject.reviewId);
  if (
    !issuance ||
    issuance.id !== delivery.payload.issuanceId ||
    issuance.state !== "issued" ||
    issuance.rewardType !== "loyalty_points"
  ) {
    return { kind: "skip", reason: "issuance_not_active" };
  }
  if (ctx.credential === null) return { kind: "skip", reason: "credential_missing" };

  const settings = delivery.settings as LoyaltySettings;
  const native = parseNativeCredential(ctx.credential);
  if (native.kind === "invalid") return { kind: "skip", reason: "credential_invalid" };
  if (native.kind === "native") {
    if (!Number.isSafeInteger(issuance.rewardValue) || issuance.rewardValue <= 0) {
      return { kind: "skip", reason: "invalid_points" };
    }
    const customerId = subject.host === "shopify" ? subject.customerId : null;
    if (!customerId && !subject.email) return { kind: "skip", reason: "customer_unidentified" };
    const call = nativeAwardCall(ctx, settings.provider, native.fields, {
      issuanceId: issuance.id,
      reviewId: subject.reviewId,
      points: issuance.rewardValue,
      customerId,
      email: subject.email,
    });
    return call ? { kind: "send", call } : { kind: "skip", reason: "native_credential_invalid" };
  }
  if (settings.endpointUrl === null) return { kind: "skip", reason: "endpoint_missing" };
  const url = settings.endpointUrl;
  const rawBody = JSON.stringify(
    buildLoyaltyAwardBody({
      provider: settings.provider,
      issuanceId: issuance.id,
      reviewId: subject.reviewId,
      productId: subject.productId,
      points: issuance.rewardValue,
      host: subject.host,
      customerId: subject.customerId,
      email: subject.email,
      occurredAt: issuance.issuedAt,
    }),
  );
  const timestampSec = Math.floor(ctx.now.getTime() / 1000);
  return {
    kind: "send",
    call: {
      url,
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": LOYALTY_USER_AGENT,
        "x-archway-event-id": delivery.eventId,
        "x-archway-topic": LOYALTY_AWARD_TOPIC,
        "x-archway-timestamp": String(timestampSec),
        "x-archway-signature": signOutboundWebhookPayload({
          secret: ctx.credential,
          timestampSec,
          eventId: delivery.eventId,
          topic: LOYALTY_AWARD_TOPIC,
          rawBody,
        }),
      },
      body: rawBody,
    },
  };
};
