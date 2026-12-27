// The `loyalty.award` delivery: tells the merchant's loyalty platform to credit the points an
// incentive issuance granted. One signed-webhook shape serves every provider (LoyaltyLion, Smile,
// Yotpo Loyalty, Archway Loyalty or a custom relay); `provider` only labels the target.
//
// FTC 16 CFR 465: the body never carries a rating, title or text, so the platform cannot scale
// or withhold points by what the reviewer said. The disclosure travels with every award.
import type { LoyaltyProvider, LoyaltySettings } from "../domain/ecosystem-integrations.ts";
import { signOutboundWebhookPayload } from "../domain/outbound-webhooks.ts";
import { getIssuance } from "../store/incentives.ts";
import type { DeliveryHandler, ReviewSubject } from "./integration-handlers.ts";

export const LOYALTY_AWARD_TOPIC = "loyalty.points_awarded";
export const LOYALTY_USER_AGENT = "ArchwayReviews-Loyalty/1";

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

/**
 * Builds the signed award POST from live state. Skips when the review was erased, the issuance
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
      url: settings.endpointUrl,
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
