import { createHash } from "node:crypto";
import type pg from "pg";
import { requireLead, type Actor } from "../domain/actor.ts";
import {
  FOLLOW_UP_LIMIT,
  bulkCommand,
  planChanges,
  type BulkFollowUpResult,
} from "../domain/bulk-follow-up.ts";
import { ReviewError } from "../domain/errors.ts";
import { withTenantTransaction } from "../store/db.ts";
import { followUpSelection } from "../store/decided-reviews.ts";
import { assertTenantActive, lockTenantRedactionGateShared } from "../store/tenants.ts";
import { checkedDecidedReviewFilter, type DecidedReviewListOptions } from "./review-core.ts";

export async function bulkFollowUp(
  pool: pg.Pool,
  tenantId: string,
  actor: Actor,
  options: DecidedReviewListOptions,
  raw: Record<string, unknown> | null,
  now: Date,
): Promise<BulkFollowUpResult | null> {
  requireLead(actor);
  if (
    !actor.id ||
    options.limit !== undefined ||
    options.offset !== undefined ||
    options.operatorId !== undefined
  )
    throw new ReviewError("invalid_command");
  const cmd = bulkCommand(raw);
  const filter = checkedDecidedReviewFilter({ ...options, operatorId: actor.id });
  return withTenantTransaction(pool, tenantId, async (db) => {
    await assertTenantActive(db, tenantId);
    await lockTenantRedactionGateShared(db, tenantId);
    const selection = async () => {
      const rows = await followUpSelection(db, tenantId, filter);
      if (rows.length > FOLLOW_UP_LIMIT) return null;
      const token = createHash("sha256")
        .update(
          JSON.stringify([tenantId, actor.id, filter, cmd.action, cmd.tag, cmd.exclude, rows]),
        )
        .digest("hex");
      return { rows, token };
    };
    const first = await selection();
    if (!first) return null;
    if (cmd.confirm && first.token !== cmd.confirm) throw new ReviewError("command_conflict");
    const changes = planChanges(first.rows, cmd);
    const report = {
      matched: first.rows.length,
      excluded: cmd.exclude.length,
      changes: changes.length,
      selection: first.token,
      applied: !!cmd.confirm,
    };
    if (!cmd.confirm || !changes.length) return report;
    // Serialize against individual edits and erasure. Re-read after acquiring
    // locks because the previous statement can predate another operator's commit.
    await db.query(
      "select id from review where tenant_id=$1 and id=any($2::uuid[]) order by id for update",
      [tenantId, first.rows.map((x) => x.id)],
    );
    if ((await selection())?.token !== cmd.confirm) throw new ReviewError("command_conflict");
    const records = changes.map(({ row, tags, escalated, event }) => ({
      id: row.id,
      version: row.version + 1,
      tags,
      escalated,
      history: [{ by: actor.id, whenMs: now.getTime(), changes: [event] }],
    }));
    const result = await db.query(
      `insert into review_follow_up as f(tenant_id,review_id,version,tags,escalated,note,history)
   select $1,item.id,item.version,item.tags,item.escalated,'',item.history
   from jsonb_to_recordset($2::jsonb) item(id uuid,version integer,tags text[],escalated boolean,history jsonb)
   order by item.id
   on conflict(tenant_id,review_id) do update set version=excluded.version,
     tags=excluded.tags,escalated=excluded.escalated,
     history=excluded.history || (case when jsonb_array_length(f.history)=20 then f.history - 19 else f.history end)
   where f.version=excluded.version-1`,
      [tenantId, JSON.stringify(records)],
    );
    if (result.rowCount !== records.length) throw new ReviewError("command_conflict");
    return report;
  });
}
