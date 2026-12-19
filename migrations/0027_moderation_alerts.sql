-- Moderation alerts: one row each time a review that waits for a decision passes the policy's
-- decision SLA, or stays flagged to day 3 or day 10. The row holds no rating, text or identity.
-- The unique key makes a repeated sweep a no-op. The composite keys keep an alert in the tenant of
-- its review and on a revision that exists.

create table moderation_alert (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenant (id) on delete cascade,
  review_id uuid not null,
  revision_n int not null check (revision_n >= 1),
  kind text not null check (kind in ('decision_sla', 'flagged_day_3', 'flagged_day_10')),
  policy_version int not null check (policy_version >= 1),
  decision_sla_hours int not null check (decision_sla_hours >= 1 and decision_sla_hours <= 336),
  deadline_days int not null check (deadline_days >= 1 and deadline_days <= 14),
  due_at timestamptz not null,
  deadline_at timestamptz not null,
  triggered_at timestamptz not null,
  unique (tenant_id, review_id, revision_n, kind),
  foreign key (tenant_id, review_id) references review (tenant_id, id) on delete cascade,
  foreign key (review_id, revision_n) references review_revision (review_id, n) on delete cascade
);

create index moderation_alert_tenant_triggered
  on moderation_alert (tenant_id, triggered_at desc, id desc);
create index moderation_alert_tenant_review
  on moderation_alert (tenant_id, review_id);

alter table moderation_alert enable row level security;
alter table moderation_alert force row level security;
create policy moderation_alert_tenant_isolation on moderation_alert
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'reviews_app') then
    grant select, insert, update, delete on public.moderation_alert to reviews_app;
  end if;
end;
$$;

-- An erased review keeps no alert, whichever release erases it. During a rolling upgrade a process
-- of the previous release can still erase or finalize, and it does not know this table.
create function public.reviews_review_erased_clear_moderation_alerts()
returns trigger
language plpgsql
security invoker
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if new.state = 'erased' or new.scrubbed_at is not null then
    delete from public.moderation_alert where tenant_id = new.tenant_id and review_id = new.id;
  end if;
  return null;
end;
$$;
revoke all on function public.reviews_review_erased_clear_moderation_alerts() from public;

create trigger review_erased_clear_moderation_alerts
  after update of state, scrubbed_at on public.review
  for each row execute function public.reviews_review_erased_clear_moderation_alerts();

-- Outbound deliveries learn three things. `review_id` names the review a payload is about, so an
-- erasure finds the row without reading the payload. `lifecycle_generation` is the tenant's
-- generation when the row was queued, so a row queued before an uninstall is never sent after a
-- reinstall. `leased_until` is set while a dispatcher holds the row and null otherwise, so an
-- erasure cannot finish while a send may still be in flight.
alter table public.outbound_webhook_delivery
  add column review_id uuid,
  add column lifecycle_generation bigint,
  add column leased_until timestamptz;

update public.outbound_webhook_delivery
set review_id = (payload_json->>'reviewId')::uuid
where payload_json->>'reviewId'
  ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';

create index outbound_webhook_delivery_tenant_review
  on public.outbound_webhook_delivery (tenant_id, review_id) where review_id is not null;

-- A pending row from before this migration has no known generation. It may have been queued
-- before an uninstall, so it is never sent.
update public.outbound_webhook_delivery
set status = 'dead_letter', last_error = 'pre_0027_unknown_lifecycle_generation'
where status = 'pending' and lifecycle_generation is null;

-- A writer of the previous release inserts without the new columns. The row takes the tenant's
-- generation at insert and the review its payload names, so every new row has both.
create function public.reviews_stamp_outbound_webhook_delivery_defaults()
returns trigger
language plpgsql
security invoker
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if new.lifecycle_generation is null then
    select t.lifecycle_generation into new.lifecycle_generation
    from public.tenant t where t.id = new.tenant_id;
  end if;
  if new.review_id is null and new.payload_json->>'reviewId'
    ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  then
    new.review_id := (new.payload_json->>'reviewId')::uuid;
  end if;
  return new;
end;
$$;
revoke all on function public.reviews_stamp_outbound_webhook_delivery_defaults() from public;

create trigger stamp_outbound_webhook_delivery_defaults
  before insert on public.outbound_webhook_delivery
  for each row execute function public.reviews_stamp_outbound_webhook_delivery_defaults();

-- Deleting an endpoint keeps a delivery a dispatcher still holds: the row loses its endpoint and
-- keeps its review and lease, so an erasure still waits for the send. The store deletes the
-- endpoint's other deliveries first, and a dispatcher deletes a held row once it lets go.
alter table public.outbound_webhook_delivery alter column endpoint_id drop not null;

do $$
declare
  endpoint_fk name;
begin
  select c.conname into strict endpoint_fk
  from pg_constraint c
  where c.conrelid = 'public.outbound_webhook_delivery'::regclass
    and c.confrelid = 'public.outbound_webhook_endpoint'::regclass
    and c.contype = 'f';
  execute format('alter table public.outbound_webhook_delivery drop constraint %I', endpoint_fk);
end;
$$;

alter table public.outbound_webhook_delivery
  add constraint outbound_webhook_delivery_endpoint_fkey
  foreign key (tenant_id, endpoint_id) references public.outbound_webhook_endpoint (tenant_id, id)
  on delete set null (endpoint_id);

create index outbound_webhook_delivery_orphaned
  on public.outbound_webhook_delivery (tenant_id) where endpoint_id is null;

-- A host install that stops or starts being installed raises the tenant's lifecycle generation,
-- also when the tenant row itself does not change. On a tenant update that changes no lifecycle
-- column, this trigger keeps lifecycle_generation as it was, so a direct write cannot move it.
-- The transaction-local setting reviews.bump_lifecycle_generation opts a tenant update out of
-- that clamp and raises the generation instead. The host install trigger below sets it around
-- its own tenant update. The setting does not check the caller: any session that may update
-- tenant can set it.
create or replace function public.reviews_tenant_bump_lifecycle_generation()
returns trigger
language plpgsql
security invoker
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if old.uninstalled_at is distinct from new.uninstalled_at
    or old.redact_requested_at is distinct from new.redact_requested_at
    or old.redacted_at is distinct from new.redacted_at
    or current_setting('reviews.bump_lifecycle_generation', true) = 'on'
  then
    new.lifecycle_generation := old.lifecycle_generation + 1;
  else
    new.lifecycle_generation := old.lifecycle_generation;
  end if;
  return new;
end;
$$;
revoke all on function public.reviews_tenant_bump_lifecycle_generation() from public;

-- A tenant is installed on its host while it has no host install row that is uninstalled. A
-- tenant made by host OAuth gets its row in the transaction that makes the tenant. A tenant with
-- no row was made without a host (scripts and tests) and is judged by the tenant row alone.
-- Deleting a host install row uninstalls the tenant, so a host-bound tenant never reads as hostless.
create function public.reviews_host_install_bump_lifecycle_generation()
returns trigger
language plpgsql
security invoker
set search_path = pg_catalog, public, pg_temp
as $$
declare
  was_installed boolean := true;
  is_installed boolean := true;
begin
  if tg_op = 'DELETE' then
    update public.tenant set uninstalled_at = coalesce(uninstalled_at, now())
    where id = old.tenant_id;
    return null;
  end if;
  if tg_op = 'UPDATE' then
    was_installed := old.install_state = 'installed' and old.uninstalled_at is null;
  end if;
  is_installed := new.install_state = 'installed' and new.uninstalled_at is null;
  if was_installed is distinct from is_installed then
    perform set_config('reviews.bump_lifecycle_generation', 'on', true);
    update public.tenant set lifecycle_generation = lifecycle_generation + 1
    where id = new.tenant_id;
    perform set_config('reviews.bump_lifecycle_generation', '', true);
  end if;
  return null;
end;
$$;
revoke all on function public.reviews_host_install_bump_lifecycle_generation() from public;

create trigger host_install_bump_lifecycle_generation
  after insert or update of install_state, uninstalled_at or delete on public.host_install
  for each row execute function public.reviews_host_install_bump_lifecycle_generation();
