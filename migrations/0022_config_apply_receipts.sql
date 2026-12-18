-- Estate Config-as-Code v1 (`archway.reviews.config.v1`):
-- 1. Append-only durable `config_apply_receipt` table keyed by `(tenant_id, idempotency_key_sha256)`
--    with PostgreSQL 18 `FORCE ROW LEVEL SECURITY` and strict immutability triggers.
-- 2. Nullable portable-config metadata columns (`host_secret_refs`, `config_key`,
--    `signing_secret_ref`, `credential_secret_ref`) so exports and round-trip applies carry
--    structured `$secretRef` pointers and portable keys with zero internal UUIDs and zero raw
--    secrets.

create table public.config_apply_receipt (
  tenant_id uuid not null references public.tenant (id),
  idempotency_key_sha256 text not null check (idempotency_key_sha256 ~ '^[0-9a-f]{64}$'),
  request_fingerprint_sha256 text not null check (request_fingerprint_sha256 ~ '^[0-9a-f]{64}$'),
  plan_hash text not null,
  before_revision text not null,
  after_revision text not null,
  after_content_sha256 text not null check (after_content_sha256 ~ '^[0-9a-f]{64}$'),
  actor_id text not null,
  actor_role text not null,
  receipt_json jsonb not null,
  created_at timestamptz not null,
  primary key (tenant_id, idempotency_key_sha256)
);

create index config_apply_receipt_tenant_created
  on public.config_apply_receipt (tenant_id, created_at desc);

alter table public.config_apply_receipt enable row level security;
alter table public.config_apply_receipt force row level security;

create policy config_apply_receipt_tenant_isolation on public.config_apply_receipt
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

create trigger config_apply_receipt_append_only
  before update or delete on public.config_apply_receipt
  for each row execute function public.reviews_strict_append_only();

create trigger config_apply_receipt_no_truncate
  before truncate on public.config_apply_receipt
  for each statement execute function public.reviews_strict_append_only();

alter table public.tenant_profile_revision
  add column if not exists host_secret_refs jsonb;

alter table public.outbound_webhook_endpoint
  add column if not exists config_key text,
  add column if not exists signing_secret_ref text;

create unique index if not exists outbound_webhook_endpoint_tenant_config_key
  on public.outbound_webhook_endpoint (tenant_id, config_key)
  where config_key is not null;

alter table public.retail_syndication_target
  add column if not exists credential_secret_ref text;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'reviews_app') then
    grant select, insert on public.config_apply_receipt to reviews_app;
  end if;
end;
$$;
