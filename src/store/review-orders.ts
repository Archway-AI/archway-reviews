import type { Db } from "./db.ts";

export interface ReviewOrder {
  readonly orderId: string;
  readonly ratings: readonly number[];
}

export async function readReviewOrders(
  db: Pick<Db, "query">,
  tenantId: string,
  from: string,
  until: string,
  limit: number,
): Promise<ReviewOrder[]> {
  const { rows } = await db.query<ReviewOrder>(
    `select order_id collate "C" as "orderId",
       array[
         count(*) filter (where published_rating = 1),
         count(*) filter (where published_rating = 2),
         count(*) filter (where published_rating = 3),
         count(*) filter (where published_rating = 4),
         count(*) filter (where published_rating = 5)
       ]::int[] as ratings
     from review
     where tenant_id = $1 and state = 'published' and subject_kind = 'product'
       and source in ('request_email', 'request_sms') and verification_method = 'signed_link'
       and app_verification_status = 'verified_buyer' and order_id is not null
       and published_rating is not null and submitted_at >= '1970-01-02T00:00:00Z'
       and submitted_at >= $2 and submitted_at < $3
     group by 1 order by 1 limit $4`,
    [tenantId, from, until, limit],
  );
  return rows;
}
