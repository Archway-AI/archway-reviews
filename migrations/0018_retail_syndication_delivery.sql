-- Wave 9b: durable retail syndication delivery (Walmart, Target, Bazaarvoice, PowerReviews,
-- Google Seller Ratings, Shop App) and the `shop_app` review source for inbound Shop App reviews.
--
-- A target holds where and how one partner receives a tenant's feed. Its optional credential is
-- AES-256-GCM ciphertext under a domain-separated HKDF subkey (`key_id` names the tenant key, so
-- rotation keeps old rows readable). A delivery is one idempotent batch per (target, batch_key);
-- the dispatcher re-renders the payload on every attempt, so the row keeps only its digest and
-- size, never the payload itself, the credential, or a response body.
--
-- FORCE ROW LEVEL SECURITY: both tables are visible only to the transaction whose `app.tenant_id`
-- names the row's tenant. With the setting unset every statement sees zero rows.

alter type review_source add value if not exists 'shop_app';

create table public.retail_syndication_target (
  id uuid primary key,
  tenant_id uuid not null references public.tenant (id),
  partner text not null check (
    partner in ('walmart', 'target', 'bazaarvoice', 'powerreviews', 'google_seller_ratings', 'shop_app')
  ),
  channel text not null check (
    channel in ('google_v2_4', 'meta_commerce', 'tiktok_shop', 'retail_syndication')
  ),
  transport text not null check (transport in ('https_push', 'signed_put', 'sftp_manifest')),
  endpoint_url text not null check (length(endpoint_url) between 1 and 2048),
  partner_account_id text check (
    partner_account_id is null or length(partner_account_id) between 1 and 200
  ),
  auth_header_name text not null default 'authorization'
    check (auth_header_name ~ '^[a-z0-9-]{1,64}$'),
  key_id text check (key_id is null or length(key_id) between 1 and 128),
  credential_ciphertext bytea,
  credential_iv bytea,
  credential_tag bytea,
  enabled boolean not null default true,
  created_at timestamptz not null,
  updated_at timestamptz not null,
  unique (tenant_id, partner),
  unique (tenant_id, id),
  constraint retail_syndication_target_credential_fields check (
    (
      key_id is null
      and credential_ciphertext is null
      and credential_iv is null
      and credential_tag is null
    )
    or (
      key_id is not null
      and credential_ciphertext is not null
      and credential_iv is not null
      and credential_tag is not null
      and octet_length(credential_iv) = 12
      and octet_length(credential_tag) = 16
    )
  )
);

create table public.retail_syndication_delivery (
  id uuid primary key,
  tenant_id uuid not null references public.tenant (id),
  target_id uuid not null references public.retail_syndication_target (id) on delete cascade,
  batch_key text not null check (length(batch_key) between 1 and 200),
  status text not null check (status in ('pending', 'delivered', 'failed', 'dead_letter')),
  review_count int not null default 0 check (review_count >= 0),
  payload_sha256 text not null check (payload_sha256 ~ '^[0-9a-f]{64}$'),
  payload_bytes int not null default 0 check (payload_bytes >= 0),
  attempts int not null default 0 check (attempts >= 0),
  next_attempt_at timestamptz not null,
  last_http_status int,
  last_error text check (last_error is null or length(last_error) <= 200),
  created_at timestamptz not null,
  delivered_at timestamptz,
  unique (tenant_id, target_id, batch_key),
  -- A delivery and its target always belong to the same tenant.
  foreign key (tenant_id, target_id)
    references public.retail_syndication_target (tenant_id, id) on delete cascade
);

create index retail_syndication_delivery_due
  on public.retail_syndication_delivery (tenant_id, next_attempt_at)
  where status in ('pending', 'failed');

alter table public.retail_syndication_target enable row level security;
alter table public.retail_syndication_target force row level security;
create policy retail_syndication_target_tenant_isolation on public.retail_syndication_target
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

alter table public.retail_syndication_delivery enable row level security;
alter table public.retail_syndication_delivery force row level security;
create policy retail_syndication_delivery_tenant_isolation on public.retail_syndication_delivery
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'reviews_app') then
    grant select, insert, update, delete
      on public.retail_syndication_target, public.retail_syndication_delivery to reviews_app;
  end if;
end;
$$;
