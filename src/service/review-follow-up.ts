import type pg from "pg";
import type { Actor } from "../domain/actor.ts";
import { ReviewError } from "../domain/errors.ts";
import {
  emptyFollowUp,
  updateFollowUp,
  visibleFollowUp,
  type FollowUpRecord,
} from "../domain/review-follow-up.ts";
import { isUuid } from "../domain/uuid.ts";
import { withTenantTransaction } from "../store/db.ts";
import { assertTenantActive, lockTenantRedactionGateShared } from "../store/tenants.ts";

export async function reviewFollowUp(
  pool: pg.Pool,
  tenantId: string,
  actor: Actor,
  reviewId: string,
  now: Date,
  edit?: unknown,
) {
  if (actor.kind !== "person" || !actor.id || (actor.role !== "lead" && actor.role !== "moderator"))
    throw new ReviewError("actor_not_allowed");
  if (!isUuid(reviewId)) throw new ReviewError("not_found");
  const lead = actor.role === "lead";
  return withTenantTransaction(pool, tenantId, async (db) => {
    await assertTenantActive(db, tenantId);
    await lockTenantRedactionGateShared(db, tenantId);
    // Lock before reading the version, including a first write with no follow-up yet.
    const review = await db.query(
      `select id from review where tenant_id=$1 and id=$2
    and state in ('published','unpublished','rejected') ${edit === undefined ? "for share" : "for update"}`,
      [tenantId, reviewId],
    );
    if (!review.rowCount) throw new ReviewError("not_found");
    const result = await db.query<FollowUpRecord>(
      "select version,owner_id as owner,tags,escalated,note,history from review_follow_up where tenant_id=$1 and review_id=$2",
      [tenantId, reviewId],
    );
    const before = result.rows[0] ?? emptyFollowUp();
    const current =
      edit === undefined ? before : updateFollowUp(before, edit, actor.id, lead, now.getTime());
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
