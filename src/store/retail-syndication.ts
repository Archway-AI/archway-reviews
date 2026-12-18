import {
  ERASE_BATCH_PREFIX,
  SHOP_REDACT_BATCH_PREFIX,
} from "../domain/retail-syndication-delivery.ts";
import { ReviewError } from "../domain/errors.ts";
import type { Db } from "./db.ts";

export const DEFAULT_REMOVAL_PAGE_SIZE = 5000;

const PUBLISHED_ERASED = "r.state = 'erased' and r.published_revision is not null";
const SAME_SUBJECT = "(t.partner = 'google_seller_ratings') = (r.subject_kind = 'store')";
const REMOVAL_COLUMNS = `(id, tenant_id, target_id, delivery_kind, batch_key, status,
  review_count, payload_sha256, payload_bytes, attempts, next_attempt_at, created_at,
  removed_review_ids)`;

/** Google Seller Ratings carries store reviews only; every other partner carries product reviews. */
export async function enqueueEraseRemoval(
  db: Db,
  input: { readonly tenantId: string; readonly reviewId: string; readonly now: Date },
): Promise<number> {
  const { rowCount } = await db.query(
    `insert into retail_syndication_delivery ${REMOVAL_COLUMNS}
     select gen_random_uuid(), t.tenant_id, t.id, 'removal', $3 || r.id::text, 'pending', 0,
       encode(sha256(''::bytea), 'hex'), 0, 0, $4, $4, array[r.id]
     from review r
     join retail_syndication_target t on t.tenant_id = r.tenant_id
     where r.tenant_id = $1 and r.id = $2::uuid and ${PUBLISHED_ERASED}
       and t.enabled and ${SAME_SUBJECT}
     on conflict (tenant_id, target_id, delivery_kind, batch_key) do nothing`,
    [input.tenantId, input.reviewId, ERASE_BATCH_PREFIX, input.now],
  );
  return rowCount ?? 0;
}

/**
 * PowerReviews has no removal marker, so it gets one page that names no reviews.
 *
 * Throws `illegal_transition` unless the tenant's redaction was requested: a page queued while
 * the shop can still take reviews would stop redaction from naming the reviews that came later.
 */
export async function enqueueShopRedactionRemovals(
  db: Db,
  input: { readonly tenantId: string; readonly now: Date; readonly pageSize: number },
): Promise<number> {
  const tenant = await db.query<{ redact_requested_at: Date | null }>(
    "select redact_requested_at from tenant where id = $1 for update",
    [input.tenantId],
  );
  if ((tenant.rows[0]?.redact_requested_at ?? null) === null) {
    throw new ReviewError("illegal_transition");
  }
  const { rowCount } = await db.query(
    `with ranked as (
       select r.id, r.subject_kind,
         (row_number() over (partition by r.subject_kind order by r.id) - 1) / $4::int as page
       from review r
       where r.tenant_id = $1 and ${PUBLISHED_ERASED}
         and not exists (select 1 from review live
                         where live.tenant_id = $1 and live.state <> 'erased')
     ), paged as (
       select subject_kind, page, array_agg(id order by id) as ids
       from ranked group by subject_kind, page
     )
     insert into retail_syndication_delivery ${REMOVAL_COLUMNS}
     select gen_random_uuid(), t.tenant_id, t.id, 'removal',
       $2 || t.tenant_id::text || ':' || r.page::text, 'pending', 0,
       encode(sha256(''::bytea), 'hex'), 0, 0, $3, $3,
       case when t.partner = 'powerreviews' then '{}'::uuid[] else r.ids end
     from retail_syndication_target t
     join paged r on ${SAME_SUBJECT}
     where t.tenant_id = $1 and t.enabled and (r.page = 0 or t.partner <> 'powerreviews')
       and not exists (
         select 1 from retail_syndication_delivery queued
         where queued.tenant_id = t.tenant_id and queued.target_id = t.id
           and queued.delivery_kind = 'removal'
           and starts_with(queued.batch_key, $2 || t.tenant_id::text || ':'))
     on conflict (tenant_id, target_id, delivery_kind, batch_key) do nothing`,
    [input.tenantId, SHOP_REDACT_BATCH_PREFIX, input.now, input.pageSize],
  );
  return rowCount ?? 0;
}

export async function openRemovalDeliveries(db: Db, tenantId: string): Promise<number> {
  const { rows } = await db.query<{ open: number }>(
    `select count(*)::int as open from retail_syndication_delivery
     where tenant_id = $1 and delivery_kind = 'removal' and status <> 'delivered'`,
    [tenantId],
  );
  return rows[0]?.open ?? 0;
}
