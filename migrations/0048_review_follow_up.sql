-- Internal operator work stays separate from review content, public reads and replies.
create table public.review_follow_up (
  tenant_id uuid not null,
  review_id uuid not null,
  version integer not null check (version > 0),
  owner_id text,
  escalated boolean not null,
  tags text[] not null check (cardinality(tags) <= 12),
  note text not null check (char_length(note) <= 2000),
  history jsonb not null check (jsonb_typeof(history)='array' and jsonb_array_length(history) <= 20),
  primary key (tenant_id,review_id),
  foreign key (tenant_id,review_id) references public.review (tenant_id,id) on delete cascade
);
create index review_follow_up_owner on public.review_follow_up (tenant_id,owner_id,review_id) where owner_id is not null;
create index review_follow_up_escalated on public.review_follow_up (tenant_id,review_id) where escalated;
create index review_follow_up_tags on public.review_follow_up using gin (tags);

alter table public.review_follow_up enable row level security;
alter table public.review_follow_up force row level security;
create policy tenant_scope on public.review_follow_up
  using (tenant_id = nullif(current_setting('app.tenant_id',true),'')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id',true),'')::uuid);

-- Erasure can leave the review row in place while deliveries drain. Clear team
-- content in the first transaction across all erasure paths, including bulk updates.
create function public.erase_review_follow_up() returns trigger
language plpgsql security invoker set search_path = pg_catalog, public as $$
begin
  delete from public.review_follow_up where tenant_id=new.tenant_id and review_id=new.id;
  return new;
end $$;
create trigger erase_review_follow_up after update of state on public.review
  for each row when (new.state = 'erased' and old.state is distinct from new.state)
  execute function public.erase_review_follow_up();

do $$
begin
  if exists (select 1 from pg_roles where rolname='reviews_app') then
    grant select, insert, update, delete on public.review_follow_up to reviews_app;
  end if;
end $$;
