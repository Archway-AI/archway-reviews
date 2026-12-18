-- S-12: the append-only record of a person setting a review's FTC 16 CFR 465.5 insider
-- affiliation. `decision` cannot hold it: every decision is a publication step, and the effective
-- decision of a review is its latest one.
--
-- `review_affiliation_command` holds one receipt per accepted command, changed or not, so a
-- retried command replays its first answer and never re-applies over a later change. Both tables
-- store the caller's command id only as a keyed HMAC-SHA256 digest.
--
-- Erasure overwrites `review_affiliation_change.reason`, which is free text a merchant wrote about
-- the reviewer. That scrub is the only update either table allows.
--
-- FORCE ROW LEVEL SECURITY: visible only to the transaction whose `app.tenant_id` names the row's
-- tenant. With the setting unset every statement sees zero rows.

create table public.review_affiliation_command (
  tenant_id uuid not null references public.tenant (id),
  command_id_hash text not null check (command_id_hash ~ '^[0-9a-f]{64}$'),
  review_id uuid not null,
  affiliation affiliation_kind not null,
  at timestamptz not null,
  primary key (tenant_id, command_id_hash),
  foreign key (tenant_id, review_id) references public.review (tenant_id, id)
);

create table public.review_affiliation_change (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenant (id),
  review_id uuid not null,
  affiliation_before affiliation_kind not null,
  affiliation_after affiliation_kind not null,
  reason text not null check (length(reason) between 1 and 500),
  actor_id text not null,
  actor_role text not null,
  command_id_hash text not null check (command_id_hash ~ '^[0-9a-f]{64}$'),
  at timestamptz not null,
  unique (tenant_id, command_id_hash),
  foreign key (tenant_id, review_id) references public.review (tenant_id, id),
  constraint review_affiliation_change_changes check (affiliation_before <> affiliation_after)
);

create index review_affiliation_change_review
  on public.review_affiliation_change (tenant_id, review_id, at);

alter table public.review_affiliation_command enable row level security;
alter table public.review_affiliation_command force row level security;
create policy review_affiliation_command_tenant_isolation on public.review_affiliation_command
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

alter table public.review_affiliation_change enable row level security;
alter table public.review_affiliation_change force row level security;
create policy review_affiliation_change_tenant_isolation on public.review_affiliation_change
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

create function public.reviews_affiliation_change_append_only()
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
     and new.id is not distinct from old.id
     and new.tenant_id is not distinct from old.tenant_id
     and new.review_id is not distinct from old.review_id
     and new.affiliation_before is not distinct from old.affiliation_before
     and new.affiliation_after is not distinct from old.affiliation_after
     and new.actor_id is not distinct from old.actor_id
     and new.actor_role is not distinct from old.actor_role
     and new.command_id_hash is not distinct from old.command_id_hash
     and new.at is not distinct from old.at
     and new.reason = '[erased]'
  then
    return new;
  end if;
  raise exception '% is append-only', tg_table_name using errcode = '55000';
end;
$$;

create trigger review_affiliation_change_append_only
  before update or delete on public.review_affiliation_change
  for each row execute function public.reviews_affiliation_change_append_only();
create trigger review_affiliation_change_no_truncate
  before truncate on public.review_affiliation_change
  for each statement execute function public.reviews_strict_append_only();

create trigger review_affiliation_command_append_only
  before update or delete on public.review_affiliation_command
  for each row execute function public.reviews_strict_append_only();
create trigger review_affiliation_command_no_truncate
  before truncate on public.review_affiliation_command
  for each statement execute function public.reviews_strict_append_only();

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'reviews_app') then
    grant select, insert, update on public.review_affiliation_change to reviews_app;
    grant select, insert on public.review_affiliation_command to reviews_app;
  end if;
end;
$$;
