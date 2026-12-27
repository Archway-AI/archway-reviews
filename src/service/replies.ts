import {
  ActiveDispatchInFlightError,
  deriveWorkspaceEmailHmac,
  type SendEmailResult,
  type SenderPort,
  type SendIdempotencyRecord,
} from "@archwayai/sender-port";
import type pg from "pg";
import { isLead, type Actor } from "../domain/actor.ts";
import type { Clock } from "../domain/deadline.ts";
import { emailHmac, isSingleEmailAddress, normalizeEmail } from "../domain/email.ts";
import { ReviewError } from "../domain/errors.ts";
import { decryptTenantText, type Keyring } from "../domain/keyring.ts";
import { lintMerchantReply } from "../domain/reply-lint.ts";
import { canonicalUuid, isUuid, sameId } from "../domain/uuid.ts";
import { withTenantTransaction, type Db } from "../store/db.ts";
import { isSuppressedInDb, readRequestOrder } from "../store/requests.ts";
import { assertTenantActive, lockTenantStateWithGeneration } from "../store/tenants.ts";
import { enqueue } from "../store/outbox.ts";
import { archwayContextHeaders, MailDeliveryError } from "./mail-providers.ts";

export interface ReplyRecord {
  readonly id: string;
  readonly reviewId: string;
  readonly shownOnSite: boolean;
  readonly emailed: boolean;
  readonly body: string;
  readonly authorId: string;
  readonly postedAt: Date;
  readonly editedAt: Date | null;
}

/** What `postReply` answers. */
export interface PostedReply extends ReplyRecord {
  /** Plain words for the person, set when the email or the place on the site is in doubt. */
  readonly notice?: string;
  /** The mail service may or may not have the email. It is not sent again under this id. */
  readonly emailUnconfirmed?: true;
}

// MCP callers read these too, and a failed commit can leave the reply either shown or not.
const EMAIL_SENT = "The email was sent, so do not send it again.";
const EMAIL_UNCONFIRMED =
  "We could not confirm the email. It may have arrived, so we will not send it again by ourselves.";
const MAYBE_NOT_SHOWN =
  "The reply may not be on your site. Check it in Reviews: on a published review, Show on site puts it there without an email, unless the store has closed.";

export interface PostReplyInput {
  /**
   * The caller's id for this reply, a UUID. The same id with the same review, text and recipient is
   * the same reply: a repeat stores and emails nothing new. After a refusal, use a new id.
   */
  readonly replyId?: string;
  readonly body: string;
  readonly shownOnSite: boolean;
  readonly emailed: boolean;
  readonly recipientEmail?: string;
  readonly leadOverride?: boolean;
}

export interface ReplyServiceDeps {
  readonly pool: pg.Pool;
  readonly clock: Clock;
  readonly sender?: Pick<SenderPort, "send">;
  /** Both are required to email a reply: they bind the recipient to the review and its suppressions. */
  readonly keyring?: Keyring;
  readonly senderHmacSecret?: string;
  /** True when the transactional provider reads Archway context headers (Klaviyo). */
  readonly contextHeaders?: boolean;
}

export interface ReplyService {
  postReply(
    tenantId: string,
    reviewId: string,
    input: PostReplyInput,
    actor: Actor,
  ): Promise<PostedReply>;
  /** Shows an emailed reply on the site. Sends nothing, and may be repeated. */
  showReply(
    tenantId: string,
    replyId: string,
    actor: Actor,
    /** With `reviewId`, a reply on another review is `not_found`. */
    options?: { readonly reviewId?: string },
  ): Promise<ReplyRecord>;
  editReply(
    tenantId: string,
    replyId: string,
    body: string,
    actor: Actor,
    /** With `reviewId`, a reply on another review is `not_found`. */
    options?: { readonly leadOverride?: boolean; readonly reviewId?: string },
  ): Promise<ReplyRecord>;
  listReplies(tenantId: string, reviewId: string): Promise<ReplyRecord[]>;
}

const MAX_REPLY_CHARS = 5000;

function checkReplyBody(body: string, actor: Actor, leadOverride?: boolean): string {
  const trimmed = body.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_REPLY_CHARS) {
    throw new ReviewError("invalid_content", { field: "body" });
  }
  const lint = lintMerchantReply(trimmed);
  if (!lint.clean && !(isLead(actor) && leadOverride === true)) {
    throw new ReviewError("invalid_content", {
      reason: "reply_lint_blocked",
      hits: lint.hits,
    });
  }
  return trimmed;
}

const HTML_ESCAPES: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

export function escapeReplyHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch] ?? ch);
}

interface LockedReview {
  readonly productId: string | null;
  readonly authorEmailHmac: string | null;
  readonly authorCustomerId: string | null;
  readonly orderId: string | null;
}

async function lockActiveTenantGeneration(db: Db, tenantId: string): Promise<string> {
  const tenant = await lockTenantStateWithGeneration(db, tenantId);
  if (!tenant) throw new ReviewError("not_found");
  if (tenant.state !== "active") {
    throw new ReviewError("illegal_transition", { reason: "tenant_inactive" });
  }
  return tenant.lifecycleGeneration;
}

async function lockLiveReview(db: Db, tenantId: string, reviewId: string): Promise<LockedReview> {
  const { rows } = await db.query<LockedReview & { state: string }>(
    `select state, product_id as "productId", author_email_hmac as "authorEmailHmac",
            author_customer_id as "authorCustomerId", order_id as "orderId"
     from review
     where tenant_id = $1 and id = $2 for update`,
    [tenantId, reviewId],
  );
  const review = rows[0];
  if (!review || review.state === "erased") throw new ReviewError("not_found");
  return review;
}

/** Locks the reply's review. With `expected`, a reply on another review is `not_found`. */
async function lockReplyReview(db: Db, tenantId: string, replyId: string, expected?: string) {
  const { rows } = await db.query<{ reviewId: string }>(
    `select review_id as "reviewId" from reply where tenant_id = $1 and id = $2`,
    [tenantId, replyId],
  );
  const reviewId = rows[0]?.reviewId;
  if (reviewId === undefined || (expected !== undefined && reviewId !== expected.toLowerCase())) {
    throw new ReviewError("not_found");
  }
  return { reviewId, review: await lockLiveReview(db, tenantId, reviewId) };
}

async function showOnSite(
  db: Db,
  tenantId: string,
  reviewId: string,
  replyId: string,
  productId: string | null,
  now: Date,
): Promise<void> {
  await db.query("update reply set shown_on_site = true where tenant_id = $1 and id = $2", [
    tenantId,
    replyId,
  ]);
  await enqueue(db, {
    tenantId,
    reviewId,
    productId,
    cause: "publish_revision",
    decisionId: null,
    now,
  });
}

function notDelivered(status: string, suppressReason?: string): ReviewError {
  return new ReviewError("invalid_command", {
    reason: "reply_not_delivered",
    status,
    ...(suppressReason ? { suppressReason } : {}),
  });
}

/** An id that is in use for anything else. The same answer wherever that is, so it tells nothing. */
const replyIdTaken = () => new ReviewError("command_conflict", { reason: "reply_id_taken" });

/** The shared sender's record of a reply's email, if a send ever started. */
async function readSend(db: Db, tenantId: string, replyId: string) {
  const { rows } = await db.query<{ record: SendIdempotencyRecord }>(
    "select record from mail_send_idempotency where tenant_id = $1 and scoped_key = $2",
    [tenantId, `${tenantId}:reply:${replyId}`],
  );
  return rows[0]?.record;
}

async function readReply(db: Db, tenantId: string, replyId: string) {
  const { rows } = await db.query<ReplyRecord>(
    `select
       id, review_id as "reviewId", shown_on_site as "shownOnSite", emailed, body,
       author_id as "authorId", posted_at as "postedAt", edited_at as "editedAt"
     from reply where tenant_id = $1 and id = $2`,
    [tenantId, replyId],
  );
  return rows[0];
}

async function assertRecipientMayBeEmailed(
  db: Db,
  keyring: Keyring,
  senderHmacSecret: string,
  tenantId: string,
  review: LockedReview,
  recipient: string,
): Promise<void> {
  const hashes = keyring
    .keyIds()
    .map((keyId) => emailHmac(keyring, tenantId, recipient, keyId).hmac);
  const customerIds = new Set<string>();
  let allowed = review.authorEmailHmac !== null && hashes.includes(review.authorEmailHmac);
  if (allowed && review.authorCustomerId) customerIds.add(review.authorCustomerId);
  if (review.orderId) {
    const order = await readRequestOrder(db, tenantId, review.orderId);
    if (order?.recipientEmailEnc && order.recipientEmailEncKeyId && order.revokedAt === null) {
      const orderEmail = decryptTenantText(
        keyring,
        tenantId,
        "order_pii",
        order.recipientEmailEncKeyId,
        order.recipientEmailEnc,
      );
      if (normalizeEmail(orderEmail) === normalizeEmail(recipient)) {
        allowed = true;
        if (order.customerId) customerIds.add(order.customerId);
      }
    }
  }
  if (!allowed) throw new ReviewError("invalid_content", { reason: "recipient_not_review_author" });

  const senderHash = deriveWorkspaceEmailHmac(senderHmacSecret, tenantId, recipient);
  const candidates = customerIds.size === 0 ? [null] : [...customerIds];
  for (const hash of hashes) {
    for (const customerId of candidates) {
      if (await isSuppressedInDb(db, tenantId, hash, customerId, senderHash)) {
        throw new ReviewError("invalid_command", {
          reason: "reply_not_delivered",
          status: "suppressed",
        });
      }
    }
  }
}

export function createReplyService(deps: ReplyServiceDeps): ReplyService {
  const { pool, clock, sender, keyring, senderHmacSecret } = deps;

  return {
    async postReply(tenantId, reviewId, input, actor) {
      if (actor.kind !== "person") throw new ReviewError("actor_not_allowed");
      if (!isUuid(tenantId) || !isUuid(reviewId)) throw new ReviewError("not_found");
      const replyId = input.replyId === undefined ? undefined : canonicalUuid(input.replyId);
      if (replyId !== undefined && !isUuid(replyId)) {
        throw new ReviewError("invalid_command", { field: "replyId" });
      }
      const body = checkReplyBody(input.body, actor, input.leadOverride);
      if (input.emailed && !input.recipientEmail) {
        throw new ReviewError("invalid_content", { field: "recipientEmail" });
      }
      if (input.emailed && !isSingleEmailAddress(input.recipientEmail!)) {
        throw new ReviewError("invalid_content", { reason: "invalid_recipient_email" });
      }
      if (input.emailed && (!sender || !keyring || !senderHmacSecret)) {
        throw new ReviewError("invalid_command", { reason: "sender_unconfigured" });
      }
      const now = clock.now();
      const emailing = input.emailed && sender !== undefined;

      let lifecycleGeneration: string | undefined;
      let productId: string | null = null;
      let repeated = false;
      // An earlier call started this email, and we have no record of how it ended.
      let inDoubt = false;
      // Stays undefined when the mail service may have the email but did not say so.
      let result: SendEmailResult | undefined;
      const reply = await withTenantTransaction(pool, tenantId, async (db) => {
        lifecycleGeneration = await lockActiveTenantGeneration(db, tenantId);
        const review = await lockLiveReview(db, tenantId, reviewId);
        productId = review.productId;

        // The review is locked, so a second call with this id waits here for the first one's reply.
        const send = replyId ? await readSend(db, tenantId, replyId) : undefined;
        const kept = replyId ? await readReply(db, tenantId, replyId) : undefined;
        if (kept) {
          const sameReply =
            sameId(kept.reviewId, reviewId) &&
            kept.body === body &&
            kept.emailed === input.emailed &&
            (kept.emailed || kept.shownOnSite === input.shownOnSite) &&
            (!send?.recipientEmailHmac ||
              send.recipientEmailHmac ===
                deriveWorkspaceEmailHmac(senderHmacSecret!, tenantId, input.recipientEmail!));
          if (!sameReply) throw replyIdTaken();
        } else if (send && send.state !== "completed") {
          // Only a refused email leaves its record without a reply.
          throw notDelivered("rejected");
        }
        // Once a send has started, no other email can go out for this reply.
        if (input.emailed && !send) {
          await assertRecipientMayBeEmailed(
            db,
            keyring!,
            senderHmacSecret!,
            tenantId,
            review,
            input.recipientEmail!,
          );
        }
        if (kept) {
          repeated = true;
          // While the first call still sends, asking the sender again waits for the same answer.
          inDoubt = send?.state === "dispatching";
          if (send && !inDoubt) result = send.result;
          return kept;
        }

        const { rows } = await db.query<ReplyRecord>(
          `insert into reply
             (tenant_id, review_id, shown_on_site, emailed, body, author_id, posted_at, id)
           values ($1, $2, $3, $4, $5, $6, $7, coalesce($8, gen_random_uuid()))
           on conflict (id) do nothing
           returning
             id, review_id as "reviewId", shown_on_site as "shownOnSite", emailed, body,
             author_id as "authorId", posted_at as "postedAt", edited_at as "editedAt"`,
          [
            tenantId,
            reviewId,
            input.shownOnSite && !emailing,
            input.emailed,
            body,
            actor.id,
            now,
            replyId ?? null,
          ],
        );
        const inserted = rows[0];
        if (!inserted) throw replyIdTaken();

        if (input.shownOnSite && !emailing) {
          await enqueue(db, {
            tenantId,
            reviewId,
            productId: review.productId,
            cause: "publish_revision",
            decisionId: null,
            now,
          });
        }
        return inserted;
      });

      if (!input.emailed || !input.recipientEmail || !sender) return reply;

      const withdraw = (cause: unknown) =>
        withTenantTransaction(pool, tenantId, (db) =>
          db.query<{ shownOnSite: boolean }>(
            `delete from reply where tenant_id = $1 and id = $2
             returning shown_on_site as "shownOnSite"`,
            [tenantId, reply.id],
          ),
        )
          // Someone may have used Show on site while the email was on its way. The site refresh
          // waits for the review, so it runs apart: an import holding it cannot undo the delete.
          .then(async ({ rows }) => {
            if (!rows[0]?.shownOnSite) return;
            await withTenantTransaction(pool, tenantId, (db) =>
              enqueue(db, {
                tenantId,
                reviewId,
                productId,
                cause: "publish_revision",
                decisionId: null,
                now,
              }),
            );
          })
          .then(
            () => cause,
            () => cause,
          );

      try {
        result ??= await sender.send({
          idempotencyKey: `reply:${reply.id}`,
          workspaceId: tenantId,
          tenantKey: tenantId,
          stream: "support",
          toEmail: input.recipientEmail,
          fromName: "Store Support",
          fromEmail: "support@reviews.archwayai.com",
          subject: "A reply to your review",
          html: `<p>${escapeReplyHtml(body)}</p>`,
          text: body,
          ...(deps.contextHeaders
            ? {
                headers: archwayContextHeaders("reply_posted", {
                  review_id: reviewId,
                  reply_id: reply.id,
                  // Header values are one line; keep the words apart.
                  reply_body: body.replace(/\s*\r?\n\s*/g, " "),
                }),
              }
            : {}),
          metadata: { sourceApp: "reviews" },
        });
      } catch (error) {
        if (error instanceof MailDeliveryError) {
          if (error.outcome === "refused") throw await withdraw(notDelivered("rejected"));
        } else if (!(error instanceof ActiveDispatchInFlightError)) {
          // This says nothing about an email that an earlier call sent, so that reply stays.
          throw repeated ? error : await withdraw(error);
        }
      }
      // A store that changed its mail service is turned away before its earlier email is looked up.
      if (inDoubt && !result?.ok) result = undefined;
      const confirmed = result !== undefined && result.status !== "unknown";
      if (result && confirmed && !(result.ok && ["sent", "queued"].includes(result.status))) {
        throw await withdraw(notDelivered(result.status, result.suppressReason));
      }
      const posted: PostedReply = confirmed
        ? reply
        : { ...reply, notice: EMAIL_UNCONFIRMED, emailUnconfirmed: true };
      if (!input.shownOnSite || reply.shownOnSite) return posted;
      // The email is out, or may be. A failed call invites another try, and that a second email.
      try {
        return await withTenantTransaction(pool, tenantId, async (db) => {
          if ((await lockActiveTenantGeneration(db, tenantId)) !== lifecycleGeneration) {
            throw new ReviewError("illegal_transition", { reason: "tenant_inactive" });
          }
          const review = await lockLiveReview(db, tenantId, reviewId);
          await showOnSite(db, tenantId, reviewId, reply.id, review.productId, now);
          return { ...posted, shownOnSite: true };
        });
      } catch (error) {
        const code = (error as { code?: unknown } | null)?.code;
        console.error("An emailed reply could not be shown on the site", code);
        const email = confirmed ? EMAIL_SENT : EMAIL_UNCONFIRMED;
        return { ...posted, notice: `${email} ${MAYBE_NOT_SHOWN}` };
      }
    },

    async showReply(tenantId, replyId, actor, options) {
      if (actor.kind !== "person") throw new ReviewError("actor_not_allowed");
      if (!isUuid(tenantId) || !isUuid(replyId)) throw new ReviewError("not_found");
      const now = clock.now();

      return withTenantTransaction(pool, tenantId, async (db) => {
        await assertTenantActive(db, tenantId);
        const { reviewId, review } = await lockReplyReview(
          db,
          tenantId,
          replyId,
          options?.reviewId,
        );
        const { rows } = await db.query<ReplyRecord>(
          `select
             id, review_id as "reviewId", shown_on_site as "shownOnSite", emailed, body,
             author_id as "authorId", posted_at as "postedAt", edited_at as "editedAt"
           from reply where tenant_id = $1 and id = $2 for update`,
          [tenantId, replyId],
        );
        const reply = rows[0];
        if (!reply) throw new ReviewError("not_found");
        // Only an emailed reply: one imported as private stays private.
        if (!reply.emailed) {
          throw new ReviewError("command_conflict", { reason: "reply_not_emailed" });
        }
        if (reply.shownOnSite) return reply;
        // Showing publishes the text, so flagged text takes a lead, as posting it does.
        checkReplyBody(reply.body, actor, true);
        await showOnSite(db, tenantId, reviewId, replyId, review.productId, now);
        return { ...reply, shownOnSite: true };
      });
    },

    async editReply(tenantId, replyId, rawBody, actor, options) {
      if (actor.kind !== "person") throw new ReviewError("actor_not_allowed");
      if (!isUuid(tenantId) || !isUuid(replyId)) throw new ReviewError("not_found");
      const body = checkReplyBody(rawBody, actor, options?.leadOverride);
      const now = clock.now();

      return withTenantTransaction(pool, tenantId, async (db) => {
        await assertTenantActive(db, tenantId);
        const { review } = await lockReplyReview(db, tenantId, replyId, options?.reviewId);
        const existing = await db.query<{
          emailed: boolean;
          reviewId: string;
          shownOnSite: boolean;
        }>(
          `select emailed, review_id as "reviewId", shown_on_site as "shownOnSite"
           from reply where tenant_id = $1 and id = $2 for update`,
          [tenantId, replyId],
        );
        const row = existing.rows[0];
        if (!row) throw new ReviewError("not_found");
        if (row.emailed) {
          throw new ReviewError("command_conflict", { reason: "reply_emailed_immutable" });
        }
        const { rows } = await db.query<ReplyRecord>(
          `update reply set body = $3, edited_at = $4
           where tenant_id = $1 and id = $2
           returning
             id, review_id as "reviewId", shown_on_site as "shownOnSite", emailed, body,
             author_id as "authorId", posted_at as "postedAt", edited_at as "editedAt"`,
          [tenantId, replyId, body, now],
        );
        if (row.shownOnSite) {
          await enqueue(db, {
            tenantId,
            reviewId: row.reviewId,
            productId: review.productId,
            cause: "publish_revision",
            decisionId: null,
            now,
          });
        }
        return rows[0]!;
      });
    },

    async listReplies(tenantId, reviewId) {
      if (!isUuid(tenantId) || !isUuid(reviewId)) return [];
      return withTenantTransaction(pool, tenantId, async (db) => {
        const { rows } = await db.query<ReplyRecord>(
          `select
             id, review_id as "reviewId", shown_on_site as "shownOnSite", emailed, body,
             author_id as "authorId", posted_at as "postedAt", edited_at as "editedAt"
           from reply
           where tenant_id = $1 and review_id = $2
           order by posted_at asc, id asc`,
          [tenantId, reviewId],
        );
        return rows;
      });
    },
  };
}
