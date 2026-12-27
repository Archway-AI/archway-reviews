import type { Db } from "./db.ts";
import {
  isShopIntakeCounts,
  SHOP_INTAKE_LIMIT,
  type ShopBatch,
  type ShopIntake,
} from "../domain/shop-intake.ts";

type Receipt = Omit<ShopBatch, "counts" | "startedAt"> & {
  startedAt: Date | null;
  counts: unknown;
};

/** A missing tenant has no result. An active shop without recorded batches has an empty list. */
export async function readShopIntake(
  db: Pick<Db, "query">,
  tenantId: string,
): Promise<ShopIntake | undefined> {
  const { rows } = await db.query<Receipt>(
    `select b.created_at as "startedAt", b.finished_at as "finishedAt", b.status,
       case when b.status='completed' and b.finished_at>=b.created_at then jsonb_build_object(
         'created', b.counts->'created',
         'queuedForModeration', b.counts->'queuedForModeration',
         'merged', b.counts->'merged',
         'tombstoneSkipped', b.counts->'tombstoneSkipped',
         'unmapped', b.counts->'unmapped',
         'conflicts', b.counts->'conflicts'
       ) end as counts
     from tenant t
     join host_install i on i.tenant_id=t.id
     left join lateral (
       select id, created_at, finished_at, status, counts from import_batch
       where tenant_id=t.id and source='shop_app'
       order by created_at desc, id limit $2
     ) b on true
     where t.id=$1 and t.host='shopify' and t.uninstalled_at is null
       and t.redact_requested_at is null and t.redacted_at is null
       and i.host=t.host and lower(i.shop_domain)=lower(t.shop_key)
       and i.install_state='installed' and i.uninstalled_at is null
     order by b.created_at desc, b.id`,
    [tenantId, SHOP_INTAKE_LIMIT],
  );
  if (!rows.length) return undefined;
  const batches: ShopBatch[] = [];
  for (const { startedAt, finishedAt, status, counts } of rows) {
    if (startedAt === null) continue;
    const ended = status !== "running" && finishedAt && finishedAt >= startedAt ? finishedAt : null;
    batches.push({
      startedAt,
      finishedAt: ended,
      status,
      counts: ended && isShopIntakeCounts(counts) ? counts : null,
    });
  }
  return { batches };
}
