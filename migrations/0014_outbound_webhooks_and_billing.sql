-- Outbound webhooks (signed, retried, idempotent per endpoint + event) and tenant billing
-- subscriptions. Every table is tenant-scoped under FORCE ROW LEVEL SECURITY.
create table outbound_webhook_endpoint (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenant (id) on delete cascade,
  url text not null,
  topics text[] not null check (cardinality(topics) >= 1),
  -- AES-256-GCM ciphertext under the tenant keyring; the plaintext is shown once at creation.
  signing_secret_enc text not null,
  signing_secret_key_id text not null,
  enabled boolean not null default true,
  created_at timestamptz not null,
  updated_at timestamptz not null,
  unique (tenant_id, id)
);
create index outbound_webhook_endpoint_tenant on outbound_webhook_endpoint (tenant_id, created_at);

create table outbound_webhook_delivery (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenant (id) on delete cascade,
  endpoint_id uuid not null,
  event_id text not null,
  topic text not null,
  payload_json jsonb not null,
  status text not null check (status in ('pending', 'delivered', 'dead_letter')),
  attempts int not null default 0 check (attempts >= 0),
  next_attempt_at timestamptz not null,
  last_status_code int,
  last_error text,
  created_at timestamptz not null,
  delivered_at timestamptz,
  unique (tenant_id, endpoint_id, event_id),
  foreign key (tenant_id, endpoint_id) references outbound_webhook_endpoint (tenant_id, id)
    on delete cascade
);
create index outbound_webhook_due on outbound_webhook_delivery (tenant_id, status, next_attempt_at);
create index outbound_webhook_delivery_endpoint
  on outbound_webhook_delivery (tenant_id, endpoint_id, created_at desc);

create table tenant_billing_subscription (
  tenant_id uuid primary key references tenant (id) on delete cascade,
  host host_kind not null,
  plan_tier text not null check (plan_tier in ('starter', 'growth', 'scale', 'enterprise')),
  billing_interval text not null check (billing_interval in ('monthly', 'annual')),
  status text not null check (status in ('pending', 'trial', 'active', 'past_due', 'cancelled', 'frozen')),
  external_subscription_id text,
  -- null = unlimited
  monthly_order_limit int check (monthly_order_limit is null or monthly_order_limit >= 0),
  current_period_end timestamptz,
  updated_at timestamptz not null
);

alter table outbound_webhook_endpoint enable row level security;
alter table outbound_webhook_endpoint force row level security;
create policy outbound_webhook_endpoint_tenant_isolation on outbound_webhook_endpoint
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

alter table outbound_webhook_delivery enable row level security;
alter table outbound_webhook_delivery force row level security;
create policy outbound_webhook_delivery_tenant_isolation on outbound_webhook_delivery
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

alter table tenant_billing_subscription enable row level security;
alter table tenant_billing_subscription force row level security;
create policy tenant_billing_subscription_tenant_isolation on tenant_billing_subscription
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
