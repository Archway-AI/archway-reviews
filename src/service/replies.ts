import { createHash, randomUUID } from "node:crypto";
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
import { assertReplySource, parseReplySource, type ReplySource } from "../domain/reply-source.ts";
import { canonicalUuid, isUuid, sameId } from "../domain/uuid.ts";
import { withTenantTransaction, type Db } from "../store/db.ts";
import { restrictedReplies } from "../store/import-reply-restrictions.ts";
import { decidedReview } from "../store/qa-and-ai.ts";
import { isSuppressedInDb, readRequestOrder } from "../store/requests.ts";
import { assertTenantActive, lockActiveTenantGeneration } from "../store/tenants.ts";
import { enqueue } from "../store/outbox.ts";
import {
  archwayContextHeaders,
  CampaignsMailSuppressedError,
  CampaignsWorkspaceNotMappedError,
  MailDeliveryError,
  sendSupportEmail,
} from "./mail-providers.ts";
import { replyMailKeys } from "./reply-mail-key.ts";
import { UNCONFIGURED_SENDER_DOMAIN, readPolicy } from "./requests.ts";
import { ReplyDispatchRemovedError } from "./sender-stores.ts";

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

const EMAIL_UNCONFIRMED =
  "We could not confirm the email. It may have arrived, so we will not send it again by ourselves.";
const EMAIL_NOT_RECORDED =
  "The email provider accepted the request but we could not confirm the saved status. Do not send it again. Check the latest review before taking further action.";
// MCP callers read this too, and a failed commit can leave the reply either shown or not.
const EMAILED_NOT_SHOWN =
  "The email service accepted the request, so do not send it again. The reply may not be on your site. Check it in Reviews: on a published review, Show on site puts it there without an email, unless the store has closed.";

export interface PostReplyInput {
  /** Reuse for retries of a single draft. Previously accepted commands fail closed. */
  readonly commandId?: string;
  /** The decision reviewed with an AI draft. Requires a command ID. */
  readonly expectedSource?: ReplySource;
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
  /** `DEFAULT_SENDER_DOMAIN`. Defaults to `UNCONFIGURED_SENDER_DOMAIN`. */
  readonly defaultSenderDomain?: string;
  /** `DEFAULT_SUPPORT_EMAIL`: the From address when the tenant names no `senderDomain`. */
  readonly defaultSupportEmail?: string;
}

export interface ReplyService {
  postReply(
    tenantId: string,
    reviewId: string,
    input: PostReplyInput,
    actor: Actor,
  ): Promise<PostedReply>;
  /**
   * Shows a reply on the site. Sends nothing, and may be repeated. Any person may show one they or
   * a colleague wrote. Only a lead may show an imported one, and not one the old app marked email-only.
   */
  showReply(
    tenantId: string,
    replyId: string,
    actor: Actor,
    /** With `reviewId`, a reply on another review is `not_found`. */
    options?: { readonly reviewId?: string },
  ): Promise<ReplyRecord>;
  /** Takes a reply off the site. Any person may. Sends nothing, and may be repeated. */
  hideReply(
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
  readonly variantId: string | null;
}

async function lockLiveReview(
  db: Db,
  tenantId: string,
  reviewId: string,
  expectedSource?: ReplySource,
): Promise<LockedReview> {
  const { rows } = await db.query<LockedReview & { state: string }>(
    `select state, product_id as "productId", author_email_hmac as "authorEmailHmac",
            author_customer_id as "authorCustomerId", order_id as "orderId",
            variant_id as "variantId"
     from review
     where tenant_id = $1 and id = $2 for update`,
    [tenantId, reviewId],
  );
  const review = rows[0];
  if (!review || review.state === "erased") throw new ReviewError("not_found");
  if (expectedSource) {
    const source = await decidedReview(db, tenantId, reviewId);
    if (source.effectiveReason === "personal_info")
      throw new ReviewError("invalid_content", { reason: "personal_info_redacted" });
    assertReplySource(expectedSource, source);
  }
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

async function setShownOnSite(
  db: Db,
  tenantId: string,
  reviewId: string,
  replyId: string,
  productId: string | null,
  now: Date,
  shown: boolean,
): Promise<void> {
  await db.query(
    "update reply set shown_on_site = $4 where tenant_id = $1 and id = $2 and review_id = $3",
    [tenantId, replyId, reviewId, shown],
  );
  await enqueue(db, {
    tenantId,
    reviewId,
    productId,
    cause: "publish_revision",
    decisionId: null,
    now,
  });
}

/**
 * Whether the old app kept this imported reply to email. The import saved that as a restriction
 * on the review's source references, its product and variant, and the reply text.
 */
async function importedEmailOnly(
  db: Db,
  tenantId: string,
  reviewId: string,
  review: LockedReview,
  body: string,
): Promise<boolean> {
  const blocked = await restrictedReplies(db, tenantId, [
    {
      id: reviewId,
      source: "import",
      sourceId: null,
      productId: review.productId,
      variantId: review.variantId,
      digest: createHash("sha256").update(body, "utf8").digest("hex"),
    },
  ]);
  return blocked.has(reviewId);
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
async function readSend(db: Db, tenantId: string, reviewId: string, replyId: string) {
  const { scopedKey, legacyKey } = replyMailKeys(tenantId, reviewId, replyId);
  const { rows } = await db.query<{ record: SendIdempotencyRecord; legacy: boolean }>(
    `select record, scoped_key = $3 as legacy from mail_send_idempotency
     where tenant_id = $1 and scoped_key in ($2, $3)`,
    [tenantId, scopedKey, legacyKey],
  );
  if (rows.length > 1) throw replyIdTaken();
  return rows[0];
}

// Only the original command can recover a reply. Imported replies have no such receipt.
async function readReply(
  db: Db,
  tenantId: string,
  reviewId: string,
  replyId: string,
  commandId: string,
) {
  const { rows } = await db.query<ReplyRecord & { emailStatus: string | null }>(
    `select r.id, r.review_id as "reviewId", r.shown_on_site as "shownOnSite", r.emailed, r.body,
       r.author_id as "authorId", r.posted_at as "postedAt", r.edited_at as "editedAt",
       c.email_status as "emailStatus"
     from reply_command c left join reply r
       on r.tenant_id=c.tenant_id and r.review_id=c.review_id and r.id=c.reply_id
     where c.tenant_id=$1 and c.review_id=$2 and c.reply_id=$3 and c.command_id=$4`,
    [tenantId, reviewId, replyId, commandId],
  );
  const row = rows[0];
  if (!row) return;
  if (row.emailStatus === "refused") throw notDelivered("rejected");
  if (!row.id) throw replyIdTaken();
  const { emailStatus, ...reply } = row;
  return { reply, emailStatus };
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
  const activeSends = new Map<string, Promise<SendEmailResult>>();

  return {
    async postReply(rawTenantId, reviewId, input, actor) {
      if (actor.kind !== "person") throw new ReviewError("actor_not_allowed");
      if (!isUuid(rawTenantId) || !isUuid(reviewId)) throw new ReviewError("not_found");
      const tenantId = canonicalUuid(rawTenantId);
      const { commandId } = input;
      const expectedSource =
        input.expectedSource === undefined ? undefined : parseReplySource(input.expectedSource);
      if (commandId === undefined ? expectedSource !== undefined : !isUuid(commandId))
        throw new ReviewError("invalid_command", { field: "commandId" });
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
      // Older clients have no retry key. They still need a receipt to gate publication.
      const attemptId = commandId ?? replyId ?? (emailing ? randomUUID() : undefined);

      let lifecycleGeneration: string | undefined;
      let productId: string | null = null;
      let repeated = false;
      // An earlier call started this email, and we have no record of how it ended.
      let inDoubt = false;
      // Stays undefined when the mail service may have the email but did not say so.
      let result: SendEmailResult | undefined;
      // The tenant's request policy sender wins; the deployment default fills the gaps.
      let from = {
        name: "Store Support",
        email:
          deps.defaultSupportEmail ??
          `support@${deps.defaultSenderDomain ?? UNCONFIGURED_SENDER_DOMAIN}`,
      };
      const reply = await withTenantTransaction(pool, tenantId, async (db) => {
        lifecycleGeneration = await lockActiveTenantGeneration(db, tenantId);
        const review = await lockLiveReview(db, tenantId, reviewId, expectedSource);
        productId = review.productId;

        // The review is locked, so a second call with this id waits here for the first one's reply.
        const saved = replyId
          ? await readReply(db, tenantId, reviewId, replyId, commandId ?? replyId)
          : undefined;
        const kept = saved?.reply;
        const dispatch =
          replyId && emailing ? await readSend(db, tenantId, reviewId, replyId) : undefined;
        const send = dispatch?.record;
        if (kept) {
          const sameReply =
            sameId(kept.reviewId, reviewId) &&
            kept.authorId === actor.id &&
            kept.body === body &&
            kept.emailed === input.emailed &&
            (kept.emailed || kept.shownOnSite === input.shownOnSite) &&
            (!send?.recipientEmailHmac ||
              send.recipientEmailHmac ===
                deriveWorkspaceEmailHmac(senderHmacSecret!, tenantId, input.recipientEmail!));
          if (!sameReply) throw replyIdTaken();
        } else if (send) {
          throw replyIdTaken();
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
          // A repeated request never starts an email. The shared sender can join an
          // active dispatch, but a missing send record is not permission to start one.
          // Legacy dispatches cannot be joined under a different provider key.
          inDoubt = send?.state === "dispatching" && !dispatch?.legacy;
          if (send?.state === "completed") {
            result =
              saved.emailStatus === "queued" ? { ...send.result, status: "queued" } : send.result;
            // The provider may have responded before the command receipt was saved.
            // A completed email can settle a private retry, never authorize publication on its own.
            inDoubt = saved.emailStatus === "unconfirmed";
          }
          return kept;
        }
        if (emailing) {
          const { senderName, senderDomain } = (await readPolicy(db, tenantId)).config;
          from = {
            name: senderName ?? from.name,
            email: senderDomain ? `support@${senderDomain}` : from.email,
          };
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
        if (attemptId !== undefined) {
          // A conflict rolls back the tentative reply before any public event or send.
          const claim = await db.query(
            `insert into reply_command (tenant_id, command_id, review_id, reply_id, email_status)
             values ($1,$2,$3,$4,$5) on conflict do nothing`,
            [tenantId, attemptId, reviewId, inserted.id, emailing ? "unconfirmed" : null],
          );
          if (claim.rowCount !== 1)
            throw new ReviewError("command_conflict", { reason: "reply_already_attempted" });
        }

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
      const mail = replyMailKeys(tenantId, reply.reviewId, reply.id);

      // The provider is outside the transaction. Never recreate an erased command or
      // turn a failed receipt write into a retry of an accepted send.
      async function recordOutcome(status: "refused" | "queued" | "accepted"): Promise<boolean> {
        try {
          const saved = await withTenantTransaction(pool, tenantId, (db) =>
            db.query(
              `update reply_command set email_status=$4
               where tenant_id=$1 and review_id=$2 and reply_id=$3 and email_status='unconfirmed'
                 and ($4='refused' or not exists (
                   select 1 from mail_send_idempotency s
                   where s.tenant_id=$1 and s.scoped_key=$5
                     and s.record->>'state' <> 'completed'
                 ))`,
              [tenantId, reviewId, reply.id, status, mail.scopedKey],
            ),
          );
          return saved.rowCount === 1;
        } catch {
          console.error("Could not record the reply email outcome");
          return false;
        }
      }

      const withdraw = (cause: unknown) =>
        withTenantTransaction(pool, tenantId, (db) =>
          db.query<{ shownOnSite: boolean }>(
            `delete from reply where tenant_id = $1 and id = $2 and review_id = $3
             returning shown_on_site as "shownOnSite"`,
            [tenantId, reply.id, reviewId],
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
        if (repeated) {
          // Redaction can remove a dispatch between the lookup and the sender's own read.
          // Observe a local send only. Another replica cannot authorize a new dispatch.
          if (inDoubt && !result) result = await activeSends.get(mail.scopedKey);
        } else {
          const pending = sendSupportEmail(sender, {
            idempotencyKey: mail.idempotencyKey,
            workspaceId: tenantId,
            tenantKey: tenantId,
            stream: "support",
            toEmail: input.recipientEmail,
            fromName: from.name,
            fromEmail: from.email,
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
          activeSends.set(mail.scopedKey, pending);
          result = await pending;
        }
      } catch (error) {
        if (error instanceof ReplyDispatchRemovedError) {
          return { ...reply, emailUnconfirmed: true, notice: EMAIL_NOT_RECORDED };
        }
        if (error instanceof MailDeliveryError) {
          if (error.outcome === "refused" && !repeated) {
            const cause =
              !replyId &&
              (error instanceof CampaignsMailSuppressedError ||
                error instanceof CampaignsWorkspaceNotMappedError)
                ? error
                : notDelivered("rejected");
            const failure = await withdraw(cause);
            await recordOutcome("refused");
            throw failure;
          }
        } else if (!(error instanceof ActiveDispatchInFlightError)) {
          // This says nothing about an email that an earlier call sent, so that reply stays.
          throw repeated ? error : await withdraw(error);
        }
      } finally {
        if (!repeated) activeSends.delete(mail.scopedKey);
      }
      if (!result || result.status === "unknown" || (repeated && !result.ok)) {
        return { ...reply, notice: EMAIL_UNCONFIRMED, emailUnconfirmed: true };
      }
      if (!result.ok || (result.status !== "sent" && result.status !== "queued")) {
        const failure = await withdraw(notDelivered(result.status, result.suppressReason));
        await recordOutcome("refused");
        throw failure;
      }
      if (!repeated && !(await recordOutcome(result.status === "queued" ? "queued" : "accepted"))) {
        return { ...reply, emailUnconfirmed: true, notice: EMAIL_NOT_RECORDED };
      }
      if (!input.shownOnSite || reply.shownOnSite) return reply;
      // Only a recorded acceptance can authorize site visibility. A racing caller
      // cannot bypass that gate by joining an active dispatch.
      if (inDoubt) return { ...reply, notice: EMAILED_NOT_SHOWN };
      try {
        return await withTenantTransaction(pool, tenantId, async (db) => {
          if ((await lockActiveTenantGeneration(db, tenantId)) !== lifecycleGeneration) {
            throw new ReviewError("illegal_transition", { reason: "tenant_inactive" });
          }
          const review = await lockLiveReview(db, tenantId, reviewId, expectedSource);
          await setShownOnSite(db, tenantId, reviewId, reply.id, review.productId, now, true);
          return { ...reply, shownOnSite: true };
        });
      } catch (error) {
        const code = (error as { code?: unknown } | null)?.code;
        console.error("An emailed reply could not be shown on the site", code);
        const notice =
          result.status === "queued"
            ? "The email was queued, so do not send it again. The reply may not be on your site. Check the latest review before deciding whether to show it."
            : expectedSource
              ? "The email service accepted the request, so do not send it again. Check the latest review and the reply before deciding whether to show it on your site."
              : EMAILED_NOT_SHOWN;
        return { ...reply, notice };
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
        const { rows } = await db.query<ReplyRecord & { awaitingConfirmation: boolean }>(
          `select
             exists (select 1 from reply_command c
                     where c.tenant_id=r.tenant_id and c.review_id=r.review_id and c.reply_id=r.id
                       and c.email_status in ('unconfirmed','refused')) as "awaitingConfirmation",
             id, review_id as "reviewId", shown_on_site as "shownOnSite", emailed, body,
             author_id as "authorId", posted_at as "postedAt", edited_at as "editedAt"
           from reply r where tenant_id = $1 and id = $2 for update`,
          [tenantId, replyId],
        );
        if (!rows[0]) throw new ReviewError("not_found");
        const { awaitingConfirmation, ...reply } = rows[0];
        if (awaitingConfirmation) {
          throw new ReviewError("command_conflict", { reason: "reply_email_unconfirmed" });
        }
        // A site-only reply that a person hid looks the same as one kept private, so a person may
        // show either. An imported one takes a lead.
        const imported = !reply.emailed && reply.authorId === "import";
        if (reply.shownOnSite) return reply;
        if (imported) {
          if (!isLead(actor)) throw new ReviewError("actor_not_allowed");
          if (await importedEmailOnly(db, tenantId, reviewId, review, reply.body)) {
            throw new ReviewError("command_conflict", { reason: "reply_email_only" });
          }
        }
        // Showing publishes the text, so flagged text takes a lead, as posting it does.
        checkReplyBody(reply.body, actor, true);
        await setShownOnSite(db, tenantId, reviewId, replyId, review.productId, now, true);
        return { ...reply, shownOnSite: true };
      });
    },

    async hideReply(tenantId, replyId, actor, options) {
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
          `select id, review_id as "reviewId", shown_on_site as "shownOnSite", emailed, body,
             author_id as "authorId", posted_at as "postedAt", edited_at as "editedAt"
           from reply where tenant_id = $1 and id = $2 for update`,
          [tenantId, replyId],
        );
        const reply = rows[0];
        if (!reply) throw new ReviewError("not_found");
        if (!reply.shownOnSite) return reply;
        await setShownOnSite(db, tenantId, reviewId, replyId, review.productId, now, false);
        return { ...reply, shownOnSite: false };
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
