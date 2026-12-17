import type { SenderPort } from "@archwayai/sender-port";
import type pg from "pg";
import type { Actor } from "../domain/actor.ts";
import type { Clock } from "../domain/deadline.ts";
import { isSingleEmailAddress } from "../domain/email.ts";
import { ReviewError } from "../domain/errors.ts";
import { lintMerchantReply } from "../domain/reply-lint.ts";
import { isUuid } from "../domain/uuid.ts";
import { withTenantTransaction, type Db } from "../store/db.ts";
import { enqueue } from "../store/outbox.ts";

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

export interface PostReplyInput {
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
}

export interface ReplyService {
  postReply(
    tenantId: string,
    reviewId: string,
    input: PostReplyInput,
    actor: Actor,
  ): Promise<ReplyRecord>;
  editReply(
    tenantId: string,
    replyId: string,
    body: string,
    actor: Actor,
    options?: { readonly leadOverride?: boolean },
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
  if (!lint.clean && !(actor.kind === "person" && actor.role === "lead" && leadOverride === true)) {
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

/** Escapes reply text for the email HTML part so markup can neither inject nor dodge the lint. */
export function escapeReplyHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch] ?? ch);
}

/**
 * Locks the parent review row for the rest of the transaction so a reply can never land on (or be
 * edited onto) a review that a concurrent erasure is removing.
 */
async function lockLiveReview(
  db: Db,
  tenantId: string,
  reviewId: string,
): Promise<{ readonly productId: string | null }> {
  const { rows } = await db.query<{ state: string; productId: string | null }>(
    `select state, product_id as "productId" from review
     where tenant_id = $1 and id = $2 for update`,
    [tenantId, reviewId],
  );
  const review = rows[0];
  if (!review || review.state === "erased") throw new ReviewError("not_found");
  return { productId: review.productId };
}

export function createReplyService(deps: ReplyServiceDeps): ReplyService {
  const { pool, clock, sender } = deps;

  return {
    async postReply(tenantId, reviewId, input, actor) {
      if (actor.kind !== "person") throw new ReviewError("actor_not_allowed");
      if (!isUuid(tenantId) || !isUuid(reviewId)) throw new ReviewError("not_found");
      const body = checkReplyBody(input.body, actor, input.leadOverride);
      if (input.emailed && !input.recipientEmail) {
        throw new ReviewError("invalid_content", { field: "recipientEmail" });
      }
      if (input.emailed && !isSingleEmailAddress(input.recipientEmail!)) {
        throw new ReviewError("invalid_content", { reason: "invalid_recipient_email" });
      }
      // An emailed reply is immutable once stored, so never store one that cannot be delivered.
      if (input.emailed && !sender) {
        throw new ReviewError("invalid_command", { reason: "sender_unconfigured" });
      }
      const now = clock.now();

      return withTenantTransaction(pool, tenantId, async (db) => {
        const review = await lockLiveReview(db, tenantId, reviewId);

        const { rows } = await db.query<ReplyRecord>(
          `insert into reply (tenant_id, review_id, shown_on_site, emailed, body, author_id, posted_at)
           values ($1, $2, $3, $4, $5, $6, $7)
           returning
             id, review_id as "reviewId", shown_on_site as "shownOnSite", emailed, body,
             author_id as "authorId", posted_at as "postedAt", edited_at as "editedAt"`,
          [tenantId, reviewId, input.shownOnSite, input.emailed, body, actor.id, now],
        );
        const reply = rows[0]!;

        if (input.shownOnSite) {
          await enqueue(db, {
            tenantId,
            reviewId,
            productId: review.productId,
            cause: "publish_revision",
            decisionId: null,
            now,
          });
        }

        // Deliver inside the transaction: a throw, refusal, or suppression rolls the reply back
        // instead of committing a permanently immutable reply that was never sent.
        if (input.emailed && input.recipientEmail && sender) {
          const result = await sender.send({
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
            metadata: { sourceApp: "reviews" },
          });
          if (!result.ok || (result.status !== "sent" && result.status !== "queued")) {
            throw new ReviewError("invalid_command", {
              reason: "reply_not_delivered",
              status: result.status,
              ...(result.suppressReason ? { suppressReason: result.suppressReason } : {}),
            });
          }
        }
        return reply;
      });
    },

    async editReply(tenantId, replyId, rawBody, actor, options) {
      if (actor.kind !== "person") throw new ReviewError("actor_not_allowed");
      if (!isUuid(tenantId) || !isUuid(replyId)) throw new ReviewError("not_found");
      const body = checkReplyBody(rawBody, actor, options?.leadOverride);
      const now = clock.now();

      return withTenantTransaction(pool, tenantId, async (db) => {
        // Lock the parent review before the reply row (same order as erasure) to avoid deadlocks.
        const parent = await db.query<{ reviewId: string }>(
          `select review_id as "reviewId" from reply where tenant_id = $1 and id = $2`,
          [tenantId, replyId],
        );
        if (!parent.rows[0]) throw new ReviewError("not_found");
        const review = await lockLiveReview(db, tenantId, parent.rows[0].reviewId);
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
        // Private emailed replies are immutable once sent (DESIGN-reviews.md §2.2, J7).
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
        // An edited public reply changes the public view: refresh CDN, widgets, and storefront.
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
