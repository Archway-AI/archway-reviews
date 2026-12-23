-- Narrow SECURITY DEFINER lookup resolving a Shopify tenant by numeric shop ID
-- (`host_install.deployment`) first, falling back to `tenant.shop_key` (covers Managed Installs
-- whose initial deployment is `'default'`). Prevents cross-shop domain reuse by refusing the
-- domain fallback whenever the matching tenant is already bound to a different numeric shop ID.
-- Preserves FORCE ROW LEVEL SECURITY on `host_install`.
create function public.resolve_shopify_tenant_by_identity(
  p_shop_id text,
  p_shop_domain text
)
returns uuid
language sql
stable
security definer
set search_path = pg_catalog, public, pg_temp
set row_security = off
as $$
  select tenant_id
  from (
    select i.tenant_id, 0 as priority
    from public.host_install i
    join public.tenant t on t.id = i.tenant_id
    where t.host = 'shopify'
      and i.host = 'shopify'
      and p_shop_id is not null
      and p_shop_id ~ '^[1-9][0-9]{0,19}$'
      and i.deployment = p_shop_id
    union all
    select t.id as tenant_id, 1 as priority
    from public.tenant t
    where t.host = 'shopify'
      and p_shop_domain is not null
      and lower(t.shop_key) = lower(p_shop_domain)
      and not exists (
        select 1
        from public.host_install i2
        where i2.tenant_id = t.id
          and i2.host = 'shopify'
          and i2.deployment ~ '^[1-9][0-9]{0,19}$'
          and (p_shop_id is null or i2.deployment <> p_shop_id)
      )
  ) matches
  order by priority asc, tenant_id asc
  limit 1;
$$;

revoke all on function public.resolve_shopify_tenant_by_identity(text, text) from public;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'reviews_app') then
    grant execute on function public.resolve_shopify_tenant_by_identity(text, text) to reviews_app;
  end if;
end;
$$;
