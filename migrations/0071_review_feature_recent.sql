SET LOCAL lock_timeout = '5s';

-- Run scans after the short ALTER TABLE transaction in 0070 has committed.
alter table public.review validate constraint review_feature_is_published;
create index if not exists review_feature_recent
  on public.review (tenant_id, featured_generation, submitted_at desc, id desc)
  where featured_revision is not null and state = 'published';

-- A concurrent prebuild must be valid and match the intended partial index.
do $$
begin
  if not exists (
    select 1 from pg_index i
    where i.indrelid = 'public.review'::regclass
      and i.indexrelid = 'public.review_feature_recent'::regclass
      and i.indisvalid and i.indisready
      and pg_get_indexdef(i.indexrelid) =
        'CREATE INDEX review_feature_recent ON public.review USING btree (tenant_id, featured_generation, submitted_at DESC, id DESC) WHERE ((featured_revision IS NOT NULL) AND (state = ''published''::publication_state))'
  ) then
    raise exception 'review_feature_recent is incomplete or incompatible';
  end if;
end $$;
