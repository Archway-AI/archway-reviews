-- Wave 2-D: product sampling campaigns, the `sftp_direct` retail syndication transport and the
-- `free` plan tier.
--
-- FORCE ROW LEVEL SECURITY: both sampling tables are visible only to the transaction whose
-- `app.tenant_id` names the row's tenant. reviews_app is NOBYPASSRLS (scripts/grant-app-role.sql
-- refuses to grant otherwise), so with the setting unset every statement sees zero rows.
-- `shop/redact` deletes both tables with the tenant.

-- 1. Free plan tier ------------------------------------------------------------------------------
alter table public.tenant_billing_subscription
  drop constraint if exists tenant_billing_subscription_plan_tier_check;
alter table public.tenant_billing_subscription
  add constraint tenant_billing_subscription_plan_tier_check
  check (plan_tier in ('free', 'starter', 'growth', 'scale', 'enterprise'));

-- 2. Sampling review source ----------------------------------------------------------------------
-- A review written through a sampling link. Not used in this transaction (ALTER TYPE ... ADD VALUE).
alter type public.review_source add value if not exists 'sampling';

-- 3. Sampling campaigns --------------------------------------------------------------------------
create table public.sampling_campaign (
  id uuid primary key,
  tenant_id uuid not null references public.tenant (id),
  name text not null check (length(name) between 1 and 120),
  product_ids text[] not null check (cardinality(product_ids) between 1 and 50),
  -- Shown beside every review the campaign collects. Linted for neutrality by the service.
  disclosure_text text not null check (length(disclosure_text) between 8 and 240),
  invite_delay_days int not null default 7 check (invite_delay_days between 0 and 60),
  status text not null check (status in ('draft', 'active', 'completed', 'cancelled')),
  created_at timestamptz not null,
  updated_at timestamptz not null,
  activated_at timestamptz,
  completed_at timestamptz,
  cancelled_at timestamptz,
  unique (tenant_id, id)
);
create index sampling_campaign_tenant_created
  on public.sampling_campaign (tenant_id, created_at desc);

-- One person who received a free product. The address is AES-256-GCM ciphertext under the
-- tenant key; `email_hmac` is the keyed hash that deduplicates the roster and matches
-- suppressions. The ciphertext is scrubbed 90 days after the invite or the terminal state, and
-- the row is deleted 365 days after enrollment.
create table public.sampling_recipient (
  id uuid primary key,
  tenant_id uuid not null references public.tenant (id),
  campaign_id uuid not null,
  product_id text not null check (length(product_id) between 1 and 255),
  email_enc text,
  email_enc_key_id text,
  email_hmac text,
  email_hmac_key_id text,
  order_reference text check (order_reference is null or length(order_reference) between 1 and 128),
  shipment_reference text
    check (shipment_reference is null or length(shipment_reference) between 1 and 128),
  status text not null
    check (status in ('enrolled', 'shipped', 'invited', 'submitted', 'opted_out')),
  enrolled_at timestamptz not null,
  shipped_at timestamptz,
  invite_due_at timestamptz,
  invited_at timestamptz,
  submitted_at timestamptz,
  opted_out_at timestamptz,
  review_id uuid,
  invite_attempts int not null default 0 check (invite_attempts >= 0),
  last_invite_error text check (last_invite_error is null or length(last_invite_error) <= 200),
  email_scrubbed_at timestamptz,
  updated_at timestamptz not null,
  unique (tenant_id, id),
  foreign key (tenant_id, campaign_id)
    references public.sampling_campaign (tenant_id, id) on delete cascade,
  constraint sampling_recipient_email_fields check (
    (email_scrubbed_at is null
      and email_enc is not null and email_enc_key_id is not null
      and email_hmac is not null and email_hmac_key_id is not null)
    or (email_scrubbed_at is not null
      and email_enc is null and email_enc_key_id is null)
  ),
  constraint sampling_recipient_shipped_has_time
    check (status = 'enrolled' or status = 'opted_out' or shipped_at is not null),
  constraint sampling_recipient_submitted_has_review
    check (status <> 'submitted' or (review_id is not null and submitted_at is not null))
);
create unique index sampling_recipient_campaign_email
  on public.sampling_recipient (tenant_id, campaign_id, email_hmac)
  where email_hmac is not null;
create index sampling_recipient_campaign_status
  on public.sampling_recipient (tenant_id, campaign_id, status);
create index sampling_recipient_invite_due
  on public.sampling_recipient (tenant_id, invite_due_at)
  where status = 'shipped';
create index sampling_recipient_retention
  on public.sampling_recipient (tenant_id, enrolled_at);

alter table public.sampling_campaign enable row level security;
alter table public.sampling_campaign force row level security;
create policy sampling_campaign_tenant_isolation on public.sampling_campaign
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

alter table public.sampling_recipient enable row level security;
alter table public.sampling_recipient force row level security;
create policy sampling_recipient_tenant_isolation on public.sampling_recipient
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

-- 4. Native SFTP retail syndication --------------------------------------------------------------
-- `sftp_direct` uploads the partner payload over SFTP to a pinned host key. `endpoint_url` holds
-- the display form `sftp://host:port/path`; the connection uses the SFTP columns. The private key
-- lives in the existing sealed credential columns.
alter table public.retail_syndication_target
  drop constraint if exists retail_syndication_target_transport_check;
alter table public.retail_syndication_target
  add constraint retail_syndication_target_transport_check
  check (transport in ('https_push', 'signed_put', 'sftp_manifest', 'sftp_direct'));

alter table public.retail_syndication_target
  add column if not exists sftp_host text
    check (sftp_host is null or length(sftp_host) between 1 and 253),
  add column if not exists sftp_port int check (sftp_port is null or sftp_port between 1 and 65535),
  add column if not exists sftp_username text
    check (sftp_username is null or sftp_username ~ '^[A-Za-z0-9._][A-Za-z0-9._-]{0,63}$'),
  add column if not exists sftp_remote_path text
    check (sftp_remote_path is null or length(sftp_remote_path) between 1 and 256),
  add column if not exists sftp_host_key_sha256 text
    check (sftp_host_key_sha256 is null or sftp_host_key_sha256 ~ '^SHA256:[A-Za-z0-9+/]{43}$'),
  add column if not exists sftp_host_public_key text
    check (sftp_host_public_key is null or length(sftp_host_public_key) between 16 and 8192);

alter table public.retail_syndication_target
  add constraint retail_syndication_target_sftp_fields check (
    (transport = 'sftp_direct'
      and sftp_host is not null and sftp_port is not null and sftp_username is not null
      and sftp_remote_path is not null and sftp_host_key_sha256 is not null
      and sftp_host_public_key is not null)
    or (transport <> 'sftp_direct'
      and sftp_host is null and sftp_port is null and sftp_username is null
      and sftp_remote_path is null and sftp_host_key_sha256 is null
      and sftp_host_public_key is null)
  );
