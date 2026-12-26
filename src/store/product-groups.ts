import type {
  ProductGroup,
  ProductGroupInput,
  ProductGroupMemberInput,
  ProductGroupRatingRollup,
  ProductGroupShare,
  SharedProductReviewItem,
} from "../domain/product-groups.ts";
import { incentiveDisclosureLabel } from "../domain/incentive-disclosure.ts";
import { rollupFromCounts } from "../domain/product-groups.ts";
import type { Db } from "./db.ts";

type Query = Pick<Db, "query">;

const GROUP_COLUMNS = `
  g.id, g.group_key as "groupKey", g.scope, g.title,
  g.created_at as "createdAt", g.updated_at as "updatedAt",
  coalesce(
    (select array_agg(m.product_id order by m.product_id)
     from product_review_group_member m
     where m.tenant_id = g.tenant_id and m.group_id = g.id),
    '{}'
  ) as "productIds"`;

const SHARE_COLUMNS = `
  id, owner_tenant_id as "ownerTenantId", group_id as "groupId",
  target_tenant_id as "targetTenantId", target_product_id as "targetProductId",
  status, accepted_at as "acceptedAt", revoked_at as "revokedAt",
  created_at as "createdAt"`;

export async function upsertProductGroup(
  db: Query,
  tenantId: string,
  input: ProductGroupInput,
  now: Date,
): Promise<ProductGroup> {
  const { rows } = await db.query<ProductGroup>(
    `with g as (
       insert into product_review_group (tenant_id, group_key, scope, title, created_at, updated_at)
       values ($1, $2, $3, $4, $5, $5)
       on conflict (tenant_id, group_key) do update set
         scope = excluded.scope, title = excluded.title, updated_at = excluded.updated_at
       returning *
     )
     select ${GROUP_COLUMNS} from g`,
    [tenantId, input.groupKey, input.scope, input.title, now],
  );
  return rows[0] as ProductGroup;
}

export async function createProductGroup(
  db: Query,
  tenantId: string,
  input: ProductGroupInput,
  now: Date,
): Promise<ProductGroup | undefined> {
  const { rows } = await db.query<ProductGroup>(
    `with g as (
       insert into product_review_group (tenant_id, group_key, scope, title, created_at, updated_at)
       values ($1, $2, $3, $4, $5, $5)
       on conflict (tenant_id, group_key) do nothing
       returning *
     )
     select ${GROUP_COLUMNS} from g`,
    [tenantId, input.groupKey, input.scope, input.title, now],
  );
  return rows[0];
}

export async function findProductGroup(
  db: Query,
  tenantId: string,
  groupKey: string,
): Promise<ProductGroup | undefined> {
  const { rows } = await db.query<ProductGroup>(
    `select ${GROUP_COLUMNS} from product_review_group g
     where g.tenant_id = $1 and g.group_key = $2`,
    [tenantId, groupKey],
  );
  return rows[0];
}

/** Adds members, or changes the role of ones already there unless `preserveExistingRoles`. Returns false if no such group. */
export async function addProductGroupMembers(
  db: Query,
  tenantId: string,
  groupKey: string,
  members: readonly ProductGroupMemberInput[],
  now: Date,
  options: { readonly preserveExistingRoles?: boolean } = {},
): Promise<boolean> {
  const { rows } = await db.query<{ id: string }>(
    `select id from product_review_group where tenant_id = $1 and group_key = $2 for update`,
    [tenantId, groupKey],
  );
  const group = rows[0];
  if (!group) return false;
  await db.query(
    `insert into product_review_group_member (tenant_id, group_id, product_id, role, created_at)
     select $1, $2, m.product_id, m.role, $5
     from unnest($3::text[], $4::text[]) as m (product_id, role)
     on conflict (tenant_id, group_id, product_id) ${
       options.preserveExistingRoles ? "do nothing" : "do update set role = excluded.role"
     }`,
    [tenantId, group.id, members.map((m) => m.productId), members.map((m) => m.role), now],
  );
  await db.query(
    `update product_review_group set updated_at = $3 where tenant_id = $1 and id = $2`,
    [tenantId, group.id, now],
  );
  return true;
}

export async function removeProductGroupMember(
  db: Query,
  tenantId: string,
  groupKey: string,
  productId: string,
): Promise<boolean> {
  const { rowCount } = await db.query(
    `delete from product_review_group_member m
     using product_review_group g
     where g.tenant_id = $1 and g.group_key = $2
       and m.tenant_id = g.tenant_id and m.group_id = g.id and m.product_id = $3`,
    [tenantId, groupKey, productId],
  );
  return (rowCount ?? 0) > 0;
}

export async function listProductGroups(
  db: Query,
  tenantId: string,
): Promise<readonly ProductGroup[]> {
  const { rows } = await db.query<ProductGroup>(
    `select ${GROUP_COLUMNS} from product_review_group g
     where g.tenant_id = $1
     order by g.group_key`,
    [tenantId],
  );
  return rows;
}

/** Grants an owner's group to a target tenant's product (pending target acceptance). */
export async function grantProductGroupShare(
  db: Query,
  params: {
    readonly ownerTenantId: string;
    readonly groupKey: string;
    readonly targetTenantId: string;
    readonly targetProductId: string;
    readonly now: Date;
  },
): Promise<ProductGroupShare | undefined> {
  const { rows } = await db.query<ProductGroupShare>(
    `insert into product_review_group_share
       (owner_tenant_id, group_id, target_tenant_id, target_product_id, status, created_at)
     select g.tenant_id, g.id, $3, $4, 'pending', $5
     from product_review_group g
     where g.tenant_id = $1 and g.group_key = $2
     on conflict (owner_tenant_id, group_id, target_tenant_id, target_product_id)
       do update set created_at = product_review_group_share.created_at
     returning ${SHARE_COLUMNS}`,
    [
      params.ownerTenantId,
      params.groupKey,
      params.targetTenantId,
      params.targetProductId,
      params.now,
    ],
  );
  return rows[0];
}

export async function listIncomingProductGroupShares(
  db: Query,
  targetTenantId: string,
): Promise<readonly ProductGroupShare[]> {
  const { rows } = await db.query<ProductGroupShare>(
    `select ${SHARE_COLUMNS}
     from product_review_group_share
     where target_tenant_id = $1
     order by created_at desc, id desc
     limit 200`,
    [targetTenantId],
  );
  return rows;
}

export async function acceptProductGroupShare(
  db: Query,
  targetTenantId: string,
  shareId: string,
  now: Date,
): Promise<ProductGroupShare | undefined> {
  const { rows } = await db.query<ProductGroupShare>(
    `update product_review_group_share
     set status = 'accepted', accepted_at = coalesce(accepted_at, $3), revoked_at = null
     where target_tenant_id = $1 and id = $2 and status in ('pending', 'accepted')
     returning ${SHARE_COLUMNS}`,
    [targetTenantId, shareId, now],
  );
  return rows[0];
}

export async function revokeIncomingProductGroupShare(
  db: Query,
  targetTenantId: string,
  shareId: string,
  now: Date,
): Promise<boolean> {
  const { rowCount } = await db.query(
    `update product_review_group_share
     set status = 'revoked', revoked_at = $3
     where target_tenant_id = $1 and id = $2 and status <> 'revoked'`,
    [targetTenantId, shareId, now],
  );
  return (rowCount ?? 0) > 0;
}

export async function revokeProductGroupShare(
  db: Query,
  params: {
    readonly ownerTenantId: string;
    readonly groupKey: string;
    readonly targetTenantId: string;
    readonly targetProductId: string;
  },
): Promise<boolean> {
  const { rowCount } = await db.query(
    `delete from product_review_group_share s
     using product_review_group g
     where g.tenant_id = $1 and g.group_key = $2
       and s.owner_tenant_id = g.tenant_id and s.group_id = g.id
       and s.target_tenant_id = $3 and s.target_product_id = $4`,
    [params.ownerTenantId, params.groupKey, params.targetTenantId, params.targetProductId],
  );
  return (rowCount ?? 0) > 0;
}

/**
 * One statement: direct reviews, same-tenant siblings and shared cross-store reviews, summed from
 * each source product's `product_rating_summary` row. A product reached through overlapping
 * groups counts once. All published ratings count, 1 to 5; nothing filters low stars.
 * `public.fetch_product_group_rollup` sets `app.tenant_id` for itself, so this runs on a pool
 * without a transaction, or inside a transaction already scoped to `tenantId`.
 */
export async function queryProductGroupRollup(
  db: Query,
  tenantId: string,
  productId: string,
): Promise<{ rollup: ProductGroupRatingRollup; groupIds: readonly string[] }> {
  const { rows } = await db.query<{
    groupIds: string[];
    groupKeys: string[];
    histogram: number[];
    verifiedCount: number;
    verifiedRatingSum: number;
    crossStore: boolean;
  }>("select * from public.fetch_product_group_rollup($1, $2)", [tenantId, productId]);
  const row = rows[0];
  const [h1 = 0, h2 = 0, h3 = 0, h4 = 0, h5 = 0] = row?.histogram ?? [];
  return {
    groupIds: row?.groupIds ?? [],
    rollup: rollupFromCounts({
      productId,
      groupKeys: row?.groupKeys ?? [],
      histogram: { 1: h1, 2: h2, 3: h3, 4: h4, 5: h5 },
      verifiedCount: row?.verifiedCount ?? 0,
      verifiedRatingSum: row?.verifiedRatingSum ?? 0,
      includesCrossStoreShares: row?.crossStore ?? false,
    }),
  };
}

/**
 * Published reviews, newest first, each once, with group metadata even on an empty page. One
 * statement, on the same terms as `queryProductGroupRollup`.
 */
export async function querySharedProductReviews(
  db: Query,
  tenantId: string,
  productId: string,
  options: { readonly limit?: number; readonly offset?: number } = {},
): Promise<{ reviews: readonly SharedProductReviewItem[]; groupIds: readonly string[] }> {
  const { rows } = await db.query<
    (
      | { id: null }
      | (Omit<SharedProductReviewItem, "incentiveDisclosed" | "incentiveDisclosure"> & {
          incentiveDisclosed: boolean;
          incentive: { readonly kind?: unknown; readonly disclosed?: unknown } | null;
        })
    ) & { groupIds: string[] }
  >("select * from public.fetch_shared_product_reviews($1, $2, $3, $4)", [
    tenantId,
    productId,
    options.limit ?? 20,
    options.offset ?? 0,
  ]);
  return {
    reviews: rows.flatMap(({ groupIds: _groupIds, ...row }): SharedProductReviewItem[] => {
      if (row.id === null) return [];
      const { incentive, incentiveDisclosed: _stored, ...review } = row;
      const incentiveDisclosure = incentiveDisclosureLabel(incentive);
      return [{ ...review, incentiveDisclosed: incentiveDisclosure !== null, incentiveDisclosure }];
    }),
    groupIds: rows[0]?.groupIds ?? [],
  };
}
