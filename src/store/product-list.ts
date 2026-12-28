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

export interface ProductCoverage {
  readonly below: number;
  readonly known: number;
  readonly zero: number;
  readonly belowThreshold: number;
}

/**
 * Match exact keys first so a prefixed name cannot duplicate its own summary.
 * A plain name alone labels an older Okendo key, not an extra zero-count product.
 * Compute the plain key on the limited page before name lookup. A function in
 * the lookup predicate made PostgreSQL scan every name once per legacy ID.
 */
export async function productCoverage(
  db: Pick<Db, "query">,
  tenantId: string,
  below: number,
  limit: number,
): Promise<{ items: ListedProduct[]; coverage: ProductCoverage } | undefined> {
  const { rows } = await db.query<{ items: ListedProduct[]; coverage: ProductCoverage }>(
    `with known as materialized (
       select coalesce(s.product_id, n.product_id) as product_id,
              coalesce(s.published_count, 0) as reviews, s.product_id is not null as has_summary
       from (select product_id, published_count from product_rating_summary where tenant_id = $1) s
       full join (select product_id from product_name where tenant_id = $1) n
         on s.product_id = n.product_id
       where s.product_id is not null or n.product_id !~ '^[0-9]{1,20}$'
         or not exists (
           select 1 from product_rating_summary legacy
           where legacy.tenant_id = $1 and legacy.product_id = 'shopify-' || n.product_id
         )
     ), page as materialized (
       select product_id, reviews,
         case when has_summary and product_id ~ '^shopify-[0-9]{1,20}$'
           then substr(product_id, 9) end as plain_id
       from known where reviews < $2
       order by reviews, product_id collate "C" limit $3
     )
     select (
       select json_build_object('below', $2::int, 'known', count(*),
         'zero', count(*) filter (where reviews = 0),
         'belowThreshold', count(*) filter (where reviews < $2)) from known
     ) as coverage, coalesce((
       select json_agg(json_build_object(
         'productId', p.product_id, 'reviewCount', p.reviews,
         'name', coalesce(
           case when p.plain_id is not null then
             (select name from product_name where tenant_id = $1 and product_id = p.plain_id) end,
           (select name from product_name where tenant_id = $1 and product_id = p.product_id)
         )
       ) order by p.reviews, p.product_id collate "C")
       from page p
     ), '[]') as items
     from tenant t where t.id = $1
       and t.uninstalled_at is null and t.redact_requested_at is null and t.redacted_at is null
       and not exists (select 1 from host_install i where i.tenant_id = t.id
         and (i.install_state <> 'installed' or i.uninstalled_at is not null))`,
    [tenantId, below, limit],
  );
  const result = rows[0];
  if (result && !Number.isSafeInteger(result.coverage.known))
    throw new RangeError("Product count exceeds safe integer range");
  return result;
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
