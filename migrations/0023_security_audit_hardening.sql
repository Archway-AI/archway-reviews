-- Security audit 2026-12-18 hardening (PR #30).
-- 1. Durable webhook delivery log and replay ledger for `@archwayai/host-kit`, each under FORCE ROW
--    LEVEL SECURITY keyed by the transaction-local GUC `app.webhook_tenant_key`. With the GUC unset
--    every statement sees zero rows, so a query that forgot to name its tenant key fails closed.
-- 2. `erasure_tombstone` becomes strictly append-only: select and insert policies only, plus
--    update, delete and truncate guards.
-- 3. `review` can never be deleted, and an erased review can never be revived or un-scrubbed.
-- 4. `review_media_video_cleanup` rows can never be deleted or re-pointed at another provider asset.
-- 5. A revoked `product_review_group_share` is terminal.
-- 6. `resolve_feed_token` and `resolve_installed_commerce_tenant` state `row_security = off`, and
--    the unhardened `reviews_append_only()` left by `0001` is dropped.

-- 1. Durable webhook ledgers ----------------------------------------------------------------------

create table public.host_webhook_delivery (
  tenant_key text not null check (length(tenant_key) between 1 and 512 and position('|' in tenant_key) = 0),
  delivery_hash text not null check (delivery_hash ~ '^[0-9a-f]{64}$'),
  state text not null check (state in ('claimed', 'processed')),
  claimed_at timestamptz not null,
  seen_at timestamptz not null,
  primary key (tenant_key, delivery_hash)
);

create index host_webhook_delivery_seen_at on public.host_webhook_delivery (seen_at);

alter table public.host_webhook_delivery enable row level security;
alter table public.host_webhook_delivery force row level security;

create policy host_webhook_delivery_tenant_key_isolation on public.host_webhook_delivery
  using (tenant_key = nullif(current_setting('app.webhook_tenant_key', true), ''))
  with check (tenant_key = nullif(current_setting('app.webhook_tenant_key', true), ''));

create table public.host_webhook_replay (
  tenant_key text not null check (length(tenant_key) between 1 and 512 and position('|' in tenant_key) = 0),
  app text not null check (app ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
  topic text not null check (topic in ('customers/redact', 'customers/data_request', 'lifecycle')),
  body_sha256 text not null check (body_sha256 ~ '^[0-9a-f]{64}$'),
  state text not null check (state in ('claimed', 'done', 'first_seen')),
  claimed_at timestamptz not null,
  seen_at timestamptz not null,
  primary key (tenant_key, app, topic, body_sha256),
  constraint host_webhook_replay_state_fits_topic check ((topic = 'lifecycle') = (state = 'first_seen'))
);

create index host_webhook_replay_seen_at on public.host_webhook_replay (seen_at);

alter table public.host_webhook_replay enable row level security;
alter table public.host_webhook_replay force row level security;

create policy host_webhook_replay_tenant_key_isolation on public.host_webhook_replay
  using (tenant_key = nullif(current_setting('app.webhook_tenant_key', true), ''))
  with check (tenant_key = nullif(current_setting('app.webhook_tenant_key', true), ''));

-- 2. erasure_tombstone is strictly append-only ----------------------------------------------------

drop policy if exists erasure_tombstone_tenant_isolation on public.erasure_tombstone;
create policy erasure_tombstone_tenant_select on public.erasure_tombstone
  for select
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
create policy erasure_tombstone_tenant_insert on public.erasure_tombstone
  for insert
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

create trigger erasure_tombstone_append_only
  before update or delete on public.erasure_tombstone
  for each row execute function public.reviews_strict_append_only();

create trigger erasure_tombstone_no_truncate
  before truncate on public.erasure_tombstone
  for each statement execute function public.reviews_strict_append_only();

-- 3. An erased review stays erased ----------------------------------------------------------------

create function public.reviews_review_erasure_irreversible()
returns trigger
language plpgsql
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'review rows are never deleted' using errcode = '55000';
  end if;
  if old.state = 'erased' and new.state is distinct from 'erased' then
    raise exception 'an erased review cannot be revived' using errcode = '55000';
  end if;
  if old.erased_at is not null and new.erased_at is null then
    raise exception 'review.erased_at cannot be cleared' using errcode = '55000';
  end if;
  if old.scrubbed_at is not null and new.scrubbed_at is null then
    raise exception 'review.scrubbed_at cannot be cleared' using errcode = '55000';
  end if;
  return new;
end;
$$;

create trigger reviews_review_erasure_irreversible
  before update or delete on public.review
  for each row execute function public.reviews_review_erasure_irreversible();

-- 4. Provider video cleanups are never dropped or re-pointed ---------------------------------------

create function public.reviews_video_cleanup_identity_immutable()
returns trigger
language plpgsql
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if new.id is distinct from old.id
     or new.tenant_id is distinct from old.tenant_id
     or new.provider is distinct from old.provider
     or new.ref_kind is distinct from old.ref_kind
     or new.external_ref_id is distinct from old.external_ref_id
     or new.created_at is distinct from old.created_at
  then
    raise exception 'review_media_video_cleanup identity is immutable' using errcode = '55000';
  end if;
  return new;
end;
$$;

create trigger video_cleanup_identity_immutable
  before update on public.review_media_video_cleanup
  for each row execute function public.reviews_video_cleanup_identity_immutable();

create trigger video_cleanup_no_delete
  before delete on public.review_media_video_cleanup
  for each row execute function public.reviews_strict_append_only();

create trigger video_cleanup_no_truncate
  before truncate on public.review_media_video_cleanup
  for each statement execute function public.reviews_strict_append_only();

-- 5. A revoked share is terminal ------------------------------------------------------------------

create or replace function public.product_review_group_share_guard_update()
returns trigger
language plpgsql
set search_path = pg_catalog, public, pg_temp
as $$
declare
  caller_tenant uuid := nullif(current_setting('app.tenant_id', true), '')::uuid;
begin
  if new.id is distinct from old.id
     or new.owner_tenant_id is distinct from old.owner_tenant_id
     or new.group_id is distinct from old.group_id
     or new.target_tenant_id is distinct from old.target_tenant_id
     or new.target_product_id is distinct from old.target_product_id
     or new.created_at is distinct from old.created_at
  then
    raise exception 'product review group share scope is immutable' using errcode = '42501';
  end if;

  if old.status = 'revoked' and new.status is distinct from 'revoked' then
    raise exception 'a revoked share cannot be reopened' using errcode = '42501';
  end if;

  if caller_tenant is not null and caller_tenant = old.owner_tenant_id then
    if new.status = 'accepted' and old.status is distinct from 'accepted' then
      raise exception 'only share target may accept a share' using errcode = '42501';
    end if;
  end if;
  return new;
end;
$$;

-- 6. Tenant lookups state row_security, and the 0001 orphan goes ----------------------------------

alter function public.resolve_feed_token(text, text, timestamptz) set row_security = off;
alter function public.resolve_installed_commerce_tenant(text, uuid) set row_security = off;

drop function if exists public.reviews_append_only();

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'reviews_app') then
    grant select, insert, update, delete on public.host_webhook_delivery to reviews_app;
    grant select, insert, update, delete on public.host_webhook_replay to reviews_app;
    revoke delete on
      public.tenant, public.review, public.decision, public.review_revision,
      public.publish_policy, public.request_policy, public.tenant_profile_revision,
      public.erasure_tombstone
      from reviews_app;
    revoke update on
      public.publish_policy, public.request_policy, public.tenant_profile_revision,
      public.erasure_tombstone
      from reviews_app;
  end if;
end;
$$;
