-- Grants for the application role, reviews_app. Run as the owner after every `pnpm migrate`.
-- Safe to repeat. Create the role before the first migration (docs/pilot-cutover-runbook.md).
do $$
declare
  t text;
begin
  execute format('grant connect on database %I to reviews_app', current_database());
  grant usage on schema public to reviews_app;
  grant usage, select on all sequences in schema public to reviews_app;
  grant select, insert, update on all tables in schema public to reviews_app;
  -- The app queues provider video deletions in review_media_video_cleanup and must never drop
  -- one, so it gets no delete there. The revokes repair a database that had a blanket grant.
  for t in
    select tablename from pg_tables
    where schemaname = 'public'
      and tablename not in (
        'config_apply_receipt',
        'review_media_video_cleanup',
        'review_affiliation_change',
        'review_affiliation_command',
        'schema_migrations'
      )
  loop
    execute format('grant delete on public.%I to reviews_app', t);
  end loop;
  revoke delete on public.review_media_video_cleanup from reviews_app;
  revoke delete on public.review_affiliation_change from reviews_app;
  revoke update, delete on public.review_affiliation_command from reviews_app;
  revoke update, delete on public.config_apply_receipt from reviews_app;
  -- The migration ledger belongs to the owner. The app may read it and must never rewrite it.
  revoke insert, update, delete on public.schema_migrations from reviews_app;
  -- The tenant lookups that run before a tenant is known.
  grant execute on function
    public.resolve_feed_token(text, text, timestamptz),
    public.resolve_installed_commerce_tenant(text, uuid),
    public.resolve_video_asset_tenant(text, text)
    to reviews_app;
end $$;
