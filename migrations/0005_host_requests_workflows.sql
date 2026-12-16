-- Unit R2: Dual-host installs, @archwayai/workflow-kit durable PG18 SKIP LOCKED tables,
-- review request order context (encrypted email at rest, zero PII in workflows),
-- @archwayai/sender-port Postgres suppression store, collection submit rate limits & media blobs.
-- All new tenant tables enforce PostgreSQL 18 `FORCE ROW LEVEL SECURITY`.

-- Extend existing request table for 7-day email dedup and provider feedback mapping.
alter table request
  add column if not exists email_hmac text,
  add column if not exists email_key_id text,
  add column if not exists provider_message_id text;

create index if not exists request_tenant_email_sent
  on request (tenant_id, email_hmac, sent_at desc)
  where email_hmac is not null;

create index if not exists request_provider_message
  on request (tenant_id, provider_message_id)
  where provider_message_id is not null;

-- @archwayai/workflow-kit durable runner tables (PG18 SKIP LOCKED).
create table if not exists workflow_runs (
  run_id           uuid primary key,
  workspace_id     text not null,
  workflow_name    text not null,
  idempotency_key  text not null,
  status           text not null check (status in (
    'queued', 'running', 'sleeping', 'waiting_signal',
    'completed', 'failed', 'cancelled', 'unknown_interrupted'
  )),
  input_json       jsonb not null default '{}'::jsonb,
  output_json      jsonb,
  error_message    text,
  wake_at          timestamptz,
  waiting_signal   text,
  signal_seq       bigint not null default 0,
  lease_owner      text,
  claim_token      text,
  lease_expires_at timestamptz,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  unique (workspace_id, idempotency_key)
);

create index if not exists idx_workflow_runs_claimable
  on workflow_runs (status, wake_at, created_at)
  where status in ('queued', 'sleeping', 'waiting_signal');

create index if not exists idx_workflow_runs_claimable_workflow
  on workflow_runs (workflow_name, status, wake_at, created_at)
  where status in ('queued', 'sleeping', 'waiting_signal');

create index if not exists idx_workflow_runs_leases
  on workflow_runs (lease_expires_at)
  where status = 'running';

create table if not exists workflow_steps (
  run_id        uuid not null references workflow_runs(run_id) on delete cascade,
  step_id       text not null,
  side_effect   boolean not null default false,
  status        text not null check (status in ('started', 'completed', 'failed', 'unknown')),
  attempts      integer not null default 1,
  output_json   jsonb,
  error_message text,
  started_at    timestamptz not null default now(),
  completed_at  timestamptz,
  primary key (run_id, step_id)
);

create table if not exists workflow_signals (
  signal_id    bigserial primary key,
  run_id       uuid not null references workflow_runs(run_id) on delete cascade,
  signal_name  text not null,
  payload_json jsonb not null default '{}'::jsonb,
  consumed_at  timestamptz,
  created_at   timestamptz not null default now()
);

create index if not exists idx_workflow_signals_unconsumed
  on workflow_signals (run_id, signal_name, signal_id)
  where consumed_at is null;

-- Host installs (dual Shopify + Archway Commerce tenant binding).
create table host_install (
  tenant_id uuid primary key references tenant (id),
  host host_kind not null,
  deployment text not null default 'default',
  shop_domain text not null,
  install_state text not null default 'installed',
  scopes text[] not null default '{}',
  installed_at timestamptz not null,
  uninstalled_at timestamptz,
  updated_at timestamptz not null,
  unique (host, deployment, shop_domain)
);

alter table host_install enable row level security;
alter table host_install force row level security;
create policy host_install_tenant_isolation on host_install
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

-- Order context for review requests and signed 1-tap collection form.
-- Never stores shipping address or order price (§5.6); email is AES-256-GCM encrypted and scrubbed on redact.
create table review_request_order (
  tenant_id uuid not null references tenant (id),
  order_id text not null,
  customer_id text,
  email_hmac text,
  email_key_id text,
  recipient_email_enc text,
  recipient_email_enc_key_id text,
  author_display_name text,
  has_marketing_consent boolean not null default false,
  is_test_order boolean not null default false,
  cancelled_at timestamptz,
  fulfilled_at timestamptz,
  delivered_at timestamptz,
  items jsonb not null default '[]'::jsonb,
  created_at timestamptz not null,
  updated_at timestamptz not null,
  primary key (tenant_id, order_id)
);
create index review_request_order_customer on review_request_order (tenant_id, customer_id)
  where customer_id is not null;
create index review_request_order_email on review_request_order (tenant_id, email_hmac)
  where email_hmac is not null;

alter table review_request_order enable row level security;
alter table review_request_order force row level security;
create policy review_request_order_tenant_isolation on review_request_order
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

-- Per-(link, product, UTC day) submit counter (max 3 submits/day per product, §5.6).
create table collection_submit_rate (
  tenant_id uuid not null references tenant (id),
  request_id uuid not null,
  product_id text not null,
  day_utc date not null,
  submit_count int not null default 0 check (submit_count >= 0),
  primary key (tenant_id, request_id, product_id, day_utc)
);

alter table collection_submit_rate enable row level security;
alter table collection_submit_rate force row level security;
create policy collection_submit_rate_tenant_isolation on collection_submit_rate
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

-- Sanitized media upload blobs (EXIF/GPS already stripped before insert).
create table review_media_blob (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenant (id),
  media_id uuid not null references review_media (id) on delete cascade,
  storage_key text not null unique,
  mime_type text not null,
  byte_length int not null check (byte_length > 0),
  sha256 text not null,
  created_at timestamptz not null
);

alter table review_media_blob enable row level security;
alter table review_media_blob force row level security;
create policy review_media_blob_tenant_isolation on review_media_blob
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

-- Postgres-backed @archwayai/sender-port suppression table (survives PII erasure via HMAC-SHA256).
create table mail_suppression_v2 (
  tenant_id uuid not null references tenant (id),
  email_hmac text not null,
  reason text not null,
  severity smallint not null check (severity between 1 and 3),
  source text not null,
  suppressed_at timestamptz not null,
  primary key (tenant_id, email_hmac)
);

alter table mail_suppression_v2 enable row level security;
alter table mail_suppression_v2 force row level security;
create policy mail_suppression_v2_tenant_isolation on mail_suppression_v2
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
