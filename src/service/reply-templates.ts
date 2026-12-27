import type pg from "pg";
import { isLead, type Actor } from "../domain/actor.ts";
import { ReviewError } from "../domain/errors.ts";
import {
  isStoredReplyTemplates,
  validReplyTemplate,
  validTemplateSet,
  type ReplyTemplates,
  type TemplateSet,
} from "../domain/reply-templates.ts";
import { withTenantTransaction } from "../store/db.ts";
import { assertTenantActive, lockTenantRedactionGateShared } from "../store/tenants.ts";

export async function replyTemplates(
  pool: pg.Pool,
  tenantId: string,
  actor: Actor,
  update?: unknown,
): Promise<ReplyTemplates> {
  if (actor.kind !== "person" || !actor.id || !["lead", "moderator"].includes(actor.role))
    throw new ReviewError("actor_not_allowed");
  const canManage = isLead(actor);
  return withTenantTransaction(pool, tenantId, async (db) => {
    await assertTenantActive(db, tenantId);
    await lockTenantRedactionGateShared(db, tenantId);
    if (update !== undefined) {
      if (!canManage) throw new ReviewError("actor_not_allowed");
      if (
        !validTemplateSet(update) ||
        update.version === 2147483647 ||
        Object.keys(update).some((k) => !["templates", "version"].includes(k))
      )
        throw new ReviewError("invalid_command");
      const args = [tenantId, JSON.stringify(update.templates), actor.id];
      const written =
        update.version === 0
          ? await db.query(
              "insert into reply_templates(tenant_id,templates,updated_by,version) values ($1,$2,$3,1) on conflict do nothing",
              args,
            )
          : await db.query(
              "update reply_templates set templates=$2,updated_by=$3,version=version+1 where tenant_id=$1 and version=$4",
              [...args, update.version],
            );
      if (written.rowCount !== 1) throw new ReviewError("command_conflict");
      return { version: update.version + 1, templates: update.templates, canManage };
    }
    const result = await db.query<TemplateSet>(
      "select version,templates from reply_templates where tenant_id=$1",
      [tenantId],
    );
    const library = { ...(result.rows[0] ?? { version: 0, templates: [] }), canManage };
    if (!isStoredReplyTemplates(library)) throw new ReviewError("invalid_content");
    return canManage
      ? library
      : { ...library, templates: library.templates.filter(validReplyTemplate) };
  });
}
