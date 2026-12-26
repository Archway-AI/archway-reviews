// Klaviyo profile and event sync. Each handler reads live state at send time and returns one
// Klaviyo API call, or a reason to skip. FTC 16 CFR 465: no event ever carries a star rating, a
// title or a body, so no Klaviyo flow can treat happy and unhappy reviewers differently.
import { KLAVIYO_METRICS } from "../domain/ecosystem-integrations.ts";
import type { Db } from "../store/db.ts";
import type {
  DeliveryContext,
  DeliveryHandler,
  DeliveryHttpCall,
  DeliveryPreparation,
} from "./integration-handlers.ts";

export const KLAVIYO_API_REVISION = "2024-10-15";
const KLAVIYO_API = "https://a.klaviyo.com/api";
const SOURCE = "Archway Reviews";

type Properties = Readonly<Record<string, string | boolean | null>>;

export function klaviyoHeaders(credential: string): Readonly<Record<string, string>> {
  return {
    authorization: `Klaviyo-API-Key ${credential}`,
    revision: KLAVIYO_API_REVISION,
    "content-type": "application/vnd.api+json",
    accept: "application/vnd.api+json",
  };
}

/** The connection test: read the account the key belongs to. */
export function klaviyoTestCall(credential: string): DeliveryHttpCall {
  const { "content-type": _, ...headers } = klaviyoHeaders(credential);
  return { url: `${KLAVIYO_API}/accounts/`, method: "GET", headers, body: "" };
}

export function buildKlaviyoEventCall(input: {
  readonly credential: string;
  readonly metric: string;
  readonly email: string;
  readonly uniqueId: string;
  readonly time: Date;
  readonly properties: Properties;
}): DeliveryHttpCall {
  const body = {
    data: {
      type: "event",
      attributes: {
        properties: input.properties,
        metric: { data: { type: "metric", attributes: { name: input.metric } } },
        profile: { data: { type: "profile", attributes: { email: input.email } } },
        unique_id: input.uniqueId,
        time: input.time.toISOString(),
      },
    },
  };
  return {
    url: `${KLAVIYO_API}/events/`,
    method: "POST",
    headers: klaviyoHeaders(input.credential),
    body: JSON.stringify(body),
  };
}

export function buildKlaviyoProfileImportCall(input: {
  readonly credential: string;
  readonly email: string;
  readonly attributes: Readonly<Record<string, string>>;
}): DeliveryHttpCall {
  const body = {
    data: {
      type: "profile",
      attributes: { email: input.email, properties: input.attributes },
    },
  };
  return {
    url: `${KLAVIYO_API}/profile-import/`,
    method: "POST",
    headers: klaviyoHeaders(input.credential),
    body: JSON.stringify(body),
  };
}

/**
 * Review events: identifiers and booleans from the queued facts, plus the buyer's custom
 * attributes. The fixed keys are written last, so an attribute label can never overwrite them.
 */
export function klaviyoReviewEventProperties(
  reviewId: string,
  facts: Readonly<Record<string, unknown>>,
  attributes: Readonly<Record<string, string>>,
): Properties {
  return {
    ...attributes,
    review_id: reviewId,
    product_id: stringOrNull(facts.productId),
    verified_buyer: facts.verifiedBuyer === true,
    incentive_disclosed: facts.incentiveDisclosed === true,
    ...(typeof facts.hasMedia === "boolean" ? { has_media: facts.hasMedia } : {}),
    source: SOURCE,
  };
}

export function klaviyoQuestionEventProperties(
  questionId: string,
  facts: Readonly<Record<string, unknown>>,
): Properties {
  return { question_id: questionId, product_id: stringOrNull(facts.productId), source: SOURCE };
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

const skip = (reason: string): DeliveryPreparation => ({ kind: "skip", reason });

async function reviewAttributes(
  db: Db,
  tenantId: string,
  reviewId: string,
): Promise<Record<string, string>> {
  const { rows } = await db.query<{ label: string; value: string }>(
    `select attribute_label as label, value_text as value from review_attribute
     where tenant_id = $1 and review_id = $2 order by attribute_key`,
    [tenantId, reviewId],
  );
  return Object.fromEntries(rows.map((row) => [row.label, row.value]));
}

async function questionErased(db: Db, tenantId: string, questionId: string): Promise<boolean> {
  const { rows } = await db.query<{ state: string }>(
    "select state from product_question where tenant_id = $1 and id = $2",
    [tenantId, questionId],
  );
  return rows[0] === undefined || rows[0].state === "erased";
}

/** The reviewer's address, or why there is none to sync. */
async function reviewerEmail(
  ctx: DeliveryContext,
  reviewId: string,
  requirePublished: boolean,
): Promise<{ email: string } | { skip: string }> {
  const subject = await ctx.loadReviewSubject(reviewId);
  if (!subject || subject.erased) return { skip: "erased" };
  // A review unpublished before the send is no longer a published review for any segment.
  if (requirePublished && subject.state !== "published") return { skip: "not_published" };
  if (subject.suppressed) return { skip: "suppressed" };
  if (!subject.email) return { skip: "no_profile_email" };
  return { email: subject.email };
}

export const klaviyoEventHandler: DeliveryHandler = async (ctx) => {
  const { delivery, credential } = ctx;
  if (!credential) return skip("credential_missing");
  const metric = delivery.payload.metric;
  if (typeof metric !== "string") return skip("invalid_payload");
  const common = { credential, metric, uniqueId: delivery.eventId, time: delivery.createdAt };

  if (delivery.questionId !== null) {
    if (await questionErased(ctx.db, ctx.tenantId, delivery.questionId)) return skip("erased");
    if (!ctx.subjectEmail) return skip("no_profile_email");
    return {
      kind: "send",
      call: buildKlaviyoEventCall({
        ...common,
        email: ctx.subjectEmail,
        properties: klaviyoQuestionEventProperties(delivery.questionId, delivery.payload),
      }),
    };
  }
  if (delivery.reviewId === null) return skip("invalid_payload");
  const reviewer = await reviewerEmail(
    ctx,
    delivery.reviewId,
    metric === KLAVIYO_METRICS["review.published"],
  );
  if ("skip" in reviewer) return skip(reviewer.skip);
  const attributes = await reviewAttributes(ctx.db, ctx.tenantId, delivery.reviewId);
  return {
    kind: "send",
    call: buildKlaviyoEventCall({
      ...common,
      email: reviewer.email,
      properties: klaviyoReviewEventProperties(delivery.reviewId, delivery.payload, attributes),
    }),
  };
};

export const klaviyoProfileHandler: DeliveryHandler = async (ctx) => {
  const { delivery, credential } = ctx;
  if (!credential) return skip("credential_missing");
  if (delivery.reviewId === null) return skip("invalid_payload");
  const reviewer = await reviewerEmail(ctx, delivery.reviewId, true);
  if ("skip" in reviewer) return skip(reviewer.skip);
  const attributes = await reviewAttributes(ctx.db, ctx.tenantId, delivery.reviewId);
  if (Object.keys(attributes).length === 0) return skip("no_attributes");
  return {
    kind: "send",
    call: buildKlaviyoProfileImportCall({ credential, email: reviewer.email, attributes }),
  };
};
