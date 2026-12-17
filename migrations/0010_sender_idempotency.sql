-- Durable PostgreSQL 18 FORCE RLS stores for @archwayai/sender-port send idempotency and
-- feedback deduplication so live mail providers (Resend, Amazon SES v2) prevent duplicate
-- deliveries across restarts and horizontally scaled workers.

create table mail_send_idempotency (
  tenant_id uuid not null references tenant (id) on delete cascade,
  scoped_key text not null,
  record jsonb not null,
  updated_at timestamptz not null default now(),
  primary key (tenant_id, scoped_key)
);

alter table mail_send_idempotency enable row level security;
alter table mail_send_idempotency force row level security;

create policy mail_send_idempotency_tenant_isolation on mail_send_idempotency
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

create table mail_feedback_dedupe (
  tenant_id uuid not null references tenant (id) on delete cascade,
  dedupe_key text not null,
  record jsonb not null,
  updated_at timestamptz not null default now(),
  primary key (tenant_id, dedupe_key)
);

alter table mail_feedback_dedupe enable row level security;
alter table mail_feedback_dedupe force row level security;

create policy mail_feedback_dedupe_tenant_isolation on mail_feedback_dedupe
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
