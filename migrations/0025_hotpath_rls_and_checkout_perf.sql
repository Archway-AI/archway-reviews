-- Hot-path planning and Checkout CRO round trips at 100,000 reviews.
--
-- 1. `review_shared_group_read` inlined a join over two row-secured tables into every statement
--    that touches `review`, and `review_revision_shared_group_read` reads `review`, so it inlined
--    the same join again. Planning those cost several times the execution of the statement. The
--    share lookup now lives behind one SECURITY DEFINER function, so the planner sees a function
--    scan. `review_revision_shared_group_read` is unchanged and gets cheaper with it.
-- 2. The Shopify checkout bridge resolves its installed tenant in one statement.
--
-- As with resolve_feed_token, the migration owner needs BYPASSRLS (or superuser). Every relation
-- is schema-qualified and `pg_temp` is last on the search path, so a caller cannot shadow one.

-- 1. Shared-group reads of `review` ---------------------------------------------------------------

-- The products whose published reviews the current tenant may read through an accepted share.
-- A share whose owner uninstalled or asked for redaction shares nothing.
create function public.shared_readable_products()
returns table (owner_tenant_id uuid, product_id text)
language sql
stable
security definer
set search_path = pg_catalog, public, pg_temp
set row_security = off
as $$
  select m.tenant_id, m.product_id
  from public.product_review_group_share s
  join public.tenant ot
    on ot.id = s.owner_tenant_id
   and ot.uninstalled_at is null
   and ot.redact_requested_at is null
   and ot.redacted_at is null
  join public.product_review_group_member m
    on m.tenant_id = s.owner_tenant_id and m.group_id = s.group_id
  where s.target_tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
    and s.status = 'accepted';
$$;

revoke all on function public.shared_readable_products() from public;

drop policy review_shared_group_read on public.review;
create policy review_shared_group_read on public.review
  for select
  using (
    state = 'published'
    and subject_kind = 'product'
    and exists (
      select 1
      from public.shared_readable_products() sp
      where sp.owner_tenant_id = review.tenant_id and sp.product_id = review.product_id
    )
  );

-- 2. One-statement installed Shopify tenant lookup ------------------------------------------------

create function public.resolve_installed_shopify_tenant(p_shop_domain text)
returns uuid
language sql
stable
security definer
set search_path = pg_catalog, public, pg_temp
set row_security = off
as $$
  select case when count(*) = 1 then min(t.id::text)::uuid end
  from public.tenant t
  join public.host_install i on i.tenant_id = t.id
  where t.host = 'shopify'
    and lower(t.shop_key) = lower(p_shop_domain)
    and t.uninstalled_at is null
    and t.redact_requested_at is null
    and t.redacted_at is null
    and i.host = 'shopify'
    and lower(i.shop_domain) = lower(p_shop_domain)
    and i.install_state = 'installed'
    and i.uninstalled_at is null;
$$;

revoke all on function public.resolve_installed_shopify_tenant(text) from public;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'reviews_app') then
    grant execute on function public.shared_readable_products() to reviews_app;
    grant execute on function public.resolve_installed_shopify_tenant(text) to reviews_app;
  end if;
end;
$$;
