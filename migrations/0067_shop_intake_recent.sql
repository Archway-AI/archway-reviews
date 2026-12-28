-- Large installations can build this exact index concurrently before applying
-- the migration. Only Shop receipts contribute entries, including failures.
create index if not exists shop_intake_recent
  on public.import_batch (tenant_id, created_at desc, id) where source = 'shop_app';

-- A failed concurrent build can leave a same-named index behind.
do $$
begin
  if not exists (
    select 1 from pg_index i
    where i.indrelid = 'public.import_batch'::regclass
      and i.indexrelid = 'public.shop_intake_recent'::regclass
      and i.indisvalid and i.indisready
      and pg_get_indexdef(i.indexrelid) =
        'CREATE INDEX shop_intake_recent ON public.import_batch USING btree (tenant_id, created_at DESC, id) WHERE (source = ''shop_app''::text)'
  ) then
    raise exception 'shop_intake_recent is incomplete or incompatible';
  end if;
end $$;
