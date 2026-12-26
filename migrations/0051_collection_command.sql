-- Receipts commit with the signed-link review or revision. A receipt proves one
-- acceptance, not that this is still the latest revision or that files arrived.
create table public.collection_command (
  tenant_id uuid not null,
  command_id uuid not null,
  link_digest bytea not null check (octet_length(link_digest) = 32),
  review_id uuid not null,
  primary key (tenant_id, command_id),
  foreign key (tenant_id, review_id) references public.review (tenant_id, id) on delete cascade
);
create index collection_command_review on public.collection_command (tenant_id, review_id);
alter table public.collection_command enable row level security;
alter table public.collection_command force row level security;
create policy tenant_scope on public.collection_command
  using (tenant_id = nullif(current_setting('app.tenant_id',true),'')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id',true),'')::uuid);

do $$
begin
  if exists (select 1 from pg_roles where rolname='reviews_app') then
    grant select, insert, delete on public.collection_command to reviews_app;
    revoke update on public.collection_command from reviews_app;
  end if;
end $$;
