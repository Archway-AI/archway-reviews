import {
  ERASE_BATCH_PREFIX,
  SHOP_REDACT_BATCH_PREFIX,
} from "../domain/retail-syndication-delivery.ts";
import type { Db } from "./db.ts";

export function removalBatchSql(column: string): string {
  return `(${column} like '${ERASE_BATCH_PREFIX}%' or ${column} like '${SHOP_REDACT_BATCH_PREFIX}%')`;
}

/**
 * Queues one delivery per enabled target, idempotent per (target, batchKey). The row carries the
 * digest of an empty payload until the dispatcher renders the batch and records the real one.
 */
export async function enqueueRemovalDeliveries(
  db: Db,
  input: { readonly tenantId: string; readonly batchKey: string; readonly now: Date },
): Promise<number> {
  const { rowCount } = await db.query(
    `insert into retail_syndication_delivery (id, tenant_id, target_id, batch_key, status,
       review_count, payload_sha256, payload_bytes, attempts, next_attempt_at, created_at)
     select gen_random_uuid(), t.tenant_id, t.id, $2, 'pending', 0,
       encode(sha256(''::bytea), 'hex'), 0, 0, $3, $3
     from retail_syndication_target t
     where t.tenant_id = $1 and t.enabled
     on conflict (tenant_id, target_id, batch_key) do nothing`,
    [input.tenantId, input.batchKey, input.now],
  );
  return rowCount ?? 0;
}

export async function openRemovalDeliveries(db: Db, tenantId: string): Promise<number> {
  const { rows } = await db.query<{ open: number }>(
    `select count(*)::int as open from retail_syndication_delivery
     where tenant_id = $1 and status in ('pending', 'failed') and ${removalBatchSql("batch_key")}`,
    [tenantId],
  );
  return rows[0]?.open ?? 0;
}
