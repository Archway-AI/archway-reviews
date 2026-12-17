-- The composite reference ties the asset to the media's tenant and review in one check.
create unique index review_media_video_asset_parent
  on public.review_media (tenant_id, review_id, id);

create table public.review_media_video_asset (
  media_id uuid primary key,
  tenant_id uuid not null references public.tenant (id),
  review_id uuid not null references public.review (id),
  provider text not null check (provider in ('cloudflare_stream', 'mux')),
  external_asset_id text not null check (length(external_asset_id) between 1 and 255),
  status text not null check (status in ('queued', 'processing', 'ready', 'failed', 'deleted')),
  playback_url text,
  poster_url text,
  duration_ms int check (duration_ms between 0 and 600000),
  last_error text,
  created_at timestamptz not null,
  updated_at timestamptz not null,
  deleted_at timestamptz,
  unique (provider, external_asset_id),
  foreign key (tenant_id, review_id, media_id)
    references public.review_media (tenant_id, review_id, id) on delete cascade,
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

-- As with resolve_feed_token, the migration owner needs BYPASSRLS (or superuser).
create function public.resolve_video_asset_tenant(p_provider text, p_external_asset_id text)
returns table (tenant_id uuid, media_id uuid, review_id uuid)
language sql
stable
security definer
set search_path = pg_catalog, public, pg_temp
set row_security = off
as $$
  select a.tenant_id, a.media_id, a.review_id
  from public.review_media_video_asset a
  where a.provider = p_provider and a.external_asset_id = p_external_asset_id;
$$;

revoke all on function public.resolve_video_asset_tenant(text, text) from public;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'reviews_app') then
    grant execute on function public.resolve_video_asset_tenant(text, text) to reviews_app;
    grant select, insert, update, delete on public.review_media_video_asset to reviews_app;
  end if;
end;
$$;
