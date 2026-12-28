-- Every tenant of one Shopify shop, for a customer redaction.
--
-- A shop that opens Reviews at a second myshopify.com address gets a second tenant, because the
-- sign-in names only the address. `resolve_shopify_tenant_by_identity` (0032) answers with one of
-- them, so `customers/redact` left the customer's data in the other. This function has the same two
-- matches and returns all of them, the tenant 0032 picks first. A tenant that holds another shop's ID
-- is still never matched by address.

set local lock_timeout = '5s';

create function public.resolve_shopify_tenants_by_identity(
  p_shop_id text,
  p_shop_domain text
)
returns setof uuid
language sql
stable
security definer
set search_path = pg_catalog, pg_temp
set row_security = off
as $$
  select matches.tenant_id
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
  group by matches.tenant_id
  order by pg_catalog.min(matches.priority) asc, matches.tenant_id asc;
$$;

revoke all on function public.resolve_shopify_tenants_by_identity(text, text) from public;

do $$
begin
  if exists (
    select 1 from pg_catalog.pg_roles where rolname operator(pg_catalog.=) 'reviews_app'::name
  ) then
    grant execute on function public.resolve_shopify_tenants_by_identity(text, text) to reviews_app;
  end if;
end;
$$;
