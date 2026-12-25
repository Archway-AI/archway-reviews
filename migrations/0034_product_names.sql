-- Product names that imports bring along, one per store and product, so the Studio can show and
-- search products by name. `named_at` is the time of the record that gave the name: an older record
-- never replaces it.
create table public.product_name (
  tenant_id uuid not null references public.tenant (id) on delete cascade,
  product_id text not null,
  name text not null check (char_length(name) between 1 and 200),
  named_at timestamptz not null,
  primary key (tenant_id, product_id)
);
alter table public.product_name enable row level security;
alter table public.product_name force row level security;
create policy product_name_tenant_isolation on public.product_name
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'reviews_app') then
    grant select, insert, update, delete on public.product_name to reviews_app;
  end if;
end;
$$;
