import { createHash } from "node:crypto";
import type pg from "pg";
import { systemClock, type Clock } from "../domain/deadline.ts";
import { ReviewError } from "../domain/errors.ts";
import { isRecord } from "../domain/policy.ts";
import { canonicalUuid, isUuid } from "../domain/uuid.ts";
import { lockTenantLifecycle } from "../store/tenants.ts";
import { withTenantTransaction } from "../store/db.ts";
import { applyCustomerConsentUpdate } from "../store/requests.ts";

interface EmailOptOutEvent {
  readonly schema: "archway.email.opt_out.v1";
  readonly eventId: string;
  readonly workspaceId: string;
  readonly customerId: string;
}

export function isEmailOptOutEvent(event: unknown): event is EmailOptOutEvent {
  return (
    isRecord(event) &&
    Object.keys(event).length === 4 &&
    event.schema === "archway.email.opt_out.v1" &&
    typeof event.workspaceId === "string" &&
    isUuid(event.workspaceId) &&
    typeof event.eventId === "string" &&
    isUuid(event.eventId) &&
    typeof event.customerId === "string" &&
    isUuid(event.customerId)
  );
}

/** Only a separately verified host customer binding can authorize withdrawal before a first order. */
export async function receiveEmailOptOut(
  pool: pg.Pool,
  binding: { tenantId: string; workspaceId: string; customerId?: string },
  event: unknown,
  clock: Clock = systemClock,
): Promise<"applied" | "duplicate"> {
  if (
    !isUuid(binding.tenantId) ||
    !isUuid(binding.workspaceId) ||
    !isEmailOptOutEvent(event) ||
    canonicalUuid(event.workspaceId) !== canonicalUuid(binding.workspaceId) ||
    (binding.customerId !== undefined &&
      (typeof binding.customerId !== "string" ||
        canonicalUuid(binding.customerId) !== canonicalUuid(event.customerId)))
  ) {
    throw new ReviewError("invalid_reference");
  }
  const tenantId = canonicalUuid(binding.tenantId);
  const workspaceId = canonicalUuid(binding.workspaceId);
  const eventId = canonicalUuid(event.eventId);
  const customerId = canonicalUuid(event.customerId);
  const digest = createHash("sha256")
    .update(JSON.stringify([tenantId, workspaceId, eventId, customerId]))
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
