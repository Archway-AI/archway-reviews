-- The composite reference ties the asset to the media's tenant and review in one check.
create unique index review_media_video_asset_parent
  on public.review_media (tenant_id, review_id, id);

create table public.review_media_video_asset (
  media_id uuid primary key,
  tenant_id uuid not null references public.tenant (id),
  review_id uuid not null references public.review (id),
  provider text not null check (provider in ('cloudflare_stream', 'mux')),
  external_asset_id text check (external_asset_id is null or length(external_asset_id) between 1 and 255),
  external_upload_id text check (external_upload_id is null or length(external_upload_id) between 1 and 255),
  status text not null check (status in ('queued', 'processing', 'ready', 'failed', 'deleted')),
  playback_url text,
  poster_url text,
  duration_ms int check (duration_ms between 0 and 600000),
  last_error text,
  created_at timestamptz not null,
  updated_at timestamptz not null,
  deleted_at timestamptz,
  unique (provider, external_asset_id),
  unique (provider, external_upload_id),
  foreign key (tenant_id, review_id, media_id)
    references public.review_media (tenant_id, review_id, id) on delete cascade,
  constraint video_asset_has_provider_reference check (
    (external_asset_id is not null or external_upload_id is not null)
    and (status <> 'ready' or external_asset_id is not null)
  ),
  -- The webhook parser also validates the URL host against the domain SSRF rules.
  constraint video_asset_ready_has_https_urls check (
    status <> 'ready' or (
      playback_url is not null and poster_url is not null
      and playback_url ~ '^https://[^/?#@[:space:][:cntrl:]]+([/?#]|$)'
      and poster_url ~ '^https://[^/?#@[:space:][:cntrl:]]+([/?#]|$)'
      and playback_url !~ '[[:space:][:cntrl:]]' and strpos(playback_url, chr(92)) = 0
      and poster_url !~ '[[:space:][:cntrl:]]' and strpos(poster_url, chr(92)) = 0
    )
  ),
  constraint video_asset_deleted_is_scrubbed check (
    (status = 'deleted') = (deleted_at is not null)
    and (status <> 'deleted' or (playback_url is null and poster_url is null))
  )
);

create index video_asset_tenant_review on public.review_media_video_asset (tenant_id, review_id);
create index video_asset_tenant_processing on public.review_media_video_asset (tenant_id, status)
  where status in ('queued', 'processing');

alter table public.review_media_video_asset enable row level security;
alter table public.review_media_video_asset force row level security;
create policy video_asset_tenant_isolation on public.review_media_video_asset
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

create table public.review_media_video_cleanup (
  id uuid primary key,
  tenant_id uuid not null references public.tenant (id),
  provider text not null check (provider in ('cloudflare_stream', 'mux')),
  ref_kind text not null check (ref_kind in ('asset', 'upload')),
  external_ref_id text not null check (length(external_ref_id) between 1 and 255),
  attempts int not null default 0 check (attempts >= 0),
  next_attempt_at timestamptz not null,
  last_error text,
  created_at timestamptz not null,
  completed_at timestamptz,
  unique (tenant_id, provider, ref_kind, external_ref_id)
);

create index video_cleanup_due on public.review_media_video_cleanup (tenant_id, next_attempt_at)
  where completed_at is null;

alter table public.review_media_video_cleanup enable row level security;
alter table public.review_media_video_cleanup force row level security;
create policy video_cleanup_tenant_isolation on public.review_media_video_cleanup
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

-- GDPR finalization cascades from review_media. Preserve the provider reference until deletion.
create function public.queue_deleted_video_reference()
returns trigger
language plpgsql
set search_path = pg_catalog, public, pg_temp
as $$
begin
  insert into public.review_media_video_cleanup
    (id, tenant_id, provider, ref_kind, external_ref_id, next_attempt_at, created_at)
  values (
    gen_random_uuid(), old.tenant_id, old.provider,
    case when old.external_asset_id is not null then 'asset' else 'upload' end,
    coalesce(old.external_asset_id, old.external_upload_id),
    statement_timestamp(), statement_timestamp()
  )
  on conflict (tenant_id, provider, ref_kind, external_ref_id) do update
    set completed_at = null, attempts = 0, last_error = null,
        next_attempt_at = excluded.next_attempt_at;
  return old;
end;
$$;

create trigger video_asset_queue_cleanup after delete on public.review_media_video_asset
  for each row when (old.status <> 'deleted') execute function public.queue_deleted_video_reference();

-- As with resolve_feed_token, the migration owner needs BYPASSRLS (or superuser).
create function public.resolve_video_asset_tenant(p_provider text, p_external_asset_id text)
returns table (tenant_id uuid, media_id uuid, review_id uuid, live boolean)
language sql
stable
security definer
set search_path = pg_catalog, public, pg_temp
set row_security = off
as $$
  select a.tenant_id, a.media_id, a.review_id, a.status <> 'deleted' and r.state <> 'erased'
  from public.review_media_video_asset a
  join public.review r on r.tenant_id = a.tenant_id and r.id = a.review_id
  where a.provider = p_provider and a.external_asset_id = p_external_asset_id;
$$;

revoke all on function public.resolve_video_asset_tenant(text, text) from public;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'reviews_app') then
    grant execute on function public.resolve_video_asset_tenant(text, text) to reviews_app;
    grant select, insert, update, delete on public.review_media_video_asset to reviews_app;
    grant select, insert, update on public.review_media_video_cleanup to reviews_app;
  end if;
end;
$$;
