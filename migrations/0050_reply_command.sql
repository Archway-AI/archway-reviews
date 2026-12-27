-- A send may have succeeded even when the provider response was lost. Keep
-- the attempt identity through withdrawal so a retry cannot dispatch again.
create table public.reply_command (
  tenant_id uuid not null,
  command_id uuid not null,
  review_id uuid not null,
  reply_id uuid not null,
  primary key (tenant_id, command_id),
  foreign key (tenant_id, review_id) references public.review (tenant_id, id) on delete cascade
);
create index reply_command_review on public.reply_command (tenant_id, review_id);
alter table public.reply_command enable row level security;
alter table public.reply_command force row level security;
create policy tenant_scope on public.reply_command
  using (tenant_id = nullif(current_setting('app.tenant_id',true),'')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id',true),'')::uuid);

do $$
begin
  if exists (select 1 from pg_roles where rolname='reviews_app') then
    grant select, insert, delete on public.reply_command to reviews_app;
    revoke update on public.reply_command from reviews_app;
  end if;
end $$;
