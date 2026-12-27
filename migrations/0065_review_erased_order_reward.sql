-- Only labels for the HMAC keys still needed by this tenant. This lets an
-- issuer missing a retired key fail closed without scanning all erased orders.
create table public.review_erased_order_key (
  tenant_id uuid not null references public.tenant(id),
  key_id text not null,
  primary key (tenant_id, key_id)
);

-- No review, customer, coupon, raw order ID or event timestamp.
create table public.review_erased_order_reward (
  tenant_id uuid not null,
  key_id text not null,
  order_hmac bytea not null check (octet_length(order_hmac) = 32),
  primary key (tenant_id, order_hmac),
  foreign key (tenant_id, key_id)
    references public.review_erased_order_key (tenant_id, key_id) on delete cascade
);
create index review_erased_order_reward_key on public.review_erased_order_reward (tenant_id, key_id);

alter table public.review_erased_order_key enable row level security;
alter table public.review_erased_order_key force row level security;
create policy review_erased_order_key_read on public.review_erased_order_key for select
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
create policy review_erased_order_key_add on public.review_erased_order_key for insert
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
create policy review_erased_order_key_redact on public.review_erased_order_key for delete
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
    and exists (select 1 from public.tenant t where t.id = tenant_id and t.redact_requested_at is not null));

alter table public.review_erased_order_reward enable row level security;
alter table public.review_erased_order_reward force row level security;
create policy review_erased_order_reward_read on public.review_erased_order_reward for select
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
create policy review_erased_order_reward_add on public.review_erased_order_reward for insert
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'reviews_app') then
    grant select, insert, delete on public.review_erased_order_key to reviews_app;
    grant select, insert on public.review_erased_order_reward to reviews_app;
  end if;
end $$;
