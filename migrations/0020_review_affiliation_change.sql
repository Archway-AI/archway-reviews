-- S-12: the append-only record of a person setting a review's FTC 16 CFR 465.5 insider
-- affiliation. `decision` cannot hold it: every decision is a publication step, and the effective
-- decision of a review is its latest one. `command_id` makes the command idempotent per tenant.
-- Erasure overwrites `reason`, which is free text a merchant wrote about the reviewer.
--
-- FORCE ROW LEVEL SECURITY: visible only to the transaction whose `app.tenant_id` names the row's
-- tenant. With the setting unset every statement sees zero rows.

create table public.review_affiliation_change (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenant (id),
  review_id uuid not null,
  affiliation_before affiliation_kind not null,
  affiliation_after affiliation_kind not null,
  reason text not null check (length(reason) between 1 and 500),
  actor_id text not null,
  actor_role text not null,
  command_id text not null check (length(command_id) between 1 and 200),
  at timestamptz not null,
  unique (tenant_id, command_id),
  foreign key (tenant_id, review_id) references public.review (tenant_id, id),
  constraint review_affiliation_change_changes check (affiliation_before <> affiliation_after)
);

create index review_affiliation_change_review
  on public.review_affiliation_change (tenant_id, review_id, at);

alter table public.review_affiliation_change enable row level security;
alter table public.review_affiliation_change force row level security;
create policy review_affiliation_change_tenant_isolation on public.review_affiliation_change
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'reviews_app') then
    grant select, insert, update, delete on public.review_affiliation_change to reviews_app;
  end if;
end;
$$;
