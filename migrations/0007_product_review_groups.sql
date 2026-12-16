-- Unit R6: SKU-family, bundle, regional-store and sister-storefront review sharing.
-- A tenant groups its own products (`product_review_group` + `_member`) so variants and bundle
-- components share one published rollup. A tenant may also grant a group to another tenant's
-- product (`product_review_group_share`); the target reads the grant and the owner's members in
-- that group, but can never write either. Every table enforces PostgreSQL 18
-- `FORCE ROW LEVEL SECURITY`.

create table product_review_group (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenant (id),
  group_key text not null,
  scope text not null check (scope in ('sku_family', 'bundle', 'regional_store', 'sister_storefront')),
  title text not null,
  created_at timestamptz not null,
  updated_at timestamptz not null,
  unique (tenant_id, group_key),
  unique (tenant_id, id)
);

create table product_review_group_member (
  tenant_id uuid not null,
  group_id uuid not null,
  product_id text not null,
  role text not null default 'member'
    check (role in ('primary', 'member', 'variant', 'bundle_component')),
  created_at timestamptz not null,
  primary key (tenant_id, group_id, product_id),
  foreign key (tenant_id, group_id) references product_review_group (tenant_id, id) on delete cascade
);
create index product_review_group_member_product
  on product_review_group_member (tenant_id, product_id);

create table product_review_group_share (
  id uuid primary key default gen_random_uuid(),
  owner_tenant_id uuid not null references tenant (id),
  group_id uuid not null,
  target_tenant_id uuid not null references tenant (id),
  target_product_id text not null,
  created_at timestamptz not null,
  unique (owner_tenant_id, group_id, target_tenant_id, target_product_id),
  foreign key (owner_tenant_id, group_id)
    references product_review_group (tenant_id, id) on delete cascade,
  -- Same-tenant sharing is what group membership is for.
  check (owner_tenant_id <> target_tenant_id)
);
create index product_review_group_share_target
  on product_review_group_share (target_tenant_id, target_product_id);

-- Published reviews per product, in the order shared lists page through them.
create index review_published_product_recent
  on review (tenant_id, product_id, published_at desc, id desc)
  where state = 'published';

-- Shares: the owner writes; the owner and the target read. ---------------------------------------

alter table product_review_group_share enable row level security;
alter table product_review_group_share force row level security;

create policy product_review_group_share_read on product_review_group_share
  for select
  using (
    owner_tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
    or target_tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
  );
create policy product_review_group_share_insert on product_review_group_share
  for insert
  with check (owner_tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
create policy product_review_group_share_update on product_review_group_share
  for update
  using (owner_tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (owner_tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
create policy product_review_group_share_delete on product_review_group_share
  for delete
  using (owner_tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

-- Groups and members: tenant-isolated, plus read-only access for a share's target. ---------------
-- The extra `for select` policies are permissive, so they widen reads only; writes still pass
-- through the tenant isolation policy alone. Their subquery on the share table runs under the
-- share table's own read policy, which never references these tables, so nothing recurses.

alter table product_review_group enable row level security;
alter table product_review_group force row level security;

create policy product_review_group_tenant_isolation on product_review_group
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
create policy product_review_group_share_target_read on product_review_group
  for select
  using (
    exists (
      select 1 from product_review_group_share s
      where s.owner_tenant_id = product_review_group.tenant_id
        and s.group_id = product_review_group.id
        and s.target_tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
    )
  );

alter table product_review_group_member enable row level security;
alter table product_review_group_member force row level security;

create policy product_review_group_member_tenant_isolation on product_review_group_member
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
create policy product_review_group_member_share_target_read on product_review_group_member
  for select
  using (
    exists (
      select 1 from product_review_group_share s
      where s.owner_tenant_id = product_review_group_member.tenant_id
        and s.group_id = product_review_group_member.group_id
        and s.target_tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
    )
  );
