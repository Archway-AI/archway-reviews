SET LOCAL lock_timeout = '5s';

-- Wave 2 wiring: SMS review source, community Q&A answers, and MP4 URLs in the product page bundle.

-- 1. Reviews collected through an SMS request link -------------------------------------------------
-- Each migration runs in one transaction, and a new enum value cannot be used before that
-- transaction commits, so nothing below refers to 'request_sms'.

ALTER TYPE public.review_source ADD VALUE IF NOT EXISTS 'request_sms';

-- 2. Community answers imported from Yotpo ---------------------------------------------------------

ALTER TABLE public.product_answer DROP CONSTRAINT product_answer_author_kind_check;
ALTER TABLE public.product_answer ADD CONSTRAINT product_answer_author_kind_check
  CHECK (author_kind = ANY (ARRAY['merchant'::text, 'verified_buyer'::text, 'community'::text])) NOT VALID;
-- 0073 validates this check in its own transaction, under a lock that lets writes continue.

-- 3. The product page bundle carries each ready video's MP4 URL ------------------------------------
-- The default product page then stays one statement even when it shows a processed video.

CREATE OR REPLACE FUNCTION public.fetch_product_page_bundle(p_tenant_id uuid, p_product_id text, p_after_submitted_at timestamp with time zone, p_after_id uuid, p_limit integer, p_language text) RETURNS TABLE(reviews jsonb, histogram integer[])
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    SET plan_cache_mode TO 'force_generic_plan'
    AS $$
declare
  v_outer_tenant uuid := public.archway_tenant_id();
  v_after_submitted_at timestamptz := coalesce(p_after_submitted_at, 'infinity'::timestamptz);
  v_after_id uuid := coalesce(p_after_id, 'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid);
  v_active boolean;
begin
  if p_tenant_id is null or (v_outer_tenant is not null and v_outer_tenant <> p_tenant_id) then
    raise exception 'tenant_scope_mismatch' using errcode = '42501';
  end if;
  if v_outer_tenant is null then
    perform set_config('app.workspace_id', p_tenant_id::text, true);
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
               'playbackUrl', va.playback_url, 'posterUrl', va.poster_url, 'durationMs', va.duration_ms,
               'mp4Url', m.mp4_url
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
         from public.review_card_attribute a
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
  if v_outer_tenant is null then
    perform set_config('app.workspace_id', '', true);
  end if;
exception when others then
  raise;
end;
$$;
