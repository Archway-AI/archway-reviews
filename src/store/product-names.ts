import { okendoProductId } from "../domain/import-key.ts";
import type { NamedProduct } from "../domain/product-name.ts";
import type { Db } from "./db.ts";
import { escapeLike } from "./decided-reviews.ts";
import { plainProductIdSql } from "./sql.ts";

/** Keeps each name, unless the stored one comes from a newer record. */
export async function saveProductNames(
  db: Pick<Db, "query">,
  tenantId: string,
  names: readonly NamedProduct[],
): Promise<void> {
  if (names.length === 0) return;
  await db.query(
    `insert into product_name (tenant_id, product_id, name, named_at)
     select $1, n.product_id, n.name, n.named_at
     from unnest($2::text[], $3::text[], $4::timestamptz[]) as n(product_id, name, named_at)
     on conflict (tenant_id, product_id) do update set
       name = excluded.name,
       named_at = excluded.named_at
     where excluded.named_at >= product_name.named_at`,
    [
      tenantId,
      names.map((n) => n.productId),
      names.map((n) => n.name),
      names.map((n) => n.namedAt),
    ],
  );
}

export async function storedProductName(
  db: Pick<Db, "query">,
  tenantId: string,
  productId: string | null,
): Promise<string | null> {
  if (productId === null) return null;
  const { rows } = await db.query<{ name: string }>(
    "select name from product_name where tenant_id = $1 and product_id = $2",
    [tenantId, okendoProductId(productId)],
  );
  return rows[0]?.name ?? null;
}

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
  const { rows } = await db.query<ListedProduct>(
    `select coalesce(s.product_id, n.product_id) as "productId", n.name,
       coalesce(s.published_count, 0) as "reviewCount"
     from (
       select product_id, published_count, ${plainProductIdSql("product_id")} as plain_id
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
