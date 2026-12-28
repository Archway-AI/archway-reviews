SET LOCAL lock_timeout = '5s';

-- Large installations can build this exact index concurrently before applying
-- the migration. Keep integration_delivery_log for reads across all connectors.
create index if not exists integration_delivery_connector_log
  on public.integration_delivery (tenant_id, connector_kind, created_at desc, id desc);

-- A failed concurrent build can leave a same-named index behind.
do $$
begin
  if not exists (
    select 1 from pg_index i
    where i.indrelid = 'public.integration_delivery'::regclass
      and i.indexrelid = 'public.integration_delivery_connector_log'::regclass
      and i.indisvalid and i.indisready
      and pg_get_indexdef(i.indexrelid) =
        'CREATE INDEX integration_delivery_connector_log ON public.integration_delivery USING btree (tenant_id, connector_kind, created_at DESC, id DESC)'
  ) then
    raise exception 'integration_delivery_connector_log is incomplete or incompatible';
  end if;
end $$;
