import { okendoProductId } from "../domain/import-key.ts";
import type { Db } from "./db.ts";
import { escapeLike } from "./decided-reviews.ts";

export interface ListedProduct {
  /** The ID as the reviews store it, which is what the review list filters on. */
  readonly productId: string;
  readonly name: string | null;
  /** Published reviews. */
  readonly reviewCount: number;
}

/**
 * The store's products that have a rating summary or a name, most published reviews first. It reads
 * one row per product and never `review`. `search` matches part of a name or a whole product ID.
 */
export async function productList(
  db: Pick<Db, "query">,
  tenantId: string,
  filter: { readonly search?: string; readonly limit: number },
): Promise<ListedProduct[]> {
  const params: unknown[] = [tenantId, filter.limit];
  let matches = "";
  if (filter.search !== undefined) {
    params.push(`%${escapeLike(filter.search)}%`, okendoProductId(filter.search));
    matches = `where n.name ilike $3 escape '\\' or coalesce(s.plain_id, n.product_id) = $4`;
  }
  // `plain_id` is where the name is kept for an older Okendo review's `shopify-<digits>`.
  const { rows } = await db.query<ListedProduct>(
    `select coalesce(s.product_id, n.product_id) as "productId", n.name,
       coalesce(s.published_count, 0) as "reviewCount"
     from (
       select product_id, published_count,
         regexp_replace(product_id, '^shopify-(?=[0-9]{1,20}$)', '') as plain_id
       from product_rating_summary where tenant_id = $1
     ) s
     full join (select product_id, name from product_name where tenant_id = $1) n
       on n.product_id = s.plain_id
     ${matches}
     order by "reviewCount" desc, n.name, "productId"
     limit $2`,
    params,
  );
  return rows;
}
