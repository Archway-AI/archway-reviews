-- Shopper helpfulness votes, shopper abuse reports, and indexes for filtered public reads.
--
-- 1. A vote and a report name the shopper only by a keyed HMAC of their address and user agent,
--    under a key derived for the tenant. No address is stored. The primary or unique key makes a
--    repeated vote or report a no-op.
-- 2. `review_helpfulness_summary` holds each review's vote counts. A row trigger on the votes keeps
--    it exact, so `review` and its immutability triggers stay untouched.
-- 3. A report never changes a review's state. `review_abuse_alert` records, once per review, that
--    the reports reached the threshold, so the moderation webhook is sent once.
-- 4. Every new table is FORCE ROW LEVEL SECURITY, keyed by tenant, and emptied when its review is
--    erased.

create table review_helpfulness_vote (
  tenant_id uuid not null references tenant (id) on delete cascade,
  review_id uuid not null,
  voter_hmac text not null check (voter_hmac ~ '^[0-9a-f]{64}$'),
  vote text not null check (vote in ('yes', 'no')),
  created_at timestamptz not null,
  updated_at timestamptz not null,
  primary key (tenant_id, review_id, voter_hmac),
  foreign key (tenant_id, review_id) references review (tenant_id, id) on delete cascade
);

create table review_helpfulness_summary (
  tenant_id uuid not null references tenant (id) on delete cascade,
  review_id uuid not null,
  yes_count int not null default 0 check (yes_count >= 0),
  no_count int not null default 0 check (no_count >= 0),
  primary key (tenant_id, review_id),
  foreign key (tenant_id, review_id) references review (tenant_id, id) on delete cascade
);

create table review_abuse_report (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenant (id) on delete cascade,
  review_id uuid not null,
  reporter_hmac text not null check (reporter_hmac ~ '^[0-9a-f]{64}$'),
  reason text not null check (reason in ('spam', 'abusive', 'personal_info', 'fake', 'unrelated')),
  note text check (note is null or char_length(note) between 1 and 500),
  created_at timestamptz not null,
  unique (tenant_id, review_id, reporter_hmac),
  foreign key (tenant_id, review_id) references review (tenant_id, id) on delete cascade
);

-- `id` names the alert in its webhook event id, so a delivery log never names the review.
create table review_abuse_alert (
  id uuid not null default gen_random_uuid() unique,
  tenant_id uuid not null references tenant (id) on delete cascade,
  review_id uuid not null,
  report_count int not null check (report_count >= 1),
  threshold int not null check (threshold >= 1),
  triggered_at timestamptz not null,
  primary key (tenant_id, review_id),
  foreign key (tenant_id, review_id) references review (tenant_id, id) on delete cascade
);

alter table review_helpfulness_vote enable row level security;
alter table review_helpfulness_vote force row level security;
create policy review_helpfulness_vote_tenant_isolation on review_helpfulness_vote
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

alter table review_helpfulness_summary enable row level security;
alter table review_helpfulness_summary force row level security;
create policy review_helpfulness_summary_tenant_isolation on review_helpfulness_summary
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

alter table review_abuse_report enable row level security;
alter table review_abuse_report force row level security;
create policy review_abuse_report_tenant_isolation on review_abuse_report
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

alter table review_abuse_alert enable row level security;
alter table review_abuse_alert force row level security;
create policy review_abuse_alert_tenant_isolation on review_abuse_alert
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

-- Each vote row change moves the counts by its own difference. A delete only lowers an existing
-- row, so deleting the summary before the votes leaves no row behind.
create function public.reviews_helpfulness_vote_count()
returns trigger
language plpgsql
security invoker
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_yes int := 0;
  v_no int := 0;
begin
  if tg_op in ('INSERT', 'UPDATE') then
    v_yes := v_yes + (new.vote = 'yes')::int;
    v_no := v_no + (new.vote = 'no')::int;
  end if;
  if tg_op in ('UPDATE', 'DELETE') then
    v_yes := v_yes - (old.vote = 'yes')::int;
    v_no := v_no - (old.vote = 'no')::int;
  end if;
  if v_yes = 0 and v_no = 0 then
    return null;
  end if;
  if tg_op = 'DELETE' then
    update public.review_helpfulness_summary
    set yes_count = greatest(yes_count + v_yes, 0), no_count = greatest(no_count + v_no, 0)
    where tenant_id = old.tenant_id and review_id = old.review_id;
  else
    insert into public.review_helpfulness_summary as s (tenant_id, review_id, yes_count, no_count)
    values (new.tenant_id, new.review_id, greatest(v_yes, 0), greatest(v_no, 0))
    on conflict (tenant_id, review_id) do update
      set yes_count = greatest(s.yes_count + v_yes, 0), no_count = greatest(s.no_count + v_no, 0);
  end if;
  return null;
end;
$$;
revoke all on function public.reviews_helpfulness_vote_count() from public;

create trigger review_helpfulness_vote_count
  after insert or update of vote or delete on public.review_helpfulness_vote
  for each row execute function public.reviews_helpfulness_vote_count();

-- An erased review keeps no vote, report or alert, whichever release erases it.
create function public.reviews_review_erased_clear_shopper_signals()
returns trigger
language plpgsql
security invoker
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if new.state = 'erased' or new.scrubbed_at is not null then
    delete from public.review_helpfulness_vote where tenant_id = new.tenant_id and review_id = new.id;
    delete from public.review_helpfulness_summary where tenant_id = new.tenant_id and review_id = new.id;
    delete from public.review_abuse_report where tenant_id = new.tenant_id and review_id = new.id;
    delete from public.review_abuse_alert where tenant_id = new.tenant_id and review_id = new.id;
  end if;
  return null;
end;
$$;
revoke all on function public.reviews_review_erased_clear_shopper_signals() from public;

create trigger review_erased_clear_shopper_signals
  after update of state, scrubbed_at on public.review
  for each row execute function public.reviews_review_erased_clear_shopper_signals();

-- Filtered public reads. `q` matches word prefixes in the published revision's title and body;
-- the query repeats this expression exactly so the planner can use the index. The feed reads a
-- tenant's newest published reviews across products and the store. A rating filter or rating
-- sort on one product reads its rating, then newest first.
create index review_revision_search on review_revision
  using gin (to_tsvector('simple'::regconfig, coalesce(title, '') || ' ' || coalesce(body, '')));

create index review_published_feed
  on review (tenant_id, submitted_at desc, id desc)
  where state = 'published';

create index review_published_product_rating
  on review (tenant_id, product_id, published_rating, submitted_at desc, id desc)
  where state = 'published' and subject_kind = 'product';

-- The product page bundle gains each review's vote counts and attributes. The signature, the
-- order and the summary are unchanged.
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
           'media', med.media,
           'helpfulYesCount', coalesce(hs.yes_count, 0),
           'helpfulNoCount', coalesce(hs.no_count, 0),
           'attributes', attr.attributes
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
       ) med on true
       left join public.review_helpfulness_summary hs
         on hs.tenant_id = p_tenant_id and hs.review_id = p.id
       left join lateral (
         select coalesce(
           jsonb_agg(
             jsonb_build_object(
               'key', a.attribute_key,
               'label', a.attribute_label,
               'valueText', a.value_text,
               'numericScale', a.numeric_scale
             )
             order by a.attribute_key
           ),
           '[]'::jsonb
         ) as attributes
         from public.review_attribute a
         where a.tenant_id = p_tenant_id and a.review_id = p.id
       ) attr on true),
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

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'reviews_app') then
    grant select, insert, update, delete on
      public.review_helpfulness_vote, public.review_helpfulness_summary,
      public.review_abuse_report, public.review_abuse_alert
      to reviews_app;
    revoke update on public.review_abuse_report, public.review_abuse_alert from reviews_app;
  end if;
end;
$$;
