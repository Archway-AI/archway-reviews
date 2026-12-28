-- A legacy reply records email intent only. Never infer provider acceptance from it.
alter table public.reply_command
  add column email_status text check (email_status in ('unconfirmed','queued','accepted','refused'));

create unique index reply_command_email
  on public.reply_command (tenant_id, review_id, reply_id) where email_status is not null;

do $$
begin
  if exists (select 1 from pg_roles where rolname='reviews_app') then
    grant update (email_status) on public.reply_command to reviews_app;
  end if;
end $$;
