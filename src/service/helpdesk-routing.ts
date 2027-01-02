// Helpdesk ticket routing: Zendesk, Gorgias and Archway Helpdesk. FTC 16 CFR 465: a ticket is
// only ever made for content that is public at send time (a published review, or a question),
// so support can follow up with a customer but never decide whether a review goes live. Every
// ticket carries the reminder not to offer anything to change or remove a review.
import { trimTrailingSlashes } from "../domain/base-url.ts";
import {
  HELPDESK_FTC_REMINDER,
  type ArchwayHelpdeskSettings,
  type GorgiasSettings,
  type HelpdeskKind,
  type IntegrationSettingsByKind,
  type ZendeskSettings,
} from "../domain/ecosystem-integrations.ts";
import { signOutboundWebhookPayload } from "../domain/outbound-webhooks.ts";
import { redactEmailsLinear } from "../domain/review-attributes.ts";
import type {
  DeliveryContext,
  DeliveryHandler,
  DeliveryHttpCall,
  DeliveryPreparation,
} from "./integration-handlers.ts";

export const HELPDESK_EXCERPT_MAX_CHARS = 280;
export const HELPDESK_USER_AGENT = "ArchwayReviews-Helpdesk/1";
export const HELPDESK_TOPIC = "helpdesk.ticket";

export type HelpdeskTicketType = "review_follow_up" | "product_question";

export interface HelpdeskTicket {
  readonly type: HelpdeskTicketType;
  readonly subject: string;
  readonly body: string;
  readonly orderId: string | null;
  readonly productId: string | null;
  /** The cached catalog title of the product, when one is known. */
  readonly productTitle: string | null;
  readonly reviewId: string | null;
  readonly questionId: string | null;
  readonly studioUrl: string | null;
  readonly ftcReminder: string;
  /** Set only when the customer's address resolves and is not suppressed. */
  readonly requesterEmail: string | null;
}

export type HelpdeskTicketInput =
  | {
      readonly type: "review_follow_up";
      readonly reviewId: string;
      readonly orderId: string | null;
      readonly productId: string | null;
      readonly productTitle: string | null;
      /** The rating of the published revision: public data. */
      readonly rating: number;
      readonly text: string;
      readonly studioBaseUrl: string | null;
      readonly requesterEmail: string | null;
    }
  | {
      readonly type: "product_question";
      readonly questionId: string;
      readonly productId: string;
      readonly productTitle: string | null;
      readonly text: string;
      readonly studioBaseUrl: string | null;
      readonly requesterEmail: string | null;
    };

/** Emails redacted first, so clipping can never leave half an address behind. */
export function helpdeskExcerpt(text: string): string {
  const redacted = redactEmailsLinear(text.trim());
  return redacted.length <= HELPDESK_EXCERPT_MAX_CHARS
    ? redacted
    : `${redacted.slice(0, HELPDESK_EXCERPT_MAX_CHARS - 1)}…`;
}

export function buildHelpdeskTicket(input: HelpdeskTicketInput): HelpdeskTicket {
  const base = input.studioBaseUrl ? trimTrailingSlashes(input.studioBaseUrl) : null;
  const excerpt = helpdeskExcerpt(input.text);
  const product = input.productId ?? "unknown";
  const titleLine = input.productTitle ? [`Product: ${input.productTitle}`] : [];
  if (input.type === "review_follow_up") {
    const studioUrl = base
      ? `${base}/reviews?tab=published&review=${encodeURIComponent(input.reviewId)}`
      : null;
    const lines = [
      "A customer published a review that may need a follow-up.",
      "",
      ...(input.orderId ? [`Order ID: ${input.orderId}`] : []),
      ...titleLine,
      `Product ID: ${product}`,
      `Review ID: ${input.reviewId}`,
      `Rating: ${input.rating}/5`,
      `Review excerpt: ${excerpt}`,
      ...(studioUrl ? [`Open in Archway Studio: ${studioUrl}`] : []),
      "",
      HELPDESK_FTC_REMINDER,
    ];
    return {
      type: input.type,
      subject: `Review follow-up: product ${product}`,
      body: lines.join("\n"),
      orderId: input.orderId,
      productId: input.productId,
      productTitle: input.productTitle,
      reviewId: input.reviewId,
      questionId: null,
      studioUrl,
      ftcReminder: HELPDESK_FTC_REMINDER,
      requesterEmail: input.requesterEmail,
    };
  }
  const studioUrl = base
    ? `${base}/reviews?tab=qa&question=${encodeURIComponent(input.questionId)}`
    : null;
  const lines = [
    "A customer asked a new product question.",
    "",
    ...titleLine,
    `Product ID: ${product}`,
    `Question ID: ${input.questionId}`,
    `Question: ${excerpt}`,
    ...(studioUrl ? [`Open in Archway Studio: ${studioUrl}`] : []),
    "",
    HELPDESK_FTC_REMINDER,
  ];
  return {
    type: input.type,
    subject: `New product question: product ${product}`,
    body: lines.join("\n"),
    orderId: null,
    productId: input.productId,
    productTitle: input.productTitle,
    reviewId: null,
    questionId: input.questionId,
    studioUrl,
    ftcReminder: HELPDESK_FTC_REMINDER,
    requesterEmail: input.requesterEmail,
  };
}

const basic = (user: string, secret: string) =>
  `Basic ${Buffer.from(`${user}:${secret}`, "utf8").toString("base64")}`;

const jsonHeaders = { "content-type": "application/json", accept: "application/json" };

export function zendeskAuth(settings: ZendeskSettings, token: string): string {
  return basic(`${settings.apiUserEmail}/token`, token);
}

export function gorgiasAuth(settings: GorgiasSettings, apiKey: string): string {
  return basic(settings.apiUserEmail, apiKey);
}

export function zendeskTicketCall(
  settings: ZendeskSettings,
  token: string,
  ticket: HelpdeskTicket,
): DeliveryHttpCall {
  const body = {
    ticket: {
      subject: ticket.subject,
      comment: { body: ticket.body, public: false },
      tags: ["archway_reviews", ticket.type],
      ...(ticket.requesterEmail ? { requester: { email: ticket.requesterEmail } } : {}),
    },
  };
  return {
    url: `https://${settings.subdomain}.zendesk.com/api/v2/tickets.json`,
    method: "POST",
    headers: { ...jsonHeaders, authorization: zendeskAuth(settings, token) },
    body: JSON.stringify(body),
  };
}

export function gorgiasTicketCall(
  settings: GorgiasSettings,
  apiKey: string,
  ticket: HelpdeskTicket,
): DeliveryHttpCall {
  const body = {
    channel: "api",
    via: "api",
    subject: ticket.subject,
    ...(ticket.requesterEmail ? { customer: { email: ticket.requesterEmail } } : {}),
    messages: [
      {
        channel: "internal-note",
        via: "api",
        from_agent: true,
        sender: { email: settings.apiUserEmail },
        subject: ticket.subject,
        body_text: ticket.body,
      },
    ],
    tags: [{ name: "archway-reviews" }],
  };
  return {
    url: `https://${settings.account}.gorgias.com/api/tickets`,
    method: "POST",
    headers: { ...jsonHeaders, authorization: gorgiasAuth(settings, apiKey) },
    body: JSON.stringify(body),
  };
}

/** A JSON POST signed exactly like an outbound webhook, for Archway Helpdesk and loyalty. */
export function signedArchwayCall(input: {
  readonly url: string;
  readonly secret: string;
  readonly eventId: string;
  readonly topic: string;
  readonly userAgent: string;
  readonly now: Date;
  readonly payload: unknown;
}): DeliveryHttpCall {
  const body = JSON.stringify(input.payload);
  const timestampSec = Math.floor(input.now.getTime() / 1000);
  return {
    url: input.url,
    method: "POST",
    headers: {
      "content-type": "application/json",
      "user-agent": input.userAgent,
      "x-archway-event-id": input.eventId,
      "x-archway-topic": input.topic,
      "x-archway-timestamp": String(timestampSec),
      "x-archway-signature": signOutboundWebhookPayload({
        secret: input.secret,
        timestampSec,
        eventId: input.eventId,
        topic: input.topic,
        rawBody: body,
      }),
    },
    body,
  };
}

export function archwayHelpdeskTicketCall(
  settings: ArchwayHelpdeskSettings,
  secret: string,
  ticket: HelpdeskTicket,
  eventId: string,
  now: Date,
): DeliveryHttpCall {
  const subjectRef =
    ticket.type === "review_follow_up"
      ? { reviewId: ticket.reviewId }
      : { questionId: ticket.questionId };
  return signedArchwayCall({
    url: settings.endpointUrl,
    secret,
    eventId,
    topic: HELPDESK_TOPIC,
    userAgent: HELPDESK_USER_AGENT,
    now,
    payload: {
      type: ticket.type,
      ticket: {
        subject: ticket.subject,
        body: ticket.body,
        orderId: ticket.orderId,
        productId: ticket.productId,
        ...(ticket.productTitle ? { productTitle: ticket.productTitle } : {}),
        ...subjectRef,
        studioUrl: ticket.studioUrl,
        ftcReminder: ticket.ftcReminder,
      },
      ...(ticket.requesterEmail ? { requester: { email: ticket.requesterEmail } } : {}),
    },
  });
}

/** The connection test of each helpdesk: a read of the API user, or a signed ping. */
export function helpdeskTestCall<K extends HelpdeskKind>(
  kind: K,
  settings: IntegrationSettingsByKind[K],
  credential: string,
  now: Date,
): DeliveryHttpCall {
  switch (kind) {
    case "zendesk": {
      const zendesk = settings as ZendeskSettings;
      return {
        url: `https://${zendesk.subdomain}.zendesk.com/api/v2/users/me.json`,
        method: "GET",
        headers: { accept: "application/json", authorization: zendeskAuth(zendesk, credential) },
        body: "",
      };
    }
    case "gorgias": {
      const gorgias = settings as GorgiasSettings;
      return {
        url: `https://${gorgias.account}.gorgias.com/api/account`,
        method: "GET",
        headers: { accept: "application/json", authorization: gorgiasAuth(gorgias, credential) },
        body: "",
      };
    }
    default:
      return signedArchwayCall({
        url: (settings as ArchwayHelpdeskSettings).endpointUrl,
        secret: credential,
        eventId: `connection-test:${now.getTime()}`,
        topic: "connection.test",
        userAgent: HELPDESK_USER_AGENT,
        now,
        payload: { type: "connection.test" },
      });
  }
}

const skip = (reason: string): DeliveryPreparation => ({ kind: "skip", reason });

async function productTitle(ctx: DeliveryContext, productId: string | null) {
  if (productId === null) return null;
  const { rows } = await ctx.db.query<{ name: string }>(
    "select name from product_name where tenant_id = $1 and product_id = $2",
    [ctx.tenantId, productId],
  );
  return rows[0]?.name ?? null;
}

async function reviewTicket(ctx: DeliveryContext, reviewId: string) {
  const subject = await ctx.loadReviewSubject(reviewId);
  if (!subject || subject.erased) return skip("erased");
  if (subject.state !== "published") return skip("not_published");
  const { rows } = await ctx.db.query<{ rating: number | null; body: string | null }>(
    `select v.rating, v.body from review r
     join review_revision v on v.review_id = r.id and v.n = r.published_revision
     where r.tenant_id = $1 and r.id = $2 and r.state = 'published'`,
    [ctx.tenantId, reviewId],
  );
  const revision = rows[0];
  if (!revision || revision.rating === null || revision.body === null) {
    return skip("not_published");
  }
  return buildHelpdeskTicket({
    type: "review_follow_up",
    reviewId,
    orderId: subject.orderId,
    productId: subject.productId,
    productTitle: await productTitle(ctx, subject.productId),
    rating: revision.rating,
    text: revision.body,
    studioBaseUrl: ctx.studioBaseUrl,
    requesterEmail: subject.email,
  });
}

async function questionTicket(ctx: DeliveryContext, questionId: string) {
  const { rows } = await ctx.db.query<{ state: string; productId: string; body: string }>(
    `select state, product_id as "productId", body from product_question
     where tenant_id = $1 and id = $2`,
    [ctx.tenantId, questionId],
  );
  const question = rows[0];
  if (!question || question.state === "erased") return skip("erased");
  return buildHelpdeskTicket({
    type: "product_question",
    questionId,
    productId: question.productId,
    productTitle: await productTitle(ctx, question.productId),
    text: question.body,
    studioBaseUrl: ctx.studioBaseUrl,
    requesterEmail: ctx.subjectEmail,
  });
}

export const helpdeskTicketHandler: DeliveryHandler = async (ctx) => {
  const { delivery, credential } = ctx;
  if (!credential) return skip("credential_missing");
  const ticket =
    delivery.reviewId !== null
      ? await reviewTicket(ctx, delivery.reviewId)
      : delivery.questionId !== null
        ? await questionTicket(ctx, delivery.questionId)
        : skip("invalid_payload");
  if ("kind" in ticket) return ticket;
  switch (delivery.connectorKind) {
    case "zendesk":
      return {
        kind: "send",
        call: zendeskTicketCall(delivery.settings as ZendeskSettings, credential, ticket),
      };
    case "gorgias":
      return {
        kind: "send",
        call: gorgiasTicketCall(delivery.settings as GorgiasSettings, credential, ticket),
      };
    case "archway_helpdesk":
      return {
        kind: "send",
        call: archwayHelpdeskTicketCall(
          delivery.settings as ArchwayHelpdeskSettings,
          credential,
          ticket,
          delivery.eventId,
          ctx.now,
        ),
      };
    default:
      return skip("no_handler");
  }
};
