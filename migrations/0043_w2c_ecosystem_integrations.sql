-- Wave 2-C: ecosystem integrations.
--
-- 1. `integration_connector`: one row per tenant per connector (Klaviyo profile and event sync,
--    Archway Helpdesk, Gorgias, Zendesk, loyalty points hook). The credential is AES-256-GCM
--    ciphertext under the tenant keyring (purpose `integration_credential`). Config-as-Code keeps
--    only the `$secretRef` pointer in `credential_secret_ref`; the plaintext is never stored or
--    returned.
-- 2. `integration_delivery`: the durable delivery queue and log for every connector. Rows hold
--    references (review, question, order IDs), never review text or a plaintext address. The one
--    exception is `subject_email_enc`, the sealed address of a question asker, which is cleared
--    once the row is delivered, skipped or erased. `lifecycle_generation` is the tenant's
--    generation when the row was queued, so a row queued before an uninstall is never sent after
--    a reinstall, as for `outbound_webhook_delivery`.
-- 3. `shopify_flow_action_run`: one row per Shopify Flow action run, so a Flow retry replays the
--    first result instead of running the action twice.
-- 4. `incentive_program` and `incentive_issuance` accept `loyalty_points`, where `reward_value`
--    is the number of points.
--
-- FTC 16 CFR 465: nothing here gates publication. Deliveries are queued only after a review is
-- published or submitted through the normal path, and points never depend on the rating.
-- Every table is tenant-scoped under FORCE ROW LEVEL SECURITY. `shop/redact` deletes all three.

create table public.integration_connector (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenant (id) on delete cascade,
  kind text not null
    check (kind in ('klaviyo', 'archway_helpdesk', 'gorgias', 'zendesk', 'loyalty')),
  enabled boolean not null default true,
  settings_json jsonb not null default '{}'::jsonb check (jsonb_typeof(settings_json) = 'object'),
  -- A `$secretRef` pointer such as `env:KLAVIYO_API_KEY`. Never secret material.
  credential_secret_ref text,
  credential_enc text,
  credential_key_id text,
  created_at timestamptz not null,
  updated_at timestamptz not null,
  unique (tenant_id, kind),
  unique (tenant_id, id),
  check ((credential_enc is null) = (credential_key_id is null))
);

create table public.integration_delivery (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenant (id) on delete cascade,
  connector_id uuid not null,
  connector_kind text not null,
  action text not null
    check (action in ('klaviyo.event', 'klaviyo.profile', 'helpdesk.ticket', 'loyalty.award')),
  event_id text not null check (length(event_id) between 1 and 200),
  payload_json jsonb not null default '{}'::jsonb check (jsonb_typeof(payload_json) = 'object'),
  review_id uuid,
  question_id uuid,
  subject_email_enc text,
  subject_email_key_id text,
  status text not null check (status in ('pending', 'delivered', 'skipped', 'dead_letter')),
  attempts int not null default 0 check (attempts >= 0),
  next_attempt_at timestamptz not null,
  lease_until timestamptz,
  last_status_code int,
  last_error text,
  created_at timestamptz not null,
  delivered_at timestamptz,
  lifecycle_generation bigint not null check (lifecycle_generation >= 1),
  unique (tenant_id, connector_id, event_id),
  foreign key (tenant_id, connector_id)
    references public.integration_connector (tenant_id, id) on delete cascade,
  check ((subject_email_enc is null) = (subject_email_key_id is null)),
  check (status = 'pending' or subject_email_enc is null)
);
create index integration_delivery_due
  on public.integration_delivery (tenant_id, next_attempt_at)
  where status = 'pending';
create index integration_delivery_log
  on public.integration_delivery (tenant_id, created_at desc);
create index integration_delivery_review
  on public.integration_delivery (tenant_id, review_id)
  where review_id is not null;
create index integration_delivery_question
  on public.integration_delivery (tenant_id, question_id)
  where question_id is not null;
create index integration_delivery_leased
  on public.integration_delivery (tenant_id, lease_until)
  where lease_until is not null;

create table public.shopify_flow_action_run (
  tenant_id uuid not null references public.tenant (id) on delete cascade,
  action_run_id text not null check (length(action_run_id) between 1 and 200),
  handle text not null
    check (handle in ('send-review-request', 'issue-review-incentive', 'refresh-ai-summary')),
  -- 'running' marks a claimed run whose action has not finished yet.
  status text not null check (status in ('running', 'completed', 'accepted', 'rejected')),
  result_json jsonb not null default '{}'::jsonb,
  created_at timestamptz not null,
  primary key (tenant_id, action_run_id)
);
create index shopify_flow_action_run_log
  on public.shopify_flow_action_run (tenant_id, created_at desc);

alter table public.integration_connector enable row level security;
alter table public.integration_connector force row level security;
create policy integration_connector_tenant_isolation on public.integration_connector
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

alter table public.integration_delivery enable row level security;
alter table public.integration_delivery force row level security;
create policy integration_delivery_tenant_isolation on public.integration_delivery
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

alter table public.shopify_flow_action_run enable row level security;
alter table public.shopify_flow_action_run force row level security;
create policy shopify_flow_action_run_tenant_isolation on public.shopify_flow_action_run
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

-- Studio removes a connector, a failed Flow action releases its claim, and `shop/redact` clears
-- all three tables, so the app keeps delete on each.
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'reviews_app') then
    grant select, insert, update, delete on
      public.integration_connector, public.integration_delivery, public.shopify_flow_action_run
      to reviews_app;
  end if;
end;
$$;

-- Loyalty points. The 0013 checks were created unnamed, so find them by what they check.
do $$
declare
  c record;
begin
  for c in
    select conrelid::regclass as tbl, conname
    from pg_constraint
    where contype = 'c'
      and conrelid in ('public.incentive_program'::regclass, 'public.incentive_issuance'::regclass)
      and pg_get_constraintdef(oid) like '%reward_type%'
  loop
    execute format('alter table %s drop constraint %I', c.tbl, c.conname);
  end loop;
end
$$;

alter table public.incentive_program
  add constraint incentive_program_reward_type_check check (
    (reward_type = 'percentage_off' and reward_value between 1 and 100 and currency_code is null)
    or (reward_type = 'fixed_amount_off' and reward_value between 1 and 10000000
        and currency_code is not null and currency_code ~ '^[A-Z]{3}$')
    or (reward_type = 'free_shipping' and reward_value = 0 and currency_code is null)
    or (reward_type = 'loyalty_points' and reward_value between 1 and 1000000
        and currency_code is null)
  );

alter table public.incentive_issuance
  add constraint incentive_issuance_reward_type_check check (
    reward_type in ('percentage_off', 'fixed_amount_off', 'free_shipping', 'loyalty_points')
  );
