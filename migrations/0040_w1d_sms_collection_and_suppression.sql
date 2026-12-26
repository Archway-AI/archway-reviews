-- SMS review requests (TCPA). The buyer's phone is stored only encrypted (keyring "order_pii", as
-- the email) and only until the SMS flow ends. Suppression and send records keep a keyed
-- HMAC-SHA256 of the phone, never the number.

alter table review_request_order
  add column recipient_phone_enc text,
  add column recipient_phone_enc_key_id text,
  add column has_sms_consent boolean not null default false;

create table sms_suppression (
  tenant_id uuid not null references tenant (id) on delete cascade,
  phone_hmac text not null check (phone_hmac ~ '^[0-9a-f]{64}$'),
  reason text not null check (reason in ('stop', 'carrier_opt_out', 'invalid_number', 'manual')),
  source text not null,
  suppressed_at timestamptz not null default now(),
  primary key (tenant_id, phone_hmac)
);

alter table sms_suppression enable row level security;
alter table sms_suppression force row level security;

create policy sms_suppression_tenant_isolation on sms_suppression
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

create table sms_send_idempotency (
  tenant_id uuid not null references tenant (id) on delete cascade,
  idempotency_key text not null,
  phone_hmac text not null check (phone_hmac ~ '^[0-9a-f]{64}$'),
  state text not null check (state in ('dispatching', 'sent', 'failed')),
  provider text not null,
  provider_message_id text,
  delivery_status text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (tenant_id, idempotency_key)
);

create index sms_send_idempotency_provider_message_idx
  on sms_send_idempotency (tenant_id, provider_message_id);
create index sms_send_idempotency_phone_created_idx
  on sms_send_idempotency (tenant_id, phone_hmac, created_at);

alter table sms_send_idempotency enable row level security;
alter table sms_send_idempotency force row level security;

create policy sms_send_idempotency_tenant_isolation on sms_send_idempotency
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'reviews_app') then
    grant select, insert, update, delete on public.sms_suppression, public.sms_send_idempotency
      to reviews_app;
  end if;
end;
$$;
