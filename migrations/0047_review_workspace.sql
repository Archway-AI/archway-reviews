-- Only row decisions, catalog identifiers and counts belong in the preview.
create table import_preview (
  tenant_id uuid not null references tenant(id) on delete cascade,
  id uuid not null,
  source text not null,
  created_at timestamptz not null,
  manifest jsonb not null check (jsonb_typeof(manifest) = 'array'),
  primary key (tenant_id, id)
);
create index import_preview_recent on import_preview (tenant_id, created_at desc);

-- One ordered list per operator. Other team members only see explicitly shared entries.
create table review_workspace (
  tenant_id uuid not null references tenant(id) on delete cascade,
  owner_id text not null,
  version integer not null check (version > 0),
  views jsonb not null check (jsonb_typeof(views) = 'array' and jsonb_array_length(views) <= 12),
  primary key (tenant_id, owner_id)
);

alter table review_workspace enable row level security;
alter table review_workspace force row level security;
create policy tenant_scope on review_workspace
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

alter table import_preview enable row level security;
alter table import_preview force row level security;
create policy tenant_scope on import_preview
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'reviews_app') then
    grant select, insert, update, delete on public.review_workspace, public.import_preview to reviews_app;
  end if;
end;
$$;
