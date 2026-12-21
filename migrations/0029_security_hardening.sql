-- Security hardening: bounded Q&A answers, active-tenant product page bundle, active-owner share
-- reads, a length cap on review display names, and a per-product Shop App sync lease.

create or replace function public.fetch_product_page_bundle(
  p_tenant_id uuid,
  p_product_id text,
  p_after_submitted_at timestamptz,
  p_after_id uuid,
  p_limit int
)
returns table (reviews jsonb, histogram int[])
language plpgsql
volatile
security invoker
set search_path = pg_catalog, public, pg_temp
set plan_cache_mode = force_generic_plan
as $$
declare
  v_prev_tenant text := coalesce(current_setting('app.tenant_id', true), '');
  v_after_submitted_at timestamptz := coalesce(p_after_submitted_at, 'infinity'::timestamptz);
  v_after_id uuid := coalesce(p_after_id, 'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid);
  v_active boolean;
begin
  if p_tenant_id is null or (v_prev_tenant <> '' and v_prev_tenant::uuid <> p_tenant_id) then
    raise exception 'tenant_scope_mismatch' using errcode = '42501';
  end if;
  if v_prev_tenant = '' then
    perform set_config('app.tenant_id', p_tenant_id::text, true);
  end if;
  select exists (
    select 1 from public.tenant t
    where t.id = p_tenant_id
      and t.uninstalled_at is null and t.redact_requested_at is null and t.redacted_at is null
  ) into v_active;
  return query
  with page as (
    select r.id, r.subject_kind, r.product_id, v.rating, v.title, v.body,
      r.author_display_name, (r.app_verification_status = 'verified_buyer') as verified,
      r.affiliation, r.incentive, r.language, r.submitted_at
    from public.review r
    join public.review_revision v on v.review_id = r.id and v.n = r.published_revision
    where v_active
      and r.tenant_id = p_tenant_id
      and r.state = 'published'
      and r.subject_kind = 'product'
      and r.product_id = p_product_id
      and (r.submitted_at, r.id) < (v_after_submitted_at, v_after_id)
    order by r.submitted_at desc, r.id desc
    limit p_limit
  )
  select
    coalesce(
      (select jsonb_agg(
         jsonb_build_object(
           'id', p.id,
           'subjectKind', p.subject_kind,
           'productId', p.product_id,
           'rating', p.rating,
           'title', p.title,
           'body', p.body,
           'authorName', p.author_display_name,
           'verified', p.verified,
           'affiliation', p.affiliation,
           'incentive', p.incentive,
           'language', p.language,
           'submittedAt', to_char(p.submitted_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
           'replies', rpl.replies,
           'media', med.media
         )
         order by p.submitted_at desc, p.id desc
       )
       from page p
       left join lateral (
         select coalesce(
           jsonb_agg(
             jsonb_build_object(
               'body', rp.body,
               'postedAt', to_char(rp.posted_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
             )
             order by rp.posted_at, rp.id
           ),
           '[]'::jsonb
         ) as replies
         from public.reply rp
         where rp.review_id = p.id and rp.shown_on_site
       ) rpl on true
       left join lateral (
         select coalesce(
           jsonb_agg(
             jsonb_build_object('id', m.id, 'kind', m.kind, 'width', m.width, 'height', m.height)
             || case when va.media_id is null then '{}'::jsonb else jsonb_strip_nulls(jsonb_build_object(
               'playbackUrl', va.playback_url, 'posterUrl', va.poster_url, 'durationMs', va.duration_ms
             )) end
             order by m.id
           ),
           '[]'::jsonb
         ) as media
         from public.review_media m
         left join public.review_media_video_asset va
           on va.tenant_id = m.tenant_id and va.media_id = m.id
           and m.kind = 'video' and va.status = 'ready'
         where m.review_id = p.id and m.status = 'published'
       ) med on true),
      '[]'::jsonb
    ),
    coalesce(
      (select s.histogram
       from public.product_rating_summary s
       where v_active and s.tenant_id = p_tenant_id and s.product_id = p_product_id),
      '{0,0,0,0,0}'::int[]
    );
  if v_prev_tenant = '' then
    perform set_config('app.tenant_id', '', true);
  end if;
end;
$$;

create or replace function public.fetch_published_questions(
  p_tenant_id uuid,
  p_product_id text,
  p_limit int,
  p_offset int
)
returns table (
  id uuid,
  "productId" text,
  body text,
  "authorDisplayName" text,
  state text,
  "submittedAt" timestamptz,
  "publishedAt" timestamptz,
  answers jsonb
)
language plpgsql
volatile
security invoker
set search_path = pg_catalog, public, pg_temp
set plan_cache_mode = force_generic_plan
as $$
declare
  v_prev_tenant text := coalesce(current_setting('app.tenant_id', true), '');
begin
  if p_tenant_id is null or (v_prev_tenant <> '' and v_prev_tenant::uuid <> p_tenant_id) then
    raise exception 'tenant_scope_mismatch' using errcode = '42501';
  end if;
  if v_prev_tenant = '' then
    perform set_config('app.tenant_id', p_tenant_id::text, true);
  end if;
  return query
  select q.id, q.product_id, q.body, q.author_display_name, q.state::text, q.submitted_at,
    q.published_at,
    (select coalesce(
       jsonb_agg(
         jsonb_build_object(
           'id', a.id, 'authorKind', a.author_kind, 'authorDisplayName', a.author_display_name,
           'body', a.body, 'createdAt', a.created_at
         )
         order by a.created_at, a.id
       ),
       '[]'::jsonb
     )
     from (
       select a2.id, a2.author_kind, a2.author_display_name, a2.body, a2.created_at
       from public.product_answer a2
       where a2.tenant_id = q.tenant_id and a2.question_id = q.id and a2.state = 'published'
       order by a2.created_at, a2.id
       limit 50
     ) a)
  from public.product_question q
  where q.tenant_id = p_tenant_id and q.product_id = p_product_id and q.state = 'published'
  order by q.submitted_at desc, q.id
  limit p_limit offset p_offset;
  if v_prev_tenant = '' then
    perform set_config('app.tenant_id', '', true);
  end if;
end;
$$;

-- A share from an uninstalled or redacted owner stops feeding the target store.
drop policy if exists product_review_group_share_target_read on public.product_review_group;
create policy product_review_group_share_target_read on public.product_review_group
  for select
  using (
    exists (
      select 1 from public.product_review_group_share s
      join public.tenant ot
        on ot.id = s.owner_tenant_id
       and ot.uninstalled_at is null and ot.redact_requested_at is null and ot.redacted_at is null
      where s.owner_tenant_id = product_review_group.tenant_id
        and s.group_id = product_review_group.id
        and s.target_tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
        and s.status = 'accepted'
    )
  );

drop policy if exists product_review_group_member_share_target_read on public.product_review_group_member;
create policy product_review_group_member_share_target_read on public.product_review_group_member
  for select
  using (
    exists (
      select 1 from public.product_review_group_share s
      join public.tenant ot
        on ot.id = s.owner_tenant_id
       and ot.uninstalled_at is null and ot.redact_requested_at is null and ot.redacted_at is null
      where s.owner_tenant_id = product_review_group_member.tenant_id
        and s.group_id = product_review_group_member.group_id
        and s.target_tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
        and s.status = 'accepted'
    )
  );

-- A NOT VALID check still applies to every later update of a row, so an overlength name stored
-- before this migration would block moderation and erasure of its review. Trim those names first.
update public.review
set author_display_name = nullif(btrim(left(btrim(author_display_name), 100)), '')
where char_length(author_display_name) > 100;

alter table public.review drop constraint if exists review_author_display_name_len;
alter table public.review
  add constraint review_author_display_name_len
  check (author_display_name is null or char_length(author_display_name) <= 100) not valid;

-- One Shop App metafield write per product at a time, across every worker. A holder that dies
-- leaves the lease to expire at `leased_until`.
create table if not exists public.shop_app_sync_lease (
  tenant_id uuid not null references public.tenant (id) on delete cascade,
  product_id text not null,
  lease_token uuid,
  leased_until timestamptz,
  updated_at timestamptz not null default now(),
  primary key (tenant_id, product_id)
);
alter table public.shop_app_sync_lease enable row level security;
alter table public.shop_app_sync_lease force row level security;
drop policy if exists shop_app_sync_lease_tenant_isolation on public.shop_app_sync_lease;
create policy shop_app_sync_lease_tenant_isolation on public.shop_app_sync_lease
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
