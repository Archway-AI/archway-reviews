import { createHash } from "node:crypto";
import type pg from "pg";
import { ReviewError } from "../domain/errors.ts";
import { isRecord } from "../domain/policy.ts";
import { isUuid } from "../domain/uuid.ts";
import { withTenantTransaction } from "../store/db.ts";
import { applyCustomerConsentUpdate } from "../store/requests.ts";

/** The authenticated relay supplies the tenant binding separately from the delivered payload. */
export async function receiveEmailOptOut(
  pool: pg.Pool,
  binding: { tenantId: string; workspaceId: string },
  event: unknown,
): Promise<"applied" | "duplicate"> {
  const { tenantId, workspaceId } = binding;
  if (
    !isUuid(tenantId) ||
    !isUuid(workspaceId) ||
    !isRecord(event) ||
    Object.keys(event).length !== 4 ||
    event.schema !== "archway.email.opt_out.v1" ||
    event.workspaceId !== workspaceId ||
    typeof event.eventId !== "string" ||
    !isUuid(event.eventId) ||
    typeof event.customerId !== "string" ||
    !isUuid(event.customerId)
  ) {
    throw new ReviewError("invalid_reference");
  }
  const { eventId, customerId } = event;
  const digest = createHash("sha256")
    .update(JSON.stringify([tenantId, workspaceId, eventId.toLowerCase(), customerId]))
    .digest();
  return withTenantTransaction(pool, tenantId, async (db) => {
    const key = [tenantId, workspaceId, eventId, digest];
    const receipt = await db.query(
      `insert into email_opt_out_inbox (tenant_id, workspace_id, event_id, recipient_digest)
       values ($1,$2,$3,$4) on conflict (tenant_id, workspace_id, event_id) do nothing`,
      key,
    );
    if (!receipt.rowCount) {
      const prior = await db.query(
        `select 1 from email_opt_out_inbox
         where tenant_id=$1 and workspace_id=$2 and event_id=$3 and recipient_digest=$4`,
        key,
      );
      if (!prior.rowCount) throw new ReviewError("command_conflict");
      return "duplicate";
    }
    const customer = await db.query(
      `select 1 from review_request_order o join tenant t on t.id=o.tenant_id
       where o.tenant_id=$1 and o.customer_id=$2 and o.revoked_at is null and t.uninstalled_at is null
       limit 1 for update of o`,
      [tenantId, customerId],
    );
    if (!customer.rowCount) throw new ReviewError("not_found");
    await applyCustomerConsentUpdate(db, tenantId, customerId, false, new Date());
    return "applied";
  });
}
