-- Store configuration, separate from reply, shopper and delivery state.
create table public.reply_templates (
  tenant_id uuid primary key references public.tenant(id) on delete cascade,
  version integer not null check (version > 0),
  updated_by text not null,
  templates jsonb not null check (jsonb_typeof(templates)='array' and jsonb_array_length(templates)<=20)
);
alter table public.reply_templates enable row level security;
alter table public.reply_templates force row level security;
create policy tenant_scope on public.reply_templates
  using (tenant_id = nullif(current_setting('app.tenant_id',true),'')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id',true),'')::uuid);

do $$
begin
  if exists (select 1 from pg_roles where rolname='reviews_app') then
    grant select, insert, update, delete on public.reply_templates to reviews_app;
  end if;
end $$;
