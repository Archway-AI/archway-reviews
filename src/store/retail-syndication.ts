import {
  ERASE_BATCH_PREFIX,
  SHOP_REDACT_BATCH_PREFIX,
} from "../domain/retail-syndication-delivery.ts";
import { isUuid } from "../domain/uuid.ts";
import type { Db } from "./db.ts";

export const DEFAULT_REMOVAL_PAGE_SIZE = 5000;

const PUBLISHED_ERASED = "state = 'erased' and published_revision is not null";
const PAGE = /^(0|[1-9][0-9]*)$/;

export async function enqueueEraseRemoval(
  db: Db,
  input: { readonly tenantId: string; readonly reviewId: string; readonly now: Date },
): Promise<number> {
  const { rowCount } = await db.query(
    `insert into retail_syndication_delivery (id, tenant_id, target_id, delivery_kind, batch_key,
       status, review_count, payload_sha256, payload_bytes, attempts, next_attempt_at, created_at)
     select gen_random_uuid(), t.tenant_id, t.id, 'removal', $2, 'pending', 0,
       encode(sha256(''::bytea), 'hex'), 0, 0, $3, $3
     from retail_syndication_target t
     where t.tenant_id = $1 and t.enabled
     on conflict (tenant_id, target_id, delivery_kind, batch_key) do nothing`,
    [input.tenantId, ERASE_BATCH_PREFIX + input.reviewId, input.now],
  );
  return rowCount ?? 0;
}

export async function enqueueShopRedactionRemovals(
  db: Db,
  input: { readonly tenantId: string; readonly now: Date; readonly pageSize: number },
): Promise<number> {
  const { rows } = await db.query<{ live: number; published: number }>(
    `select count(*) filter (where state <> 'erased')::int as live,
       count(*) filter (where ${PUBLISHED_ERASED})::int as published
     from review where tenant_id = $1`,
    [input.tenantId],
  );
  const { live = 0, published = 0 } = rows[0] ?? {};
  const pages = live > 0 ? 0 : Math.ceil(published / input.pageSize);
  if (pages === 0) return 0;
  const { rowCount } = await db.query(
    `insert into retail_syndication_delivery (id, tenant_id, target_id, delivery_kind, batch_key,
       status, review_count, payload_sha256, payload_bytes, attempts, next_attempt_at, created_at)
     select gen_random_uuid(), t.tenant_id, t.id, 'removal', $2 || page::text, 'pending', 0,
       encode(sha256(''::bytea), 'hex'), 0, 0, $3, $3
     from retail_syndication_target t
     cross join generate_series(0, $4::int - 1) as page
     where t.tenant_id = $1 and t.enabled and (page = 0 or t.partner <> 'powerreviews')
     on conflict (tenant_id, target_id, delivery_kind, batch_key) do nothing`,
    [input.tenantId, `${SHOP_REDACT_BATCH_PREFIX}${input.tenantId}:`, input.now, pages],
  );
  return rowCount ?? 0;
}

export function isShopRedactBatchKey(batchKey: string): boolean {
  return batchKey.startsWith(SHOP_REDACT_BATCH_PREFIX);
}

export async function loadRemovedReviewIds(
  db: Db,
  tenantId: string,
  batchKey: string,
  pageSize: number,
): Promise<string[]> {
  if (batchKey.startsWith(ERASE_BATCH_PREFIX)) {
    const reviewId = batchKey.slice(ERASE_BATCH_PREFIX.length);
    if (!isUuid(reviewId)) return [];
    const { rows } = await db.query<{ id: string }>(
      `select id from review where tenant_id = $1 and id = $2::uuid and ${PUBLISHED_ERASED}`,
      [tenantId, reviewId],
    );
    return rows.map((row) => row.id);
  }
  if (!isShopRedactBatchKey(batchKey)) return [];
  const [keyTenantId, pageText, ...rest] = batchKey
    .slice(SHOP_REDACT_BATCH_PREFIX.length)
    .split(":");
  if (keyTenantId !== tenantId || pageText === undefined || rest.length > 0) return [];
  const page = PAGE.test(pageText) ? Number(pageText) : Number.NaN;
  if (!Number.isSafeInteger(page) || !Number.isSafeInteger(page * pageSize)) return [];
  const { rows } = await db.query<{ id: string }>(
    `select id from review where tenant_id = $1 and ${PUBLISHED_ERASED}
     order by id limit $2 offset $3`,
    [tenantId, pageSize, page * pageSize],
  );
  return rows.map((row) => row.id);
}

export async function openRemovalDeliveries(db: Db, tenantId: string): Promise<number> {
  const { rows } = await db.query<{ open: number }>(
    `select count(*)::int as open from retail_syndication_delivery
     where tenant_id = $1 and delivery_kind = 'removal' and status <> 'delivered'`,
    [tenantId],
  );
  return rows[0]?.open ?? 0;
}
