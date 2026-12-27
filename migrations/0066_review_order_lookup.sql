-- A manual or pending reward may belong to any source, including a review
-- awaiting final erasure. The signed-link uniqueness index excludes those rows.
-- Large installations can prebuild this exact index concurrently before migration.
create index if not exists review_order_lookup on public.review (tenant_id, order_id)
  where order_id is not null;

-- IF NOT EXISTS alone would accept a failed concurrent build or a name collision.
do $$
begin
  if not exists (
    select 1 from pg_index i
    join pg_class c on c.oid = i.indexrelid
    join pg_am a on a.oid = c.relam
    where i.indrelid = 'public.review'::regclass
      and i.indexrelid = 'public.review_order_lookup'::regclass
      and i.indisvalid and i.indisready and not i.indisunique
      and a.amname = 'btree' and i.indnatts = 2 and i.indnkeyatts = 2
      and pg_get_indexdef(i.indexrelid, 1, true) = 'tenant_id'
      and pg_get_indexdef(i.indexrelid, 2, true) = 'order_id'
      and pg_get_expr(i.indpred, i.indrelid, true) = 'order_id IS NOT NULL'
  ) then
    raise exception 'review_order_lookup is incomplete or incompatible';
  end if;
end $$;
