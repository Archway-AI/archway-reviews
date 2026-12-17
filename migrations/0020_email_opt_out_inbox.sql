-- Only record recipient equality for conflict detection. No address or raw customer ID.
create table email_opt_out_inbox (
  tenant_id uuid not null references tenant(id),
  workspace_id uuid not null,
  event_id uuid not null,
  recipient_digest bytea not null check (octet_length(recipient_digest) = 32),
  received_at timestamptz not null default now(),
  primary key (tenant_id, workspace_id, event_id)
);

alter table email_opt_out_inbox enable row level security;
alter table email_opt_out_inbox force row level security;
create policy email_opt_out_inbox_tenant on email_opt_out_inbox
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'reviews_app') then
    grant select, insert on public.email_opt_out_inbox to reviews_app;
  end if;
end;
$$;
