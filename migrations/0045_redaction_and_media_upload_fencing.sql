-- Durable customer-redaction recovery (R1) and pre-upload media cleanup fencing (R3).
--
-- Both tables are tenant-scoped with ENABLE + FORCE ROW LEVEL SECURITY, deleted with the tenant
-- on `shop/redact`, and granted to `reviews_app` when that role exists (and in
-- `scripts/grant-app-role.sql`).

-- 1. Durable customer-redaction job --------------------------------------------------------------
-- Persists the full discovered erasure scope (encrypted plaintext emails, key-version-aware email
-- HMACs, order IDs, and review IDs) BEFORE source request/order rows are scrubbed, so a retry
-- after a mid-redaction crash or post-retention omitted-email webhook still deletes every
-- HMAC-keyed record (including `sampling_recipient`, email-only reviews, and Q&A) and completes
-- external suppressions before clearing PII and stamping `completed_at`.
create table public.customer_redaction_job (
  id uuid primary key,
  tenant_id uuid not null references public.tenant (id) on delete cascade,
  customer_id text check (customer_id is null or length(customer_id) between 1 and 255),
  revision integer not null default 1 check (revision >= 1),
  emails_enc text,
  emails_enc_key_id text,
  email_hmacs jsonb not null default '[]'::jsonb,
  order_ids text[] not null default '{}'::text[],
  review_ids uuid[] not null default '{}'::uuid[],
  created_at timestamptz not null,
  updated_at timestamptz not null,
  completed_at timestamptz,
  constraint customer_redaction_job_enc_pair check (
    (emails_enc is null and emails_enc_key_id is null)
    or (emails_enc is not null and emails_enc_key_id is not null)
  ),
  constraint customer_redaction_job_customer_id_open check (
    (completed_at is null and customer_id is not null)
    or (completed_at is not null and customer_id is null)
  )
);
create unique index customer_redaction_job_open
  on public.customer_redaction_job (tenant_id, customer_id)
  where completed_at is null;

alter table public.customer_redaction_job enable row level security;
alter table public.customer_redaction_job force row level security;
create policy customer_redaction_job_tenant_isolation on public.customer_redaction_job
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

-- 2. Pre-upload media intent fencing -------------------------------------------------------------
-- Recorded BEFORE bytes are written to object storage (`putMediaBlob`) and cleared atomically
-- when the media row commits or the object is deleted / handed to `media_deletion_outbox`.
-- While an unexpired intent exists, `processTenantRedaction` holds `redacted_at` open; once an
-- intent's lease expires without a committed `review_media` row, reconciliation moves it into
-- `media_deletion_outbox` so late or crashed uploads never leave an orphaned object behind.
create table public.media_upload_intent (
  tenant_id uuid not null references public.tenant (id) on delete cascade,
  storage_key text not null check (length(storage_key) between 1 and 512),
  lifecycle_generation bigint not null,
  created_at timestamptz not null,
  expires_at timestamptz not null,
  primary key (tenant_id, storage_key)
);
create index media_upload_intent_expires
  on public.media_upload_intent (tenant_id, expires_at);

alter table public.media_upload_intent enable row level security;
alter table public.media_upload_intent force row level security;
create policy media_upload_intent_tenant_isolation on public.media_upload_intent
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'reviews_app') then
    grant select, insert, update, delete on
      public.customer_redaction_job,
      public.media_upload_intent
      to reviews_app;
  end if;
end $$;
