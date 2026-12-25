-- Wave 2-A: review languages and cached AI review translations.
--
-- 1. `review.language` holds a 2-letter ISO 639-1 code or null. Old values are normalized first;
--    the check is NOT VALID so adding it takes no long lock, and every later write is checked.
-- 2. `review_translation` caches one machine translation per review revision and target locale,
--    so a review is translated at most once per (review, revision, locale). It is tenant data:
--    ENABLE + FORCE row level security, cascades with the review and its revision, cleared by a
--    trigger when the review is erased or scrubbed, and deleted with the tenant on `shop/redact`.
-- 3. A 6-argument `fetch_product_page_bundle` adds the optional language filter and returns each
--    review's published revision, with the vote counts and attributes 0036 added. The 5-argument version stays as it is, so processes of the
--    previous release keep working during a rolling upgrade.
-- 4. `review_translation_lease` lets one app instance at a time call the model for a cache key,
--    without holding a database connection during the call. Tenant data like the cache, cleared
--    by the same trigger when the review is erased or scrubbed, and deleted on `shop/redact`.

-- A NOT VALID check still applies to every later update of a row. No earlier release wrote a
-- language from its own routes, but `submitReview` stored any string a caller passed. Reduce such
-- values to their 2-letter language ("en-US" -> "en") or null first, as 0029 does for names, so
-- moderation and erasure of those reviews keep working.
update public.review
set language = case
  when language ~* '^\s*[a-z]{2}([-_][a-z0-9]{1,8})*\s*$' then lower(left(btrim(language), 2))
  else null
end
where language is not null and language !~ '^[a-z]{2}$';

alter table public.review
  add constraint review_language_iso639_1 check (language is null or language ~ '^[a-z]{2}$') not valid;

create index if not exists review_published_language
  on public.review (tenant_id, product_id, language, submitted_at desc, id desc)
  where state = 'published' and language is not null;

create table public.review_translation (
  tenant_id uuid not null references public.tenant (id) on delete cascade,
  review_id uuid not null,
  revision_n int not null,
  target_lang text not null,
  source_lang text not null,
  title_translated text,
  body_translated text not null,
  provider text not null,
  created_at timestamptz not null default now(),
  primary key (tenant_id, review_id, revision_n, target_lang),
  foreign key (tenant_id, review_id) references public.review (tenant_id, id) on delete cascade,
  foreign key (review_id, revision_n) references public.review_revision (review_id, n) on delete cascade,
  constraint review_translation_target_lang check (target_lang in (
    'en', 'es', 'fr', 'de', 'it', 'pt', 'nl', 'sv', 'da', 'no', 'fi', 'pl', 'ja', 'ko', 'zh', 'ar', 'he', 'tr'
  )),
  constraint review_translation_source_lang check (source_lang ~ '^[a-z]{2}$'),
  constraint review_translation_distinct_langs check (source_lang <> target_lang),
  constraint review_translation_body_length check (char_length(body_translated) between 1 and 20000),
  constraint review_translation_title_length check (
    title_translated is null or char_length(title_translated) between 1 and 1000
  ),
  constraint review_translation_provider check (char_length(provider) between 1 and 200)
);

alter table public.review_translation enable row level security;
alter table public.review_translation force row level security;
create policy review_translation_tenant_isolation on public.review_translation
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

-- One model call per cache key across every app instance. A worker claims the lease in one short
-- transaction and commits, calls the model with no connection held, then saves in a new short
-- transaction only while `owner_token` is still its own. A holder that dies leaves the lease to
-- expire at `expires_at` (database clock); the next worker then takes it over.
create table public.review_translation_lease (
  tenant_id uuid not null references public.tenant (id) on delete cascade,
  review_id uuid not null,
  revision_n int not null,
  target_lang text not null,
  owner_token uuid not null,
  expires_at timestamptz not null,
  primary key (tenant_id, review_id, revision_n, target_lang)
);

alter table public.review_translation_lease enable row level security;
alter table public.review_translation_lease force row level security;
create policy review_translation_lease_tenant_isolation on public.review_translation_lease
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

-- An erased or scrubbed review keeps no translation and no lease, whichever release erases it.
create function public.reviews_review_erased_clear_translations()
returns trigger
language plpgsql
security invoker
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if new.state = 'erased' or new.scrubbed_at is not null then
    delete from public.review_translation where tenant_id = new.tenant_id and review_id = new.id;
    delete from public.review_translation_lease where tenant_id = new.tenant_id and review_id = new.id;
  end if;
  return null;
end;
$$;
revoke all on function public.reviews_review_erased_clear_translations() from public;

create trigger review_erased_clear_translations
  after update of state, scrubbed_at on public.review
  for each row execute function public.reviews_review_erased_clear_translations();

create function public.fetch_product_page_bundle(
  p_tenant_id uuid,
  p_product_id text,
  p_after_submitted_at timestamptz,
  p_after_id uuid,
  p_limit int,
  p_language text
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
      r.affiliation, r.incentive, r.language, r.submitted_at, r.published_revision
    from public.review r
    join public.review_revision v on v.review_id = r.id and v.n = r.published_revision
    where v_active
      and r.tenant_id = p_tenant_id
      and r.state = 'published'
      and r.subject_kind = 'product'
      and r.product_id = p_product_id
      and (p_language is null or r.language = p_language)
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
           'revision', p.published_revision,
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

revoke all on function
  public.fetch_product_page_bundle(uuid, text, timestamptz, uuid, int, text)
  from public;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'reviews_app') then
    grant select, insert, update, delete on public.review_translation to reviews_app;
    grant select, insert, update, delete on public.review_translation_lease to reviews_app;
    grant execute on function
      public.fetch_product_page_bundle(uuid, text, timestamptz, uuid, int, text)
      to reviews_app;
  end if;
end;
$$;
