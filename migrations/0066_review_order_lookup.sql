-- A manual or pending reward may belong to any source, including a review
-- awaiting final erasure. The signed-link uniqueness index excludes those rows.
-- Order IDs are unbounded. Use a fixed-size PostgreSQL hash index for equality.
-- Both queries check the full order ID and tenant under row-level security.
-- Large installations can prebuild this exact index concurrently before migration.
create index if not exists review_order_lookup on public.review using hash (order_id)
  where order_id is not null;

-- IF NOT EXISTS alone would accept a failed concurrent build or a name collision.
do $$
begin
  if not exists (
    select 1 from pg_index i
    join pg_class c on c.oid = i.indexrelid
    join pg_am a on a.oid = c.relam
    join pg_opclass op on op.oid = i.indclass[0]
    join pg_attribute col on col.attrelid = i.indrelid and col.attnum = i.indkey[0]
    where i.indrelid = 'public.review'::regclass
      and i.indexrelid = 'public.review_order_lookup'::regclass
      and i.indisvalid and i.indisready and not i.indisunique
      and a.amname = 'hash' and i.indnatts = 1 and i.indnkeyatts = 1
      and col.attname = 'order_id' and col.attcollation = i.indcollation[0]
      and op.opcdefault and op.opcintype = col.atttypid
      and pg_get_expr(i.indpred, i.indrelid, true) = 'order_id IS NOT NULL'
  ) then
    raise exception 'review_order_lookup is incomplete or incompatible';
  end if;
end $$;
