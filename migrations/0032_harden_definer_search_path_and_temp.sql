-- Harden all SECURITY DEFINER functions and revoke database TEMPORARY privilege:
-- 1. Pin every SECURITY DEFINER function to `set search_path = pg_catalog, pg_temp` (dropping
--    `public` and placing `pg_temp` explicitly last) alongside `set row_security = off`.
-- 2. Schema-qualify every relation, custom enum type, catalog function, and operator inside all 6
--    SECURITY DEFINER function bodies so even a role that somehow holds TEMP cannot shadow
--    polymorphic `anyenum` operators (`public.host_kind =`, `public.publication_state <>`) or
--    unqualified catalog helpers via `pg_temp`.
-- 3. Re-assert `REVOKE ALL ON FUNCTION ... FROM PUBLIC` and preserve explicit `GRANT EXECUTE` to
--    `reviews_app` when present.
-- 4. Revoke `TEMPORARY` on the current database from `PUBLIC` and (when present) `reviews_app`.

create or replace function public.resolve_feed_token(
  p_token_hash text,
  p_channel text,
  p_now timestamptz
)
returns table (tenant_id uuid, channel text)
language sql
security definer
set search_path = pg_catalog, pg_temp
set row_security = off
as $$
  select ft.tenant_id, ft.channel
  from public.feed_token ft
  join public.tenant t on t.id operator(pg_catalog.=) ft.tenant_id
  where ft.token_hash operator(pg_catalog.=) p_token_hash
    and t.uninstalled_at is null
    and (p_channel is null or ft.channel operator(pg_catalog.=) p_channel)
    and (ft.expires_at is null or ft.expires_at operator(pg_catalog.>) p_now)
  limit 1;
$$;

create or replace function public.resolve_installed_commerce_tenant(
  p_org_key text,
  p_org_uuid uuid
)
returns table (tenant_id uuid)
language sql
security definer
set search_path = pg_catalog, pg_temp
set row_security = off
as $$
  select t.id as tenant_id
  from public.tenant t
  where t.host operator(pg_catalog.=) 'commerce'::public.host_kind
    and t.uninstalled_at is null
    and (
      pg_catalog.lower(t.shop_key) operator(pg_catalog.=) pg_catalog.lower(p_org_key)
      or (p_org_uuid is not null and t.id operator(pg_catalog.=) p_org_uuid)
    )
    and exists (
      select 1
      from public.host_install i
      where i.tenant_id operator(pg_catalog.=) t.id
        and i.host operator(pg_catalog.=) 'commerce'::public.host_kind
        and i.install_state operator(pg_catalog.=) 'installed'::text
        and i.uninstalled_at is null
    )
  order by case
    when pg_catalog.lower(t.shop_key) operator(pg_catalog.=) pg_catalog.lower(p_org_key) then 0
    else 1
  end
  limit 1;
$$;

create or replace function public.resolve_video_asset_tenant(
  p_provider text,
  p_external_asset_id text
)
returns table (tenant_id uuid, media_id uuid, review_id uuid, live boolean)
language sql
stable
security definer
set search_path = pg_catalog, pg_temp
set row_security = off
as $$
  select
    a.tenant_id,
    a.media_id,
    a.review_id,
    a.status operator(pg_catalog.<>) 'deleted'::text
      and r.state operator(pg_catalog.<>) 'erased'::public.publication_state
  from public.review_media_video_asset a
  join public.review r
    on r.tenant_id operator(pg_catalog.=) a.tenant_id
   and r.id operator(pg_catalog.=) a.review_id
  where a.provider operator(pg_catalog.=) p_provider
    and a.external_asset_id operator(pg_catalog.=) p_external_asset_id;
$$;

create or replace function public.shared_readable_products()
returns table (owner_tenant_id uuid, product_id text)
language sql
stable
security definer
set search_path = pg_catalog, pg_temp
set row_security = off
as $$
  select m.tenant_id, m.product_id
  from public.product_review_group_share s
  join public.tenant ot
    on ot.id operator(pg_catalog.=) s.owner_tenant_id
   and ot.uninstalled_at is null
   and ot.redact_requested_at is null
   and ot.redacted_at is null
  join public.product_review_group_member m
    on m.tenant_id operator(pg_catalog.=) s.owner_tenant_id
   and m.group_id operator(pg_catalog.=) s.group_id
  where s.target_tenant_id operator(pg_catalog.=)
          nullif(pg_catalog.current_setting('app.tenant_id'::text, true), ''::text)::uuid
    and s.status operator(pg_catalog.=) 'accepted'::text;
$$;

create or replace function public.resolve_installed_shopify_tenant(p_shop_domain text)
returns uuid
language sql
stable
security definer
set search_path = pg_catalog, pg_temp
set row_security = off
as $$
  select case
    when pg_catalog.count(*) operator(pg_catalog.=) 1::bigint then pg_catalog.min(t.id::text)::uuid
  end
  from public.tenant t
  join public.host_install i on i.tenant_id operator(pg_catalog.=) t.id
  where t.host operator(pg_catalog.=) 'shopify'::public.host_kind
    and pg_catalog.lower(t.shop_key) operator(pg_catalog.=) pg_catalog.lower(p_shop_domain)
    and t.uninstalled_at is null
    and t.redact_requested_at is null
    and t.redacted_at is null
    and i.host operator(pg_catalog.=) 'shopify'::public.host_kind
    and pg_catalog.lower(i.shop_domain) operator(pg_catalog.=) pg_catalog.lower(p_shop_domain)
    and i.install_state operator(pg_catalog.=) 'installed'::text
    and i.uninstalled_at is null;
$$;

create or replace function public.resolve_shopify_tenant_by_identity(
  p_shop_id text,
  p_shop_domain text
)
returns uuid
language sql
stable
security definer
set search_path = pg_catalog, pg_temp
set row_security = off
as $$
  select tenant_id
  from (
    select i.tenant_id, 0 as priority
    from public.host_install i
    join public.tenant t on t.id operator(pg_catalog.=) i.tenant_id
    where t.host operator(pg_catalog.=) 'shopify'::public.host_kind
      and i.host operator(pg_catalog.=) 'shopify'::public.host_kind
      and p_shop_id is not null
      and p_shop_id operator(pg_catalog.~) '^[1-9][0-9]{0,19}$'::text
      and i.deployment operator(pg_catalog.=) p_shop_id
    union all
    select t.id as tenant_id, 1 as priority
    from public.tenant t
    where t.host operator(pg_catalog.=) 'shopify'::public.host_kind
      and p_shop_domain is not null
      and pg_catalog.lower(t.shop_key) operator(pg_catalog.=) pg_catalog.lower(p_shop_domain)
      and not exists (
        select 1
        from public.host_install i2
        where i2.tenant_id operator(pg_catalog.=) t.id
          and i2.host operator(pg_catalog.=) 'shopify'::public.host_kind
          and i2.deployment operator(pg_catalog.~) '^[1-9][0-9]{0,19}$'::text
          and (p_shop_id is null or i2.deployment operator(pg_catalog.<>) p_shop_id)
      )
  ) matches
  order by priority asc, tenant_id asc
  limit 1;
$$;

revoke all on function
  public.resolve_feed_token(text, text, timestamptz),
  public.resolve_installed_commerce_tenant(text, uuid),
  public.resolve_video_asset_tenant(text, text),
  public.shared_readable_products(),
  public.resolve_installed_shopify_tenant(text),
  public.resolve_shopify_tenant_by_identity(text, text)
  from public;

do $$
begin
  execute pg_catalog.format(
    'revoke temporary on database %I from public',
    pg_catalog.current_database()
  );
  if exists (
    select 1 from pg_catalog.pg_roles where rolname operator(pg_catalog.=) 'reviews_app'::name
  ) then
    execute pg_catalog.format(
      'revoke temporary on database %I from reviews_app',
      pg_catalog.current_database()
    );
    grant execute on function
      public.resolve_feed_token(text, text, timestamptz),
      public.resolve_installed_commerce_tenant(text, uuid),
      public.resolve_video_asset_tenant(text, text),
      public.shared_readable_products(),
      public.resolve_installed_shopify_tenant(text),
      public.resolve_shopify_tenant_by_identity(text, text)
      to reviews_app;
  end if;
end;
$$;
