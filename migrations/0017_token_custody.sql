-- Durable `@archwayai/host-kit` TokenCustody (Wave 6A).
--
-- One row per grant: `GrantRef = { tenant: TenantKey, app }`, keyed by
-- `tenantKeyToString(grant.tenant)` (`shop:<host>:<deployment>:<shopId>` or
-- `stopgap:commerce:<deployment>:<clientId>`, each part percent-encoded so `:` and `|` never appear
-- inside a part) and the app name.
--
-- Tokens are never stored in plaintext: the access and refresh tokens are AES-256-GCM ciphertext
-- under a per-grant HKDF key (`key_id` names the key, so rotation keeps old rows readable), with
-- AAD binding each ciphertext to its tenant key, app, grant id and field. `access_token_hash` is a
-- keyed HMAC-SHA256 used only for the compare-and-swap a refresh writes with.
--
-- FORCE ROW LEVEL SECURITY: a statement sees or writes a row only when the transaction-local GUC
-- `app.token_custody_grant` equals `tenant_key || '|' || app`. With the GUC unset every statement
-- sees zero rows, so a query that forgot to name its grant fails closed.

create table public.host_token_custody (
  tenant_key text not null check (length(tenant_key) between 1 and 512 and position('|' in tenant_key) = 0),
  app text not null check (app ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
  shop_domain text not null check (length(shop_domain) between 1 and 255),
  host text not null check (host in ('shopify', 'commerce')),
  deployment text not null check (length(deployment) between 1 and 255),
  mode text not null check (mode in ('non-expiring', 'expiring')),
  grant_id text not null check (length(grant_id) between 1 and 255),
  scopes text[] not null,
  obtained_at timestamptz not null,
  expires_at timestamptz,
  refresh_token_expires_at timestamptz,
  access_token_hash text not null check (access_token_hash ~ '^[0-9a-f]{64}$'),
  key_id text not null check (length(key_id) between 1 and 128),
  access_token_ciphertext bytea not null,
  access_token_iv bytea not null check (octet_length(access_token_iv) = 12),
  access_token_tag bytea not null check (octet_length(access_token_tag) = 16),
  refresh_token_ciphertext bytea,
  refresh_token_iv bytea check (refresh_token_iv is null or octet_length(refresh_token_iv) = 12),
  refresh_token_tag bytea check (refresh_token_tag is null or octet_length(refresh_token_tag) = 16),
  created_at timestamptz not null,
  updated_at timestamptz not null,
  primary key (tenant_key, app),
  constraint host_token_custody_mode_fields check (
    (
      mode = 'expiring'
      and expires_at is not null
      and refresh_token_expires_at is not null
      and refresh_token_ciphertext is not null
      and refresh_token_iv is not null
      and refresh_token_tag is not null
    )
    or (
      mode = 'non-expiring'
      and expires_at is null
      and refresh_token_expires_at is null
      and refresh_token_ciphertext is null
      and refresh_token_iv is null
      and refresh_token_tag is null
    )
  ),
  constraint host_token_custody_tenant_host check (
    split_part(tenant_key, ':', 2) = host
  )
);

alter table public.host_token_custody enable row level security;
alter table public.host_token_custody force row level security;

create policy host_token_custody_grant_isolation on public.host_token_custody
  using (
    tenant_key || '|' || app = nullif(current_setting('app.token_custody_grant', true), '')
  )
  with check (
    tenant_key || '|' || app = nullif(current_setting('app.token_custody_grant', true), '')
  );

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'reviews_app') then
    grant select, insert, update, delete on public.host_token_custody to reviews_app;
  end if;
end;
$$;
