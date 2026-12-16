import type { SenderPort } from "@archwayai/sender-port";
import type pg from "pg";
import type { Actor } from "../domain/actor.ts";
import type { Clock } from "../domain/deadline.ts";
import { ReviewError } from "../domain/errors.ts";
import { lintMerchantReply } from "../domain/reply-lint.ts";
import { isUuid } from "../domain/uuid.ts";
import { withTenantTransaction } from "../store/db.ts";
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
  readonly sender?: SenderPort;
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
      const now = clock.now();

      const saved = await withTenantTransaction(pool, tenantId, async (db) => {
        const rev = await db.query<{ productId: string | null }>(
          "select product_id as \"productId\" from review where tenant_id = $1 and id = $2 and state <> 'erased'",
          [tenantId, reviewId],
        );
        if (!rev.rows[0]) throw new ReviewError("not_found");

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
            productId: rev.rows[0].productId,
            cause: "publish_revision",
            decisionId: null,
            now,
          });
        }
        return reply;
      });

      if (input.emailed && input.recipientEmail && sender) {
        await sender.send({
          idempotencyKey: `reply:${saved.id}`,
          workspaceId: tenantId,
          tenantKey: tenantId,
          stream: "support",
          toEmail: input.recipientEmail,
          fromName: "Store Support",
          fromEmail: "support@reviews.archwayai.com",
          subject: "A reply to your review",
          html: `<p>${body}</p>`,
          text: body,
          metadata: { sourceApp: "reviews" },
        });
      }

      return saved;
    },

    async editReply(tenantId, replyId, rawBody, actor, options) {
      if (actor.kind !== "person") throw new ReviewError("actor_not_allowed");
      if (!isUuid(tenantId) || !isUuid(replyId)) throw new ReviewError("not_found");
      const body = checkReplyBody(rawBody, actor, options?.leadOverride);
      const now = clock.now();

      return withTenantTransaction(pool, tenantId, async (db) => {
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
        return rows[0]!;
      });
    },

    async listReplies(tenantId, reviewId) {
      if (!isUuid(tenantId) || !isUuid(reviewId)) return [];
      const { rows } = await pool.query<ReplyRecord>(
        `select
           id, review_id as "reviewId", shown_on_site as "shownOnSite", emailed, body,
           author_id as "authorId", posted_at as "postedAt", edited_at as "editedAt"
         from reply
         where tenant_id = $1 and review_id = $2
         order by posted_at asc, id asc`,
        [tenantId, reviewId],
      );
      return rows;
    },
  };
}
