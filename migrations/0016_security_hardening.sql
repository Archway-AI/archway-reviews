-- Full-codebase security hardening (PR #16):
-- 1. Harden `resolve_feed_token` (`pg_temp` search_path safety, `public.*` qualification, active
--    tenant check) and revoke default PUBLIC EXECUTE on all SECURITY DEFINER helpers.
-- 2. Harden append-only triggers on `decision` and `review_revision` (strict column-level
--    erasure-only checks verifying parent `review.state = 'erased'`), add strict immutability
--    triggers on policy/profile tables, add `BEFORE TRUNCATE` guards on all 5 append-only tables,
--    and harden `0002` tombstone triggers (`search_path` + `public.erasure_tombstone`).
-- 3. Enforce PostgreSQL 18 `FORCE ROW LEVEL SECURITY` on all 18 remaining core tenant tables from
--    migrations `0001` and `0002` (bringing RLS coverage to 100% of tenant-scoped tables).
-- 4. Require two-party consent (`status = 'accepted'`) and target-tenant revocation rights on
--    `product_review_group_share` so no tenant can unilaterally inject reviews into another tenant.
-- 5. Add `pending_external_subscription_id` on `tenant_billing_subscription` (preventing trial
--    cancellation immunity) and retry backoff columns on `incentive_issuance`.

-- 1. SECURITY DEFINER hardening -------------------------------------------------------------------

create or replace function public.resolve_feed_token(
  p_token_hash text,
  p_channel text,
  p_now timestamptz
)
returns table (tenant_id uuid, channel text)
language sql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select ft.tenant_id, ft.channel
  from public.feed_token ft
  join public.tenant t on t.id = ft.tenant_id
  where ft.token_hash = p_token_hash
    and t.uninstalled_at is null
    and (p_channel is null or ft.channel = p_channel)
    and (ft.expires_at is null or ft.expires_at > p_now)
  limit 1;
$$;

revoke all on function public.resolve_feed_token(text, text, timestamptz) from public;
revoke all on function public.resolve_installed_commerce_tenant(text, uuid) from public;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'reviews_app') then
    grant execute on function public.resolve_feed_token(text, text, timestamptz) to reviews_app;
    grant execute on function public.resolve_installed_commerce_tenant(text, uuid) to reviews_app;
  end if;
end;
$$;

-- 2. Append-only & tombstone trigger hardening ----------------------------------------------------

create or replace function public.reviews_decision_append_only()
returns trigger
language plpgsql
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if tg_op = 'UPDATE'
     and current_setting('reviews.erasing', true) = 'on'
     and exists (
       select 1 from public.review r
       where r.tenant_id = old.tenant_id and r.id = old.review_id and r.state = 'erased'
     )
     and new.seq is not distinct from old.seq
     and new.id is not distinct from old.id
     and new.tenant_id is not distinct from old.tenant_id
     and new.review_id is not distinct from old.review_id
     and new.revision_n is not distinct from old.revision_n
     and new.scope is not distinct from old.scope
     and new.action is not distinct from old.action
     and new.reason_code is not distinct from old.reason_code
     and new.actor_kind is not distinct from old.actor_kind
     and new.actor_id is not distinct from old.actor_id
     and new.actor_role is not distinct from old.actor_role
     and new.rule is not distinct from old.rule
     and new.policy_version is not distinct from old.policy_version
     and new.state_before is not distinct from old.state_before
     and new.state_after is not distinct from old.state_after
     and new.reverts_decision_id is not distinct from old.reverts_decision_id
     and new.command_id is not distinct from old.command_id
     and new.at is not distinct from old.at
     and (
       (old.evidence is null and new.evidence is null)
       or new.evidence = '{"kind": "erased"}'::jsonb
     )
  then
    return new;
  end if;
  raise exception '% is append-only', tg_table_name using errcode = '55000';
end;
$$;

create or replace function public.reviews_revision_append_only()
returns trigger
language plpgsql
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if tg_op = 'UPDATE'
     and current_setting('reviews.erasing', true) = 'on'
     and exists (
       select 1 from public.review r
       where r.tenant_id = old.tenant_id and r.id = old.review_id and r.state = 'erased'
     )
     and old.erased_at is null
     and new.erased_at is not null
     and new.tenant_id is not distinct from old.tenant_id
     and new.review_id is not distinct from old.review_id
     and new.n is not distinct from old.n
     and new.submitted_at is not distinct from old.submitted_at
     and new.title is null
     and new.body is null
     and new.rating is null
     and new.body_hash is null
  then
    return new;
  end if;
  raise exception '% is append-only', tg_table_name using errcode = '55000';
end;
$$;

create or replace function public.reviews_strict_append_only()
returns trigger
language plpgsql
set search_path = pg_catalog, public, pg_temp
as $$
begin
  raise exception '% is append-only', tg_table_name using errcode = '55000';
end;
$$;

drop trigger if exists decision_append_only on public.decision;
create trigger decision_append_only
  before update or delete on public.decision
  for each row execute function public.reviews_decision_append_only();

drop trigger if exists revision_append_only on public.review_revision;
create trigger revision_append_only
  before update or delete on public.review_revision
  for each row execute function public.reviews_revision_append_only();

drop trigger if exists publish_policy_append_only on public.publish_policy;
create trigger publish_policy_append_only
  before update or delete on public.publish_policy
  for each row execute function public.reviews_strict_append_only();

drop trigger if exists request_policy_append_only on public.request_policy;
create trigger request_policy_append_only
  before update or delete on public.request_policy
  for each row execute function public.reviews_strict_append_only();

drop trigger if exists tenant_profile_revision_append_only on public.tenant_profile_revision;
create trigger tenant_profile_revision_append_only
  before update or delete on public.tenant_profile_revision
  for each row execute function public.reviews_strict_append_only();

drop trigger if exists decision_no_truncate on public.decision;
create trigger decision_no_truncate
  before truncate on public.decision
  for each statement execute function public.reviews_strict_append_only();

drop trigger if exists revision_no_truncate on public.review_revision;
create trigger revision_no_truncate
  before truncate on public.review_revision
  for each statement execute function public.reviews_strict_append_only();

drop trigger if exists publish_policy_no_truncate on public.publish_policy;
create trigger publish_policy_no_truncate
  before truncate on public.publish_policy
  for each statement execute function public.reviews_strict_append_only();

drop trigger if exists request_policy_no_truncate on public.request_policy;
create trigger request_policy_no_truncate
  before truncate on public.request_policy
  for each statement execute function public.reviews_strict_append_only();

drop trigger if exists tenant_profile_revision_no_truncate on public.tenant_profile_revision;
create trigger tenant_profile_revision_no_truncate
  before truncate on public.tenant_profile_revision
  for each statement execute function public.reviews_strict_append_only();

create or replace function public.reviews_refuse_tombstoned_key()
returns trigger
language plpgsql
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if exists (
    select 1 from public.erasure_tombstone
    where tenant_id = new.tenant_id and import_key = new.import_key and review_id <> new.id
  ) then
    raise exception 'import key belongs to an erased review' using errcode = '23P01';
  end if;
  return new;
end;
$$;

create or replace function public.reviews_refuse_tombstoned_ref()
returns trigger
language plpgsql
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if exists (
    select 1 from public.erasure_tombstone
    where tenant_id = new.tenant_id and source = new.source and source_id = new.source_id
  ) then
    raise exception 'vendor reference belongs to an erased review' using errcode = '23P01';
  end if;
  return new;
end;
$$;

-- 3. Two-party consent & target revocation on product_review_group_share --------------------------

alter table public.product_review_group_share
  add column if not exists status text not null default 'accepted'
    check (status in ('pending', 'accepted', 'revoked')),
  add column if not exists accepted_at timestamptz,
  add column if not exists revoked_at timestamptz;

alter table public.product_review_group_share
  alter column status set default 'pending';

create or replace function public.product_review_group_share_guard_update()
returns trigger
language plpgsql
set search_path = pg_catalog, public, pg_temp
as $$
declare
  caller_tenant uuid := nullif(current_setting('app.tenant_id', true), '')::uuid;
begin
  -- Consent scope is strictly immutable after creation so neither owner nor target can retarget
  -- an existing share grant onto another tenant, group, or product without fresh consent.
  if new.id is distinct from old.id
     or new.owner_tenant_id is distinct from old.owner_tenant_id
     or new.group_id is distinct from old.group_id
     or new.target_tenant_id is distinct from old.target_tenant_id
     or new.target_product_id is distinct from old.target_product_id
     or new.created_at is distinct from old.created_at
  then
    raise exception 'product review group share scope is immutable' using errcode = '42501';
  end if;

  if caller_tenant is not null and caller_tenant = old.owner_tenant_id then
    if new.status = 'accepted' and old.status is distinct from 'accepted' then
      raise exception 'only share target may accept a share' using errcode = '42501';
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists product_review_group_share_guard_update_trg on public.product_review_group_share;
create trigger product_review_group_share_guard_update_trg
  before update on public.product_review_group_share
  for each row execute function public.product_review_group_share_guard_update();

drop policy if exists product_review_group_share_insert on public.product_review_group_share;
create policy product_review_group_share_insert on public.product_review_group_share
  for insert
  with check (
    owner_tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
    and status = 'pending'
  );

drop policy if exists product_review_group_share_target_update on public.product_review_group_share;
create policy product_review_group_share_target_update on public.product_review_group_share
  for update
  using (target_tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (target_tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

drop policy if exists product_review_group_share_target_read on public.product_review_group;
create policy product_review_group_share_target_read on public.product_review_group
  for select
  using (
    exists (
      select 1 from public.product_review_group_share s
      where s.owner_tenant_id = product_review_group.tenant_id
        and s.group_id = product_review_group.id
        and s.target_tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
        and s.status = 'accepted'
    )
  );

drop policy if exists product_review_group_member_share_target_read on public.product_review_group_member;
create policy product_review_group_member_share_target_read on public.product_review_group_member
  for select
  using (
    exists (
      select 1 from public.product_review_group_share s
      where s.owner_tenant_id = product_review_group_member.tenant_id
        and s.group_id = product_review_group_member.group_id
        and s.target_tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
        and s.status = 'accepted'
    )
  );

-- 4. PostgreSQL 18 FORCE ROW LEVEL SECURITY on all 18 remaining 0001/0002 tenant tables -----------

alter table public.publish_policy enable row level security;
alter table public.publish_policy force row level security;
drop policy if exists publish_policy_tenant_select on public.publish_policy;
create policy publish_policy_tenant_select on public.publish_policy
  for select
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
drop policy if exists publish_policy_tenant_insert on public.publish_policy;
create policy publish_policy_tenant_insert on public.publish_policy
  for insert
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

alter table public.review enable row level security;
alter table public.review force row level security;
drop policy if exists review_tenant_isolation on public.review;
create policy review_tenant_isolation on public.review
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
drop policy if exists review_shared_group_read on public.review;
create policy review_shared_group_read on public.review
  for select
  using (
    state = 'published'
    and subject_kind = 'product'
    and exists (
      select 1
      from public.product_review_group_member m
      join public.product_review_group_share s
        on s.owner_tenant_id = m.tenant_id and s.group_id = m.group_id
      where m.tenant_id = review.tenant_id
        and m.product_id = review.product_id
        and s.target_tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
        and s.status = 'accepted'
    )
  );

alter table public.review_revision enable row level security;
alter table public.review_revision force row level security;
drop policy if exists review_revision_tenant_isolation on public.review_revision;
create policy review_revision_tenant_isolation on public.review_revision
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
drop policy if exists review_revision_shared_group_read on public.review_revision;
create policy review_revision_shared_group_read on public.review_revision
  for select
  using (
    exists (
      select 1
      from public.review r
      where r.tenant_id = review_revision.tenant_id
        and r.id = review_revision.review_id
        and r.state = 'published'
        and r.subject_kind = 'product'
        and r.published_revision = review_revision.n
    )
  );

do $$
declare
  tbl text;
begin
  foreach tbl in array array[
    'review_external_ref',
    'screening_result',
    'screening_flag',
    'decision',
    'feed_entry',
    'reply',
    'review_media',
    'outbox',
    'request',
    'suppression',
    'product_rating_summary',
    'escalation',
    'import_batch',
    'remoderation_item',
    'erasure_tombstone'
  ]
  loop
    execute format('alter table public.%I enable row level security', tbl);
    execute format('alter table public.%I force row level security', tbl);
    execute format('drop policy if exists %I on public.%I', tbl || '_tenant_isolation', tbl);
    execute format(
      'create policy %I on public.%I
         using (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid)
         with check (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid)',
      tbl || '_tenant_isolation',
      tbl
    );
  end loop;
end;
$$;

-- 5. Billing pending checkout tracking & incentive revocation retry backoff -----------------------

alter table public.tenant_billing_subscription
  add column if not exists pending_external_subscription_id text;

alter table public.incentive_issuance
  add column if not exists revocation_attempts int not null default 0,
  add column if not exists revocation_next_attempt_at timestamptz;

alter table public.suppression
  add column if not exists erasure_locked boolean not null default false;

-- 6. Durable media-blob deletion outbox & resumable shop/redact state -----------------------------

alter table public.tenant
  add column if not exists redact_requested_at timestamptz,
  add column if not exists redacted_at timestamptz;

create table if not exists public.media_deletion_outbox (
  id bigint generated always as identity primary key,
  tenant_id uuid not null references public.tenant (id) on delete cascade,
  storage_key text not null,
  created_at timestamptz not null,
  attempts int not null default 0,
  next_attempt_at timestamptz not null,
  done_at timestamptz
);

create index if not exists media_deletion_outbox_open
  on public.media_deletion_outbox (tenant_id, next_attempt_at, id)
  where done_at is null;

alter table public.media_deletion_outbox enable row level security;
alter table public.media_deletion_outbox force row level security;

drop policy if exists media_deletion_outbox_tenant_isolation on public.media_deletion_outbox;
create policy media_deletion_outbox_tenant_isolation on public.media_deletion_outbox
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
