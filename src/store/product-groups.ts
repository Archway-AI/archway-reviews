import type {
  ProductGroup,
  ProductGroupInput,
  ProductGroupMemberInput,
  ProductGroupRatingRollup,
  ProductGroupShare,
  SharedProductReviewItem,
} from "../domain/product-groups.ts";
import { rollupFromCounts } from "../domain/product-groups.ts";
import type { Db } from "./db.ts";

type Query = Pick<Db, "query">;

const SOURCES_CTE = `
  own_groups as (
    select m.tenant_id, m.group_id
    from product_review_group_member m
    where m.tenant_id = $1::uuid and m.product_id = $2::text
  ),
  shared_groups as (
    select s.owner_tenant_id as tenant_id, s.group_id
    from product_review_group_share s
    join tenant ot
      on ot.id = s.owner_tenant_id
     and ot.uninstalled_at is null and ot.redact_requested_at is null and ot.redacted_at is null
    where s.target_tenant_id = $1::uuid and s.target_product_id = $2::text and s.status = 'accepted'
  ),
  feeding_groups as (
    select tenant_id, group_id from own_groups
    union
    select tenant_id, group_id from shared_groups
  ),
  sources as (
    select $1::uuid as tenant_id, $2::text as product_id
    union
    select m.tenant_id, m.product_id
    from feeding_groups g
    join product_review_group_member m on m.tenant_id = g.tenant_id and m.group_id = g.group_id
  )`;

const PUBLISHED_SOURCE_REVIEWS = `
  from sources s
  join review r
    on r.tenant_id = s.tenant_id and r.product_id = s.product_id
   and r.state = 'published' and r.subject_kind = 'product'`;

const FEEDING_GROUP_IDS = `array(select group_id from feeding_groups order by group_id) as "groupIds"`;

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

/** Adds members, or changes the role of ones already there. Returns false if no such group. */
export async function addProductGroupMembers(
  db: Query,
  tenantId: string,
  groupKey: string,
  members: readonly ProductGroupMemberInput[],
  now: Date,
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
     on conflict (tenant_id, group_id, product_id) do update set role = excluded.role`,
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
     order by created_at desc, id desc`,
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
 * One statement: direct reviews, same-tenant siblings and shared cross-store reviews. `sources`
 * lists each product once, so a review reached through overlapping groups counts once. All
 * published ratings count, 1 to 5; nothing filters low stars. Ratings come from
 * `review.published_rating`, so the statement never reads `review_revision`.
 */
export async function queryProductGroupRollup(
  db: Query,
  tenantId: string,
  productId: string,
): Promise<{ rollup: ProductGroupRatingRollup; groupIds: readonly string[] }> {
  const { rows } = await db.query<{
    groupIds: string[];
    groupKeys: string[];
    h1: number;
    h2: number;
    h3: number;
    h4: number;
    h5: number;
    verifiedCount: number;
    verifiedRatingSum: number;
    crossStore: boolean;
  }>(
    `with ${SOURCES_CTE}
     select
       ${FEEDING_GROUP_IDS},
       coalesce(
         (select array_agg(distinct g.group_key order by g.group_key)
          from feeding_groups f
          join product_review_group g on g.tenant_id = f.tenant_id and g.id = f.group_id),
         '{}'
       ) as "groupKeys",
       count(*) filter (where r.published_rating = 1)::int as h1,
       count(*) filter (where r.published_rating = 2)::int as h2,
       count(*) filter (where r.published_rating = 3)::int as h3,
       count(*) filter (where r.published_rating = 4)::int as h4,
       count(*) filter (where r.published_rating = 5)::int as h5,
       count(*) filter (where r.app_verification_status = 'verified_buyer')::int as "verifiedCount",
       coalesce(
         sum(r.published_rating) filter (where r.app_verification_status = 'verified_buyer'),
         0
       )::int as "verifiedRatingSum",
       coalesce(bool_or(r.tenant_id <> $1::uuid), false) as "crossStore"
     ${PUBLISHED_SOURCE_REVIEWS}`,
    [tenantId, productId],
  );
  const row = rows[0];
  return {
    groupIds: row?.groupIds ?? [],
    rollup: rollupFromCounts({
      productId,
      groupKeys: row?.groupKeys ?? [],
      histogram: {
        1: row?.h1 ?? 0,
        2: row?.h2 ?? 0,
        3: row?.h3 ?? 0,
        4: row?.h4 ?? 0,
        5: row?.h5 ?? 0,
      },
      verifiedCount: row?.verifiedCount ?? 0,
      verifiedRatingSum: row?.verifiedRatingSum ?? 0,
      includesCrossStoreShares: row?.crossStore ?? false,
    }),
  };
}

/**
 * Published reviews, newest first, each once, with group metadata even on an empty page. The page
 * is cut from `review` first, so `review_revision` is read only for the rows returned.
 */
export async function querySharedProductReviews(
  db: Query,
  tenantId: string,
  productId: string,
  options: { readonly limit?: number; readonly offset?: number } = {},
): Promise<{ reviews: readonly SharedProductReviewItem[]; groupIds: readonly string[] }> {
  const { rows } = await db.query<
    ({ id: null } | SharedProductReviewItem) & { groupIds: string[] }
  >(
    `with ${SOURCES_CTE},
     page as (
       select
         r.id, r.tenant_id, r.product_id, r.published_revision, r.published_at,
         r.author_display_name, r.app_verification_status, r.affiliation, r.incentive
       ${PUBLISHED_SOURCE_REVIEWS}
       order by r.published_at desc nulls last, r.id desc
       limit $3 offset $4
     )
     select metadata.*, item.*
     from (select ${FEEDING_GROUP_IDS}) metadata
     left join (
       select
         p.id,
         p.tenant_id as "sourceTenantId",
         p.product_id as "sourceProductId",
         (p.tenant_id = $1::uuid and p.product_id <> $2::text) as "isSharedFromSibling",
         (p.tenant_id <> $1::uuid) as "isCrossStoreShare",
         v.rating, v.title, v.body,
         p.author_display_name as "authorDisplayName",
         (p.app_verification_status = 'verified_buyer') as "verifiedBuyer",
         case p.affiliation::text
           when 'employee' then 'Employee of this brand'
           when 'affiliated' then 'Affiliated with this brand'
         end as "insiderLabel",
         coalesce((p.incentive ->> 'disclosed')::boolean, false) as "incentiveDisclosed",
         p.published_at as "publishedAt"
       from page p
       join review_revision v on v.review_id = p.id and v.n = p.published_revision
     ) item on true
     order by item."publishedAt" desc nulls last, item.id desc`,
    [tenantId, productId, options.limit ?? 20, options.offset ?? 0],
  );
  return {
    reviews: rows.flatMap(({ groupIds: _groupIds, ...review }) =>
      review.id === null ? [] : [review],
    ),
    groupIds: rows[0]?.groupIds ?? [],
  };
}
