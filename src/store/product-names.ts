import { okendoProductId } from "../domain/import-key.ts";
import type { NamedProduct } from "../domain/product-name.ts";
import type { Db } from "./db.ts";

/**
 * Keeps each name, unless the stored one comes from a newer record. A record dated in the future
 * counts as of now, so it cannot hold its name against every later one. A newer record without a
 * URL keeps the stored URL.
 */
export async function saveProductNames(
  db: Pick<Db, "query">,
  tenantId: string,
  names: readonly NamedProduct[],
): Promise<void> {
  if (names.length === 0) return;
  await db.query(
    `insert into product_name (tenant_id, product_id, name, named_at, product_url)
     select $1, n.product_id, n.name, least(n.named_at, now()), n.product_url
     from unnest($2::text[], $3::text[], $4::timestamptz[], $5::text[])
       as n(product_id, name, named_at, product_url)
     on conflict (tenant_id, product_id) do update set
       name = excluded.name,
       named_at = excluded.named_at,
       product_url = coalesce(excluded.product_url, product_name.product_url)
     where excluded.named_at >= product_name.named_at`,
    [
      tenantId,
      names.map((n) => n.productId),
      names.map((n) => n.name),
      names.map((n) => n.namedAt),
      names.map((n) => n.productUrl ?? null),
    ],
  );
}

/**
 * The known names, keyed by the ID as a review stores it. Names are kept under the plain product
 * number, and older Okendo reviews still hold `shopify-<digits>`.
 */
export async function storedProductNames(
  db: Pick<Db, "query">,
  tenantId: string,
  productIds: readonly (string | null)[],
): Promise<ReadonlyMap<string, string>> {
  const ids = [...new Set(productIds)].filter((id): id is string => id !== null);
  if (ids.length === 0) return new Map();
  const { rows } = await db.query<{ productId: string; name: string }>(
    `select stored.id as "productId", n.name
     from unnest($2::text[], $3::text[]) as stored(id, plain)
     join product_name n on n.tenant_id = $1 and n.product_id = stored.plain`,
    [tenantId, ids, ids.map(okendoProductId)],
  );
  return new Map(rows.map((row) => [row.productId, row.name]));
}
