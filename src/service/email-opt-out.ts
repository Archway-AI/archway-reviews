import { createHash } from "node:crypto";
import type pg from "pg";
import { systemClock, type Clock } from "../domain/deadline.ts";
import { ReviewError } from "../domain/errors.ts";
import { isRecord } from "../domain/policy.ts";
import { isUuid } from "../domain/uuid.ts";
import { lockTenantLifecycle } from "../store/tenants.ts";
import { withTenantTransaction } from "../store/db.ts";
import { applyCustomerConsentUpdate } from "../store/requests.ts";

/** Only a separately verified host customer binding can authorize withdrawal before a first order. */
export async function receiveEmailOptOut(
  pool: pg.Pool,
  binding: { tenantId: string; workspaceId: string; customerId?: string },
  event: unknown,
  clock: Clock = systemClock,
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
    !isUuid(event.customerId) ||
    (binding.customerId !== undefined && binding.customerId !== event.customerId)
  ) {
    throw new ReviewError("invalid_reference");
  }
  const { eventId, customerId } = event;
  const digest = createHash("sha256")
    .update(JSON.stringify([tenantId, workspaceId, eventId.toLowerCase(), customerId]))
    .digest();
  return withTenantTransaction(pool, tenantId, async (db) => {
    if ((await lockTenantLifecycle(db, tenantId)) !== "active") throw new ReviewError("not_found");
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
    await applyCustomerConsentUpdate(
      db,
      tenantId,
      customerId,
      false,
      clock.now(),
      null,
      binding.customerId ? "bound_relay" : "relay",
    );
    return "applied";
  });
}
