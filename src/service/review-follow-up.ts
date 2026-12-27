import type pg from "pg";
import type { Actor } from "../domain/actor.ts";
import { ReviewError } from "../domain/errors.ts";
import {
  emptyFollowUp,
  parsePendingEscalation,
  updatePendingEscalation,
  type PendingEscalation,
  updateFollowUp,
  visibleFollowUp,
  type FollowUpRecord,
} from "../domain/review-follow-up.ts";
import { isUuid } from "../domain/uuid.ts";
import { withTenantTransaction } from "../store/db.ts";
import { assertTenantActive, lockTenantRedactionGateShared } from "../store/tenants.ts";

export function canManageFollowUp(actor: Actor): actor is Extract<Actor, { kind: "person" }> {
  return (
    actor.kind === "person" && !!actor.id && (actor.role === "lead" || actor.role === "moderator")
  );
}

export async function setPendingEscalation(
  pool: pg.Pool,
  tenantId: string,
  actor: Actor,
  reviewId: string,
  now: Date,
  body: unknown,
) {
  if (!canManageFollowUp(actor)) throw new ReviewError("actor_not_allowed");
  const { version, escalated } = await followUp(pool, tenantId, actor, reviewId, now, {
    pending: parsePendingEscalation(body),
  });
  return { version, escalated };
}

export function reviewFollowUp(
  pool: pg.Pool,
  tenantId: string,
  actor: Actor,
  reviewId: string,
  now: Date,
  edit?: unknown,
) {
  return followUp(pool, tenantId, actor, reviewId, now, { edit });
}

async function followUp(
  pool: pg.Pool,
  tenantId: string,
  actor: Actor,
  reviewId: string,
  now: Date,
  request: { pending: PendingEscalation } | { edit: unknown },
) {
  if (!canManageFollowUp(actor)) throw new ReviewError("actor_not_allowed");
  if (!isUuid(reviewId)) throw new ReviewError("not_found");
  const lead = actor.role === "lead";
  return withTenantTransaction(pool, tenantId, async (db) => {
    await assertTenantActive(db, tenantId);
    await lockTenantRedactionGateShared(db, tenantId);
    // Lock before reading the version, including a first write with no follow-up yet.
    const reading = "edit" in request && request.edit === undefined;
    const state =
      "pending" in request
        ? "state = 'pending'"
        : "state in ('published','unpublished','rejected')";
    const review = await db.query<{
      revision: number;
      published: number | null;
      product: string | null;
      variant: string | null;
      state: string;
    }>(
      `select current_revision as revision, published_revision as published, product_id as product, variant_id as variant, state from review where tenant_id=$1 and id=$2
    and ${state} ${reading ? "for share" : "for update"}`,
      [tenantId, reviewId],
    );
    if (!review.rowCount) throw new ReviewError("not_found");
    const result = await db.query<FollowUpRecord>(
      "select version,owner_id as owner,tags,escalated,note,history from review_follow_up where tenant_id=$1 and review_id=$2",
      [tenantId, reviewId],
    );
    const before = result.rows[0] ?? emptyFollowUp();
    const current =
      "pending" in request
        ? updatePendingEscalation(
            before,
            request.pending,
            review.rows[0]!.revision,
            actor.id,
            now.getTime(),
          )
        : reading
          ? before
          : updateFollowUp(before, request.edit, actor.id, lead, now.getTime(), review.rows[0]);
    if (current !== before) {
      const saved = await db.query(
        `insert into review_follow_up(tenant_id,review_id,version,owner_id,tags,escalated,note,history)
     values($1,$2,$3,$4,$5,$6,$7,$8)
     on conflict(tenant_id,review_id) do update set version=excluded.version,owner_id=excluded.owner_id,
     tags=excluded.tags,escalated=excluded.escalated,note=excluded.note,history=excluded.history
     where review_follow_up.version=excluded.version-1`,
        [
          tenantId,
          reviewId,
          current.version,
          current.owner,
          current.tags,
          current.escalated,
          current.note,
          JSON.stringify(current.history),
        ],
      );
      if (saved.rowCount !== 1) throw new ReviewError("command_conflict");
    }
    return visibleFollowUp(current, reviewId, actor.id, lead);
  });
}
