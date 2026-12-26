-- A rejected source row has no review or external reference to attach to.
-- Store only scope-bound fingerprints so a later upload can honor a veto.
create table public.import_reply_restriction (
  tenant_id uuid not null references public.tenant(id),
  reference_digest bytea not null check (octet_length(reference_digest) = 32),
  product_digest bytea not null check (octet_length(product_digest) = 32),
  permission_digest bytea not null check (octet_length(permission_digest) = 32),
  primary key (tenant_id, reference_digest, product_digest, permission_digest)
);

create function public.import_reply_reference(uuid,text,text) returns bytea
  language sql stable strict parallel safe
  as $$ select sha256(convert_to(jsonb_build_array($1,$2,$3)::text,'UTF8')) $$;
create function public.import_reply_permission(bytea,text,text,bytea) returns bytea
  language sql stable parallel safe
  as $$ select sha256($1 || convert_to(jsonb_build_array($2,$3)::text,'UTF8') || $4) $$;

revoke execute on function public.import_reply_reference(uuid,text,text),
  public.import_reply_permission(bytea,text,text,bytea) from public;

alter table public.import_reply_restriction enable row level security;
alter table public.import_reply_restriction force row level security;
create policy read_restriction on public.import_reply_restriction for select
  using (tenant_id = nullif(current_setting('app.tenant_id',true),'')::uuid);
create policy write_restriction on public.import_reply_restriction for insert
  with check (tenant_id = nullif(current_setting('app.tenant_id',true),'')::uuid);
create policy erase_restriction on public.import_reply_restriction for delete
  using (tenant_id = nullif(current_setting('app.tenant_id',true),'')::uuid
    and (exists (select 1 from public.tenant t
                 where t.id=import_reply_restriction.tenant_id and t.redact_requested_at is not null)
      or exists (select 1 from public.erasure_tombstone e
                 where e.tenant_id=import_reply_restriction.tenant_id
                   and public.import_reply_reference(e.tenant_id,e.source,e.source_id)=import_reply_restriction.reference_digest)));

do $$
begin
  if exists (select 1 from pg_roles where rolname='reviews_app') then
    grant select, insert, delete on public.import_reply_restriction to reviews_app;
    revoke update on public.import_reply_restriction from reviews_app;
    grant execute on function public.import_reply_reference(uuid,text,text),
      public.import_reply_permission(bytea,text,text,bytea) to reviews_app;
  end if;
end $$;
