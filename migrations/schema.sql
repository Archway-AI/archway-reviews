SET statement_timeout = 0;
SET lock_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

CREATE TYPE public.affiliation_kind AS ENUM (
    'none',
    'employee',
    'affiliated'
);

CREATE TYPE public.collection_method AS ENUM (
    'post_fulfillment',
    'unsolicited'
);

CREATE TYPE public.decision_action AS ENUM (
    'publish',
    'reject',
    'unpublish',
    'revert'
);

CREATE TYPE public.decision_actor_kind AS ENUM (
    'person',
    'rule',
    'import'
);

CREATE TYPE public.decision_scope AS ENUM (
    'review',
    'revision'
);

CREATE TYPE public.feed_state AS ENUM (
    'not_sent',
    'sent',
    'sent_as_spam',
    'withdrawn'
);

CREATE TYPE public.flag_check AS ENUM (
    'profanity',
    'personal_info',
    'spam_links',
    'duplicate'
);

CREATE TYPE public.flag_status AS ENUM (
    'open',
    'cleared',
    'upheld'
);

CREATE TYPE public.host_kind AS ENUM (
    'shopify',
    'commerce'
);

CREATE TYPE public.import_batch_status AS ENUM (
    'running',
    'failed',
    'completed'
);

CREATE TYPE public.media_kind AS ENUM (
    'image',
    'video'
);

CREATE TYPE public.media_status AS ENUM (
    'pending',
    'published',
    'rejected'
);

CREATE TYPE public.outbox_kind AS ENUM (
    'rewrite_widget_metafield',
    'sync_rating',
    'purge_cdn',
    'revalidate_storefront'
);

CREATE TYPE public.publication_state AS ENUM (
    'received',
    'pending',
    'published',
    'rejected',
    'unpublished',
    'erased'
);

CREATE TYPE public.rejection_reason AS ENUM (
    'personal_info',
    'abusive_or_obscene',
    'unrelated',
    'spam_or_advertising',
    'fake',
    'confidential',
    'discriminatory'
);

CREATE TYPE public.request_exit_reason AS ENUM (
    'no_consent',
    'suppressed',
    'recent_request',
    'already_reviewed',
    'no_email',
    'product_excluded',
    'no_engagement',
    'order_cancelled',
    'test_order',
    'paused',
    'send_failed'
);

CREATE TYPE public.request_state AS ENUM (
    'waiting_for_trigger',
    'scheduled',
    'sent',
    'submitted',
    'bounced',
    'complained',
    'not_requested'
);

CREATE TYPE public.request_step AS ENUM (
    'first',
    'reminder',
    'reminder_2'
);

CREATE TYPE public.review_source AS ENUM (
    'request_email',
    'onsite',
    'api',
    'import_judgeme',
    'import_okendo',
    'import_trustpilot',
    'import_powerreviews',
    'import_yotpo',
    'import_loox',
    'import_junip',
    'import_klaviyo',
    'import_reviewsio',
    'shop_app',
    'sampling',
    'request_sms'
);

CREATE TYPE public.rule_name AS ENUM (
    'deadline',
    'auto_publish'
);

CREATE TYPE public.screening_state AS ENUM (
    'not_run',
    'clean',
    'flagged',
    'not_applicable'
);

CREATE TYPE public.subject_kind AS ENUM (
    'product',
    'store'
);

CREATE TYPE public.suppression_reason AS ENUM (
    'unsubscribe',
    'bounce',
    'complaint',
    'host_consent'
);

CREATE TYPE public.verification_method AS ENUM (
    'order_match',
    'signed_link',
    'email_confirm',
    'none'
);

CREATE TYPE public.verification_status AS ENUM (
    'verified_buyer',
    'verified_reviewer',
    'unverified'
);

CREATE FUNCTION public.archway_tenant_id() RETURNS uuid
    LANGUAGE sql STABLE PARALLEL RESTRICTED
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT NULLIF(pg_catalog.current_setting('app.workspace_id', true), '')::uuid;
$$;

COMMENT ON FUNCTION public.archway_tenant_id() IS 'Step 6 tenant scope helper reads only app.workspace_id. The legacy app.tenant_id setting is retired and ignored.';

CREATE FUNCTION public.assign_checkout_cro_variant(p_tenant_id uuid, p_lock_key text, p_experiment_id text, p_cart_token text, p_candidate_variant_key text, p_valid_variant_keys text[], p_slot text, p_currency_code text, p_subtotal_cents bigint, p_exposed_at timestamp with time zone, p_expected_lifecycle_generation bigint, p_shop_domain text DEFAULT NULL::text, p_quote_review_ids uuid[] DEFAULT NULL::uuid[], p_quote_revisions integer[] DEFAULT NULL::integer[]) RETURNS TABLE("variantKey" text, "newlyExposed" boolean, "installationActive" boolean, "quotesCurrent" boolean)
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    SET plan_cache_mode TO 'force_generic_plan'
    AS $$
declare
  v_outer_tenant uuid := public.archway_tenant_id();
  v_active boolean;
  v_assigned text;
  v_variant text;
  v_written bigint := 0;
  v_quotes_current boolean := false;
begin
  if p_tenant_id is null or (v_outer_tenant is not null and v_outer_tenant <> p_tenant_id) then
    raise exception 'tenant_scope_mismatch' using errcode = '42501';
  end if;
  if v_outer_tenant is null then
    perform set_config('app.workspace_id', p_tenant_id::text, true);
  end if;
  perform pg_advisory_xact_lock(hashtextextended(p_lock_key, 0));
  perform 1
  from public.tenant t
  where t.id = p_tenant_id
    and t.uninstalled_at is null
    and t.redact_requested_at is null
    and t.redacted_at is null
    and t.lifecycle_generation = p_expected_lifecycle_generation
  for share;
  v_active := found;
  if v_active and p_shop_domain is not null then
    v_active := coalesce(public.resolve_installed_shopify_tenant(p_shop_domain) = p_tenant_id, false);
  end if;
  if v_active then
    v_quotes_current := coalesce(array_length(p_quote_review_ids, 1), 0) = 0 or not exists (
      select 1
      from unnest(p_quote_review_ids, p_quote_revisions) as q(review_id, published_revision)
      where q.review_id is not null
        and not exists (
          select 1
          from public.review r
          where r.tenant_id = p_tenant_id
            and r.id = q.review_id
            and r.state = 'published'
            and (q.published_revision is null or r.published_revision = q.published_revision)
        )
    );
    select e.variant_key into v_assigned
    from public.checkout_cro_exposure e
    where e.tenant_id = p_tenant_id
      and e.experiment_id = p_experiment_id
      and e.cart_token = p_cart_token;
    if v_assigned = any (p_valid_variant_keys) then
      v_variant := v_assigned;
    elsif p_candidate_variant_key is not null then
      insert into public.checkout_cro_exposure as e
        (tenant_id, experiment_id, cart_token, variant_key, slot, currency_code, subtotal_cents,
         exposed_at)
      values
        (p_tenant_id, p_experiment_id, p_cart_token, p_candidate_variant_key, p_slot,
         p_currency_code, p_subtotal_cents, p_exposed_at)
      on conflict (tenant_id, experiment_id, cart_token) do update set
        variant_key = excluded.variant_key,
        exposed_at = excluded.exposed_at,
        slot = excluded.slot,
        currency_code = excluded.currency_code,
        subtotal_cents = excluded.subtotal_cents
      where e.variant_key <> excluded.variant_key;
      get diagnostics v_written = row_count;
      v_variant := p_candidate_variant_key;
    end if;
  end if;
  if v_outer_tenant is null then
    perform set_config('app.workspace_id', '', true);
  end if;
  return query select v_variant, v_written > 0, v_active, v_quotes_current;
exception when others then
  raise;
end;
$$;

CREATE FUNCTION public.checkout_cro_top_quote(p_tenant_id uuid, p_cart_product_ids text[], p_verified_only boolean, p_min_rating integer) RETURNS jsonb
    LANGUAGE plpgsql STABLE
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    SET plan_cache_mode TO 'force_generic_plan'
    AS $$
begin
  if p_verified_only and p_min_rating = 5 then
    return public.checkout_cro_top_quote_verified_5(p_tenant_id, p_cart_product_ids);
  elsif p_verified_only then
    return public.checkout_cro_top_quote_verified_4(p_tenant_id, p_cart_product_ids);
  elsif p_min_rating = 5 then
    return public.checkout_cro_top_quote_any_5(p_tenant_id, p_cart_product_ids);
  end if;
  return public.checkout_cro_top_quote_any_4(p_tenant_id, p_cart_product_ids);
end;
$$;

CREATE FUNCTION public.checkout_cro_top_quote_any_4(p_tenant_id uuid, p_cart_product_ids text[]) RETURNS jsonb
    LANGUAGE plpgsql STABLE
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    SET plan_cache_mode TO 'force_generic_plan'
    AS $$
        begin
          return (
            with winner as (
              (
                select q.id, q.product_id, q.published_revision, q.published_rating,
                  q.author_display_name, q.app_verification_status, q.incentive, q.affiliation
                from unnest(p_cart_product_ids) as p (product_id)
                cross join lateral (
                  select r.id, r.product_id, r.published_revision, r.published_rating,
                    r.submitted_at, r.author_display_name, r.app_verification_status,
                    r.incentive, r.affiliation
                  from public.review r
                  where r.tenant_id = p_tenant_id
                    and r.state = 'published'
                    and r.subject_kind = 'product'
                    and r.product_id = p.product_id
                    and r.published_rating >= 4
                    
                  order by r.published_rating desc, r.submitted_at desc, r.id desc
                  limit 1
                ) q
                order by q.published_rating desc, q.submitted_at desc, q.id desc
                limit 1
              )
              union all
              (
                select r.id, r.product_id, r.published_revision, r.published_rating,
                  r.author_display_name, r.app_verification_status, r.incentive, r.affiliation
                from public.review r
                where r.tenant_id = p_tenant_id
                  and r.state = 'published'
                  and r.published_rating >= 4
                  
                order by r.published_rating desc, r.submitted_at desc, r.id desc
                limit 1
              )
              limit 1
            )
            select jsonb_build_object(
              'reviewId', w.id,
              'publishedRevision', w.published_revision,
              'productId', w.product_id,
              'rating', w.published_rating,
              'body', v.body,
              'authorName', w.author_display_name,
              'verifiedBuyer', w.app_verification_status = 'verified_buyer',
              'incentiveDisclosed', coalesce((w.incentive ->> 'disclosed')::boolean, false),
              'incentive', w.incentive,
              'affiliation', w.affiliation
            )
            from winner w
            join public.review_revision v on v.review_id = w.id and v.n = w.published_revision
          );
        end;
        $$;

CREATE FUNCTION public.checkout_cro_top_quote_any_5(p_tenant_id uuid, p_cart_product_ids text[]) RETURNS jsonb
    LANGUAGE plpgsql STABLE
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    SET plan_cache_mode TO 'force_generic_plan'
    AS $$
        begin
          return (
            with winner as (
              (
                select q.id, q.product_id, q.published_revision, q.published_rating,
                  q.author_display_name, q.app_verification_status, q.incentive, q.affiliation
                from unnest(p_cart_product_ids) as p (product_id)
                cross join lateral (
                  select r.id, r.product_id, r.published_revision, r.published_rating,
                    r.submitted_at, r.author_display_name, r.app_verification_status,
                    r.incentive, r.affiliation
                  from public.review r
                  where r.tenant_id = p_tenant_id
                    and r.state = 'published'
                    and r.subject_kind = 'product'
                    and r.product_id = p.product_id
                    and r.published_rating = 5
                    
                  order by r.published_rating desc, r.submitted_at desc, r.id desc
                  limit 1
                ) q
                order by q.published_rating desc, q.submitted_at desc, q.id desc
                limit 1
              )
              union all
              (
                select r.id, r.product_id, r.published_revision, r.published_rating,
                  r.author_display_name, r.app_verification_status, r.incentive, r.affiliation
                from public.review r
                where r.tenant_id = p_tenant_id
                  and r.state = 'published'
                  and r.published_rating = 5
                  
                order by r.published_rating desc, r.submitted_at desc, r.id desc
                limit 1
              )
              limit 1
            )
            select jsonb_build_object(
              'reviewId', w.id,
              'publishedRevision', w.published_revision,
              'productId', w.product_id,
              'rating', w.published_rating,
              'body', v.body,
              'authorName', w.author_display_name,
              'verifiedBuyer', w.app_verification_status = 'verified_buyer',
              'incentiveDisclosed', coalesce((w.incentive ->> 'disclosed')::boolean, false),
              'incentive', w.incentive,
              'affiliation', w.affiliation
            )
            from winner w
            join public.review_revision v on v.review_id = w.id and v.n = w.published_revision
          );
        end;
        $$;

CREATE FUNCTION public.checkout_cro_top_quote_verified_4(p_tenant_id uuid, p_cart_product_ids text[]) RETURNS jsonb
    LANGUAGE plpgsql STABLE
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    SET plan_cache_mode TO 'force_generic_plan'
    AS $$
        begin
          return (
            with winner as (
              (
                select q.id, q.product_id, q.published_revision, q.published_rating,
                  q.author_display_name, q.app_verification_status, q.incentive, q.affiliation
                from unnest(p_cart_product_ids) as p (product_id)
                cross join lateral (
                  select r.id, r.product_id, r.published_revision, r.published_rating,
                    r.submitted_at, r.author_display_name, r.app_verification_status,
                    r.incentive, r.affiliation
                  from public.review r
                  where r.tenant_id = p_tenant_id
                    and r.state = 'published'
                    and r.subject_kind = 'product'
                    and r.product_id = p.product_id
                    and r.published_rating >= 4
                    and r.app_verification_status = 'verified_buyer'
                  order by r.published_rating desc, r.submitted_at desc, r.id desc
                  limit 1
                ) q
                order by q.published_rating desc, q.submitted_at desc, q.id desc
                limit 1
              )
              union all
              (
                select r.id, r.product_id, r.published_revision, r.published_rating,
                  r.author_display_name, r.app_verification_status, r.incentive, r.affiliation
                from public.review r
                where r.tenant_id = p_tenant_id
                  and r.state = 'published'
                  and r.published_rating >= 4
                  and r.app_verification_status = 'verified_buyer'
                order by r.published_rating desc, r.submitted_at desc, r.id desc
                limit 1
              )
              limit 1
            )
            select jsonb_build_object(
              'reviewId', w.id,
              'publishedRevision', w.published_revision,
              'productId', w.product_id,
              'rating', w.published_rating,
              'body', v.body,
              'authorName', w.author_display_name,
              'verifiedBuyer', w.app_verification_status = 'verified_buyer',
              'incentiveDisclosed', coalesce((w.incentive ->> 'disclosed')::boolean, false),
              'incentive', w.incentive,
              'affiliation', w.affiliation
            )
            from winner w
            join public.review_revision v on v.review_id = w.id and v.n = w.published_revision
          );
        end;
        $$;

CREATE FUNCTION public.checkout_cro_top_quote_verified_5(p_tenant_id uuid, p_cart_product_ids text[]) RETURNS jsonb
    LANGUAGE plpgsql STABLE
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    SET plan_cache_mode TO 'force_generic_plan'
    AS $$
        begin
          return (
            with winner as (
              (
                select q.id, q.product_id, q.published_revision, q.published_rating,
                  q.author_display_name, q.app_verification_status, q.incentive, q.affiliation
                from unnest(p_cart_product_ids) as p (product_id)
                cross join lateral (
                  select r.id, r.product_id, r.published_revision, r.published_rating,
                    r.submitted_at, r.author_display_name, r.app_verification_status,
                    r.incentive, r.affiliation
                  from public.review r
                  where r.tenant_id = p_tenant_id
                    and r.state = 'published'
                    and r.subject_kind = 'product'
                    and r.product_id = p.product_id
                    and r.published_rating = 5
                    and r.app_verification_status = 'verified_buyer'
                  order by r.published_rating desc, r.submitted_at desc, r.id desc
                  limit 1
                ) q
                order by q.published_rating desc, q.submitted_at desc, q.id desc
                limit 1
              )
              union all
              (
                select r.id, r.product_id, r.published_revision, r.published_rating,
                  r.author_display_name, r.app_verification_status, r.incentive, r.affiliation
                from public.review r
                where r.tenant_id = p_tenant_id
                  and r.state = 'published'
                  and r.published_rating = 5
                  and r.app_verification_status = 'verified_buyer'
                order by r.published_rating desc, r.submitted_at desc, r.id desc
                limit 1
              )
              limit 1
            )
            select jsonb_build_object(
              'reviewId', w.id,
              'publishedRevision', w.published_revision,
              'productId', w.product_id,
              'rating', w.published_rating,
              'body', v.body,
              'authorName', w.author_display_name,
              'verifiedBuyer', w.app_verification_status = 'verified_buyer',
              'incentiveDisclosed', coalesce((w.incentive ->> 'disclosed')::boolean, false),
              'incentive', w.incentive,
              'affiliation', w.affiliation
            )
            from winner w
            join public.review_revision v on v.review_id = w.id and v.n = w.published_revision
          );
        end;
        $$;

CREATE FUNCTION public.claim_api_replay_nonce(p_scope text, p_nonce_hash bytea, p_expires_at timestamp with time zone, p_now timestamp with time zone) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    SET row_security TO 'off'
    AS $$
DECLARE
  v_inserted pg_catalog.int8;
BEGIN
  DELETE FROM public.api_replay_nonce
   WHERE scope OPERATOR(pg_catalog.=) p_scope
     AND nonce_hash OPERATOR(pg_catalog.=) p_nonce_hash
     AND expires_at OPERATOR(pg_catalog.<=) p_now;
  INSERT INTO public.api_replay_nonce (scope, nonce_hash, expires_at)
  VALUES (p_scope, p_nonce_hash, p_expires_at)
  ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS v_inserted = ROW_COUNT;
  RETURN v_inserted OPERATOR(pg_catalog.=) 1;
END;
$$;

COMMENT ON FUNCTION public.claim_api_replay_nonce(p_scope text, p_nonce_hash bytea, p_expires_at timestamp with time zone, p_now timestamp with time zone) IS 'Returns true only for the first live claim of (scope, nonce_hash). An expired claim is replaced.';

CREATE FUNCTION public.erase_review_follow_up() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public'
    AS $$
begin
  delete from public.review_follow_up where tenant_id=new.tenant_id and review_id=new.id;
  return new;
end $$;

CREATE FUNCTION public.fetch_product_group_rollup(p_tenant_id uuid, p_product_id text) RETURNS TABLE("groupIds" uuid[], "groupKeys" text[], histogram integer[], "verifiedCount" integer, "verifiedRatingSum" integer, "crossStore" boolean)
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    SET plan_cache_mode TO 'force_generic_plan'
    AS $$
declare
  v_outer_tenant uuid := public.archway_tenant_id();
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
  with feeding_groups as materialized (
    select f.tenant_id, f.group_id
    from public.product_feeding_groups(p_tenant_id, p_product_id) f
    where v_active
  ),
  sources as (
    select p_tenant_id as tenant_id, p_product_id as product_id
    where v_active
    union
    select m.tenant_id, m.product_id
    from feeding_groups g
    join public.product_review_group_member m
      on m.tenant_id = g.tenant_id and m.group_id = g.group_id
  )
  select
    array(select f.group_id from feeding_groups f order by f.group_id),
    coalesce(
      (select array_agg(distinct g.group_key order by g.group_key)
       from feeding_groups f
       join public.product_review_group g on g.tenant_id = f.tenant_id and g.id = f.group_id),
      '{}'
    ),
    array[
      coalesce(sum(prs.histogram[1]), 0)::int,
      coalesce(sum(prs.histogram[2]), 0)::int,
      coalesce(sum(prs.histogram[3]), 0)::int,
      coalesce(sum(prs.histogram[4]), 0)::int,
      coalesce(sum(prs.histogram[5]), 0)::int
    ],
    coalesce(sum(prs.verified_count), 0)::int,
    coalesce(sum(prs.verified_rating_sum), 0)::int,
    coalesce(bool_or(prs.tenant_id <> p_tenant_id and prs.published_count > 0), false)
  from sources s
  left join public.product_rating_summary prs
    on prs.tenant_id = s.tenant_id and prs.product_id = s.product_id;
  if v_outer_tenant is null then
    perform set_config('app.workspace_id', '', true);
  end if;
exception when others then
  raise;
end;
$$;

CREATE FUNCTION public.fetch_product_page_bundle(p_tenant_id uuid, p_product_id text, p_after_submitted_at timestamp with time zone, p_after_id uuid, p_limit integer) RETURNS TABLE(reviews jsonb, histogram integer[])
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

CREATE FUNCTION public.fetch_product_page_bundle(p_tenant_id uuid, p_product_id text, p_after_submitted_at timestamp with time zone, p_after_id uuid, p_limit integer, p_language text) RETURNS TABLE(reviews jsonb, histogram integer[])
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

CREATE FUNCTION public.fetch_published_questions(p_tenant_id uuid, p_product_id text, p_limit integer, p_offset integer) RETURNS TABLE(id uuid, "productId" text, body text, "authorDisplayName" text, state text, "submittedAt" timestamp with time zone, "publishedAt" timestamp with time zone, answers jsonb)
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    SET plan_cache_mode TO 'force_generic_plan'
    AS $$
declare
  v_outer_tenant uuid := public.archway_tenant_id();
begin
  if p_tenant_id is null or (v_outer_tenant is not null and v_outer_tenant <> p_tenant_id) then
    raise exception 'tenant_scope_mismatch' using errcode = '42501';
  end if;
  if v_outer_tenant is null then
    perform set_config('app.workspace_id', p_tenant_id::text, true);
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
    and exists (
      select 1 from public.tenant t
      where t.id = p_tenant_id
        and t.uninstalled_at is null and t.redact_requested_at is null and t.redacted_at is null
    )
  order by q.submitted_at desc, q.id
  limit p_limit offset p_offset;
  if v_outer_tenant is null then
    perform set_config('app.workspace_id', '', true);
  end if;
exception when others then
  raise;
end;
$$;

CREATE FUNCTION public.fetch_shared_product_reviews(p_tenant_id uuid, p_product_id text, p_limit integer, p_offset integer) RETURNS TABLE("groupIds" uuid[], id uuid, "sourceTenantId" uuid, "sourceProductId" text, "isSharedFromSibling" boolean, "isCrossStoreShare" boolean, rating smallint, title text, body text, "authorDisplayName" text, "verifiedBuyer" boolean, "insiderLabel" text, "incentiveDisclosed" boolean, incentive jsonb, "publishedAt" timestamp with time zone)
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    SET plan_cache_mode TO 'force_generic_plan'
    AS $$
declare
  v_outer_tenant uuid := public.archway_tenant_id();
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
  with feeding_groups as materialized (
    select f.tenant_id, f.group_id
    from public.product_feeding_groups(p_tenant_id, p_product_id) f
    where v_active
  ),
  sources as (
    select p_tenant_id as tenant_id, p_product_id as product_id
    where v_active
    union
    select m.tenant_id, m.product_id
    from feeding_groups g
    join public.product_review_group_member m
      on m.tenant_id = g.tenant_id and m.group_id = g.group_id
  ),
  page as (
    select
      r.id, r.tenant_id, r.product_id, r.published_revision, r.published_at,
      r.author_display_name, r.app_verification_status, r.affiliation, r.incentive
    from sources s
    join public.review r
      on r.tenant_id = s.tenant_id and r.product_id = s.product_id
     and r.state = 'published' and r.subject_kind = 'product'
    where v_active
    order by r.published_at desc nulls last, r.id desc
    limit p_limit offset p_offset
  )
  select metadata.group_ids, item.*
  from (select array(select f.group_id from feeding_groups f order by f.group_id) as group_ids) metadata
  left join (
    select
      p.id,
      p.tenant_id,
      p.product_id,
      (p.tenant_id = p_tenant_id and p.product_id <> p_product_id),
      (p.tenant_id <> p_tenant_id),
      v.rating, v.title, v.body,
      p.author_display_name,
      (p.app_verification_status = 'verified_buyer'),
      case p.affiliation::text
        when 'employee' then 'Employee of this brand'
        when 'affiliated' then 'Affiliated with this brand'
      end,
      coalesce((p.incentive ->> 'disclosed')::boolean, false),
      p.incentive,
      p.published_at
    from page p
    join public.review_revision v on v.review_id = p.id and v.n = p.published_revision
  ) item (
    id, source_tenant_id, source_product_id, is_sibling, is_cross_store, rating, title, body,
    author_display_name, verified_buyer, insider_label, incentive_disclosed, incentive,
    published_at
  ) on true
  order by item.published_at desc nulls last, item.id desc;
  if v_outer_tenant is null then
    perform set_config('app.workspace_id', '', true);
  end if;
exception when others then
  raise;
end;
$$;

CREATE FUNCTION public.import_reply_permission(bytea, text, text, bytea) RETURNS bytea
    LANGUAGE sql STABLE PARALLEL SAFE
    AS $_$ select sha256($1 || convert_to(jsonb_build_array($2,$3)::text,'UTF8') || $4) $_$;

CREATE FUNCTION public.import_reply_reference(uuid, text, text) RETURNS bytea
    LANGUAGE sql STABLE STRICT PARALLEL SAFE
    AS $_$ select sha256(convert_to(jsonb_build_array($1,$2,$3)::text,'UTF8')) $_$;

CREATE FUNCTION public.lookup_onsite_verification_tenant(p_token_hash bytea) RETURNS uuid
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    SET row_security TO 'off'
    AS $$
  SELECT v.tenant_id
    FROM public.review_onsite_verification v
    JOIN public.tenant t ON t.id OPERATOR(pg_catalog.=) v.tenant_id
   WHERE v.token_hash OPERATOR(pg_catalog.=) p_token_hash
     AND t.uninstalled_at IS NULL
     AND t.redact_requested_at IS NULL
     AND t.redacted_at IS NULL;
$$;

COMMENT ON FUNCTION public.lookup_onsite_verification_tenant(p_token_hash bytea) IS 'Resolves the tenant of an on-site verification token before tenant scope is bound. Token expiry is checked under tenant scope.';

CREATE FUNCTION public.product_feeding_groups(p_tenant_id uuid, p_product_id text) RETURNS TABLE(tenant_id uuid, group_id uuid)
    LANGUAGE sql STABLE ROWS 4
    AS $$
  select m.tenant_id, m.group_id
  from public.product_review_group_member m
  where m.tenant_id = p_tenant_id and m.product_id = p_product_id
  union
  select s.owner_tenant_id, s.group_id
  from public.product_review_group_share s
  join public.tenant ot
    on ot.id = s.owner_tenant_id
   and ot.uninstalled_at is null and ot.redact_requested_at is null and ot.redacted_at is null
  where s.target_tenant_id = p_tenant_id
    and s.target_product_id = p_product_id
    and s.status = 'accepted';
$$;

CREATE FUNCTION public.product_review_group_share_guard_update() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$
DECLARE
  caller_tenant uuid := public.archway_tenant_id();
BEGIN
  IF new.id IS DISTINCT FROM old.id
     OR new.owner_tenant_id IS DISTINCT FROM old.owner_tenant_id
     OR new.group_id IS DISTINCT FROM old.group_id
     OR new.target_tenant_id IS DISTINCT FROM old.target_tenant_id
     OR new.target_product_id IS DISTINCT FROM old.target_product_id
     OR new.created_at IS DISTINCT FROM old.created_at
  THEN
    RAISE EXCEPTION 'product review group share scope is immutable' USING ERRCODE = '42501';
  END IF;

  IF old.status = 'revoked' AND new.status IS DISTINCT FROM 'revoked' THEN
    RAISE EXCEPTION 'a revoked share cannot be reopened' USING ERRCODE = '42501';
  END IF;

  IF caller_tenant IS NOT NULL AND caller_tenant = old.owner_tenant_id THEN
    IF new.status = 'accepted' AND old.status IS DISTINCT FROM 'accepted' THEN
      RAISE EXCEPTION 'only share target may accept a share' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN new;
END;
$$;

CREATE FUNCTION public.prune_api_replay_nonces(p_before timestamp with time zone, p_limit integer DEFAULT 5000) RETURNS integer
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    SET row_security TO 'off'
    AS $$
  WITH doomed AS (
    SELECT n.scope, n.nonce_hash
      FROM public.api_replay_nonce n
     WHERE n.expires_at OPERATOR(pg_catalog.<=) p_before
     ORDER BY n.expires_at
     LIMIT p_limit
       FOR UPDATE SKIP LOCKED
  ), deleted AS (
    DELETE FROM public.api_replay_nonce n
     USING doomed d
     WHERE n.scope OPERATOR(pg_catalog.=) d.scope
       AND n.nonce_hash OPERATOR(pg_catalog.=) d.nonce_hash
    RETURNING 1
  )
  SELECT pg_catalog.count(*)::pg_catalog.int4 FROM deleted;
$$;

COMMENT ON FUNCTION public.prune_api_replay_nonces(p_before timestamp with time zone, p_limit integer) IS 'Deletes at most p_limit replay nonces that expired at or before p_before and returns the count.';

CREATE FUNCTION public.queue_deleted_video_reference() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$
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

CREATE FUNCTION public.read_checkout_cro_bundle(p_tenant_id uuid, p_cart_token text, p_cart_product_ids text[]) RETURNS TABLE("tenantId" uuid, "lifecycleGeneration" bigint, "planTier" text, "subscriptionStatus" text, profile jsonb, "publishedCount" integer, "verifiedCount" integer, "ratingSum" integer, "verifiedRatingSum" integer, assignments jsonb, quotes jsonb)
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    SET plan_cache_mode TO 'force_generic_plan'
    AS $_$
declare
  v_outer_tenant uuid := public.archway_tenant_id();
begin
  if p_tenant_id is null or (v_outer_tenant is not null and v_outer_tenant <> p_tenant_id) then
    raise exception 'tenant_scope_mismatch' using errcode = '42501';
  end if;
  if v_outer_tenant is null then
    perform set_config('app.workspace_id', p_tenant_id::text, true);
  end if;
  return query
  select
    t.id,
    t.lifecycle_generation,
    b.plan_tier::text,
    b.status::text,
    rev.profile,
    s.published_count,
    s.verified_count,
    s.rating_sum,
    s.verified_rating_sum,
    coalesce(
      (select jsonb_object_agg(e.experiment_id, e.variant_key)
       from public.checkout_cro_exposure e
       where e.tenant_id = t.id and e.cart_token = p_cart_token),
      '{}'::jsonb
    ),
    coalesce(
      (select jsonb_agg(
         jsonb_build_object(
           'matchMode', card.match_mode,
           'verifiedOnly', card.verified_only,
           'minRating', card.min_rating,
           'quote', public.checkout_cro_top_quote(
             t.id,
             case when card.match_mode = 'cart_product_first'
               then p_cart_product_ids else '{}'::text[] end,
             card.verified_only,
             card.min_rating
           )
         )
       )
       from (
         select distinct
           spec ->> 'matchMode' as match_mode,
           coalesce((spec -> 'verifiedOnly') = 'true'::jsonb, false) as verified_only,
           case when (spec -> 'minRating') = '5'::jsonb then 5 else 4 end as min_rating
         from jsonb_path_query(rev.profile, '$.checkoutCro.** ? (@.type == "quote_card")') as spec
       ) card),
      '[]'::jsonb
    )
  from public.tenant t
  left join lateral (
    select r.profile
    from public.tenant_profile_revision r
    where r.tenant_id = t.id
    order by r.version desc
    limit 1
  ) rev on true
  left join public.tenant_billing_subscription b on b.tenant_id = t.id
  left join public.store_rating_summary s on s.tenant_id = t.id
  where t.id = p_tenant_id
    and t.uninstalled_at is null
    and t.redact_requested_at is null
    and t.redacted_at is null;
  if v_outer_tenant is null then
    perform set_config('app.workspace_id', '', true);
  end if;
exception when others then
  raise;
end;
$_$;

CREATE FUNCTION public.read_shopify_checkout_cro_bundle(p_shop_domain text, p_cart_token text, p_cart_product_ids text[]) RETURNS TABLE("tenantId" uuid, "lifecycleGeneration" bigint, "planTier" text, "subscriptionStatus" text, profile jsonb, "publishedCount" integer, "verifiedCount" integer, "ratingSum" integer, "verifiedRatingSum" integer, assignments jsonb, quotes jsonb)
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    SET plan_cache_mode TO 'force_generic_plan'
    AS $_$
declare
  v_outer_tenant uuid;
  v_tenant_id uuid := public.resolve_installed_shopify_tenant(p_shop_domain);
begin
  if v_tenant_id is null then
    return;
  end if;
  v_outer_tenant := public.archway_tenant_id();
  if v_outer_tenant is not null and v_outer_tenant <> v_tenant_id then
    raise exception 'tenant_scope_mismatch' using errcode = '42501';
  end if;
  if v_outer_tenant is null then
    perform set_config('app.workspace_id', v_tenant_id::text, true);
  end if;
  return query
  select
    t.id,
    t.lifecycle_generation,
    b.plan_tier::text,
    b.status::text,
    rev.profile,
    s.published_count,
    s.verified_count,
    s.rating_sum,
    s.verified_rating_sum,
    coalesce(
      (select jsonb_object_agg(e.experiment_id, e.variant_key)
       from public.checkout_cro_exposure e
       where e.tenant_id = t.id and e.cart_token = p_cart_token),
      '{}'::jsonb
    ),
    coalesce(
      (select jsonb_agg(
         jsonb_build_object(
           'matchMode', card.match_mode,
           'verifiedOnly', card.verified_only,
           'minRating', card.min_rating,
           'quote', public.checkout_cro_top_quote(
             t.id,
             case when card.match_mode = 'cart_product_first'
               then p_cart_product_ids else '{}'::text[] end,
             card.verified_only,
             card.min_rating
           )
         )
       )
       from (
         select distinct
           spec ->> 'matchMode' as match_mode,
           coalesce((spec -> 'verifiedOnly') = 'true'::jsonb, false) as verified_only,
           case when (spec -> 'minRating') = '5'::jsonb then 5 else 4 end as min_rating
         from jsonb_path_query(rev.profile, '$.checkoutCro.** ? (@.type == "quote_card")') as spec
       ) card),
      '[]'::jsonb
    )
  from public.tenant t
  left join lateral (
    select r.profile
    from public.tenant_profile_revision r
    where r.tenant_id = t.id
    order by r.version desc
    limit 1
  ) rev on true
  left join public.tenant_billing_subscription b on b.tenant_id = t.id
  left join public.store_rating_summary s on s.tenant_id = t.id
  where t.id = v_tenant_id
    and t.uninstalled_at is null
    and t.redact_requested_at is null
    and t.redacted_at is null
    and public.resolve_installed_shopify_tenant(p_shop_domain) = v_tenant_id;
  if v_outer_tenant is null then
    perform set_config('app.workspace_id', '', true);
  end if;
exception when others then
  raise;
end;
$_$;

CREATE FUNCTION public.resolve_feed_token(p_token_hash text, p_channel text, p_now timestamp with time zone) RETURNS TABLE(tenant_id uuid, channel text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    SET row_security TO 'off'
    AS $$
  select ft.tenant_id, ft.channel
  from public.feed_token ft
  join public.tenant t on t.id operator(pg_catalog.=) ft.tenant_id
  where ft.token_hash operator(pg_catalog.=) p_token_hash
    and t.uninstalled_at is null
    and (p_channel is null or ft.channel operator(pg_catalog.=) p_channel)
    and (ft.expires_at is null or ft.expires_at operator(pg_catalog.>) p_now)
  limit 1;
$$;

CREATE FUNCTION public.resolve_installed_commerce_tenant(p_org_key text, p_org_uuid uuid) RETURNS TABLE(tenant_id uuid)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    SET row_security TO 'off'
    AS $$
  select t.id as tenant_id
  from public.tenant t
  where t.host operator(pg_catalog.=) 'commerce'::public.host_kind
    and t.uninstalled_at is null
    and (
      pg_catalog.lower(t.shop_key) operator(pg_catalog.=) pg_catalog.lower(p_org_key)
      or (p_org_uuid is not null and t.id operator(pg_catalog.=) p_org_uuid)
    )
    and exists (
      select 1
      from public.host_install i
      where i.tenant_id operator(pg_catalog.=) t.id
        and i.host operator(pg_catalog.=) 'commerce'::public.host_kind
        and i.install_state operator(pg_catalog.=) 'installed'::text
        and i.uninstalled_at is null
    )
  order by case
    when pg_catalog.lower(t.shop_key) operator(pg_catalog.=) pg_catalog.lower(p_org_key) then 0
    else 1
  end
  limit 1;
$$;

CREATE FUNCTION public.resolve_installed_shopify_tenant(p_shop_domain text) RETURNS uuid
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    SET row_security TO 'off'
    AS $$
  select case
    when pg_catalog.count(*) operator(pg_catalog.=) 1::bigint then pg_catalog.min(t.id::text)::uuid
  end
  from public.tenant t
  join public.host_install i on i.tenant_id operator(pg_catalog.=) t.id
  where t.host operator(pg_catalog.=) 'shopify'::public.host_kind
    and pg_catalog.lower(t.shop_key) operator(pg_catalog.=) pg_catalog.lower(p_shop_domain)
    and t.uninstalled_at is null
    and t.redact_requested_at is null
    and t.redacted_at is null
    and i.host operator(pg_catalog.=) 'shopify'::public.host_kind
    and pg_catalog.lower(i.shop_domain) operator(pg_catalog.=) pg_catalog.lower(p_shop_domain)
    and i.install_state operator(pg_catalog.=) 'installed'::text
    and i.uninstalled_at is null;
$$;

CREATE FUNCTION public.resolve_shopify_tenant_by_identity(p_shop_id text, p_shop_domain text) RETURNS uuid
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    SET row_security TO 'off'
    AS $_$
  select tenant_id
  from (
    select i.tenant_id, 0 as priority
    from public.host_install i
    join public.tenant t on t.id operator(pg_catalog.=) i.tenant_id
    where t.host operator(pg_catalog.=) 'shopify'::public.host_kind
      and i.host operator(pg_catalog.=) 'shopify'::public.host_kind
      and p_shop_id is not null
      and p_shop_id operator(pg_catalog.~) '^[1-9][0-9]{0,19}$'::text
      and i.deployment operator(pg_catalog.=) p_shop_id
    union all
    select t.id as tenant_id, 1 as priority
    from public.tenant t
    where t.host operator(pg_catalog.=) 'shopify'::public.host_kind
      and p_shop_domain is not null
      and pg_catalog.lower(t.shop_key) operator(pg_catalog.=) pg_catalog.lower(p_shop_domain)
      and not exists (
        select 1
        from public.host_install i2
        where i2.tenant_id operator(pg_catalog.=) t.id
          and i2.host operator(pg_catalog.=) 'shopify'::public.host_kind
          and i2.deployment operator(pg_catalog.~) '^[1-9][0-9]{0,19}$'::text
          and (p_shop_id is null or i2.deployment operator(pg_catalog.<>) p_shop_id)
      )
  ) matches
  order by priority asc, tenant_id asc
  limit 1;
$_$;

CREATE FUNCTION public.resolve_video_asset_tenant(p_provider text, p_external_asset_id text) RETURNS TABLE(tenant_id uuid, media_id uuid, review_id uuid, live boolean)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    SET row_security TO 'off'
    AS $$
  select
    a.tenant_id,
    a.media_id,
    a.review_id,
    a.status operator(pg_catalog.<>) 'deleted'::text
      and r.state operator(pg_catalog.<>) 'erased'::public.publication_state
  from public.review_media_video_asset a
  join public.review r
    on r.tenant_id operator(pg_catalog.=) a.tenant_id
   and r.id operator(pg_catalog.=) a.review_id
  where a.provider operator(pg_catalog.=) p_provider
    and a.external_asset_id operator(pg_catalog.=) p_external_asset_id;
$$;

CREATE FUNCTION public.reviews_affiliation_change_append_only() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$
begin
  if tg_op = 'UPDATE'
     and current_setting('reviews.erasing', true) = 'on'
     and exists (
       select 1 from public.review r
       where r.tenant_id = old.tenant_id and r.id = old.review_id and r.state = 'erased'
     )
     and new.id is not distinct from old.id
     and new.tenant_id is not distinct from old.tenant_id
     and new.review_id is not distinct from old.review_id
     and new.affiliation_before is not distinct from old.affiliation_before
     and new.affiliation_after is not distinct from old.affiliation_after
     and new.actor_id is not distinct from old.actor_id
     and new.actor_role is not distinct from old.actor_role
     and new.command_id_hash is not distinct from old.command_id_hash
     and new.at is not distinct from old.at
     and new.reason = '[erased]'
  then
    return new;
  end if;
  raise exception '% is append-only', tg_table_name using errcode = '55000';
end;
$$;

CREATE FUNCTION public.reviews_decision_append_only() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$
begin
  if tg_op = 'UPDATE'
     and current_setting('reviews.erasing', true) = 'on'
     and exists (
       select 1 from public.review r
       where r.tenant_id = old.tenant_id and r.id = old.review_id and r.state = 'erased'
     )
     and new.seq is not distinct from old.seq
     and new.id is not distinct from old.id
     and new.tenant_id is not distinct from old.tenant_id
     and new.review_id is not distinct from old.review_id
     and new.revision_n is not distinct from old.revision_n
     and new.scope is not distinct from old.scope
     and new.action is not distinct from old.action
     and new.reason_code is not distinct from old.reason_code
     and new.actor_kind is not distinct from old.actor_kind
     and new.actor_id is not distinct from old.actor_id
     and new.actor_role is not distinct from old.actor_role
     and new.rule is not distinct from old.rule
     and new.policy_version is not distinct from old.policy_version
     and new.state_before is not distinct from old.state_before
     and new.state_after is not distinct from old.state_after
     and new.reverts_decision_id is not distinct from old.reverts_decision_id
     and new.command_id is not distinct from old.command_id
     and new.at is not distinct from old.at
     and (
       (old.evidence is null and new.evidence is null)
       or new.evidence = '{"kind": "erased"}'::jsonb
     )
  then
    return new;
  end if;
  raise exception '% is append-only', tg_table_name using errcode = '55000';
end;
$$;

CREATE FUNCTION public.reviews_helpfulness_vote_count() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$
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

CREATE FUNCTION public.reviews_host_install_bump_lifecycle_generation() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$
declare
  was_installed boolean := true;
  is_installed boolean := true;
begin
  if tg_op = 'DELETE' then
    update public.tenant set uninstalled_at = coalesce(uninstalled_at, now())
    where id = old.tenant_id;
    return null;
  end if;
  if tg_op = 'UPDATE' then
    was_installed := old.install_state = 'installed' and old.uninstalled_at is null;
  end if;
  is_installed := new.install_state = 'installed' and new.uninstalled_at is null;
  if was_installed is distinct from is_installed then
    perform set_config('reviews.bump_lifecycle_generation', 'on', true);
    update public.tenant set lifecycle_generation = lifecycle_generation + 1
    where id = new.tenant_id;
    perform set_config('reviews.bump_lifecycle_generation', '', true);
  end if;
  return null;
end;
$$;

CREATE FUNCTION public.reviews_product_rating_summary_after_delete() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$
      declare
        v_lock_key bigint;
        v_locked boolean := false;
      begin
        for v_lock_key in
          select distinct
            hashtextextended('product_rating_summary:' || k.tenant_id::text || ':' || k.product_id, 0)
              as lock_key
          from (
          select d.*
          from (
            select
              c.tenant_id,
              c.product_id,
              sum(c.sign)::int as n,
              coalesce(sum(c.sign) filter (where c.app_verification_status = 'verified_buyer'), 0)::int as v,
              sum(c.sign * c.published_rating)::int as s,
              coalesce(
                sum(c.sign * c.published_rating) filter (where c.app_verification_status = 'verified_buyer'),
                0
              )::int as vs,
              array[
                coalesce(sum(c.sign) filter (where c.published_rating = 1), 0)::int,
                coalesce(sum(c.sign) filter (where c.published_rating = 2), 0)::int,
                coalesce(sum(c.sign) filter (where c.published_rating = 3), 0)::int,
                coalesce(sum(c.sign) filter (where c.published_rating = 4), 0)::int,
                coalesce(sum(c.sign) filter (where c.published_rating = 5), 0)::int
              ] as h
            from (select -1 as sign, o.* from old_rows o) c
            where c.state = 'published'
              and c.subject_kind = 'product'
              and c.product_id is not null
              and c.published_rating between 1 and 5
            group by c.tenant_id, c.product_id
          ) d
          where d.n <> 0 or d.v <> 0 or d.s <> 0 or d.vs <> 0 or d.h <> '{0,0,0,0,0}'::int[]
      ) k
          order by 1
        loop
          perform pg_advisory_xact_lock(v_lock_key);
          v_locked := true;
        end loop;
        if not v_locked then
          return null;
        end if;

        with net as materialized (
          select d.*
          from (
            select
              c.tenant_id,
              c.product_id,
              sum(c.sign)::int as n,
              coalesce(sum(c.sign) filter (where c.app_verification_status = 'verified_buyer'), 0)::int as v,
              sum(c.sign * c.published_rating)::int as s,
              coalesce(
                sum(c.sign * c.published_rating) filter (where c.app_verification_status = 'verified_buyer'),
                0
              )::int as vs,
              array[
                coalesce(sum(c.sign) filter (where c.published_rating = 1), 0)::int,
                coalesce(sum(c.sign) filter (where c.published_rating = 2), 0)::int,
                coalesce(sum(c.sign) filter (where c.published_rating = 3), 0)::int,
                coalesce(sum(c.sign) filter (where c.published_rating = 4), 0)::int,
                coalesce(sum(c.sign) filter (where c.published_rating = 5), 0)::int
              ] as h
            from (select -1 as sign, o.* from old_rows o) c
            where c.state = 'published'
              and c.subject_kind = 'product'
              and c.product_id is not null
              and c.published_rating between 1 and 5
            group by c.tenant_id, c.product_id
          ) d
          where d.n <> 0 or d.v <> 0 or d.s <> 0 or d.vs <> 0 or d.h <> '{0,0,0,0,0}'::int[]
      ),
        held as materialized (
          select s.tenant_id, s.product_id
          from public.product_rating_summary s
          join net d on d.tenant_id = s.tenant_id and d.product_id = s.product_id
          order by s.tenant_id, s.product_id
          for update of s
        ),
        moved as (
          update public.product_rating_summary s set
            published_count = s.published_count + d.n,
            verified_count = s.verified_count + d.v,
            rating_sum = s.rating_sum + d.s,
            verified_rating_sum = s.verified_rating_sum + d.vs,
            histogram = array[
              s.histogram[1] + d.h[1],
              s.histogram[2] + d.h[2],
              s.histogram[3] + d.h[3],
              s.histogram[4] + d.h[4],
              s.histogram[5] + d.h[5]
            ],
            updated_at = now()
          from held k
          join net d on d.tenant_id = k.tenant_id and d.product_id = k.product_id
          where s.tenant_id = k.tenant_id and s.product_id = k.product_id
          returning s.tenant_id, s.product_id
        )
        insert into public.product_rating_summary as s
          (tenant_id, product_id, published_count, verified_count, rating_sum,
           verified_rating_sum, histogram, updated_at)
        select d.tenant_id, d.product_id, d.n, d.v, d.s, d.vs, d.h, now()
        from net d
        where not exists (
          select 1 from moved m where m.tenant_id = d.tenant_id and m.product_id = d.product_id
        )
        order by d.tenant_id, d.product_id
        on conflict (tenant_id, product_id) do update set
          published_count = s.published_count + excluded.published_count,
          verified_count = s.verified_count + excluded.verified_count,
          rating_sum = s.rating_sum + excluded.rating_sum,
          verified_rating_sum = s.verified_rating_sum + excluded.verified_rating_sum,
          histogram = array[
            s.histogram[1] + excluded.histogram[1],
            s.histogram[2] + excluded.histogram[2],
            s.histogram[3] + excluded.histogram[3],
            s.histogram[4] + excluded.histogram[4],
            s.histogram[5] + excluded.histogram[5]
          ],
          updated_at = excluded.updated_at;
        return null;
      end;
      $$;

CREATE FUNCTION public.reviews_product_rating_summary_after_insert() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$
      declare
        v_lock_key bigint;
        v_locked boolean := false;
      begin
        for v_lock_key in
          select distinct
            hashtextextended('product_rating_summary:' || k.tenant_id::text || ':' || k.product_id, 0)
              as lock_key
          from (
          select d.*
          from (
            select
              c.tenant_id,
              c.product_id,
              sum(c.sign)::int as n,
              coalesce(sum(c.sign) filter (where c.app_verification_status = 'verified_buyer'), 0)::int as v,
              sum(c.sign * c.published_rating)::int as s,
              coalesce(
                sum(c.sign * c.published_rating) filter (where c.app_verification_status = 'verified_buyer'),
                0
              )::int as vs,
              array[
                coalesce(sum(c.sign) filter (where c.published_rating = 1), 0)::int,
                coalesce(sum(c.sign) filter (where c.published_rating = 2), 0)::int,
                coalesce(sum(c.sign) filter (where c.published_rating = 3), 0)::int,
                coalesce(sum(c.sign) filter (where c.published_rating = 4), 0)::int,
                coalesce(sum(c.sign) filter (where c.published_rating = 5), 0)::int
              ] as h
            from (select 1 as sign, n.* from new_rows n) c
            where c.state = 'published'
              and c.subject_kind = 'product'
              and c.product_id is not null
              and c.published_rating between 1 and 5
            group by c.tenant_id, c.product_id
          ) d
          where d.n <> 0 or d.v <> 0 or d.s <> 0 or d.vs <> 0 or d.h <> '{0,0,0,0,0}'::int[]
      ) k
          order by 1
        loop
          perform pg_advisory_xact_lock(v_lock_key);
          v_locked := true;
        end loop;
        if not v_locked then
          return null;
        end if;

        with net as materialized (
          select d.*
          from (
            select
              c.tenant_id,
              c.product_id,
              sum(c.sign)::int as n,
              coalesce(sum(c.sign) filter (where c.app_verification_status = 'verified_buyer'), 0)::int as v,
              sum(c.sign * c.published_rating)::int as s,
              coalesce(
                sum(c.sign * c.published_rating) filter (where c.app_verification_status = 'verified_buyer'),
                0
              )::int as vs,
              array[
                coalesce(sum(c.sign) filter (where c.published_rating = 1), 0)::int,
                coalesce(sum(c.sign) filter (where c.published_rating = 2), 0)::int,
                coalesce(sum(c.sign) filter (where c.published_rating = 3), 0)::int,
                coalesce(sum(c.sign) filter (where c.published_rating = 4), 0)::int,
                coalesce(sum(c.sign) filter (where c.published_rating = 5), 0)::int
              ] as h
            from (select 1 as sign, n.* from new_rows n) c
            where c.state = 'published'
              and c.subject_kind = 'product'
              and c.product_id is not null
              and c.published_rating between 1 and 5
            group by c.tenant_id, c.product_id
          ) d
          where d.n <> 0 or d.v <> 0 or d.s <> 0 or d.vs <> 0 or d.h <> '{0,0,0,0,0}'::int[]
      ),
        held as materialized (
          select s.tenant_id, s.product_id
          from public.product_rating_summary s
          join net d on d.tenant_id = s.tenant_id and d.product_id = s.product_id
          order by s.tenant_id, s.product_id
          for update of s
        ),
        moved as (
          update public.product_rating_summary s set
            published_count = s.published_count + d.n,
            verified_count = s.verified_count + d.v,
            rating_sum = s.rating_sum + d.s,
            verified_rating_sum = s.verified_rating_sum + d.vs,
            histogram = array[
              s.histogram[1] + d.h[1],
              s.histogram[2] + d.h[2],
              s.histogram[3] + d.h[3],
              s.histogram[4] + d.h[4],
              s.histogram[5] + d.h[5]
            ],
            updated_at = now()
          from held k
          join net d on d.tenant_id = k.tenant_id and d.product_id = k.product_id
          where s.tenant_id = k.tenant_id and s.product_id = k.product_id
          returning s.tenant_id, s.product_id
        )
        insert into public.product_rating_summary as s
          (tenant_id, product_id, published_count, verified_count, rating_sum,
           verified_rating_sum, histogram, updated_at)
        select d.tenant_id, d.product_id, d.n, d.v, d.s, d.vs, d.h, now()
        from net d
        where not exists (
          select 1 from moved m where m.tenant_id = d.tenant_id and m.product_id = d.product_id
        )
        order by d.tenant_id, d.product_id
        on conflict (tenant_id, product_id) do update set
          published_count = s.published_count + excluded.published_count,
          verified_count = s.verified_count + excluded.verified_count,
          rating_sum = s.rating_sum + excluded.rating_sum,
          verified_rating_sum = s.verified_rating_sum + excluded.verified_rating_sum,
          histogram = array[
            s.histogram[1] + excluded.histogram[1],
            s.histogram[2] + excluded.histogram[2],
            s.histogram[3] + excluded.histogram[3],
            s.histogram[4] + excluded.histogram[4],
            s.histogram[5] + excluded.histogram[5]
          ],
          updated_at = excluded.updated_at;
        return null;
      end;
      $$;

CREATE FUNCTION public.reviews_product_rating_summary_after_update() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$
      declare
        v_lock_key bigint;
        v_locked boolean := false;
      begin
        for v_lock_key in
          select distinct
            hashtextextended('product_rating_summary:' || k.tenant_id::text || ':' || k.product_id, 0)
              as lock_key
          from (
          select d.*
          from (
            select
              c.tenant_id,
              c.product_id,
              sum(c.sign)::int as n,
              coalesce(sum(c.sign) filter (where c.app_verification_status = 'verified_buyer'), 0)::int as v,
              sum(c.sign * c.published_rating)::int as s,
              coalesce(
                sum(c.sign * c.published_rating) filter (where c.app_verification_status = 'verified_buyer'),
                0
              )::int as vs,
              array[
                coalesce(sum(c.sign) filter (where c.published_rating = 1), 0)::int,
                coalesce(sum(c.sign) filter (where c.published_rating = 2), 0)::int,
                coalesce(sum(c.sign) filter (where c.published_rating = 3), 0)::int,
                coalesce(sum(c.sign) filter (where c.published_rating = 4), 0)::int,
                coalesce(sum(c.sign) filter (where c.published_rating = 5), 0)::int
              ] as h
            from (select -1 as sign, o.* from old_rows o union all select 1 as sign, n.* from new_rows n) c
            where c.state = 'published'
              and c.subject_kind = 'product'
              and c.product_id is not null
              and c.published_rating between 1 and 5
            group by c.tenant_id, c.product_id
          ) d
          where d.n <> 0 or d.v <> 0 or d.s <> 0 or d.vs <> 0 or d.h <> '{0,0,0,0,0}'::int[]
      ) k
          order by 1
        loop
          perform pg_advisory_xact_lock(v_lock_key);
          v_locked := true;
        end loop;
        if not v_locked then
          return null;
        end if;

        with net as materialized (
          select d.*
          from (
            select
              c.tenant_id,
              c.product_id,
              sum(c.sign)::int as n,
              coalesce(sum(c.sign) filter (where c.app_verification_status = 'verified_buyer'), 0)::int as v,
              sum(c.sign * c.published_rating)::int as s,
              coalesce(
                sum(c.sign * c.published_rating) filter (where c.app_verification_status = 'verified_buyer'),
                0
              )::int as vs,
              array[
                coalesce(sum(c.sign) filter (where c.published_rating = 1), 0)::int,
                coalesce(sum(c.sign) filter (where c.published_rating = 2), 0)::int,
                coalesce(sum(c.sign) filter (where c.published_rating = 3), 0)::int,
                coalesce(sum(c.sign) filter (where c.published_rating = 4), 0)::int,
                coalesce(sum(c.sign) filter (where c.published_rating = 5), 0)::int
              ] as h
            from (select -1 as sign, o.* from old_rows o union all select 1 as sign, n.* from new_rows n) c
            where c.state = 'published'
              and c.subject_kind = 'product'
              and c.product_id is not null
              and c.published_rating between 1 and 5
            group by c.tenant_id, c.product_id
          ) d
          where d.n <> 0 or d.v <> 0 or d.s <> 0 or d.vs <> 0 or d.h <> '{0,0,0,0,0}'::int[]
      ),
        held as materialized (
          select s.tenant_id, s.product_id
          from public.product_rating_summary s
          join net d on d.tenant_id = s.tenant_id and d.product_id = s.product_id
          order by s.tenant_id, s.product_id
          for update of s
        ),
        moved as (
          update public.product_rating_summary s set
            published_count = s.published_count + d.n,
            verified_count = s.verified_count + d.v,
            rating_sum = s.rating_sum + d.s,
            verified_rating_sum = s.verified_rating_sum + d.vs,
            histogram = array[
              s.histogram[1] + d.h[1],
              s.histogram[2] + d.h[2],
              s.histogram[3] + d.h[3],
              s.histogram[4] + d.h[4],
              s.histogram[5] + d.h[5]
            ],
            updated_at = now()
          from held k
          join net d on d.tenant_id = k.tenant_id and d.product_id = k.product_id
          where s.tenant_id = k.tenant_id and s.product_id = k.product_id
          returning s.tenant_id, s.product_id
        )
        insert into public.product_rating_summary as s
          (tenant_id, product_id, published_count, verified_count, rating_sum,
           verified_rating_sum, histogram, updated_at)
        select d.tenant_id, d.product_id, d.n, d.v, d.s, d.vs, d.h, now()
        from net d
        where not exists (
          select 1 from moved m where m.tenant_id = d.tenant_id and m.product_id = d.product_id
        )
        order by d.tenant_id, d.product_id
        on conflict (tenant_id, product_id) do update set
          published_count = s.published_count + excluded.published_count,
          verified_count = s.verified_count + excluded.verified_count,
          rating_sum = s.rating_sum + excluded.rating_sum,
          verified_rating_sum = s.verified_rating_sum + excluded.verified_rating_sum,
          histogram = array[
            s.histogram[1] + excluded.histogram[1],
            s.histogram[2] + excluded.histogram[2],
            s.histogram[3] + excluded.histogram[3],
            s.histogram[4] + excluded.histogram[4],
            s.histogram[5] + excluded.histogram[5]
          ],
          updated_at = excluded.updated_at;
        return null;
      end;
      $$;

CREATE FUNCTION public.reviews_product_rating_summary_prevent_live_delete() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$
begin
  if old.published_count > 0 and pg_trigger_depth() = 1 then
    raise exception
      'product_rating_summary row for product % still counts % published reviews',
      old.product_id, old.published_count
      using errcode = '23514', constraint = 'product_rating_summary_live_delete_blocked';
  end if;
  return old;
end;
$$;

CREATE FUNCTION public.reviews_refuse_tombstoned_key() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$
begin
  if exists (
    select 1 from public.erasure_tombstone
    where tenant_id = new.tenant_id and import_key = new.import_key and review_id <> new.id
  ) then
    raise exception 'import key belongs to an erased review' using errcode = '23P01';
  end if;
  return new;
end;
$$;

CREATE FUNCTION public.reviews_refuse_tombstoned_ref() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$
begin
  if exists (
    select 1 from public.erasure_tombstone
    where tenant_id = new.tenant_id and source = new.source and source_id = new.source_id
  ) then
    raise exception 'vendor reference belongs to an erased review' using errcode = '23P01';
  end if;
  return new;
end;
$$;

CREATE FUNCTION public.reviews_review_erased_clear_moderation_alerts() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$
begin
  if new.state = 'erased' or new.scrubbed_at is not null then
    delete from public.moderation_alert where tenant_id = new.tenant_id and review_id = new.id;
  end if;
  return null;
end;
$$;

CREATE FUNCTION public.reviews_review_erased_clear_shopper_signals() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$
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

CREATE FUNCTION public.reviews_review_erased_clear_translations() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$
begin
  if new.state = 'erased' or new.scrubbed_at is not null then
    delete from public.review_translation where tenant_id = new.tenant_id and review_id = new.id;
    delete from public.review_translation_lease where tenant_id = new.tenant_id and review_id = new.id;
  end if;
  return null;
end;
$$;

CREATE FUNCTION public.reviews_review_erasure_irreversible() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$
begin
  if tg_op = 'DELETE' then
    raise exception 'review rows are never deleted' using errcode = '55000';
  end if;
  if old.state = 'erased' and new.state is distinct from 'erased' then
    raise exception 'an erased review cannot be revived' using errcode = '55000';
  end if;
  if old.erased_at is not null and new.erased_at is null then
    raise exception 'review.erased_at cannot be cleared' using errcode = '55000';
  end if;
  if old.scrubbed_at is not null and new.scrubbed_at is null then
    raise exception 'review.scrubbed_at cannot be cleared' using errcode = '55000';
  end if;
  return new;
end;
$$;

CREATE FUNCTION public.reviews_revision_append_only() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$
begin
  if tg_op = 'UPDATE'
     and current_setting('reviews.erasing', true) = 'on'
     and exists (
       select 1 from public.review r
       where r.tenant_id = old.tenant_id and r.id = old.review_id and r.state = 'erased'
     )
     and old.erased_at is null
     and new.erased_at is not null
     and new.tenant_id is not distinct from old.tenant_id
     and new.review_id is not distinct from old.review_id
     and new.n is not distinct from old.n
     and new.submitted_at is not distinct from old.submitted_at
     and new.title is null
     and new.body is null
     and new.rating is null
     and new.body_hash is null
  then
    return new;
  end if;
  raise exception '% is append-only', tg_table_name using errcode = '55000';
end;
$$;

CREATE FUNCTION public.reviews_stamp_outbound_webhook_delivery_defaults() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $_$
begin
  if new.lifecycle_generation is null then
    select t.lifecycle_generation into new.lifecycle_generation
    from public.tenant t where t.id = new.tenant_id;
  end if;
  if new.review_id is null and new.payload_json->>'reviewId'
    ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  then
    new.review_id := (new.payload_json->>'reviewId')::uuid;
  end if;
  return new;
end;
$_$;

CREATE FUNCTION public.reviews_strict_append_only() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$
begin
  raise exception '% is append-only', tg_table_name using errcode = '55000';
end;
$$;

CREATE FUNCTION public.reviews_tenant_bump_lifecycle_generation() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$
begin
  if old.uninstalled_at is distinct from new.uninstalled_at
    or old.redact_requested_at is distinct from new.redact_requested_at
    or old.redacted_at is distinct from new.redacted_at
    or current_setting('reviews.bump_lifecycle_generation', true) = 'on'
  then
    new.lifecycle_generation := old.lifecycle_generation + 1;
  else
    new.lifecycle_generation := old.lifecycle_generation;
  end if;
  return new;
end;
$$;

CREATE FUNCTION public.reviews_tenant_redacted_clear_sync_state() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$
declare
  v_outer_tenant uuid := public.archway_tenant_id();
begin
  if v_outer_tenant is not null and v_outer_tenant <> new.id then
    raise exception 'tenant_scope_mismatch' using errcode = '42501';
  end if;
  if v_outer_tenant is null then
    perform set_config('app.workspace_id', new.id::text, true);
  end if;
  delete from public.product_rating_sync_state where tenant_id = new.id;
  if v_outer_tenant is null then
    perform set_config('app.workspace_id', '', true);
  end if;
  return null;
exception when others then
  raise;
end;
$$;

CREATE FUNCTION public.reviews_video_cleanup_identity_immutable() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$
begin
  if new.id is distinct from old.id
     or new.tenant_id is distinct from old.tenant_id
     or new.provider is distinct from old.provider
     or new.ref_kind is distinct from old.ref_kind
     or new.external_ref_id is distinct from old.external_ref_id
     or new.created_at is distinct from old.created_at
  then
    raise exception 'review_media_video_cleanup identity is immutable' using errcode = '55000';
  end if;
  return new;
end;
$$;

CREATE FUNCTION public.shared_readable_products() RETURNS TABLE(owner_tenant_id uuid, product_id text)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    SET row_security TO 'off'
    AS $$
  SELECT m.tenant_id, m.product_id
  FROM public.product_review_group_share s
  JOIN public.tenant ot
    ON ot.id OPERATOR(pg_catalog.=) s.owner_tenant_id
   AND ot.uninstalled_at IS NULL
   AND ot.redact_requested_at IS NULL
   AND ot.redacted_at IS NULL
  JOIN public.product_review_group_member m
    ON m.tenant_id OPERATOR(pg_catalog.=) s.owner_tenant_id
   AND m.group_id OPERATOR(pg_catalog.=) s.group_id
  WHERE s.target_tenant_id OPERATOR(pg_catalog.=) (SELECT public.archway_tenant_id())
    AND s.status OPERATOR(pg_catalog.=) 'accepted'::text;
$$;

SET default_tablespace = '';

CREATE TABLE public.api_replay_nonce (
    scope text NOT NULL,
    nonce_hash bytea NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.api_replay_nonce FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.api_replay_nonce IS 'Cross-replica replay guard for signed API requests. Reached only through claim_api_replay_nonce and prune_api_replay_nonces.';

CREATE TABLE public.attribution_rollup_state (
    tenant_id uuid NOT NULL,
    watermark_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.attribution_rollup_state FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.attribution_rollup_state IS 'Per-tenant watermark tracking incremental review attribution daily rollup refreshes.';

CREATE TABLE public.checkout_cro_daily_rollup (
    tenant_id uuid NOT NULL,
    experiment_id text NOT NULL,
    variant_key text NOT NULL,
    day_utc date NOT NULL,
    currency_code text,
    sessions integer DEFAULT 0 NOT NULL,
    orders integer DEFAULT 0 NOT NULL,
    revenue_cents bigint DEFAULT 0,
    revenue_sq_sum numeric DEFAULT 0,
    updated_at timestamp with time zone NOT NULL,
    amount_in_minor_units boolean DEFAULT false NOT NULL,
    CONSTRAINT checkout_cro_daily_rollup_orders_check CHECK ((orders >= 0)),
    CONSTRAINT checkout_cro_daily_rollup_revenue_cents_check CHECK ((revenue_cents >= 0)),
    CONSTRAINT checkout_cro_daily_rollup_revenue_sq_sum_check CHECK ((revenue_sq_sum >= (0)::numeric)),
    CONSTRAINT checkout_cro_daily_rollup_sessions_check CHECK ((sessions >= 0))
);

ALTER TABLE ONLY public.checkout_cro_daily_rollup FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.checkout_cro_daily_rollup IS 'Daily aggregated Checkout CRO impression, conversion, and revenue rollup metrics per variant.';

CREATE TABLE public.checkout_cro_exposure (
    tenant_id uuid NOT NULL,
    experiment_id text NOT NULL,
    cart_token text NOT NULL,
    variant_key text NOT NULL,
    slot text NOT NULL,
    currency_code text NOT NULL,
    subtotal_cents bigint NOT NULL,
    exposed_at timestamp with time zone NOT NULL,
    CONSTRAINT checkout_cro_exposure_subtotal_cents_check CHECK ((subtotal_cents >= 0))
);

ALTER TABLE ONLY public.checkout_cro_exposure FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.checkout_cro_exposure IS 'Tenant-scoped Checkout CRO variant assignment and exposure records for active experiments.';

CREATE TABLE public.checkout_cro_order_attribution (
    tenant_id uuid NOT NULL,
    experiment_id text NOT NULL,
    order_id text NOT NULL,
    variant_key text NOT NULL,
    cart_token text,
    currency_code text NOT NULL,
    order_total_cents bigint NOT NULL,
    attributed_at timestamp with time zone NOT NULL,
    amount_in_minor_units boolean DEFAULT false NOT NULL,
    cancelled_at timestamp with time zone,
    CONSTRAINT checkout_cro_order_attribution_order_total_cents_check CHECK ((order_total_cents >= 0))
);

ALTER TABLE ONLY public.checkout_cro_order_attribution FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.checkout_cro_order_attribution IS 'Order-level attribution records linking Checkout CRO exposures to completed orders.';

CREATE TABLE public.collection_command (
    tenant_id uuid NOT NULL,
    command_id uuid NOT NULL,
    link_digest bytea NOT NULL,
    review_id uuid NOT NULL,
    CONSTRAINT collection_command_link_digest_check CHECK ((octet_length(link_digest) = 32))
);

ALTER TABLE ONLY public.collection_command FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.collection_command IS 'Append-only idempotency receipts for review collection dispatch commands.';

CREATE TABLE public.collection_submit_rate (
    tenant_id uuid NOT NULL,
    request_id uuid NOT NULL,
    product_id text NOT NULL,
    day_utc date NOT NULL,
    submit_count integer DEFAULT 0 NOT NULL,
    CONSTRAINT collection_submit_rate_submit_count_check CHECK ((submit_count >= 0))
);

ALTER TABLE ONLY public.collection_submit_rate FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.collection_submit_rate IS 'Per-tenant rate-limiting buckets for public review submission intake.';

CREATE TABLE public.config_apply_receipt (
    tenant_id uuid NOT NULL,
    idempotency_key_sha256 text NOT NULL,
    request_fingerprint_sha256 text NOT NULL,
    plan_hash text NOT NULL,
    before_revision text NOT NULL,
    after_revision text NOT NULL,
    after_content_sha256 text NOT NULL,
    actor_id text NOT NULL,
    actor_role text NOT NULL,
    receipt_json jsonb NOT NULL,
    created_at timestamp with time zone NOT NULL,
    CONSTRAINT config_apply_receipt_after_content_sha256_check CHECK ((after_content_sha256 ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT config_apply_receipt_idempotency_key_sha256_check CHECK ((idempotency_key_sha256 ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT config_apply_receipt_request_fingerprint_sha256_check CHECK ((request_fingerprint_sha256 ~ '^[0-9a-f]{64}$'::text))
);

ALTER TABLE ONLY public.config_apply_receipt FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.config_apply_receipt IS 'Append-only receipts recording Estate Config-as-Code apply plans, digests, and outcomes.';

CREATE TABLE public.custom_question_definition (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    attribute_key text NOT NULL,
    kind text NOT NULL,
    label text NOT NULL,
    help_text text,
    required boolean DEFAULT false NOT NULL,
    enabled boolean DEFAULT true NOT NULL,
    sort_order integer DEFAULT 0 NOT NULL,
    scope text DEFAULT 'store'::text NOT NULL,
    product_ids text[] DEFAULT '{}'::text[] NOT NULL,
    low_label text,
    mid_label text,
    high_label text,
    options text[],
    max_selections smallint,
    display_on_review_card boolean,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    variant_product_id text,
    variant_ids text[],
    CONSTRAINT custom_question_definition_attribute_key_check CHECK ((attribute_key ~ '^[a-z0-9][a-z0-9_-]{0,48}$'::text)),
    CONSTRAINT custom_question_definition_help_text_check CHECK (((char_length(help_text) >= 1) AND (char_length(help_text) <= 200))),
    CONSTRAINT custom_question_definition_high_label_check CHECK (((char_length(high_label) >= 1) AND (char_length(high_label) <= 36))),
    CONSTRAINT custom_question_definition_kind_check CHECK ((kind = ANY (ARRAY['scale_1_5'::text, 'single_choice'::text, 'multi_choice'::text, 'profile_attribute'::text]))),
    CONSTRAINT custom_question_definition_label_check CHECK (((char_length(label) >= 1) AND (char_length(label) <= 60))),
    CONSTRAINT custom_question_definition_low_label_check CHECK (((char_length(low_label) >= 1) AND (char_length(low_label) <= 36))),
    CONSTRAINT custom_question_definition_max_selections_check CHECK (((max_selections >= 1) AND (max_selections <= 5))),
    CONSTRAINT custom_question_definition_mid_label_check CHECK (((char_length(mid_label) >= 1) AND (char_length(mid_label) <= 36))),
    CONSTRAINT custom_question_definition_multi_choice_shape CHECK (((kind <> 'multi_choice'::text) OR ((options IS NOT NULL) AND (max_selections IS NOT NULL) AND (max_selections <= cardinality(options)) AND (low_label IS NULL) AND (mid_label IS NULL) AND (high_label IS NULL) AND (display_on_review_card IS NULL)))),
    CONSTRAINT custom_question_definition_options_check CHECK ((((cardinality(options) >= 2) AND (cardinality(options) <= 12)) AND (array_position(options, NULL::text) IS NULL))),
    CONSTRAINT custom_question_definition_product_ids_check CHECK (((cardinality(product_ids) <= 500) AND (array_position(product_ids, NULL::text) IS NULL))),
    CONSTRAINT custom_question_definition_profile_shape CHECK (((kind <> 'profile_attribute'::text) OR ((options IS NOT NULL) AND (display_on_review_card IS NOT NULL) AND (low_label IS NULL) AND (mid_label IS NULL) AND (high_label IS NULL) AND (max_selections IS NULL)))),
    CONSTRAINT custom_question_definition_scale_shape CHECK (((kind <> 'scale_1_5'::text) OR ((low_label IS NOT NULL) AND (mid_label IS NOT NULL) AND (high_label IS NOT NULL) AND (options IS NULL) AND (max_selections IS NULL) AND (display_on_review_card IS NULL)))),
    CONSTRAINT custom_question_definition_scope_check CHECK ((scope = ANY (ARRAY['store'::text, 'products'::text, 'variants'::text]))),
    CONSTRAINT custom_question_definition_scope_products CHECK (((scope = 'products'::text) = (cardinality(product_ids) > 0))),
    CONSTRAINT custom_question_definition_single_choice_shape CHECK (((kind <> 'single_choice'::text) OR ((options IS NOT NULL) AND (low_label IS NULL) AND (mid_label IS NULL) AND (high_label IS NULL) AND (max_selections IS NULL) AND (display_on_review_card IS NULL)))),
    CONSTRAINT custom_question_definition_sort_order_check CHECK (((sort_order >= 0) AND (sort_order <= 10000))),
    CONSTRAINT custom_question_definition_variant_target CHECK (
CASE
    WHEN (scope = 'variants'::text) THEN ((variant_product_id IS NOT NULL) AND (variant_product_id ~ '^[A-Za-z0-9_:./-]{1,128}$'::text) AND (variant_ids IS NOT NULL) AND (array_ndims(variant_ids) = 1) AND ((cardinality(variant_ids) >= 1) AND (cardinality(variant_ids) <= 500)) AND (array_position(variant_ids, NULL::text) IS NULL))
    ELSE ((variant_product_id IS NULL) AND (variant_ids IS NULL))
END)
);

ALTER TABLE ONLY public.custom_question_definition FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.custom_question_definition IS 'Merchant-configured custom review question definitions and variant applicability.';

CREATE TABLE public.customer_data_request_export (
    id uuid NOT NULL,
    tenant_id uuid NOT NULL,
    shopify_data_request_id text,
    payload_json jsonb NOT NULL,
    review_count integer DEFAULT 0 NOT NULL,
    question_count integer DEFAULT 0 NOT NULL,
    sampling_count integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    customer_id text,
    email_hmac bytea
);

ALTER TABLE ONLY public.customer_data_request_export FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.customer_data_request_export IS 'Assembled customer data request exports, held until expires_at for merchant download.';

CREATE TABLE public.customer_redaction_job (
    id uuid NOT NULL,
    tenant_id uuid NOT NULL,
    customer_id text,
    revision integer DEFAULT 1 NOT NULL,
    emails_enc text,
    emails_enc_key_id text,
    email_hmacs jsonb DEFAULT '[]'::jsonb NOT NULL,
    order_ids text[] DEFAULT '{}'::text[] NOT NULL,
    review_ids uuid[] DEFAULT '{}'::uuid[] NOT NULL,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    completed_at timestamp with time zone,
    CONSTRAINT customer_redaction_job_customer_id_check CHECK (((customer_id IS NULL) OR ((length(customer_id) >= 1) AND (length(customer_id) <= 255)))),
    CONSTRAINT customer_redaction_job_customer_id_open CHECK ((((completed_at IS NULL) AND (customer_id IS NOT NULL)) OR ((completed_at IS NOT NULL) AND (customer_id IS NULL)))),
    CONSTRAINT customer_redaction_job_enc_pair CHECK ((((emails_enc IS NULL) AND (emails_enc_key_id IS NULL)) OR ((emails_enc IS NOT NULL) AND (emails_enc_key_id IS NOT NULL)))),
    CONSTRAINT customer_redaction_job_revision_check CHECK ((revision >= 1))
);

ALTER TABLE ONLY public.customer_redaction_job FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.customer_redaction_job IS 'Durable job state coordinating GDPR/CCPA customer redaction sweeps across tenant data.';

CREATE TABLE public.decision (
    seq bigint NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    review_id uuid NOT NULL,
    revision_n integer NOT NULL,
    scope public.decision_scope NOT NULL,
    action public.decision_action NOT NULL,
    reason_code public.rejection_reason,
    evidence jsonb,
    actor_kind public.decision_actor_kind NOT NULL,
    actor_id text,
    actor_role text,
    rule public.rule_name,
    policy_version integer,
    state_before public.publication_state NOT NULL,
    state_after public.publication_state NOT NULL,
    reverts_decision_id uuid,
    command_id text NOT NULL,
    at timestamp with time zone NOT NULL,
    CONSTRAINT decision_actor_shape CHECK ((((actor_kind = 'person'::public.decision_actor_kind) AND (actor_id IS NOT NULL) AND (rule IS NULL) AND (policy_version IS NULL)) OR ((actor_kind = 'rule'::public.decision_actor_kind) AND (rule IS NOT NULL) AND (policy_version IS NOT NULL) AND (actor_id IS NULL)) OR ((actor_kind = 'import'::public.decision_actor_kind) AND (rule IS NULL)))),
    CONSTRAINT decision_evidence_required CHECK (((action = ANY (ARRAY['reject'::public.decision_action, 'unpublish'::public.decision_action])) = (evidence IS NOT NULL))),
    CONSTRAINT decision_reason_required CHECK (((action = ANY (ARRAY['reject'::public.decision_action, 'unpublish'::public.decision_action])) = (reason_code IS NOT NULL))),
    CONSTRAINT decision_revert_names_target CHECK (((action = 'revert'::public.decision_action) = (reverts_decision_id IS NOT NULL))),
    CONSTRAINT decision_revision_scope CHECK (((scope = 'review'::public.decision_scope) OR (action = ANY (ARRAY['publish'::public.decision_action, 'reject'::public.decision_action]))))
);

ALTER TABLE ONLY public.decision FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.decision IS 'Append-only moderation decision ledger capturing publish, reject, unpublish, and revert actions.';

ALTER TABLE public.decision ALTER COLUMN seq ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.decision_seq_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

CREATE TABLE public.email_opt_out_inbox (
    tenant_id uuid NOT NULL,
    workspace_id uuid NOT NULL,
    event_id uuid NOT NULL,
    recipient_digest bytea NOT NULL,
    received_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT email_opt_out_inbox_recipient_digest_check CHECK ((octet_length(recipient_digest) = 32))
);

ALTER TABLE ONLY public.email_opt_out_inbox FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.email_opt_out_inbox IS 'Append-only email opt-out inbox keyed by distinct Reviews tenant_id, host workspace_id, and event_id.';

CREATE TABLE public.erasure_tombstone (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    review_id uuid NOT NULL,
    import_key text,
    source text,
    source_id text,
    created_at timestamp with time zone NOT NULL,
    CONSTRAINT erasure_tombstone_one_kind CHECK ((((import_key IS NOT NULL) AND (source IS NULL) AND (source_id IS NULL)) OR ((import_key IS NULL) AND (source IS NOT NULL) AND (source_id IS NOT NULL))))
);

ALTER TABLE ONLY public.erasure_tombstone FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.erasure_tombstone IS 'Append-only erasure tombstones preventing re-import of redacted reviews.';

CREATE TABLE public.escalation (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    review_id uuid NOT NULL,
    revision integer NOT NULL,
    trigger text NOT NULL,
    idempotency_key text NOT NULL,
    cx_case_id text,
    created_at timestamp with time zone NOT NULL
);

ALTER TABLE ONLY public.escalation FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.escalation IS 'Moderation escalation items requiring lead reviewer attention.';

CREATE TABLE public.feed_entry (
    review_id uuid NOT NULL,
    tenant_id uuid NOT NULL,
    state public.feed_state DEFAULT 'not_sent'::public.feed_state NOT NULL,
    last_feed_id text,
    updated_at timestamp with time zone NOT NULL
);

ALTER TABLE ONLY public.feed_entry FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.feed_entry IS 'Rendered syndication feed entries prepared for Google, Meta, and retail channels.';

CREATE TABLE public.feed_token (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    token_hash text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    expires_at timestamp with time zone,
    channel text DEFAULT 'google_v2_4'::text NOT NULL,
    CONSTRAINT feed_token_channel_check CHECK ((channel = ANY (ARRAY['google_v2_4'::text, 'meta_commerce'::text, 'tiktok_shop'::text, 'retail_syndication'::text])))
);

ALTER TABLE ONLY public.feed_token FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.feed_token IS 'Hashed rotating bearer tokens authenticating external syndication feed pulls.';

CREATE TABLE public.host_install (
    tenant_id uuid NOT NULL,
    host public.host_kind NOT NULL,
    deployment text DEFAULT 'default'::text NOT NULL,
    shop_domain text NOT NULL,
    install_state text DEFAULT 'installed'::text NOT NULL,
    scopes text[] DEFAULT '{}'::text[] NOT NULL,
    installed_at timestamp with time zone NOT NULL,
    uninstalled_at timestamp with time zone,
    updated_at timestamp with time zone NOT NULL,
    storefront_config_digest text,
    authorized_at timestamp with time zone,
    token_exchange_error text,
    lead_user_ids text[] DEFAULT '{}'::text[] NOT NULL
);

ALTER TABLE ONLY public.host_install FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.host_install IS 'Per-tenant host installation records for Shopify and Archway Commerce deployments.';

COMMENT ON COLUMN public.host_install.authorized_at IS 'When the host token exchange last succeeded for this install. NULL means the install is not authorized yet.';

COMMENT ON COLUMN public.host_install.token_exchange_error IS 'The last host token exchange failure for this install, cleared when an exchange succeeds.';

COMMENT ON COLUMN public.host_install.lead_user_ids IS 'Host staff user ids recorded as leads for this install.';

CREATE TABLE public.host_token_custody (
    tenant_key text NOT NULL,
    app text NOT NULL,
    shop_domain text NOT NULL,
    host text NOT NULL,
    deployment text NOT NULL,
    mode text NOT NULL,
    grant_id text NOT NULL,
    scopes text[] NOT NULL,
    obtained_at timestamp with time zone NOT NULL,
    expires_at timestamp with time zone,
    refresh_token_expires_at timestamp with time zone,
    access_token_hash text NOT NULL,
    key_id text NOT NULL,
    access_token_ciphertext bytea NOT NULL,
    access_token_iv bytea NOT NULL,
    access_token_tag bytea NOT NULL,
    refresh_token_ciphertext bytea,
    refresh_token_iv bytea,
    refresh_token_tag bytea,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    CONSTRAINT host_token_custody_access_token_hash_check CHECK ((access_token_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT host_token_custody_access_token_iv_check CHECK ((octet_length(access_token_iv) = 12)),
    CONSTRAINT host_token_custody_access_token_tag_check CHECK ((octet_length(access_token_tag) = 16)),
    CONSTRAINT host_token_custody_app_check CHECK ((app ~ '^[a-z0-9][a-z0-9_-]{0,63}$'::text)),
    CONSTRAINT host_token_custody_deployment_check CHECK (((length(deployment) >= 1) AND (length(deployment) <= 255))),
    CONSTRAINT host_token_custody_grant_id_check CHECK (((length(grant_id) >= 1) AND (length(grant_id) <= 255))),
    CONSTRAINT host_token_custody_host_check CHECK ((host = ANY (ARRAY['shopify'::text, 'commerce'::text]))),
    CONSTRAINT host_token_custody_key_id_check CHECK (((length(key_id) >= 1) AND (length(key_id) <= 128))),
    CONSTRAINT host_token_custody_mode_check CHECK ((mode = ANY (ARRAY['non-expiring'::text, 'expiring'::text]))),
    CONSTRAINT host_token_custody_mode_fields CHECK ((((mode = 'expiring'::text) AND (expires_at IS NOT NULL) AND (refresh_token_expires_at IS NOT NULL) AND (refresh_token_ciphertext IS NOT NULL) AND (refresh_token_iv IS NOT NULL) AND (refresh_token_tag IS NOT NULL)) OR ((mode = 'non-expiring'::text) AND (expires_at IS NULL) AND (refresh_token_expires_at IS NULL) AND (refresh_token_ciphertext IS NULL) AND (refresh_token_iv IS NULL) AND (refresh_token_tag IS NULL)))),
    CONSTRAINT host_token_custody_refresh_token_iv_check CHECK (((refresh_token_iv IS NULL) OR (octet_length(refresh_token_iv) = 12))),
    CONSTRAINT host_token_custody_refresh_token_tag_check CHECK (((refresh_token_tag IS NULL) OR (octet_length(refresh_token_tag) = 16))),
    CONSTRAINT host_token_custody_shop_domain_check CHECK (((length(shop_domain) >= 1) AND (length(shop_domain) <= 255))),
    CONSTRAINT host_token_custody_tenant_host CHECK ((split_part(tenant_key, ':'::text, 2) = host)),
    CONSTRAINT host_token_custody_tenant_key_check CHECK ((((length(tenant_key) >= 1) AND (length(tenant_key) <= 512)) AND (POSITION(('|'::text) IN (tenant_key)) = 0)))
);

ALTER TABLE ONLY public.host_token_custody FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.host_token_custody IS 'AES-256-GCM encrypted host OAuth token custody records isolated by app.token_custody_grant.';

CREATE TABLE public.host_webhook_delivery (
    tenant_key text NOT NULL,
    delivery_hash text NOT NULL,
    state text NOT NULL,
    claimed_at timestamp with time zone NOT NULL,
    seen_at timestamp with time zone NOT NULL,
    CONSTRAINT host_webhook_delivery_delivery_hash_check CHECK ((delivery_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT host_webhook_delivery_state_check CHECK ((state = ANY (ARRAY['claimed'::text, 'processed'::text]))),
    CONSTRAINT host_webhook_delivery_tenant_key_check CHECK ((((length(tenant_key) >= 1) AND (length(tenant_key) <= 512)) AND (POSITION(('|'::text) IN (tenant_key)) = 0)))
);

ALTER TABLE ONLY public.host_webhook_delivery FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.host_webhook_delivery IS 'Durable host webhook delivery claim log isolated by app.webhook_tenant_key.';

CREATE TABLE public.host_webhook_replay (
    tenant_key text NOT NULL,
    app text NOT NULL,
    topic text NOT NULL,
    body_sha256 text NOT NULL,
    state text NOT NULL,
    claimed_at timestamp with time zone NOT NULL,
    seen_at timestamp with time zone NOT NULL,
    CONSTRAINT host_webhook_replay_app_check CHECK ((app ~ '^[a-z0-9][a-z0-9_-]{0,63}$'::text)),
    CONSTRAINT host_webhook_replay_body_sha256_check CHECK ((body_sha256 ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT host_webhook_replay_state_check CHECK ((state = ANY (ARRAY['claimed'::text, 'done'::text, 'first_seen'::text]))),
    CONSTRAINT host_webhook_replay_state_fits_topic CHECK (((topic = 'lifecycle'::text) = (state = 'first_seen'::text))),
    CONSTRAINT host_webhook_replay_tenant_key_check CHECK ((((length(tenant_key) >= 1) AND (length(tenant_key) <= 512)) AND (POSITION(('|'::text) IN (tenant_key)) = 0))),
    CONSTRAINT host_webhook_replay_topic_check CHECK ((topic = ANY (ARRAY['customers/redact'::text, 'customers/data_request'::text, 'lifecycle'::text])))
);

ALTER TABLE ONLY public.host_webhook_replay FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.host_webhook_replay IS 'Durable host webhook replay ledger for privacy and lifecycle webhooks isolated by app.webhook_tenant_key.';

CREATE TABLE public.import_batch (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    source text NOT NULL,
    file_hash text NOT NULL,
    status public.import_batch_status NOT NULL,
    counts jsonb DEFAULT '{}'::jsonb NOT NULL,
    unmapped jsonb DEFAULT '[]'::jsonb NOT NULL,
    created_at timestamp with time zone NOT NULL,
    finished_at timestamp with time zone,
    reconciliation_report jsonb
);

ALTER TABLE ONLY public.import_batch FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.import_batch IS 'Migration and CSV review import batch jobs and completion receipts.';

COMMENT ON COLUMN public.import_batch.reconciliation_report IS 'The reconciliation report of the finished import: what matched, changed, conflicted or was skipped.';

CREATE TABLE public.import_preview (
    tenant_id uuid NOT NULL,
    id uuid NOT NULL,
    source text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    manifest jsonb NOT NULL,
    CONSTRAINT import_preview_manifest_check CHECK ((jsonb_typeof(manifest) = 'array'::text))
);

ALTER TABLE ONLY public.import_preview FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.import_preview IS 'Staged preview rows inspected prior to committing a review import batch.';

CREATE TABLE public.import_reply_restriction (
    tenant_id uuid NOT NULL,
    reference_digest bytea NOT NULL,
    product_digest bytea NOT NULL,
    permission_digest bytea NOT NULL,
    CONSTRAINT import_reply_restriction_permission_digest_check CHECK ((octet_length(permission_digest) = 32)),
    CONSTRAINT import_reply_restriction_product_digest_check CHECK ((octet_length(product_digest) = 32)),
    CONSTRAINT import_reply_restriction_reference_digest_check CHECK ((octet_length(reference_digest) = 32))
);

ALTER TABLE ONLY public.import_reply_restriction FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.import_reply_restriction IS 'Hashed restrictions preventing merchant replies to imported reviews lacking consent.';

CREATE TABLE public.incentive_additional_receipt (
    tenant_id uuid NOT NULL,
    review_id uuid NOT NULL,
    external_discount_id text NOT NULL,
    revoked_at timestamp with time zone,
    revocation_pending boolean DEFAULT true NOT NULL,
    revocation_attempts integer DEFAULT 0 NOT NULL,
    revocation_next_attempt_at timestamp with time zone,
    CONSTRAINT incentive_additional_receipt_check CHECK (((revoked_at IS NULL) OR (NOT revocation_pending))),
    CONSTRAINT incentive_additional_receipt_revocation_attempts_check CHECK ((revocation_attempts >= 0))
);

ALTER TABLE ONLY public.incentive_additional_receipt FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.incentive_additional_receipt IS 'Idempotency and revocation retry receipts for follow-up review incentive coupons.';

CREATE TABLE public.incentive_issuance (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    review_id uuid NOT NULL,
    reward_type text NOT NULL,
    reward_value integer NOT NULL,
    currency_code text,
    coupon_code text,
    external_discount_id text,
    provider text NOT NULL,
    state text NOT NULL,
    issued_at timestamp with time zone NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    revoked_at timestamp with time zone,
    erased_at timestamp with time zone,
    revocation_pending boolean DEFAULT false NOT NULL,
    revocation_attempts integer DEFAULT 0 NOT NULL,
    revocation_next_attempt_at timestamp with time zone,
    emailed_at timestamp with time zone,
    unresolved_creates bigint DEFAULT 0 NOT NULL,
    amount_unit_scale text DEFAULT 'legacy_hundredths'::text NOT NULL,
    min_order_cents integer,
    min_order_snapshotted boolean DEFAULT false NOT NULL,
    CONSTRAINT incentive_issuance_amount_unit_scale_check CHECK ((amount_unit_scale = ANY (ARRAY['legacy_hundredths'::text, 'iso4217_minor'::text]))),
    CONSTRAINT incentive_issuance_min_order_cents_check CHECK (((min_order_cents IS NULL) OR (min_order_cents >= 0))),
    CONSTRAINT incentive_issuance_reward_type_check CHECK ((reward_type = ANY (ARRAY['percentage_off'::text, 'fixed_amount_off'::text, 'free_shipping'::text, 'loyalty_points'::text]))),
    CONSTRAINT incentive_issuance_reward_value_check CHECK ((reward_value >= 0)),
    CONSTRAINT incentive_issuance_state_check CHECK ((state = ANY (ARRAY['pending'::text, 'issued'::text, 'revoked'::text, 'erased'::text])))
);

ALTER TABLE ONLY public.incentive_issuance FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.incentive_issuance IS 'Issued discount coupon codes and redemption linkage for incentivized reviews.';

COMMENT ON COLUMN public.incentive_issuance.amount_unit_scale IS 'The unit of reward_value for an amount off, copied from the program when the coupon was reserved, and legacy_hundredths for a row written without it. No coupon is created from a legacy_hundredths reservation in a currency with other than 2 decimals.';

COMMENT ON COLUMN public.incentive_issuance.min_order_cents IS 'The minimum order reserved with the coupon, in the unit of amount_unit_scale. Null is no minimum.';

COMMENT ON COLUMN public.incentive_issuance.min_order_snapshotted IS 'Whether min_order_cents was recorded with the reservation. The default stays false, so a row written without it, such as every reservation made before 0078, creates no coupon until a person reconciles it.';

CREATE TABLE public.incentive_program (
    tenant_id uuid NOT NULL,
    enabled boolean DEFAULT false NOT NULL,
    reward_type text NOT NULL,
    reward_value integer NOT NULL,
    currency_code text,
    min_order_cents integer,
    code_prefix text NOT NULL,
    expires_in_days integer NOT NULL,
    require_media boolean DEFAULT false NOT NULL,
    disclosure_text text NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    amount_unit_scale text DEFAULT 'legacy_hundredths'::text NOT NULL,
    CONSTRAINT incentive_program_amount_unit_scale_check CHECK ((amount_unit_scale = ANY (ARRAY['legacy_hundredths'::text, 'iso4217_minor'::text]))),
    CONSTRAINT incentive_program_code_prefix_check CHECK ((code_prefix ~ '^[A-Z0-9]{2,12}$'::text)),
    CONSTRAINT incentive_program_expires_in_days_check CHECK (((expires_in_days >= 1) AND (expires_in_days <= 365))),
    CONSTRAINT incentive_program_min_order_cents_check CHECK (((min_order_cents IS NULL) OR (min_order_cents >= 0))),
    CONSTRAINT incentive_program_reward_type_check CHECK ((((reward_type = 'percentage_off'::text) AND ((reward_value >= 1) AND (reward_value <= 100)) AND (currency_code IS NULL)) OR ((reward_type = 'fixed_amount_off'::text) AND ((reward_value >= 1) AND (reward_value <= 10000000)) AND (currency_code IS NOT NULL) AND (currency_code ~ '^[A-Z]{3}$'::text)) OR ((reward_type = 'free_shipping'::text) AND (reward_value = 0) AND (currency_code IS NULL)) OR ((reward_type = 'loyalty_points'::text) AND ((reward_value >= 1) AND (reward_value <= 1000000)) AND (currency_code IS NULL)))),
    CONSTRAINT incentive_program_reward_value_check CHECK ((reward_value >= 0))
);

ALTER TABLE ONLY public.incentive_program FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.incentive_program IS 'Tenant-scoped review incentive program rules and coupon templates.';

COMMENT ON COLUMN public.incentive_program.amount_unit_scale IS 'The unit of reward_value and min_order_cents for an amount off: iso4217_minor (the currency''s minor unit) or legacy_hundredths (hundredths of the major unit, written before 0077, and the default for a row written without it). No coupon is issued from a legacy_hundredths program in a currency with other than 2 decimals.';

CREATE TABLE public.integration_connector (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    kind text NOT NULL,
    enabled boolean DEFAULT true NOT NULL,
    settings_json jsonb DEFAULT '{}'::jsonb NOT NULL,
    credential_secret_ref text,
    credential_enc text,
    credential_key_id text,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    CONSTRAINT integration_connector_check CHECK (((credential_enc IS NULL) = (credential_key_id IS NULL))),
    CONSTRAINT integration_connector_kind_check CHECK ((kind = ANY (ARRAY['klaviyo'::text, 'archway_helpdesk'::text, 'gorgias'::text, 'zendesk'::text, 'loyalty'::text]))),
    CONSTRAINT integration_connector_settings_json_check CHECK ((jsonb_typeof(settings_json) = 'object'::text))
);

ALTER TABLE ONLY public.integration_connector FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.integration_connector IS 'Configured third-party ecosystem integration connectors (Klaviyo, Shopify Flow, webhooks).';

CREATE TABLE public.integration_delivery (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    connector_id uuid NOT NULL,
    connector_kind text NOT NULL,
    action text NOT NULL,
    event_id text NOT NULL,
    payload_json jsonb DEFAULT '{}'::jsonb NOT NULL,
    review_id uuid,
    question_id uuid,
    subject_email_enc text,
    subject_email_key_id text,
    status text NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    next_attempt_at timestamp with time zone NOT NULL,
    lease_until timestamp with time zone,
    last_status_code integer,
    last_error text,
    created_at timestamp with time zone NOT NULL,
    delivered_at timestamp with time zone,
    lifecycle_generation bigint NOT NULL,
    CONSTRAINT integration_delivery_action_check CHECK ((action = ANY (ARRAY['klaviyo.event'::text, 'klaviyo.profile'::text, 'helpdesk.ticket'::text, 'loyalty.award'::text]))),
    CONSTRAINT integration_delivery_attempts_check CHECK ((attempts >= 0)),
    CONSTRAINT integration_delivery_check CHECK (((subject_email_enc IS NULL) = (subject_email_key_id IS NULL))),
    CONSTRAINT integration_delivery_check1 CHECK (((status = 'pending'::text) OR (subject_email_enc IS NULL))),
    CONSTRAINT integration_delivery_event_id_check CHECK (((length(event_id) >= 1) AND (length(event_id) <= 200))),
    CONSTRAINT integration_delivery_lifecycle_generation_check CHECK ((lifecycle_generation >= 1)),
    CONSTRAINT integration_delivery_payload_json_check CHECK ((jsonb_typeof(payload_json) = 'object'::text)),
    CONSTRAINT integration_delivery_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'delivered'::text, 'skipped'::text, 'dead_letter'::text])))
);

ALTER TABLE ONLY public.integration_delivery FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.integration_delivery IS 'Durable delivery queue and attempt logs for ecosystem integration events.';

CREATE TABLE public.mail_feedback_dedupe (
    tenant_id uuid NOT NULL,
    dedupe_key text NOT NULL,
    record jsonb NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.mail_feedback_dedupe FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.mail_feedback_dedupe IS 'Deduplication ledger for inbound email bounce and complaint feedback webhooks.';

CREATE TABLE public.mail_send_idempotency (
    tenant_id uuid NOT NULL,
    scoped_key text NOT NULL,
    record jsonb NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.mail_send_idempotency FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.mail_send_idempotency IS 'Idempotency keys preventing duplicate outbound review request email sends.';

CREATE TABLE public.mail_suppression_v2 (
    tenant_id uuid NOT NULL,
    email_hmac text NOT NULL,
    reason text NOT NULL,
    severity smallint NOT NULL,
    source text NOT NULL,
    suppressed_at timestamp with time zone NOT NULL,
    CONSTRAINT mail_suppression_v2_severity_check CHECK (((severity >= 1) AND (severity <= 3)))
);

ALTER TABLE ONLY public.mail_suppression_v2 FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.mail_suppression_v2 IS 'Hashed email suppression list honoring opt-outs, bounces, and complaints.';

CREATE TABLE public.media_deletion_outbox (
    id bigint NOT NULL,
    tenant_id uuid NOT NULL,
    storage_key text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    next_attempt_at timestamp with time zone NOT NULL,
    done_at timestamp with time zone
);

ALTER TABLE ONLY public.media_deletion_outbox FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.media_deletion_outbox IS 'Outbox ensuring external object storage cleanup for deleted or erased review media.';

ALTER TABLE public.media_deletion_outbox ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.media_deletion_outbox_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

CREATE TABLE public.media_upload_intent (
    tenant_id uuid NOT NULL,
    storage_key text NOT NULL,
    lifecycle_generation bigint NOT NULL,
    created_at timestamp with time zone NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    CONSTRAINT media_upload_intent_storage_key_check CHECK (((length(storage_key) >= 1) AND (length(storage_key) <= 512)))
);

ALTER TABLE ONLY public.media_upload_intent FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.media_upload_intent IS 'Short-lived pre-signed media upload intents fenced to tenant and submission.';

CREATE TABLE public.moderation_alert (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    review_id uuid NOT NULL,
    revision_n integer NOT NULL,
    kind text NOT NULL,
    policy_version integer NOT NULL,
    decision_sla_hours integer NOT NULL,
    deadline_days integer NOT NULL,
    due_at timestamp with time zone NOT NULL,
    deadline_at timestamp with time zone NOT NULL,
    triggered_at timestamp with time zone NOT NULL,
    CONSTRAINT moderation_alert_deadline_days_check CHECK (((deadline_days >= 1) AND (deadline_days <= 14))),
    CONSTRAINT moderation_alert_decision_sla_hours_check CHECK (((decision_sla_hours >= 1) AND (decision_sla_hours <= 336))),
    CONSTRAINT moderation_alert_kind_check CHECK ((kind = ANY (ARRAY['decision_sla'::text, 'flagged_day_3'::text, 'flagged_day_10'::text]))),
    CONSTRAINT moderation_alert_policy_version_check CHECK ((policy_version >= 1)),
    CONSTRAINT moderation_alert_revision_n_check CHECK ((revision_n >= 1))
);

ALTER TABLE ONLY public.moderation_alert FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.moderation_alert IS 'Tenant-scoped operational alerts raised by moderation and anomaly detectors.';

CREATE TABLE public.outbound_webhook_delivery (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    endpoint_id uuid,
    event_id text NOT NULL,
    topic text NOT NULL,
    payload_json jsonb NOT NULL,
    status text NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    next_attempt_at timestamp with time zone NOT NULL,
    last_status_code integer,
    last_error text,
    created_at timestamp with time zone NOT NULL,
    delivered_at timestamp with time zone,
    review_id uuid,
    lifecycle_generation bigint,
    leased_until timestamp with time zone,
    CONSTRAINT outbound_webhook_delivery_attempts_check CHECK ((attempts >= 0)),
    CONSTRAINT outbound_webhook_delivery_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'delivered'::text, 'dead_letter'::text])))
);

ALTER TABLE ONLY public.outbound_webhook_delivery FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.outbound_webhook_delivery IS 'Durable outbound webhook delivery attempts and response status tracking.';

CREATE TABLE public.outbound_webhook_endpoint (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    url text NOT NULL,
    topics text[] NOT NULL,
    signing_secret_enc text NOT NULL,
    signing_secret_key_id text NOT NULL,
    enabled boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    config_key text,
    signing_secret_ref text,
    CONSTRAINT outbound_webhook_endpoint_topics_check CHECK ((cardinality(topics) >= 1))
);

ALTER TABLE ONLY public.outbound_webhook_endpoint FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.outbound_webhook_endpoint IS 'Merchant-configured outbound webhook endpoints and signing metadata.';

CREATE TABLE public.outbox (
    id bigint NOT NULL,
    tenant_id uuid NOT NULL,
    review_id uuid NOT NULL,
    kind public.outbox_kind NOT NULL,
    product_id text,
    cause text NOT NULL,
    payload jsonb NOT NULL,
    created_at timestamp with time zone NOT NULL,
    done_at timestamp with time zone,
    attempts integer DEFAULT 0 NOT NULL
);

ALTER TABLE ONLY public.outbox FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.outbox IS 'Transactional domain event outbox for asynchronous projection and side-effect workers.';

ALTER TABLE public.outbox ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.outbox_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

CREATE TABLE public.pending_host_order_event (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    order_id text NOT NULL,
    topic text NOT NULL,
    event_key text NOT NULL,
    payload_json jsonb NOT NULL,
    received_at timestamp with time zone NOT NULL,
    reconciled_at timestamp with time zone,
    attempts integer DEFAULT 0 NOT NULL,
    last_error text,
    CONSTRAINT pending_host_order_event_attempts_check CHECK ((attempts >= 0)),
    CONSTRAINT pending_host_order_event_topic_check CHECK ((topic = ANY (ARRAY['orders/fulfilled'::text, 'orders/cancelled'::text, 'fulfillments/update'::text, 'fulfillment_events/create'::text])))
);

ALTER TABLE ONLY public.pending_host_order_event FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.pending_host_order_event IS 'Host order webhooks received before their order is known, held until a reconcile pass applies them.';

CREATE TABLE public.product_ai_refresh_state (
    tenant_id uuid NOT NULL,
    product_id text NOT NULL,
    topics_input_hash text,
    topics_generation_seq bigint DEFAULT 0 NOT NULL,
    published_count integer DEFAULT 0 NOT NULL,
    attempted_at timestamp with time zone NOT NULL,
    refreshed_at timestamp with time zone,
    next_attempt_at timestamp with time zone NOT NULL,
    failure_count integer DEFAULT 0 NOT NULL,
    CONSTRAINT product_ai_refresh_state_failure_count_check CHECK ((failure_count >= 0)),
    CONSTRAINT product_ai_refresh_state_published_count_check CHECK ((published_count >= 0))
);

ALTER TABLE ONLY public.product_ai_refresh_state FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.product_ai_refresh_state IS 'Per-product refresh watermark and lease state for AI review summaries and topics.';

CREATE TABLE public.product_ai_summary (
    tenant_id uuid NOT NULL,
    product_id text NOT NULL,
    source_review_count integer NOT NULL,
    min_rating_seen smallint NOT NULL,
    max_rating_seen smallint NOT NULL,
    positive_themes jsonb DEFAULT '[]'::jsonb NOT NULL,
    critical_themes jsonb DEFAULT '[]'::jsonb NOT NULL,
    summary_text text NOT NULL,
    model_id text NOT NULL,
    input_hash text NOT NULL,
    generated_at timestamp with time zone NOT NULL,
    generation_seq bigint DEFAULT 0 NOT NULL,
    CONSTRAINT product_ai_summary_check CHECK (((max_rating_seen >= min_rating_seen) AND (max_rating_seen <= 5))),
    CONSTRAINT product_ai_summary_check1 CHECK (((jsonb_array_length(positive_themes) >= ((max_rating_seen >= 4))::integer) AND (jsonb_array_length(positive_themes) <= 5))),
    CONSTRAINT product_ai_summary_check2 CHECK (((jsonb_array_length(critical_themes) >= ((min_rating_seen <= 3))::integer) AND (jsonb_array_length(critical_themes) <= 5))),
    CONSTRAINT product_ai_summary_min_rating_seen_check CHECK (((min_rating_seen >= 1) AND (min_rating_seen <= 5))),
    CONSTRAINT product_ai_summary_source_review_count_check CHECK ((source_review_count >= 3))
);

ALTER TABLE ONLY public.product_ai_summary FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.product_ai_summary IS 'Generated AI review summaries cached per tenant and product.';

CREATE SEQUENCE public.product_ai_summary_generation_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

CREATE TABLE public.product_ai_topic (
    tenant_id uuid NOT NULL,
    product_id text NOT NULL,
    slug text NOT NULL,
    label text NOT NULL,
    sentiment text NOT NULL,
    mention_count integer NOT NULL,
    positive_count integer NOT NULL,
    critical_count integer NOT NULL,
    keywords text[] NOT NULL,
    sample_review_ids uuid[] DEFAULT '{}'::uuid[] NOT NULL,
    "position" smallint NOT NULL,
    source text NOT NULL,
    input_hash text NOT NULL,
    generation_seq bigint NOT NULL,
    generated_at timestamp with time zone NOT NULL,
    CONSTRAINT product_ai_topic_check CHECK (((positive_count + critical_count) = mention_count)),
    CONSTRAINT product_ai_topic_critical_count_check CHECK ((critical_count >= 0)),
    CONSTRAINT product_ai_topic_keywords_check CHECK (((cardinality(keywords) >= 1) AND (cardinality(keywords) <= 8))),
    CONSTRAINT product_ai_topic_label_check CHECK (((length(label) >= 2) AND (length(label) <= 48))),
    CONSTRAINT product_ai_topic_mention_count_check CHECK ((mention_count >= 1)),
    CONSTRAINT product_ai_topic_position_check CHECK ((("position" >= 0) AND ("position" <= 11))),
    CONSTRAINT product_ai_topic_positive_count_check CHECK ((positive_count >= 0)),
    CONSTRAINT product_ai_topic_sample_review_ids_check CHECK ((cardinality(sample_review_ids) <= 5)),
    CONSTRAINT product_ai_topic_sentiment_check CHECK ((sentiment = ANY (ARRAY['positive'::text, 'mixed'::text, 'negative'::text]))),
    CONSTRAINT product_ai_topic_slug_check CHECK (((slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'::text) AND (length(slug) <= 48))),
    CONSTRAINT product_ai_topic_source_check CHECK ((source = ANY (ARRAY['model'::text, 'keywords'::text])))
);

ALTER TABLE ONLY public.product_ai_topic FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.product_ai_topic IS 'Extracted AI review sentiment topics and quote anchors per product.';

CREATE TABLE public.product_answer (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    question_id uuid NOT NULL,
    author_kind text NOT NULL,
    author_id text,
    author_display_name text,
    body text NOT NULL,
    state text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    yotpo_id text,
    CONSTRAINT product_answer_author_kind_check CHECK ((author_kind = ANY (ARRAY['merchant'::text, 'verified_buyer'::text, 'community'::text]))),
    CONSTRAINT product_answer_state_check CHECK ((state = ANY (ARRAY['published'::text, 'hidden'::text, 'erased'::text]))),
    CONSTRAINT product_answer_yotpo_id_check CHECK ((yotpo_id ~ '^[1-9][0-9]{0,29}$'::text))
);

ALTER TABLE ONLY public.product_answer FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.product_answer IS 'Merchant and shopper answers to storefront product questions.';

CREATE TABLE public.product_name (
    tenant_id uuid NOT NULL,
    product_id text NOT NULL,
    name text NOT NULL,
    named_at timestamp with time zone NOT NULL,
    product_url text,
    CONSTRAINT product_name_name_check CHECK (((char_length(name) >= 1) AND (char_length(name) <= 200)))
);

ALTER TABLE ONLY public.product_name FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.product_name IS 'Cached canonical product titles synchronized from host stores for admin views.';

CREATE TABLE public.product_question (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    product_id text NOT NULL,
    author_display_name text,
    author_email_hmac text,
    author_email_key_id text,
    body text NOT NULL,
    state text NOT NULL,
    submitted_at timestamp with time zone NOT NULL,
    published_at timestamp with time zone,
    yotpo_id text,
    yotpo_mapping text,
    submission_digest text,
    asker_email_ciphertext bytea,
    asker_email_key_id text,
    asker_email_expires_at timestamp with time zone,
    CONSTRAINT product_question_asker_email_key CHECK (((asker_email_ciphertext IS NULL) = (asker_email_key_id IS NULL))),
    CONSTRAINT product_question_state_check CHECK ((state = ANY (ARRAY['pending'::text, 'published'::text, 'hidden'::text, 'erased'::text]))),
    CONSTRAINT product_question_submission_digest_check CHECK (((submission_digest IS NULL) OR (submission_digest ~ '^[0-9a-f]{64}$'::text))),
    CONSTRAINT question_yotpo_source CHECK ((((yotpo_id IS NULL) = (yotpo_mapping IS NULL)) AND (yotpo_id ~ '^[1-9][0-9]{0,29}$'::text) AND (yotpo_mapping ~ '^[a-f0-9]{64}$'::text)))
);

ALTER TABLE ONLY public.product_question FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.product_question IS 'Storefront product Q&A questions submitted by shoppers.';

CREATE TABLE public.product_rating_summary (
    tenant_id uuid NOT NULL,
    product_id text NOT NULL,
    histogram integer[] DEFAULT '{0,0,0,0,0}'::integer[] NOT NULL,
    published_count integer DEFAULT 0 NOT NULL,
    verified_count integer DEFAULT 0 NOT NULL,
    rating_sum integer DEFAULT 0 NOT NULL,
    verified_rating_sum integer DEFAULT 0 NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT product_rating_summary_histogram_check CHECK ((array_length(histogram, 1) = 5)),
    CONSTRAINT product_rating_summary_published_count_check CHECK ((published_count >= 0)),
    CONSTRAINT product_rating_summary_rating_sum_check CHECK ((rating_sum >= 0)),
    CONSTRAINT product_rating_summary_verified_count_check CHECK ((verified_count >= 0)),
    CONSTRAINT product_rating_summary_verified_rating_sum_check CHECK ((verified_rating_sum >= 0))
);

ALTER TABLE ONLY public.product_rating_summary FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.product_rating_summary IS 'Materialized per-product rating counts, averages, and 1-5 star histograms.';

CREATE TABLE public.product_rating_sync_state (
    tenant_id uuid NOT NULL,
    product_id text NOT NULL,
    synced_value text,
    synced_at timestamp with time zone
);

ALTER TABLE ONLY public.product_rating_sync_state FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.product_rating_sync_state IS 'Per-product metafield sync watermarks for Shopify and Commerce rating exports.';

CREATE TABLE public.product_review_group (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    group_key text NOT NULL,
    scope text NOT NULL,
    title text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    CONSTRAINT product_review_group_scope_check CHECK ((scope = ANY (ARRAY['sku_family'::text, 'bundle'::text, 'regional_store'::text, 'sister_storefront'::text])))
);

ALTER TABLE ONLY public.product_review_group FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.product_review_group IS 'Merchant-defined product review sharing groups across products or regional stores.';

CREATE TABLE public.product_review_group_member (
    tenant_id uuid NOT NULL,
    group_id uuid NOT NULL,
    product_id text NOT NULL,
    role text DEFAULT 'member'::text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    CONSTRAINT product_review_group_member_role_check CHECK ((role = ANY (ARRAY['primary'::text, 'member'::text, 'variant'::text, 'bundle_component'::text])))
);

ALTER TABLE ONLY public.product_review_group_member FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.product_review_group_member IS 'Products belonging to a product_review_group.';

CREATE TABLE public.product_review_group_share (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner_tenant_id uuid NOT NULL,
    group_id uuid NOT NULL,
    target_tenant_id uuid NOT NULL,
    target_product_id text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    accepted_at timestamp with time zone,
    revoked_at timestamp with time zone,
    CONSTRAINT product_review_group_share_check CHECK ((owner_tenant_id <> target_tenant_id)),
    CONSTRAINT product_review_group_share_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'accepted'::text, 'revoked'::text])))
);

ALTER TABLE ONLY public.product_review_group_share FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.product_review_group_share IS 'Cross-tenant sharing invitations and acceptance state for product review groups.';

CREATE TABLE public.publish_policy (
    tenant_id uuid NOT NULL,
    version integer NOT NULL,
    config jsonb NOT NULL,
    approved_by_id text NOT NULL,
    approved_by_role text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    CONSTRAINT publish_policy_version_check CHECK ((version >= 1))
);

ALTER TABLE ONLY public.publish_policy FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.publish_policy IS 'Append-only versioned auto-publish and moderation rules per tenant.';

CREATE TABLE public.rating_sync_log (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    product_id text NOT NULL,
    host public.host_kind NOT NULL,
    rating_json text NOT NULL,
    rating_count integer NOT NULL,
    compare_digest text,
    synced_at timestamp with time zone NOT NULL,
    CONSTRAINT rating_sync_log_rating_count_check CHECK ((rating_count >= 0))
);

ALTER TABLE ONLY public.rating_sync_log FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.rating_sync_log IS 'Audit log of rating metafield and feed synchronization runs.';

CREATE TABLE public.remoderation_item (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    review_id uuid NOT NULL,
    import_batch_id uuid NOT NULL,
    source_status_before text NOT NULL,
    source_status_after text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    resolved_at timestamp with time zone,
    conflict_kind text DEFAULT 'status'::text NOT NULL,
    incoming_rating smallint,
    incoming_title text,
    incoming_body text,
    incoming_reply_body text,
    incoming_reply_public boolean,
    incoming_reply_posted_at timestamp with time zone,
    resolution text,
    resolved_by text,
    expected_review_revision integer,
    incoming_reply_permission text,
    target_reply_id uuid,
    target_reply_edited_at timestamp with time zone,
    incoming_incentive_disclosed boolean,
    incoming_incentive_kind text,
    incoming_affiliation text,
    superseded_at timestamp with time zone,
    superseded_by uuid,
    CONSTRAINT remoderation_item_conflict_kind_check CHECK ((conflict_kind = ANY (ARRAY['status'::text, 'content'::text, 'rating'::text, 'reply'::text, 'multiple'::text]))),
    CONSTRAINT remoderation_item_incoming_affiliation_check CHECK (((incoming_affiliation IS NULL) OR (incoming_affiliation = ANY (ARRAY['none'::text, 'employee'::text, 'affiliated'::text])))),
    CONSTRAINT remoderation_item_incoming_rating_check CHECK (((incoming_rating IS NULL) OR ((incoming_rating >= 1) AND (incoming_rating <= 5)))),
    CONSTRAINT remoderation_item_incoming_reply_permission_check CHECK (((incoming_reply_permission IS NULL) OR (incoming_reply_permission = ANY (ARRAY['public'::text, 'private'::text, 'email_only'::text, 'unspecified'::text])))),
    CONSTRAINT remoderation_item_resolution_check CHECK (((resolution IS NULL) OR (resolution = ANY (ARRAY['keep_existing'::text, 'accept_incoming'::text, 'hold_offline'::text]))))
);

ALTER TABLE ONLY public.remoderation_item FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.remoderation_item IS 'Queue of previously decided reviews flagged for re-moderation after policy or edit changes.';

COMMENT ON COLUMN public.remoderation_item.expected_review_revision IS 'The review''s current_revision when the item was opened. Resolving against a later revision is a conflict.';

COMMENT ON COLUMN public.remoderation_item.incoming_reply_permission IS 'Who may see the incoming reply: public, private, email_only or unspecified.';

COMMENT ON COLUMN public.remoderation_item.target_reply_id IS 'The existing reply the incoming reply would replace, as it was when the item was opened.';

COMMENT ON COLUMN public.remoderation_item.target_reply_edited_at IS 'The target reply''s edited_at when the item was opened. A later edit means a person changed it.';

COMMENT ON COLUMN public.remoderation_item.incoming_incentive_disclosed IS 'Whether the incoming version discloses an incentive.';

COMMENT ON COLUMN public.remoderation_item.incoming_incentive_kind IS 'The incentive kind the incoming version names.';

COMMENT ON COLUMN public.remoderation_item.incoming_affiliation IS 'The reviewer affiliation the incoming version names: none, employee or affiliated.';

COMMENT ON COLUMN public.remoderation_item.superseded_at IS 'When a newer item for the same review replaced this one. A superseded item is history and never changes.';

COMMENT ON COLUMN public.remoderation_item.superseded_by IS 'The item that replaced this one.';

CREATE TABLE public.reply (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    review_id uuid NOT NULL,
    shown_on_site boolean NOT NULL,
    emailed boolean NOT NULL,
    body text NOT NULL,
    author_id text NOT NULL,
    posted_at timestamp with time zone NOT NULL,
    edited_at timestamp with time zone
);

ALTER TABLE ONLY public.reply FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.reply IS 'Merchant public and private replies attached to customer reviews.';

CREATE TABLE public.reply_command (
    tenant_id uuid NOT NULL,
    command_id uuid NOT NULL,
    review_id uuid NOT NULL,
    reply_id uuid NOT NULL,
    email_status text,
    CONSTRAINT reply_command_email_status_check CHECK ((email_status = ANY (ARRAY['unconfirmed'::text, 'queued'::text, 'accepted'::text, 'refused'::text])))
);

ALTER TABLE ONLY public.reply_command FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.reply_command IS 'Idempotent reply dispatch commands and email delivery status receipts.';

CREATE TABLE public.reply_templates (
    tenant_id uuid NOT NULL,
    version integer NOT NULL,
    updated_by text NOT NULL,
    templates jsonb NOT NULL,
    CONSTRAINT reply_templates_templates_check CHECK (((jsonb_typeof(templates) = 'array'::text) AND (jsonb_array_length(templates) <= 20))),
    CONSTRAINT reply_templates_version_check CHECK ((version > 0))
);

ALTER TABLE ONLY public.reply_templates FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.reply_templates IS 'Saved merchant reply templates for moderation workflows.';

CREATE TABLE public.request (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    order_id text NOT NULL,
    line_item_ids text[] DEFAULT '{}'::text[] NOT NULL,
    policy_version integer,
    step public.request_step NOT NULL,
    state public.request_state NOT NULL,
    exit_reason public.request_exit_reason,
    scheduled_at timestamp with time zone,
    sent_at timestamp with time zone,
    delivered_at timestamp with time zone,
    opened_at timestamp with time zone,
    clicked_at timestamp with time zone,
    submitted_at timestamp with time zone,
    bounced_at timestamp with time zone,
    email_hmac text,
    email_key_id text,
    provider_message_id text,
    CONSTRAINT request_exit_reason_iff_not_requested CHECK (((state = 'not_requested'::public.request_state) = (exit_reason IS NOT NULL)))
);

ALTER TABLE ONLY public.request FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.request IS 'Per-order review collection requests tracking first send, reminder, and exit reasons.';

CREATE TABLE public.request_policy (
    tenant_id uuid NOT NULL,
    version integer NOT NULL,
    config jsonb NOT NULL,
    approved_by_id text NOT NULL,
    approved_by_role text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    CONSTRAINT request_policy_version_check CHECK ((version >= 1))
);

ALTER TABLE ONLY public.request_policy FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.request_policy IS 'Append-only versioned review request cadence, consent, and channel policies.';

CREATE TABLE public.retail_syndication_delivery (
    id uuid NOT NULL,
    tenant_id uuid NOT NULL,
    target_id uuid NOT NULL,
    batch_key text NOT NULL,
    status text NOT NULL,
    review_count integer DEFAULT 0 NOT NULL,
    payload_sha256 text NOT NULL,
    payload_bytes integer DEFAULT 0 NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    next_attempt_at timestamp with time zone NOT NULL,
    last_http_status integer,
    last_error text,
    created_at timestamp with time zone NOT NULL,
    delivered_at timestamp with time zone,
    delivery_kind text DEFAULT 'snapshot'::text NOT NULL,
    removed_review_ids uuid[],
    CONSTRAINT retail_syndication_delivery_attempts_check CHECK ((attempts >= 0)),
    CONSTRAINT retail_syndication_delivery_batch_key_check CHECK (((length(batch_key) >= 1) AND (length(batch_key) <= 200))),
    CONSTRAINT retail_syndication_delivery_delivery_kind_check CHECK ((delivery_kind = ANY (ARRAY['snapshot'::text, 'removal'::text]))),
    CONSTRAINT retail_syndication_delivery_last_error_check CHECK (((last_error IS NULL) OR (length(last_error) <= 200))),
    CONSTRAINT retail_syndication_delivery_payload_bytes_check CHECK ((payload_bytes >= 0)),
    CONSTRAINT retail_syndication_delivery_payload_sha256_check CHECK ((payload_sha256 ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT retail_syndication_delivery_removed_review_ids CHECK (((delivery_kind = 'removal'::text) = (removed_review_ids IS NOT NULL))),
    CONSTRAINT retail_syndication_delivery_review_count_check CHECK ((review_count >= 0)),
    CONSTRAINT retail_syndication_delivery_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'delivered'::text, 'failed'::text, 'dead_letter'::text])))
);

ALTER TABLE ONLY public.retail_syndication_delivery FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.retail_syndication_delivery IS 'Delivery receipts and SFTP batch records for retail syndication exports.';

CREATE TABLE public.retail_syndication_target (
    id uuid NOT NULL,
    tenant_id uuid NOT NULL,
    partner text NOT NULL,
    channel text NOT NULL,
    transport text NOT NULL,
    endpoint_url text NOT NULL,
    partner_account_id text,
    auth_header_name text DEFAULT 'authorization'::text NOT NULL,
    key_id text,
    credential_ciphertext bytea,
    credential_iv bytea,
    credential_tag bytea,
    enabled boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    dispatch_lease_until timestamp with time zone,
    dispatch_lease_token uuid,
    credential_secret_ref text,
    sftp_host text,
    sftp_port integer,
    sftp_username text,
    sftp_remote_path text,
    sftp_host_key_sha256 text,
    sftp_host_public_key text,
    CONSTRAINT retail_syndication_target_auth_header_name_check CHECK ((auth_header_name ~ '^[a-z0-9-]{1,64}$'::text)),
    CONSTRAINT retail_syndication_target_channel_check CHECK ((channel = ANY (ARRAY['google_v2_4'::text, 'meta_commerce'::text, 'tiktok_shop'::text, 'retail_syndication'::text]))),
    CONSTRAINT retail_syndication_target_credential_fields CHECK ((((key_id IS NULL) AND (credential_ciphertext IS NULL) AND (credential_iv IS NULL) AND (credential_tag IS NULL)) OR ((key_id IS NOT NULL) AND (credential_ciphertext IS NOT NULL) AND (credential_iv IS NOT NULL) AND (credential_tag IS NOT NULL) AND (octet_length(credential_iv) = 12) AND (octet_length(credential_tag) = 16)))),
    CONSTRAINT retail_syndication_target_dispatch_lease CHECK (((dispatch_lease_until IS NULL) = (dispatch_lease_token IS NULL))),
    CONSTRAINT retail_syndication_target_endpoint_url_check CHECK (((length(endpoint_url) >= 1) AND (length(endpoint_url) <= 2048))),
    CONSTRAINT retail_syndication_target_key_id_check CHECK (((key_id IS NULL) OR ((length(key_id) >= 1) AND (length(key_id) <= 128)))),
    CONSTRAINT retail_syndication_target_partner_account_id_check CHECK (((partner_account_id IS NULL) OR ((length(partner_account_id) >= 1) AND (length(partner_account_id) <= 200)))),
    CONSTRAINT retail_syndication_target_partner_check CHECK ((partner = ANY (ARRAY['walmart'::text, 'target'::text, 'bazaarvoice'::text, 'powerreviews'::text, 'google_seller_ratings'::text, 'shop_app'::text]))),
    CONSTRAINT retail_syndication_target_sftp_fields CHECK ((((transport = 'sftp_direct'::text) AND (sftp_host IS NOT NULL) AND (sftp_port IS NOT NULL) AND (sftp_username IS NOT NULL) AND (sftp_remote_path IS NOT NULL) AND (sftp_host_key_sha256 IS NOT NULL) AND (sftp_host_public_key IS NOT NULL)) OR ((transport <> 'sftp_direct'::text) AND (sftp_host IS NULL) AND (sftp_port IS NULL) AND (sftp_username IS NULL) AND (sftp_remote_path IS NULL) AND (sftp_host_key_sha256 IS NULL) AND (sftp_host_public_key IS NULL)))),
    CONSTRAINT retail_syndication_target_sftp_host_check CHECK (((sftp_host IS NULL) OR ((length(sftp_host) >= 1) AND (length(sftp_host) <= 253)))),
    CONSTRAINT retail_syndication_target_sftp_host_key_sha256_check CHECK (((sftp_host_key_sha256 IS NULL) OR (sftp_host_key_sha256 ~ '^SHA256:[A-Za-z0-9+/]{43}$'::text))),
    CONSTRAINT retail_syndication_target_sftp_host_public_key_check CHECK (((sftp_host_public_key IS NULL) OR ((length(sftp_host_public_key) >= 16) AND (length(sftp_host_public_key) <= 8192)))),
    CONSTRAINT retail_syndication_target_sftp_port_check CHECK (((sftp_port IS NULL) OR ((sftp_port >= 1) AND (sftp_port <= 65535)))),
    CONSTRAINT retail_syndication_target_sftp_remote_path_check CHECK (((sftp_remote_path IS NULL) OR ((length(sftp_remote_path) >= 1) AND (length(sftp_remote_path) <= 256)))),
    CONSTRAINT retail_syndication_target_sftp_username_check CHECK (((sftp_username IS NULL) OR (sftp_username ~ '^[A-Za-z0-9._][A-Za-z0-9._-]{0,63}$'::text))),
    CONSTRAINT retail_syndication_target_transport_check CHECK ((transport = ANY (ARRAY['https_push'::text, 'signed_put'::text, 'sftp_manifest'::text, 'sftp_direct'::text])))
);

ALTER TABLE ONLY public.retail_syndication_target FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.retail_syndication_target IS 'Configured retail syndication partner destinations and SFTP credentials metadata.';

CREATE TABLE public.review (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    subject_kind public.subject_kind NOT NULL,
    product_id text,
    variant_id text,
    author_customer_id text,
    author_display_name text,
    author_email_hmac text,
    author_email_key_id text,
    order_id text,
    line_item_id text,
    language text,
    source public.review_source NOT NULL,
    collection_method public.collection_method NOT NULL,
    app_verification_status public.verification_status NOT NULL,
    verification_method public.verification_method NOT NULL,
    verified_at timestamp with time zone,
    incentive jsonb DEFAULT '{"kind": "none", "disclosed": false}'::jsonb NOT NULL,
    affiliation public.affiliation_kind DEFAULT 'none'::public.affiliation_kind NOT NULL,
    state public.publication_state NOT NULL,
    current_revision integer NOT NULL,
    published_revision integer,
    submitted_at timestamp with time zone NOT NULL,
    edited_at timestamp with time zone,
    published_at timestamp with time zone,
    erased_at timestamp with time zone,
    scrubbed_at timestamp with time zone,
    import_key text,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    published_rating smallint,
    source_updated_at timestamp with time zone,
    source_deleted_at timestamp with time zone,
    held_back_as text,
    CONSTRAINT review_current_revision_check CHECK ((current_revision >= 1)),
    CONSTRAINT review_erased_has_time CHECK (((state = 'erased'::public.publication_state) = (erased_at IS NOT NULL))),
    CONSTRAINT review_held_back_as_check CHECK ((held_back_as = ANY (ARRAY['rejected'::text, 'hidden'::text, 'archived'::text]))),
    CONSTRAINT review_held_back_stays_offline CHECK (((held_back_as IS NULL) OR (state <> 'published'::public.publication_state) OR (published_revision IS DISTINCT FROM current_revision))),
    CONSTRAINT review_published_has_revision CHECK (((state <> 'published'::public.publication_state) OR (published_revision IS NOT NULL))),
    CONSTRAINT review_published_rating_check CHECK (((published_rating IS NULL) OR ((published_rating >= 1) AND (published_rating <= 5)))),
    CONSTRAINT review_published_rating_present CHECK (((state <> 'published'::public.publication_state) OR ((published_rating IS NOT NULL) AND ((published_rating >= 1) AND (published_rating <= 5))))),
    CONSTRAINT review_revisions_in_order CHECK (((published_revision IS NULL) OR (published_revision <= current_revision))),
    CONSTRAINT review_scrubbed_is_tombstone CHECK (((scrubbed_at IS NULL) OR ((state = 'erased'::public.publication_state) AND (author_customer_id IS NULL) AND (author_display_name IS NULL) AND (author_email_hmac IS NULL) AND (author_email_key_id IS NULL) AND (order_id IS NULL) AND (line_item_id IS NULL) AND (variant_id IS NULL)))),
    CONSTRAINT review_subject_matches_product CHECK (((subject_kind = 'product'::public.subject_kind) = (product_id IS NOT NULL)))
);

ALTER TABLE ONLY public.review FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.review IS 'Canonical customer review aggregate tracking publication state, verification, and erasure.';

CREATE TABLE public.review_abuse_alert (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    review_id uuid NOT NULL,
    report_count integer NOT NULL,
    threshold integer NOT NULL,
    triggered_at timestamp with time zone NOT NULL,
    CONSTRAINT review_abuse_alert_report_count_check CHECK ((report_count >= 1)),
    CONSTRAINT review_abuse_alert_threshold_check CHECK ((threshold >= 1))
);

ALTER TABLE ONLY public.review_abuse_alert FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.review_abuse_alert IS 'Append-only threshold alerts triggered when a review accumulates shopper abuse reports.';

CREATE TABLE public.review_abuse_report (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    review_id uuid NOT NULL,
    reporter_hmac text NOT NULL,
    reason text NOT NULL,
    note text,
    created_at timestamp with time zone NOT NULL,
    CONSTRAINT review_abuse_report_note_check CHECK (((note IS NULL) OR ((char_length(note) >= 1) AND (char_length(note) <= 500)))),
    CONSTRAINT review_abuse_report_reason_check CHECK ((reason = ANY (ARRAY['spam'::text, 'abusive'::text, 'personal_info'::text, 'fake'::text, 'unrelated'::text]))),
    CONSTRAINT review_abuse_report_reporter_hmac_check CHECK ((reporter_hmac ~ '^[0-9a-f]{64}$'::text))
);

ALTER TABLE ONLY public.review_abuse_report FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.review_abuse_report IS 'Append-only shopper abuse reports filed against published reviews.';

CREATE TABLE public.review_affiliation_change (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    review_id uuid NOT NULL,
    affiliation_before public.affiliation_kind NOT NULL,
    affiliation_after public.affiliation_kind NOT NULL,
    reason text NOT NULL,
    actor_id text NOT NULL,
    actor_role text NOT NULL,
    command_id_hash text NOT NULL,
    at timestamp with time zone NOT NULL,
    CONSTRAINT review_affiliation_change_changes CHECK ((affiliation_before <> affiliation_after)),
    CONSTRAINT review_affiliation_change_command_id_hash_check CHECK ((command_id_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT review_affiliation_change_reason_check CHECK (((length(reason) >= 1) AND (length(reason) <= 500)))
);

ALTER TABLE ONLY public.review_affiliation_change FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.review_affiliation_change IS 'Immutable audit history of reviewer affiliation disclosure updates.';

CREATE TABLE public.review_affiliation_command (
    tenant_id uuid NOT NULL,
    command_id_hash text NOT NULL,
    review_id uuid NOT NULL,
    affiliation public.affiliation_kind NOT NULL,
    at timestamp with time zone NOT NULL,
    CONSTRAINT review_affiliation_command_command_id_hash_check CHECK ((command_id_hash ~ '^[0-9a-f]{64}$'::text))
);

ALTER TABLE ONLY public.review_affiliation_command FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.review_affiliation_command IS 'Append-only idempotency receipts for reviewer affiliation change commands.';

CREATE TABLE public.review_attribute (
    tenant_id uuid NOT NULL,
    review_id uuid NOT NULL,
    attribute_key text NOT NULL,
    attribute_label text NOT NULL,
    value_text text NOT NULL,
    numeric_scale smallint,
    created_at timestamp with time zone NOT NULL,
    visibility text DEFAULT 'public'::text NOT NULL,
    CONSTRAINT review_attribute_numeric_scale_check CHECK (((numeric_scale >= 1) AND (numeric_scale <= 5))),
    CONSTRAINT review_attribute_visibility_check CHECK ((visibility = ANY (ARRAY['public'::text, 'aggregate'::text, 'variant'::text])))
);

ALTER TABLE ONLY public.review_attribute FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.review_attribute IS 'Structured custom attribute answers (fit, sizing, quality) attached to a review.';

CREATE TABLE public.review_attributed_order (
    tenant_id uuid NOT NULL,
    order_id text NOT NULL,
    ordered_at timestamp with time zone NOT NULL,
    matched_by text NOT NULL,
    influenced boolean NOT NULL,
    influenced_revenue_cents bigint NOT NULL,
    currency_code text NOT NULL,
    product_ids text[] NOT NULL,
    attributed_at timestamp with time zone NOT NULL,
    CONSTRAINT review_attributed_order_currency_code_check CHECK ((currency_code ~ '^[A-Z]{3}$'::text)),
    CONSTRAINT review_attributed_order_influenced_revenue_cents_check CHECK ((influenced_revenue_cents >= 0)),
    CONSTRAINT review_attributed_order_matched_by_check CHECK ((matched_by = ANY (ARRAY['session_attribute'::text, 'cart_token'::text]))),
    CONSTRAINT review_attributed_order_order_id_check CHECK (((length(order_id) >= 1) AND (length(order_id) <= 255)))
);

ALTER TABLE ONLY public.review_attributed_order FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.review_attributed_order IS 'Insert-once ledger of orders attributed to storefront review interactions.';

CREATE TABLE public.review_attribution_daily_rollup (
    tenant_id uuid NOT NULL,
    day date NOT NULL,
    widget_views integer DEFAULT 0 NOT NULL,
    viewing_sessions integer DEFAULT 0 NOT NULL,
    interacting_sessions integer DEFAULT 0 NOT NULL,
    filter_uses integer DEFAULT 0 NOT NULL,
    media_opens integer DEFAULT 0 NOT NULL,
    qa_views integer DEFAULT 0 NOT NULL,
    review_clicks integer DEFAULT 0 NOT NULL,
    influenced_orders integer DEFAULT 0 NOT NULL,
    view_only_orders integer DEFAULT 0 NOT NULL,
    influenced_revenue jsonb DEFAULT '{}'::jsonb NOT NULL,
    refreshed_at timestamp with time zone NOT NULL,
    CONSTRAINT review_attribution_daily_rollup_filter_uses_check CHECK ((filter_uses >= 0)),
    CONSTRAINT review_attribution_daily_rollup_influenced_orders_check CHECK ((influenced_orders >= 0)),
    CONSTRAINT review_attribution_daily_rollup_influenced_revenue_check CHECK ((jsonb_typeof(influenced_revenue) = 'object'::text)),
    CONSTRAINT review_attribution_daily_rollup_interacting_sessions_check CHECK ((interacting_sessions >= 0)),
    CONSTRAINT review_attribution_daily_rollup_media_opens_check CHECK ((media_opens >= 0)),
    CONSTRAINT review_attribution_daily_rollup_qa_views_check CHECK ((qa_views >= 0)),
    CONSTRAINT review_attribution_daily_rollup_review_clicks_check CHECK ((review_clicks >= 0)),
    CONSTRAINT review_attribution_daily_rollup_view_only_orders_check CHECK ((view_only_orders >= 0)),
    CONSTRAINT review_attribution_daily_rollup_viewing_sessions_check CHECK ((viewing_sessions >= 0)),
    CONSTRAINT review_attribution_daily_rollup_widget_views_check CHECK ((widget_views >= 0))
);

ALTER TABLE ONLY public.review_attribution_daily_rollup FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.review_attribution_daily_rollup IS 'Daily aggregated review-influenced engagement and order revenue rollups.';

CREATE VIEW public.review_card_attribute WITH (security_invoker='true') AS
 SELECT a.tenant_id,
    a.review_id,
    a.attribute_key,
    a.attribute_label,
    a.value_text,
    a.numeric_scale
   FROM (public.review_attribute a
     LEFT JOIN public.custom_question_definition q ON (((q.tenant_id = a.tenant_id) AND (q.attribute_key = a.attribute_key))))
  WHERE ((a.visibility = 'public'::text) AND (q.scope IS DISTINCT FROM 'variants'::text) AND (q.display_on_review_card IS NOT FALSE));

CREATE TABLE public.review_engagement_event (
    tenant_id uuid NOT NULL,
    day date NOT NULL,
    session_token_hash text NOT NULL,
    product_id text NOT NULL,
    kind text NOT NULL,
    cart_token_hash text,
    event_count integer DEFAULT 1 NOT NULL,
    first_at timestamp with time zone NOT NULL,
    last_at timestamp with time zone NOT NULL,
    received_at timestamp with time zone NOT NULL,
    CONSTRAINT review_engagement_event_cart_token_hash_check CHECK ((cart_token_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT review_engagement_event_event_count_check CHECK (((event_count >= 1) AND (event_count <= 1000))),
    CONSTRAINT review_engagement_event_kind_check CHECK ((kind = ANY (ARRAY['widget_viewed'::text, 'filter_used'::text, 'media_opened'::text, 'qa_viewed'::text, 'review_clicked'::text]))),
    CONSTRAINT review_engagement_event_product_id_check CHECK (((length(product_id) >= 1) AND (length(product_id) <= 255))),
    CONSTRAINT review_engagement_event_session_token_hash_check CHECK ((session_token_hash ~ '^[0-9a-f]{64}$'::text))
);

ALTER TABLE ONLY public.review_engagement_event FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.review_engagement_event IS 'Storefront review interaction telemetry feeding attribution rollups.';

CREATE TABLE public.review_erased_order_key (
    tenant_id uuid NOT NULL,
    key_id text NOT NULL
);

ALTER TABLE ONLY public.review_erased_order_key FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.review_erased_order_key IS 'Hashed order keys retained across review erasure to enforce single-reward limits.';

CREATE TABLE public.review_erased_order_reward (
    tenant_id uuid NOT NULL,
    key_id text NOT NULL,
    order_hmac bytea NOT NULL,
    CONSTRAINT review_erased_order_reward_order_hmac_check CHECK ((octet_length(order_hmac) = 32))
);

ALTER TABLE ONLY public.review_erased_order_reward FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.review_erased_order_reward IS 'Append-only reward consumption markers bound to erased order keys.';

CREATE TABLE public.review_external_ref (
    tenant_id uuid NOT NULL,
    review_id uuid NOT NULL,
    source text NOT NULL,
    source_id text NOT NULL
);

ALTER TABLE ONLY public.review_external_ref FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.review_external_ref IS 'Mapping from imported external review source identifiers to internal review IDs.';

CREATE TABLE public.review_follow_up (
    tenant_id uuid NOT NULL,
    review_id uuid NOT NULL,
    version integer NOT NULL,
    owner_id text,
    escalated boolean NOT NULL,
    tags text[] NOT NULL,
    note text NOT NULL,
    history jsonb NOT NULL,
    CONSTRAINT review_follow_up_history_check CHECK (((jsonb_typeof(history) = 'array'::text) AND (jsonb_array_length(history) <= 20))),
    CONSTRAINT review_follow_up_note_check CHECK ((char_length(note) <= 2000)),
    CONSTRAINT review_follow_up_tags_check CHECK ((cardinality(tags) <= 12)),
    CONSTRAINT review_follow_up_version_check CHECK ((version > 0))
);

ALTER TABLE ONLY public.review_follow_up FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.review_follow_up IS 'Merchant follow-up tasks and outreach state linked to specific reviews.';

CREATE TABLE public.review_helpfulness_summary (
    tenant_id uuid NOT NULL,
    review_id uuid NOT NULL,
    yes_count integer DEFAULT 0 NOT NULL,
    no_count integer DEFAULT 0 NOT NULL,
    CONSTRAINT review_helpfulness_summary_no_count_check CHECK ((no_count >= 0)),
    CONSTRAINT review_helpfulness_summary_yes_count_check CHECK ((yes_count >= 0))
);

ALTER TABLE ONLY public.review_helpfulness_summary FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.review_helpfulness_summary IS 'Materialized helpfulness yes/no vote totals per review.';

CREATE TABLE public.review_helpfulness_vote (
    tenant_id uuid NOT NULL,
    review_id uuid NOT NULL,
    voter_hmac text NOT NULL,
    vote text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    CONSTRAINT review_helpfulness_vote_vote_check CHECK ((vote = ANY (ARRAY['yes'::text, 'no'::text]))),
    CONSTRAINT review_helpfulness_vote_voter_hmac_check CHECK ((voter_hmac ~ '^[0-9a-f]{64}$'::text))
);

ALTER TABLE ONLY public.review_helpfulness_vote FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.review_helpfulness_vote IS 'Deduplicated shopper helpfulness votes on published reviews.';

CREATE TABLE public.review_media (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    review_id uuid NOT NULL,
    kind public.media_kind NOT NULL,
    storage_key text NOT NULL,
    status public.media_status DEFAULT 'pending'::public.media_status NOT NULL,
    width integer,
    height integer,
    requires_media_approval boolean DEFAULT false NOT NULL,
    mp4_url text
);

ALTER TABLE ONLY public.review_media FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.review_media IS 'Photo and video media attachments associated with reviews.';

CREATE TABLE public.review_media_blob (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    media_id uuid NOT NULL,
    storage_key text NOT NULL,
    mime_type text NOT NULL,
    byte_length integer NOT NULL,
    sha256 text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    CONSTRAINT review_media_blob_byte_length_check CHECK ((byte_length > 0))
);

ALTER TABLE ONLY public.review_media_blob FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.review_media_blob IS 'Inline or staged binary media blob storage for review uploads.';

CREATE TABLE public.review_media_video_asset (
    media_id uuid NOT NULL,
    tenant_id uuid NOT NULL,
    review_id uuid NOT NULL,
    provider text NOT NULL,
    external_asset_id text,
    external_upload_id text,
    status text NOT NULL,
    playback_url text,
    poster_url text,
    duration_ms integer,
    last_error text,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    deleted_at timestamp with time zone,
    mp4_next_attempt_at timestamp with time zone,
    CONSTRAINT review_media_video_asset_duration_ms_check CHECK (((duration_ms >= 0) AND (duration_ms <= 600000))),
    CONSTRAINT review_media_video_asset_external_asset_id_check CHECK (((external_asset_id IS NULL) OR ((length(external_asset_id) >= 1) AND (length(external_asset_id) <= 255)))),
    CONSTRAINT review_media_video_asset_external_upload_id_check CHECK (((external_upload_id IS NULL) OR ((length(external_upload_id) >= 1) AND (length(external_upload_id) <= 255)))),
    CONSTRAINT review_media_video_asset_provider_check CHECK ((provider = ANY (ARRAY['cloudflare_stream'::text, 'mux'::text]))),
    CONSTRAINT review_media_video_asset_status_check CHECK ((status = ANY (ARRAY['queued'::text, 'processing'::text, 'ready'::text, 'failed'::text, 'deleted'::text]))),
    CONSTRAINT video_asset_deleted_is_scrubbed CHECK ((((status = 'deleted'::text) = (deleted_at IS NOT NULL)) AND ((status <> 'deleted'::text) OR ((playback_url IS NULL) AND (poster_url IS NULL))))),
    CONSTRAINT video_asset_has_provider_reference CHECK ((((external_asset_id IS NOT NULL) OR (external_upload_id IS NOT NULL)) AND ((status <> 'ready'::text) OR (external_asset_id IS NOT NULL)))),
    CONSTRAINT video_asset_ready_has_https_urls CHECK (((status <> 'ready'::text) OR ((playback_url IS NOT NULL) AND (poster_url IS NOT NULL) AND (playback_url ~ '^https://[^/?#@[:space:][:cntrl:]]+([/?#]|$)'::text) AND (poster_url ~ '^https://[^/?#@[:space:][:cntrl:]]+([/?#]|$)'::text) AND (playback_url !~ '[[:space:][:cntrl:]]'::text) AND (strpos(playback_url, chr(92)) = 0) AND (poster_url !~ '[[:space:][:cntrl:]]'::text) AND (strpos(poster_url, chr(92)) = 0))))
);

ALTER TABLE ONLY public.review_media_video_asset FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.review_media_video_asset IS 'Transcoded video asset metadata, playback URLs, and lifecycle state.';

CREATE TABLE public.review_media_video_cleanup (
    id uuid NOT NULL,
    tenant_id uuid NOT NULL,
    provider text NOT NULL,
    ref_kind text NOT NULL,
    external_ref_id text NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    next_attempt_at timestamp with time zone NOT NULL,
    last_error text,
    created_at timestamp with time zone NOT NULL,
    completed_at timestamp with time zone,
    CONSTRAINT review_media_video_cleanup_attempts_check CHECK ((attempts >= 0)),
    CONSTRAINT review_media_video_cleanup_external_ref_id_check CHECK (((length(external_ref_id) >= 1) AND (length(external_ref_id) <= 255))),
    CONSTRAINT review_media_video_cleanup_provider_check CHECK ((provider = ANY (ARRAY['cloudflare_stream'::text, 'mux'::text]))),
    CONSTRAINT review_media_video_cleanup_ref_kind_check CHECK ((ref_kind = ANY (ARRAY['asset'::text, 'upload'::text])))
);

ALTER TABLE ONLY public.review_media_video_cleanup FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.review_media_video_cleanup IS 'Immutable provider cleanup ledger ensuring external video assets are deleted.';

CREATE TABLE public.review_onsite_verification (
    id uuid NOT NULL,
    tenant_id uuid NOT NULL,
    review_id uuid NOT NULL,
    token_hash bytea NOT NULL,
    email_hmac bytea NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    verified_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    email_hmacs text[]
);

ALTER TABLE ONLY public.review_onsite_verification FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.review_onsite_verification IS 'Single-use email verification tokens that mark an on-site review as verified.';

CREATE TABLE public.review_request_order (
    tenant_id uuid NOT NULL,
    order_id text NOT NULL,
    customer_id text,
    email_hmac text,
    email_key_id text,
    recipient_email_enc text,
    recipient_email_enc_key_id text,
    author_display_name text,
    has_marketing_consent boolean DEFAULT false NOT NULL,
    is_test_order boolean DEFAULT false NOT NULL,
    cancelled_at timestamp with time zone,
    fulfilled_at timestamp with time zone,
    delivered_at timestamp with time zone,
    items jsonb DEFAULT '[]'::jsonb NOT NULL,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    revoked_at timestamp with time zone,
    recipient_phone_enc text,
    recipient_phone_enc_key_id text,
    has_sms_consent boolean DEFAULT false NOT NULL,
    retained_email_hmacs text[] DEFAULT '{}'::text[] NOT NULL,
    review_reward_consumed boolean DEFAULT false NOT NULL
);

ALTER TABLE ONLY public.review_request_order FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.review_request_order IS 'Order snapshots ingested for review collection scheduling and signed-link verification.';

CREATE TABLE public.review_revision (
    tenant_id uuid NOT NULL,
    review_id uuid NOT NULL,
    n integer NOT NULL,
    title text,
    body text,
    rating smallint,
    body_hash text,
    submitted_at timestamp with time zone NOT NULL,
    erased_at timestamp with time zone,
    CONSTRAINT review_revision_n_check CHECK ((n >= 1)),
    CONSTRAINT review_revision_rating_check CHECK (((rating >= 1) AND (rating <= 5))),
    CONSTRAINT revision_erased_has_none CHECK (((erased_at IS NULL) OR ((title IS NULL) AND (body IS NULL) AND (rating IS NULL) AND (body_hash IS NULL)))),
    CONSTRAINT revision_has_content CHECK (((erased_at IS NOT NULL) OR ((rating IS NOT NULL) AND (body IS NOT NULL) AND (body_hash IS NOT NULL))))
);

ALTER TABLE ONLY public.review_revision FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.review_revision IS 'Append-only immutable revisions of review title, body, and star rating.';

CREATE TABLE public.review_translation (
    tenant_id uuid NOT NULL,
    review_id uuid NOT NULL,
    revision_n integer NOT NULL,
    target_lang text NOT NULL,
    source_lang text NOT NULL,
    title_translated text,
    body_translated text NOT NULL,
    provider text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT review_translation_body_length CHECK (((char_length(body_translated) >= 1) AND (char_length(body_translated) <= 20000))),
    CONSTRAINT review_translation_distinct_langs CHECK ((source_lang <> target_lang)),
    CONSTRAINT review_translation_provider CHECK (((char_length(provider) >= 1) AND (char_length(provider) <= 200))),
    CONSTRAINT review_translation_source_lang CHECK ((source_lang ~ '^[a-z]{2}$'::text)),
    CONSTRAINT review_translation_target_lang CHECK ((target_lang = ANY (ARRAY['en'::text, 'es'::text, 'fr'::text, 'de'::text, 'it'::text, 'pt'::text, 'nl'::text, 'sv'::text, 'da'::text, 'no'::text, 'fi'::text, 'pl'::text, 'ja'::text, 'ko'::text, 'zh'::text, 'ar'::text, 'he'::text, 'tr'::text]))),
    CONSTRAINT review_translation_title_length CHECK (((title_translated IS NULL) OR ((char_length(title_translated) >= 1) AND (char_length(title_translated) <= 1000))))
);

ALTER TABLE ONLY public.review_translation FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.review_translation IS 'Cached machine translations per review revision and target ISO 639-1 language.';

CREATE TABLE public.review_translation_lease (
    tenant_id uuid NOT NULL,
    review_id uuid NOT NULL,
    revision_n integer NOT NULL,
    target_lang text NOT NULL,
    owner_token uuid NOT NULL,
    expires_at timestamp with time zone NOT NULL
);

ALTER TABLE ONLY public.review_translation_lease FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.review_translation_lease IS 'Short-lived distributed claim leases preventing duplicate translation model calls.';

CREATE TABLE public.review_workspace (
    tenant_id uuid NOT NULL,
    owner_id text NOT NULL,
    version integer NOT NULL,
    views jsonb NOT NULL,
    CONSTRAINT review_workspace_version_check CHECK ((version > 0)),
    CONSTRAINT review_workspace_views_check CHECK (((jsonb_typeof(views) = 'array'::text) AND (jsonb_array_length(views) <= 12)))
);

ALTER TABLE ONLY public.review_workspace FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.review_workspace IS 'Moderation workspace view state and saved filter metadata per tenant.';

CREATE TABLE public.sampling_campaign (
    id uuid NOT NULL,
    tenant_id uuid NOT NULL,
    name text NOT NULL,
    product_ids text[] NOT NULL,
    disclosure_text text NOT NULL,
    invite_delay_days integer DEFAULT 7 NOT NULL,
    status text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    activated_at timestamp with time zone,
    completed_at timestamp with time zone,
    cancelled_at timestamp with time zone,
    CONSTRAINT sampling_campaign_disclosure_text_check CHECK (((length(disclosure_text) >= 8) AND (length(disclosure_text) <= 240))),
    CONSTRAINT sampling_campaign_invite_delay_days_check CHECK (((invite_delay_days >= 0) AND (invite_delay_days <= 60))),
    CONSTRAINT sampling_campaign_name_check CHECK (((length(name) >= 1) AND (length(name) <= 120))),
    CONSTRAINT sampling_campaign_product_ids_check CHECK (((cardinality(product_ids) >= 1) AND (cardinality(product_ids) <= 50))),
    CONSTRAINT sampling_campaign_status_check CHECK ((status = ANY (ARRAY['draft'::text, 'active'::text, 'completed'::text, 'cancelled'::text])))
);

ALTER TABLE ONLY public.sampling_campaign FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.sampling_campaign IS 'Product sampling campaign definitions for seeded verified reviews.';

CREATE TABLE public.sampling_recipient (
    id uuid NOT NULL,
    tenant_id uuid NOT NULL,
    campaign_id uuid NOT NULL,
    product_id text NOT NULL,
    email_enc text,
    email_enc_key_id text,
    email_hmac text,
    email_hmac_key_id text,
    order_reference text,
    shipment_reference text,
    status text NOT NULL,
    enrolled_at timestamp with time zone NOT NULL,
    shipped_at timestamp with time zone,
    invite_due_at timestamp with time zone,
    claim_token uuid,
    invited_at timestamp with time zone,
    submitted_at timestamp with time zone,
    opted_out_at timestamp with time zone,
    review_id uuid,
    invite_attempts integer DEFAULT 0 NOT NULL,
    last_invite_error text,
    email_scrubbed_at timestamp with time zone,
    updated_at timestamp with time zone NOT NULL,
    retained_email_hmacs text[] DEFAULT '{}'::text[] NOT NULL,
    CONSTRAINT sampling_recipient_email_fields CHECK ((((email_scrubbed_at IS NULL) AND (email_enc IS NOT NULL) AND (email_enc_key_id IS NOT NULL) AND (email_hmac IS NOT NULL) AND (email_hmac_key_id IS NOT NULL)) OR ((email_scrubbed_at IS NOT NULL) AND (email_enc IS NULL) AND (email_enc_key_id IS NULL)))),
    CONSTRAINT sampling_recipient_invite_attempts_check CHECK ((invite_attempts >= 0)),
    CONSTRAINT sampling_recipient_last_invite_error_check CHECK (((last_invite_error IS NULL) OR (length(last_invite_error) <= 200))),
    CONSTRAINT sampling_recipient_order_reference_check CHECK (((order_reference IS NULL) OR ((length(order_reference) >= 1) AND (length(order_reference) <= 128)))),
    CONSTRAINT sampling_recipient_product_id_check CHECK (((length(product_id) >= 1) AND (length(product_id) <= 255))),
    CONSTRAINT sampling_recipient_shipment_reference_check CHECK (((shipment_reference IS NULL) OR ((length(shipment_reference) >= 1) AND (length(shipment_reference) <= 128)))),
    CONSTRAINT sampling_recipient_shipped_has_time CHECK (((status = 'enrolled'::text) OR (status = 'opted_out'::text) OR (shipped_at IS NOT NULL))),
    CONSTRAINT sampling_recipient_status_check CHECK ((status = ANY (ARRAY['enrolled'::text, 'shipped'::text, 'invited'::text, 'submitted'::text, 'opted_out'::text]))),
    CONSTRAINT sampling_recipient_submitted_has_review CHECK (((status <> 'submitted'::text) OR ((review_id IS NOT NULL) AND (submitted_at IS NOT NULL))))
);

ALTER TABLE ONLY public.sampling_recipient FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.sampling_recipient IS 'Sampling campaign recipient rosters and claim lifecycle records.';

CREATE TABLE public.screening_flag (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    review_id uuid NOT NULL,
    revision_n integer NOT NULL,
    check_kind public.flag_check NOT NULL,
    span text,
    status public.flag_status DEFAULT 'open'::public.flag_status NOT NULL,
    resolved_by text,
    resolved_at timestamp with time zone,
    created_at timestamp with time zone NOT NULL,
    CONSTRAINT screening_flag_check CHECK (((status = 'open'::public.flag_status) = (resolved_at IS NULL)))
);

ALTER TABLE ONLY public.screening_flag FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.screening_flag IS 'Individual automated spam, profanity, or integrity flags raised on reviews.';

CREATE TABLE public.screening_result (
    tenant_id uuid NOT NULL,
    review_id uuid NOT NULL,
    revision_n integer NOT NULL,
    state public.screening_state NOT NULL,
    at timestamp with time zone NOT NULL,
    CONSTRAINT screening_result_state_check CHECK ((state <> 'not_run'::public.screening_state))
);

ALTER TABLE ONLY public.screening_result FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.screening_result IS 'Automated screening evaluation summaries attached to review revisions.';

CREATE TABLE public.shop_app_sync_lease (
    tenant_id uuid NOT NULL,
    product_id text NOT NULL,
    lease_token uuid,
    leased_until timestamp with time zone,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.shop_app_sync_lease FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.shop_app_sync_lease IS 'Distributed per-product claim lease serializing Shop App metafield writes.';

CREATE TABLE public.shopify_flow_action_run (
    tenant_id uuid NOT NULL,
    action_run_id text NOT NULL,
    handle text NOT NULL,
    status text NOT NULL,
    result_json jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamp with time zone NOT NULL,
    CONSTRAINT shopify_flow_action_run_action_run_id_check CHECK (((length(action_run_id) >= 1) AND (length(action_run_id) <= 200))),
    CONSTRAINT shopify_flow_action_run_handle_check CHECK ((handle = ANY (ARRAY['send-review-request'::text, 'issue-review-incentive'::text, 'refresh-ai-summary'::text]))),
    CONSTRAINT shopify_flow_action_run_status_check CHECK ((status = ANY (ARRAY['running'::text, 'completed'::text, 'accepted'::text, 'rejected'::text])))
);

ALTER TABLE ONLY public.shopify_flow_action_run FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.shopify_flow_action_run IS 'Idempotency and execution ledger for inbound Shopify Flow actions.';

CREATE TABLE public.shopify_flow_delivery (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    event_id text NOT NULL,
    handle text NOT NULL,
    payload_json jsonb NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    next_attempt_at timestamp with time zone DEFAULT now() NOT NULL,
    last_error text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    delivered_at timestamp with time zone,
    review_id uuid,
    shopify_customer_id text,
    shopify_order_id text,
    lease_token uuid,
    leased_until timestamp with time zone,
    CONSTRAINT shopify_flow_delivery_attempts_check CHECK ((attempts >= 0)),
    CONSTRAINT shopify_flow_delivery_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'delivered'::text, 'skipped_missing_fields'::text, 'failed'::text, 'dead_letter'::text])))
);

ALTER TABLE ONLY public.shopify_flow_delivery FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.shopify_flow_delivery IS 'Outbox of Shopify Flow trigger deliveries, one row per event, retried until delivered or dead-lettered.';

COMMENT ON COLUMN public.shopify_flow_delivery.review_id IS 'The review the payload names. Erasing the review deletes the delivery.';

COMMENT ON COLUMN public.shopify_flow_delivery.shopify_customer_id IS 'The Shopify customer id the payload names. Redacting the customer deletes the delivery.';

COMMENT ON COLUMN public.shopify_flow_delivery.shopify_order_id IS 'The Shopify order id the payload names. Redacting the order deletes the delivery.';

COMMENT ON COLUMN public.shopify_flow_delivery.lease_token IS 'The token of the worker that holds the delivery. Only that worker may record the outcome.';

COMMENT ON COLUMN public.shopify_flow_delivery.leased_until IS 'When the worker lease ends. After it, another worker may take the delivery.';

CREATE TABLE public.sms_send_idempotency (
    tenant_id uuid NOT NULL,
    idempotency_key text NOT NULL,
    phone_hmac text NOT NULL,
    state text NOT NULL,
    provider text NOT NULL,
    provider_message_id text,
    delivery_status text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT sms_send_idempotency_phone_hmac_check CHECK ((phone_hmac ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT sms_send_idempotency_state_check CHECK ((state = ANY (ARRAY['dispatching'::text, 'sent'::text, 'failed'::text])))
);

ALTER TABLE ONLY public.sms_send_idempotency FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.sms_send_idempotency IS 'Idempotency keys preventing duplicate outbound SMS review requests.';

CREATE TABLE public.sms_suppression (
    tenant_id uuid NOT NULL,
    phone_hmac text NOT NULL,
    reason text NOT NULL,
    source text NOT NULL,
    suppressed_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT sms_suppression_phone_hmac_check CHECK ((phone_hmac ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT sms_suppression_reason_check CHECK ((reason = ANY (ARRAY['stop'::text, 'carrier_opt_out'::text, 'invalid_number'::text, 'manual'::text])))
);

ALTER TABLE ONLY public.sms_suppression FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.sms_suppression IS 'Hashed SMS phone suppression list honoring STOP opt-outs and carrier blocks.';

CREATE TABLE public.store_rating_summary (
    tenant_id uuid NOT NULL,
    published_count integer DEFAULT 0 NOT NULL,
    verified_count integer DEFAULT 0 NOT NULL,
    rating_sum integer DEFAULT 0 NOT NULL,
    verified_rating_sum integer DEFAULT 0 NOT NULL,
    histogram integer[] DEFAULT '{0,0,0,0,0}'::integer[] NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    CONSTRAINT store_rating_summary_histogram_check CHECK ((array_length(histogram, 1) = 5)),
    CONSTRAINT store_rating_summary_published_count_check CHECK ((published_count >= 0)),
    CONSTRAINT store_rating_summary_rating_sum_check CHECK ((rating_sum >= 0)),
    CONSTRAINT store_rating_summary_verified_count_check CHECK ((verified_count >= 0)),
    CONSTRAINT store_rating_summary_verified_rating_sum_check CHECK ((verified_rating_sum >= 0))
);

ALTER TABLE ONLY public.store_rating_summary FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.store_rating_summary IS 'Materialized store-wide published review count, rating average, and histogram.';

CREATE TABLE public.suppression (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    email_hmac text,
    email_key_id text,
    customer_id text,
    reason public.suppression_reason NOT NULL,
    at timestamp with time zone NOT NULL,
    erasure_locked boolean DEFAULT false NOT NULL,
    CONSTRAINT suppression_check CHECK (((email_hmac IS NOT NULL) OR (customer_id IS NOT NULL)))
);

ALTER TABLE ONLY public.suppression FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.suppression IS 'Tenant-scoped recipient suppression ledger preventing unwanted collection outreach.';

CREATE TABLE public.syndication_export_log (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    channel text NOT NULL,
    review_count integer NOT NULL,
    exported_at timestamp with time zone NOT NULL,
    CONSTRAINT syndication_export_log_channel_check CHECK ((channel = ANY (ARRAY['google_v2_4'::text, 'meta_commerce'::text, 'tiktok_shop'::text, 'retail_syndication'::text]))),
    CONSTRAINT syndication_export_log_review_count_check CHECK ((review_count >= 0))
);

ALTER TABLE ONLY public.syndication_export_log FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.syndication_export_log IS 'Execution log of generated Google, Meta, and retail syndication feed exports.';

CREATE TABLE public.tenant (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    host public.host_kind NOT NULL,
    shop_key text NOT NULL,
    public_key text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    uninstalled_at timestamp with time zone,
    redact_requested_at timestamp with time zone,
    redacted_at timestamp with time zone,
    lifecycle_generation bigint DEFAULT 1 NOT NULL,
    CONSTRAINT tenant_lifecycle_generation_check CHECK ((lifecycle_generation >= 1))
);

COMMENT ON TABLE public.tenant IS 'Root tenant registry mapping Reviews tenant UUIDs to host shop keys and lifecycle timestamps.';

CREATE TABLE public.tenant_billing_subscription (
    tenant_id uuid NOT NULL,
    host public.host_kind NOT NULL,
    plan_tier text NOT NULL,
    billing_interval text NOT NULL,
    status text NOT NULL,
    external_subscription_id text,
    monthly_order_limit integer,
    current_period_end timestamp with time zone,
    updated_at timestamp with time zone NOT NULL,
    pending_external_subscription_id text,
    CONSTRAINT tenant_billing_subscription_billing_interval_check CHECK ((billing_interval = ANY (ARRAY['monthly'::text, 'annual'::text]))),
    CONSTRAINT tenant_billing_subscription_monthly_order_limit_check CHECK (((monthly_order_limit IS NULL) OR (monthly_order_limit >= 0))),
    CONSTRAINT tenant_billing_subscription_plan_tier_check CHECK ((plan_tier = ANY (ARRAY['free'::text, 'starter'::text, 'growth'::text, 'scale'::text, 'enterprise'::text]))),
    CONSTRAINT tenant_billing_subscription_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'trial'::text, 'active'::text, 'past_due'::text, 'cancelled'::text, 'frozen'::text])))
);

ALTER TABLE ONLY public.tenant_billing_subscription FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.tenant_billing_subscription IS 'Per-tenant billing subscription tier, entitlement limits, and status.';

CREATE TABLE public.tenant_profile_revision (
    tenant_id uuid NOT NULL,
    version integer NOT NULL,
    profile jsonb NOT NULL,
    profile_sha256 text NOT NULL,
    approved_by_id text NOT NULL,
    approved_by_role text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    host_secret_refs jsonb,
    CONSTRAINT tenant_profile_revision_version_check CHECK ((version >= 1))
);

ALTER TABLE ONLY public.tenant_profile_revision FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.tenant_profile_revision IS 'Append-only versioned tenant configuration profile snapshots.';

CREATE TABLE public.tenant_sms_credential (
    tenant_id uuid NOT NULL,
    provider text NOT NULL,
    account_sid text,
    auth_token_ciphertext bytea,
    auth_token_key_id text,
    sender_numbers text[] DEFAULT '{}'::text[] NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT tenant_sms_credential_auth_token_key CHECK (((auth_token_ciphertext IS NULL) = (auth_token_key_id IS NULL)))
);

ALTER TABLE ONLY public.tenant_sms_credential FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.tenant_sms_credential IS 'Per-tenant SMS provider account, encrypted auth token, and sender numbers.';

CREATE TABLE public.widget_refresh_job (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    profile_version integer NOT NULL,
    reason text NOT NULL,
    after_product_id text DEFAULT ''::text NOT NULL,
    processed_count integer DEFAULT 0 NOT NULL,
    failed_count integer DEFAULT 0 NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    completed_at timestamp with time zone,
    CONSTRAINT widget_refresh_job_failed_count_check CHECK ((failed_count >= 0)),
    CONSTRAINT widget_refresh_job_processed_count_check CHECK ((processed_count >= 0)),
    CONSTRAINT widget_refresh_job_profile_version_check CHECK ((profile_version >= 1)),
    CONSTRAINT widget_refresh_job_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'completed'::text, 'superseded'::text])))
);

ALTER TABLE ONLY public.widget_refresh_job FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.widget_refresh_job IS 'Resumable jobs that refresh every product widget after a widget profile change, paged by product id.';

CREATE TABLE public.workflow_runs (
    run_id uuid NOT NULL,
    workspace_id text NOT NULL,
    workflow_name text NOT NULL,
    idempotency_key text NOT NULL,
    status text NOT NULL,
    input_json jsonb DEFAULT '{}'::jsonb NOT NULL,
    output_json jsonb,
    error_message text,
    wake_at timestamp with time zone,
    waiting_signal text,
    signal_seq bigint DEFAULT 0 NOT NULL,
    lease_owner text,
    claim_token text,
    lease_expires_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT workflow_runs_status_check CHECK ((status = ANY (ARRAY['queued'::text, 'running'::text, 'sleeping'::text, 'waiting_signal'::text, 'completed'::text, 'failed'::text, 'cancelled'::text, 'unknown_interrupted'::text])))
);

ALTER TABLE ONLY public.workflow_runs FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.workflow_runs IS 'Durable workflow execution records isolated by workspace_id or app.workflow_worker.';

CREATE TABLE public.workflow_signals (
    signal_id bigint NOT NULL,
    run_id uuid NOT NULL,
    signal_name text NOT NULL,
    payload_json jsonb DEFAULT '{}'::jsonb NOT NULL,
    consumed_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.workflow_signals FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.workflow_signals IS 'Inbound workflow signals scoped through their parent workflow_runs row.';

CREATE SEQUENCE public.workflow_signals_signal_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public.workflow_signals_signal_id_seq OWNED BY public.workflow_signals.signal_id;

CREATE TABLE public.workflow_steps (
    run_id uuid NOT NULL,
    step_id text NOT NULL,
    side_effect boolean DEFAULT false NOT NULL,
    status text NOT NULL,
    attempts integer DEFAULT 1 NOT NULL,
    output_json jsonb,
    error_message text,
    started_at timestamp with time zone DEFAULT now() NOT NULL,
    completed_at timestamp with time zone,
    CONSTRAINT workflow_steps_status_check CHECK ((status = ANY (ARRAY['started'::text, 'completed'::text, 'failed'::text, 'unknown'::text])))
);

ALTER TABLE ONLY public.workflow_steps FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.workflow_steps IS 'Recorded workflow step checkpoints scoped through their parent workflow_runs row.';

ALTER TABLE ONLY public.workflow_signals ALTER COLUMN signal_id SET DEFAULT nextval('public.workflow_signals_signal_id_seq'::regclass);

ALTER TABLE ONLY public.api_replay_nonce
    ADD CONSTRAINT api_replay_nonce_pkey PRIMARY KEY (scope, nonce_hash);

ALTER TABLE ONLY public.attribution_rollup_state
    ADD CONSTRAINT attribution_rollup_state_pkey PRIMARY KEY (tenant_id);

ALTER TABLE ONLY public.checkout_cro_daily_rollup
    ADD CONSTRAINT checkout_cro_daily_rollup_pkey PRIMARY KEY (tenant_id, experiment_id, variant_key, day_utc);

ALTER TABLE ONLY public.checkout_cro_exposure
    ADD CONSTRAINT checkout_cro_exposure_pkey PRIMARY KEY (tenant_id, experiment_id, cart_token);

ALTER TABLE ONLY public.checkout_cro_order_attribution
    ADD CONSTRAINT checkout_cro_order_attribution_pkey PRIMARY KEY (tenant_id, experiment_id, order_id);

ALTER TABLE ONLY public.collection_command
    ADD CONSTRAINT collection_command_pkey PRIMARY KEY (tenant_id, command_id);

ALTER TABLE ONLY public.collection_submit_rate
    ADD CONSTRAINT collection_submit_rate_pkey PRIMARY KEY (tenant_id, request_id, product_id, day_utc);

ALTER TABLE ONLY public.config_apply_receipt
    ADD CONSTRAINT config_apply_receipt_pkey PRIMARY KEY (tenant_id, idempotency_key_sha256);

ALTER TABLE ONLY public.custom_question_definition
    ADD CONSTRAINT custom_question_definition_attribute_key_uniq UNIQUE (tenant_id, attribute_key);

ALTER TABLE ONLY public.custom_question_definition
    ADD CONSTRAINT custom_question_definition_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.customer_data_request_export
    ADD CONSTRAINT customer_data_request_export_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.customer_redaction_job
    ADD CONSTRAINT customer_redaction_job_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.decision
    ADD CONSTRAINT decision_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.decision
    ADD CONSTRAINT decision_tenant_id_command_id_key UNIQUE (tenant_id, command_id);

ALTER TABLE ONLY public.email_opt_out_inbox
    ADD CONSTRAINT email_opt_out_inbox_pkey PRIMARY KEY (tenant_id, workspace_id, event_id);

ALTER TABLE ONLY public.erasure_tombstone
    ADD CONSTRAINT erasure_tombstone_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.escalation
    ADD CONSTRAINT escalation_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.escalation
    ADD CONSTRAINT escalation_tenant_id_idempotency_key_key UNIQUE (tenant_id, idempotency_key);

ALTER TABLE ONLY public.feed_entry
    ADD CONSTRAINT feed_entry_pkey PRIMARY KEY (review_id);

ALTER TABLE ONLY public.feed_token
    ADD CONSTRAINT feed_token_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.feed_token
    ADD CONSTRAINT feed_token_token_hash_key UNIQUE (token_hash);

ALTER TABLE ONLY public.host_install
    ADD CONSTRAINT host_install_host_deployment_shop_domain_key UNIQUE (host, deployment, shop_domain);

ALTER TABLE ONLY public.host_install
    ADD CONSTRAINT host_install_pkey PRIMARY KEY (tenant_id);

ALTER TABLE ONLY public.host_token_custody
    ADD CONSTRAINT host_token_custody_pkey PRIMARY KEY (tenant_key, app);

ALTER TABLE ONLY public.host_webhook_delivery
    ADD CONSTRAINT host_webhook_delivery_pkey PRIMARY KEY (tenant_key, delivery_hash);

ALTER TABLE ONLY public.host_webhook_replay
    ADD CONSTRAINT host_webhook_replay_pkey PRIMARY KEY (tenant_key, app, topic, body_sha256);

ALTER TABLE ONLY public.import_batch
    ADD CONSTRAINT import_batch_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.import_preview
    ADD CONSTRAINT import_preview_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.import_reply_restriction
    ADD CONSTRAINT import_reply_restriction_pkey PRIMARY KEY (tenant_id, reference_digest, product_digest, permission_digest);

ALTER TABLE ONLY public.incentive_additional_receipt
    ADD CONSTRAINT incentive_additional_receipt_pkey PRIMARY KEY (tenant_id, review_id, external_discount_id);

ALTER TABLE ONLY public.incentive_issuance
    ADD CONSTRAINT incentive_issuance_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.incentive_issuance
    ADD CONSTRAINT incentive_issuance_tenant_id_review_id_key UNIQUE (tenant_id, review_id);

ALTER TABLE public.incentive_issuance
    ADD CONSTRAINT incentive_issuance_unresolved_creates_nonnegative CHECK ((unresolved_creates >= 0)) NOT VALID;

ALTER TABLE ONLY public.incentive_program
    ADD CONSTRAINT incentive_program_pkey PRIMARY KEY (tenant_id);

ALTER TABLE ONLY public.integration_connector
    ADD CONSTRAINT integration_connector_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.integration_connector
    ADD CONSTRAINT integration_connector_tenant_id_id_key UNIQUE (tenant_id, id);

ALTER TABLE ONLY public.integration_connector
    ADD CONSTRAINT integration_connector_tenant_id_kind_key UNIQUE (tenant_id, kind);

ALTER TABLE ONLY public.integration_delivery
    ADD CONSTRAINT integration_delivery_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.integration_delivery
    ADD CONSTRAINT integration_delivery_tenant_id_connector_id_event_id_key UNIQUE (tenant_id, connector_id, event_id);

ALTER TABLE ONLY public.mail_feedback_dedupe
    ADD CONSTRAINT mail_feedback_dedupe_pkey PRIMARY KEY (tenant_id, dedupe_key);

ALTER TABLE ONLY public.mail_send_idempotency
    ADD CONSTRAINT mail_send_idempotency_pkey PRIMARY KEY (tenant_id, scoped_key);

ALTER TABLE ONLY public.mail_suppression_v2
    ADD CONSTRAINT mail_suppression_v2_pkey PRIMARY KEY (tenant_id, email_hmac);

ALTER TABLE ONLY public.media_deletion_outbox
    ADD CONSTRAINT media_deletion_outbox_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.media_upload_intent
    ADD CONSTRAINT media_upload_intent_pkey PRIMARY KEY (tenant_id, storage_key);

ALTER TABLE ONLY public.moderation_alert
    ADD CONSTRAINT moderation_alert_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.moderation_alert
    ADD CONSTRAINT moderation_alert_tenant_id_review_id_revision_n_kind_key UNIQUE (tenant_id, review_id, revision_n, kind);

ALTER TABLE ONLY public.outbound_webhook_delivery
    ADD CONSTRAINT outbound_webhook_delivery_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.outbound_webhook_delivery
    ADD CONSTRAINT outbound_webhook_delivery_tenant_id_endpoint_id_event_id_key UNIQUE (tenant_id, endpoint_id, event_id);

ALTER TABLE ONLY public.outbound_webhook_endpoint
    ADD CONSTRAINT outbound_webhook_endpoint_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.outbound_webhook_endpoint
    ADD CONSTRAINT outbound_webhook_endpoint_tenant_id_id_key UNIQUE (tenant_id, id);

ALTER TABLE ONLY public.outbox
    ADD CONSTRAINT outbox_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.pending_host_order_event
    ADD CONSTRAINT pending_host_order_event_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.pending_host_order_event
    ADD CONSTRAINT pending_host_order_event_tenant_id_order_id_topic_event_key_key UNIQUE (tenant_id, order_id, topic, event_key);

ALTER TABLE ONLY public.product_ai_refresh_state
    ADD CONSTRAINT product_ai_refresh_state_pkey PRIMARY KEY (tenant_id, product_id);

ALTER TABLE ONLY public.product_ai_summary
    ADD CONSTRAINT product_ai_summary_pkey PRIMARY KEY (tenant_id, product_id);

ALTER TABLE ONLY public.product_ai_topic
    ADD CONSTRAINT product_ai_topic_pkey PRIMARY KEY (tenant_id, product_id, slug);

ALTER TABLE ONLY public.product_ai_topic
    ADD CONSTRAINT product_ai_topic_tenant_id_product_id_position_key UNIQUE (tenant_id, product_id, "position");

ALTER TABLE ONLY public.product_answer
    ADD CONSTRAINT product_answer_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.product_name
    ADD CONSTRAINT product_name_pkey PRIMARY KEY (tenant_id, product_id);

ALTER TABLE ONLY public.product_question
    ADD CONSTRAINT product_question_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.product_question
    ADD CONSTRAINT product_question_tenant_id_id_key UNIQUE (tenant_id, id);

ALTER TABLE ONLY public.product_rating_summary
    ADD CONSTRAINT product_rating_summary_pkey PRIMARY KEY (tenant_id, product_id);

ALTER TABLE ONLY public.product_rating_sync_state
    ADD CONSTRAINT product_rating_sync_state_pkey PRIMARY KEY (tenant_id, product_id);

ALTER TABLE ONLY public.product_review_group_member
    ADD CONSTRAINT product_review_group_member_pkey PRIMARY KEY (tenant_id, group_id, product_id);

ALTER TABLE ONLY public.product_review_group
    ADD CONSTRAINT product_review_group_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.product_review_group_share
    ADD CONSTRAINT product_review_group_share_owner_tenant_id_group_id_target__key UNIQUE (owner_tenant_id, group_id, target_tenant_id, target_product_id);

ALTER TABLE ONLY public.product_review_group_share
    ADD CONSTRAINT product_review_group_share_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.product_review_group
    ADD CONSTRAINT product_review_group_tenant_id_group_key_key UNIQUE (tenant_id, group_key);

ALTER TABLE ONLY public.product_review_group
    ADD CONSTRAINT product_review_group_tenant_id_id_key UNIQUE (tenant_id, id);

ALTER TABLE ONLY public.publish_policy
    ADD CONSTRAINT publish_policy_pkey PRIMARY KEY (tenant_id, version);

ALTER TABLE ONLY public.rating_sync_log
    ADD CONSTRAINT rating_sync_log_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.remoderation_item
    ADD CONSTRAINT remoderation_item_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.reply_command
    ADD CONSTRAINT reply_command_pkey PRIMARY KEY (tenant_id, command_id);

ALTER TABLE ONLY public.reply
    ADD CONSTRAINT reply_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.reply_templates
    ADD CONSTRAINT reply_templates_pkey PRIMARY KEY (tenant_id);

ALTER TABLE ONLY public.request
    ADD CONSTRAINT request_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.request_policy
    ADD CONSTRAINT request_policy_pkey PRIMARY KEY (tenant_id, version);

ALTER TABLE ONLY public.request
    ADD CONSTRAINT request_tenant_id_order_id_step_key UNIQUE (tenant_id, order_id, step);

ALTER TABLE ONLY public.retail_syndication_delivery
    ADD CONSTRAINT retail_syndication_delivery_batch UNIQUE (tenant_id, target_id, delivery_kind, batch_key);

ALTER TABLE ONLY public.retail_syndication_delivery
    ADD CONSTRAINT retail_syndication_delivery_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.retail_syndication_target
    ADD CONSTRAINT retail_syndication_target_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.retail_syndication_target
    ADD CONSTRAINT retail_syndication_target_tenant_id_id_key UNIQUE (tenant_id, id);

ALTER TABLE ONLY public.retail_syndication_target
    ADD CONSTRAINT retail_syndication_target_tenant_id_partner_key UNIQUE (tenant_id, partner);

ALTER TABLE ONLY public.review_abuse_alert
    ADD CONSTRAINT review_abuse_alert_id_key UNIQUE (id);

ALTER TABLE ONLY public.review_abuse_alert
    ADD CONSTRAINT review_abuse_alert_pkey PRIMARY KEY (tenant_id, review_id);

ALTER TABLE ONLY public.review_abuse_report
    ADD CONSTRAINT review_abuse_report_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.review_abuse_report
    ADD CONSTRAINT review_abuse_report_tenant_id_review_id_reporter_hmac_key UNIQUE (tenant_id, review_id, reporter_hmac);

ALTER TABLE ONLY public.review_affiliation_change
    ADD CONSTRAINT review_affiliation_change_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.review_affiliation_change
    ADD CONSTRAINT review_affiliation_change_tenant_id_command_id_hash_key UNIQUE (tenant_id, command_id_hash);

ALTER TABLE ONLY public.review_affiliation_command
    ADD CONSTRAINT review_affiliation_command_pkey PRIMARY KEY (tenant_id, command_id_hash);

ALTER TABLE ONLY public.review_attribute
    ADD CONSTRAINT review_attribute_pkey PRIMARY KEY (tenant_id, review_id, attribute_key);

ALTER TABLE ONLY public.review_attributed_order
    ADD CONSTRAINT review_attributed_order_pkey PRIMARY KEY (tenant_id, order_id);

ALTER TABLE ONLY public.review_attribution_daily_rollup
    ADD CONSTRAINT review_attribution_daily_rollup_pkey PRIMARY KEY (tenant_id, day);

ALTER TABLE public.review
    ADD CONSTRAINT review_author_display_name_len CHECK (((author_display_name IS NULL) OR (char_length(author_display_name) <= 100))) NOT VALID;

ALTER TABLE ONLY public.review_engagement_event
    ADD CONSTRAINT review_engagement_event_pkey PRIMARY KEY (tenant_id, day, session_token_hash, product_id, kind);

ALTER TABLE ONLY public.review_erased_order_key
    ADD CONSTRAINT review_erased_order_key_pkey PRIMARY KEY (tenant_id, key_id);

ALTER TABLE ONLY public.review_erased_order_reward
    ADD CONSTRAINT review_erased_order_reward_pkey PRIMARY KEY (tenant_id, order_hmac);

ALTER TABLE ONLY public.review_external_ref
    ADD CONSTRAINT review_external_ref_pkey PRIMARY KEY (review_id, source, source_id);

ALTER TABLE ONLY public.review_external_ref
    ADD CONSTRAINT review_external_ref_tenant_id_source_source_id_key UNIQUE (tenant_id, source, source_id);

ALTER TABLE ONLY public.review_follow_up
    ADD CONSTRAINT review_follow_up_pkey PRIMARY KEY (tenant_id, review_id);

ALTER TABLE ONLY public.review_helpfulness_summary
    ADD CONSTRAINT review_helpfulness_summary_pkey PRIMARY KEY (tenant_id, review_id);

ALTER TABLE ONLY public.review_helpfulness_vote
    ADD CONSTRAINT review_helpfulness_vote_pkey PRIMARY KEY (tenant_id, review_id, voter_hmac);

ALTER TABLE public.review
    ADD CONSTRAINT review_language_iso639_1 CHECK (((language IS NULL) OR (language ~ '^[a-z]{2}$'::text))) NOT VALID;

ALTER TABLE ONLY public.review_media_blob
    ADD CONSTRAINT review_media_blob_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.review_media_blob
    ADD CONSTRAINT review_media_blob_storage_key_key UNIQUE (storage_key);

ALTER TABLE ONLY public.review_media
    ADD CONSTRAINT review_media_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.review_media_video_asset
    ADD CONSTRAINT review_media_video_asset_pkey PRIMARY KEY (media_id);

ALTER TABLE ONLY public.review_media_video_asset
    ADD CONSTRAINT review_media_video_asset_provider_external_asset_id_key UNIQUE (provider, external_asset_id);

ALTER TABLE ONLY public.review_media_video_asset
    ADD CONSTRAINT review_media_video_asset_provider_external_upload_id_key UNIQUE (provider, external_upload_id);

ALTER TABLE ONLY public.review_media_video_cleanup
    ADD CONSTRAINT review_media_video_cleanup_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.review_media_video_cleanup
    ADD CONSTRAINT review_media_video_cleanup_tenant_id_provider_ref_kind_exte_key UNIQUE (tenant_id, provider, ref_kind, external_ref_id);

ALTER TABLE ONLY public.review_onsite_verification
    ADD CONSTRAINT review_onsite_verification_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.review_onsite_verification
    ADD CONSTRAINT review_onsite_verification_token_hash_key UNIQUE (token_hash);

ALTER TABLE ONLY public.review
    ADD CONSTRAINT review_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.review_request_order
    ADD CONSTRAINT review_request_order_pkey PRIMARY KEY (tenant_id, order_id);

ALTER TABLE ONLY public.review_revision
    ADD CONSTRAINT review_revision_pkey PRIMARY KEY (review_id, n);

ALTER TABLE ONLY public.review
    ADD CONSTRAINT review_tenant_id_id_key UNIQUE (tenant_id, id);

ALTER TABLE ONLY public.review
    ADD CONSTRAINT review_tenant_id_import_key_key UNIQUE (tenant_id, import_key);

ALTER TABLE ONLY public.review_translation_lease
    ADD CONSTRAINT review_translation_lease_pkey PRIMARY KEY (tenant_id, review_id, revision_n, target_lang);

ALTER TABLE ONLY public.review_translation
    ADD CONSTRAINT review_translation_pkey PRIMARY KEY (tenant_id, review_id, revision_n, target_lang);

ALTER TABLE ONLY public.review_workspace
    ADD CONSTRAINT review_workspace_pkey PRIMARY KEY (tenant_id, owner_id);

ALTER TABLE ONLY public.sampling_campaign
    ADD CONSTRAINT sampling_campaign_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.sampling_campaign
    ADD CONSTRAINT sampling_campaign_tenant_id_id_key UNIQUE (tenant_id, id);

ALTER TABLE ONLY public.sampling_recipient
    ADD CONSTRAINT sampling_recipient_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.sampling_recipient
    ADD CONSTRAINT sampling_recipient_tenant_id_id_key UNIQUE (tenant_id, id);

ALTER TABLE ONLY public.screening_flag
    ADD CONSTRAINT screening_flag_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.screening_result
    ADD CONSTRAINT screening_result_pkey PRIMARY KEY (review_id, revision_n);

ALTER TABLE ONLY public.shop_app_sync_lease
    ADD CONSTRAINT shop_app_sync_lease_pkey PRIMARY KEY (tenant_id, product_id);

ALTER TABLE ONLY public.shopify_flow_action_run
    ADD CONSTRAINT shopify_flow_action_run_pkey PRIMARY KEY (tenant_id, action_run_id);

ALTER TABLE ONLY public.shopify_flow_delivery
    ADD CONSTRAINT shopify_flow_delivery_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.shopify_flow_delivery
    ADD CONSTRAINT shopify_flow_delivery_tenant_id_event_id_key UNIQUE (tenant_id, event_id);

ALTER TABLE ONLY public.sms_send_idempotency
    ADD CONSTRAINT sms_send_idempotency_pkey PRIMARY KEY (tenant_id, idempotency_key);

ALTER TABLE ONLY public.sms_suppression
    ADD CONSTRAINT sms_suppression_pkey PRIMARY KEY (tenant_id, phone_hmac);

ALTER TABLE ONLY public.store_rating_summary
    ADD CONSTRAINT store_rating_summary_pkey PRIMARY KEY (tenant_id);

ALTER TABLE ONLY public.suppression
    ADD CONSTRAINT suppression_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.syndication_export_log
    ADD CONSTRAINT syndication_export_log_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.tenant_billing_subscription
    ADD CONSTRAINT tenant_billing_subscription_pkey PRIMARY KEY (tenant_id);

ALTER TABLE ONLY public.tenant
    ADD CONSTRAINT tenant_host_shop_key_key UNIQUE (host, shop_key);

ALTER TABLE ONLY public.tenant
    ADD CONSTRAINT tenant_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.tenant_profile_revision
    ADD CONSTRAINT tenant_profile_revision_pkey PRIMARY KEY (tenant_id, version);

ALTER TABLE ONLY public.tenant
    ADD CONSTRAINT tenant_public_key_key UNIQUE (public_key);

ALTER TABLE ONLY public.tenant_sms_credential
    ADD CONSTRAINT tenant_sms_credential_pkey PRIMARY KEY (tenant_id);

ALTER TABLE ONLY public.widget_refresh_job
    ADD CONSTRAINT widget_refresh_job_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.workflow_runs
    ADD CONSTRAINT workflow_runs_pkey PRIMARY KEY (run_id);

ALTER TABLE ONLY public.workflow_runs
    ADD CONSTRAINT workflow_runs_workspace_id_idempotency_key_key UNIQUE (workspace_id, idempotency_key);

ALTER TABLE ONLY public.workflow_signals
    ADD CONSTRAINT workflow_signals_pkey PRIMARY KEY (signal_id);

ALTER TABLE ONLY public.workflow_steps
    ADD CONSTRAINT workflow_steps_pkey PRIMARY KEY (run_id, step_id);

CREATE INDEX answer_author ON public.product_answer USING btree (tenant_id, author_id) WHERE (author_id IS NOT NULL);

CREATE INDEX answer_question ON public.product_answer USING btree (tenant_id, question_id, created_at);

CREATE UNIQUE INDEX answer_yotpo_identity ON public.product_answer USING btree (tenant_id, yotpo_id) WHERE (yotpo_id IS NOT NULL);

CREATE INDEX api_replay_nonce_expires_at ON public.api_replay_nonce USING btree (expires_at);

CREATE INDEX attribute_values ON public.review_attribute USING btree (tenant_id, attribute_key, value_text);

CREATE INDEX checkout_cro_by_order ON public.checkout_cro_order_attribution USING btree (tenant_id, order_id);

CREATE INDEX checkout_cro_exposure_exp_variant ON public.checkout_cro_exposure USING btree (tenant_id, experiment_id, variant_key, exposed_at);

CREATE INDEX checkout_cro_exposure_tenant_cart ON public.checkout_cro_exposure USING btree (tenant_id, cart_token) INCLUDE (experiment_id, variant_key);

CREATE INDEX checkout_cro_order_exp_variant ON public.checkout_cro_order_attribution USING btree (tenant_id, experiment_id, variant_key, attributed_at);

CREATE INDEX collection_command_review ON public.collection_command USING btree (tenant_id, review_id);

CREATE INDEX config_apply_receipt_tenant_created ON public.config_apply_receipt USING btree (tenant_id, created_at DESC);

CREATE INDEX custom_question_definition_order ON public.custom_question_definition USING btree (tenant_id, sort_order, created_at);

CREATE INDEX customer_data_request_export_expires_at ON public.customer_data_request_export USING btree (expires_at);

CREATE INDEX customer_data_request_export_tenant_customer ON public.customer_data_request_export USING btree (tenant_id, customer_id) WHERE (customer_id IS NOT NULL);

CREATE INDEX customer_data_request_export_tenant_email ON public.customer_data_request_export USING btree (tenant_id, email_hmac) WHERE (email_hmac IS NOT NULL);

CREATE INDEX customer_data_request_export_tenant_page ON public.customer_data_request_export USING btree (tenant_id, created_at DESC, id);

CREATE UNIQUE INDEX customer_redaction_job_open ON public.customer_redaction_job USING btree (tenant_id, customer_id) WHERE (completed_at IS NULL);

CREATE INDEX decision_reverts_decision ON public.decision USING btree (reverts_decision_id, tenant_id) WHERE (reverts_decision_id IS NOT NULL);

CREATE INDEX decision_review ON public.decision USING btree (review_id, seq);

CREATE INDEX decision_review_effective_lookup ON public.decision USING btree (tenant_id, review_id, seq DESC) WHERE ((scope = 'review'::public.decision_scope) AND (action <> 'revert'::public.decision_action));

CREATE INDEX decision_tenant_at ON public.decision USING btree (tenant_id, at);

CREATE INDEX decision_tenant_seq ON public.decision USING btree (tenant_id, seq);

CREATE UNIQUE INDEX erasure_tombstone_key ON public.erasure_tombstone USING btree (tenant_id, import_key) WHERE (import_key IS NOT NULL);

CREATE UNIQUE INDEX erasure_tombstone_ref ON public.erasure_tombstone USING btree (tenant_id, source, source_id) WHERE (source IS NOT NULL);

CREATE INDEX feed_entry_tenant_state ON public.feed_entry USING btree (tenant_id, state, review_id);

CREATE INDEX feed_token_tenant ON public.feed_token USING btree (tenant_id, created_at DESC);

CREATE INDEX feed_token_tenant_channel ON public.feed_token USING btree (tenant_id, channel, created_at DESC);

CREATE INDEX flag_review ON public.screening_flag USING btree (review_id, revision_n);

CREATE INDEX host_webhook_delivery_seen_at ON public.host_webhook_delivery USING btree (seen_at);

CREATE INDEX host_webhook_replay_seen_at ON public.host_webhook_replay USING btree (seen_at);

CREATE INDEX idx_workflow_runs_claimable ON public.workflow_runs USING btree (status, wake_at, created_at) WHERE (status = ANY (ARRAY['queued'::text, 'sleeping'::text, 'waiting_signal'::text]));

CREATE INDEX idx_workflow_runs_claimable_workflow ON public.workflow_runs USING btree (workflow_name, status, wake_at, created_at) WHERE (status = ANY (ARRAY['queued'::text, 'sleeping'::text, 'waiting_signal'::text]));

CREATE INDEX idx_workflow_runs_leases ON public.workflow_runs USING btree (lease_expires_at) WHERE (status = 'running'::text);

CREATE INDEX idx_workflow_signals_unconsumed ON public.workflow_signals USING btree (run_id, signal_name, signal_id) WHERE (consumed_at IS NULL);

CREATE UNIQUE INDEX import_batch_completed_file ON public.import_batch USING btree (tenant_id, file_hash) WHERE (status = 'completed'::public.import_batch_status);

CREATE INDEX import_preview_recent ON public.import_preview USING btree (tenant_id, created_at DESC);

CREATE INDEX incentive_additional_receipt_due ON public.incentive_additional_receipt USING btree (tenant_id, revocation_next_attempt_at, review_id) WHERE revocation_pending;

CREATE INDEX incentive_issuance_revocation_pending ON public.incentive_issuance USING btree (tenant_id, erased_at) WHERE (revocation_pending = true);

CREATE INDEX incentive_issuance_tenant_issued ON public.incentive_issuance USING btree (tenant_id, issued_at DESC);

CREATE INDEX integration_delivery_due ON public.integration_delivery USING btree (tenant_id, next_attempt_at) WHERE (status = 'pending'::text);

CREATE INDEX integration_delivery_leased ON public.integration_delivery USING btree (tenant_id, lease_until) WHERE (lease_until IS NOT NULL);

CREATE INDEX integration_delivery_log ON public.integration_delivery USING btree (tenant_id, created_at DESC);

CREATE INDEX integration_delivery_question ON public.integration_delivery USING btree (tenant_id, question_id) WHERE (question_id IS NOT NULL);

CREATE INDEX integration_delivery_review ON public.integration_delivery USING btree (tenant_id, review_id) WHERE (review_id IS NOT NULL);

CREATE INDEX media_deletion_outbox_open ON public.media_deletion_outbox USING btree (tenant_id, next_attempt_at, id) WHERE (done_at IS NULL);

CREATE INDEX media_review ON public.review_media USING btree (review_id);

CREATE INDEX media_upload_intent_expires ON public.media_upload_intent USING btree (tenant_id, expires_at);

CREATE INDEX moderation_alert_tenant_review ON public.moderation_alert USING btree (tenant_id, review_id);

CREATE INDEX moderation_alert_tenant_triggered ON public.moderation_alert USING btree (tenant_id, triggered_at DESC, id DESC);

CREATE INDEX outbound_webhook_delivery_endpoint ON public.outbound_webhook_delivery USING btree (tenant_id, endpoint_id, created_at DESC);

CREATE INDEX outbound_webhook_delivery_orphaned ON public.outbound_webhook_delivery USING btree (tenant_id) WHERE (endpoint_id IS NULL);

CREATE INDEX outbound_webhook_delivery_tenant_review ON public.outbound_webhook_delivery USING btree (tenant_id, review_id) WHERE (review_id IS NOT NULL);

CREATE INDEX outbound_webhook_due ON public.outbound_webhook_delivery USING btree (tenant_id, status, next_attempt_at);

CREATE INDEX outbound_webhook_endpoint_tenant ON public.outbound_webhook_endpoint USING btree (tenant_id, created_at);

CREATE UNIQUE INDEX outbound_webhook_endpoint_tenant_config_key ON public.outbound_webhook_endpoint USING btree (tenant_id, config_key) WHERE (config_key IS NOT NULL);

CREATE INDEX outbox_open ON public.outbox USING btree (tenant_id, id) WHERE (done_at IS NULL);

CREATE INDEX pending_host_order_event_open_order_idx ON public.pending_host_order_event USING btree (tenant_id, order_id) WHERE (reconciled_at IS NULL);

CREATE INDEX pending_host_order_event_reconcile_idx ON public.pending_host_order_event USING btree (received_at) WHERE (reconciled_at IS NULL);

CREATE INDEX product_ai_refresh_due ON public.product_ai_refresh_state USING btree (tenant_id, next_attempt_at);

CREATE INDEX product_question_asker_email_exp ON public.product_question USING btree (tenant_id, asker_email_expires_at) WHERE (asker_email_ciphertext IS NOT NULL);

CREATE INDEX product_review_group_member_product ON public.product_review_group_member USING btree (tenant_id, product_id);

CREATE INDEX product_review_group_share_target ON public.product_review_group_share USING btree (target_tenant_id, target_product_id);

CREATE INDEX question_email ON public.product_question USING btree (tenant_id, author_email_hmac) WHERE (author_email_hmac IS NOT NULL);

CREATE INDEX question_erased_tenant ON public.product_question USING btree (tenant_id) WHERE (state = 'erased'::text);

CREATE INDEX question_product ON public.product_question USING btree (tenant_id, product_id, state, submitted_at DESC);

CREATE UNIQUE INDEX question_submission_receipt ON public.product_question USING btree (tenant_id, submission_digest) WHERE (submission_digest IS NOT NULL);

CREATE UNIQUE INDEX question_yotpo_identity ON public.product_question USING btree (tenant_id, yotpo_id) WHERE (yotpo_id IS NOT NULL);

CREATE INDEX rating_sync_log_tenant_product ON public.rating_sync_log USING btree (tenant_id, product_id, synced_at DESC);

CREATE UNIQUE INDEX remoderation_item_one_active_per_review ON public.remoderation_item USING btree (tenant_id, review_id) WHERE ((resolved_at IS NULL) AND (superseded_at IS NULL));

CREATE INDEX remoderation_item_open_idx ON public.remoderation_item USING btree (tenant_id, created_at DESC) WHERE (resolved_at IS NULL);

CREATE INDEX remoderation_item_superseded_by_idx ON public.remoderation_item USING btree (superseded_by) WHERE (superseded_by IS NOT NULL);

CREATE UNIQUE INDEX reply_command_email ON public.reply_command USING btree (tenant_id, review_id, reply_id) WHERE (email_status IS NOT NULL);

CREATE INDEX reply_command_review ON public.reply_command USING btree (tenant_id, review_id);

CREATE INDEX reply_review ON public.reply USING btree (review_id);

CREATE INDEX request_provider_message ON public.request USING btree (tenant_id, provider_message_id) WHERE (provider_message_id IS NOT NULL);

CREATE INDEX request_tenant_email_sent ON public.request USING btree (tenant_id, email_hmac, sent_at DESC) WHERE (email_hmac IS NOT NULL);

CREATE INDEX retail_syndication_delivery_due ON public.retail_syndication_delivery USING btree (tenant_id, next_attempt_at) WHERE (status = ANY (ARRAY['pending'::text, 'failed'::text]));

CREATE INDEX review_affiliation_change_review ON public.review_affiliation_change USING btree (tenant_id, review_id, at);

CREATE INDEX review_attributed_order_at ON public.review_attributed_order USING btree (tenant_id, attributed_at);

CREATE INDEX review_checkout_quote_lookup ON public.review USING btree (tenant_id, state, subject_kind, product_id, app_verification_status, submitted_at DESC) WHERE (state = 'published'::public.publication_state);

CREATE INDEX review_decided_product_submitted ON public.review USING btree (tenant_id, product_id, submitted_at DESC, id DESC) WHERE ((state = ANY (ARRAY['published'::public.publication_state, 'rejected'::public.publication_state, 'unpublished'::public.publication_state])) AND (product_id IS NOT NULL));

CREATE INDEX review_decided_state_submitted ON public.review USING btree (tenant_id, state, submitted_at DESC, id DESC) WHERE (state = ANY (ARRAY['published'::public.publication_state, 'rejected'::public.publication_state, 'unpublished'::public.publication_state]));

CREATE INDEX review_engagement_cart ON public.review_engagement_event USING btree (tenant_id, cart_token_hash, last_at) WHERE (cart_token_hash IS NOT NULL);

CREATE INDEX review_engagement_received ON public.review_engagement_event USING btree (tenant_id, received_at);

CREATE INDEX review_engagement_session ON public.review_engagement_event USING btree (tenant_id, session_token_hash, last_at);

CREATE INDEX review_erased_order_reward_key ON public.review_erased_order_reward USING btree (tenant_id, key_id);

CREATE INDEX review_follow_up_escalated ON public.review_follow_up USING btree (tenant_id, review_id) WHERE escalated;

CREATE INDEX review_follow_up_owner ON public.review_follow_up USING btree (tenant_id, owner_id, review_id) WHERE (owner_id IS NOT NULL);

CREATE INDEX review_follow_up_tags ON public.review_follow_up USING gin (tags);

CREATE UNIQUE INDEX review_media_video_asset_parent ON public.review_media USING btree (tenant_id, review_id, id);

CREATE INDEX review_onsite_verification_expires_at ON public.review_onsite_verification USING btree (expires_at);

CREATE INDEX review_onsite_verification_tenant_email_created ON public.review_onsite_verification USING btree (tenant_id, email_hmac, created_at);

CREATE INDEX review_onsite_verification_tenant_review ON public.review_onsite_verification USING btree (tenant_id, review_id);

CREATE INDEX review_order_lookup ON public.review USING hash (order_id) WHERE (order_id IS NOT NULL);

CREATE INDEX review_pending_queue ON public.review USING btree (tenant_id, id) WHERE (state = 'pending'::public.publication_state);

CREATE INDEX review_product_updated ON public.review USING btree (tenant_id, updated_at) WHERE (subject_kind = 'product'::public.subject_kind);

CREATE INDEX review_public_product_order ON public.review USING btree (tenant_id, product_id, submitted_at DESC, id DESC) INCLUDE (published_revision, published_rating) WHERE ((state = 'published'::public.publication_state) AND (subject_kind = 'product'::public.subject_kind));

CREATE INDEX review_published_edit_queue ON public.review USING btree (tenant_id, id) WHERE ((state = 'published'::public.publication_state) AND (current_revision > published_revision));

CREATE INDEX review_published_feed ON public.review USING btree (tenant_id, submitted_at DESC, id DESC) WHERE (state = 'published'::public.publication_state);

CREATE INDEX review_published_language ON public.review USING btree (tenant_id, product_id, language, submitted_at DESC, id DESC) WHERE ((state = 'published'::public.publication_state) AND (language IS NOT NULL));

CREATE INDEX review_published_product_rating ON public.review USING btree (tenant_id, product_id, published_rating, submitted_at DESC, id DESC) WHERE ((state = 'published'::public.publication_state) AND (subject_kind = 'product'::public.subject_kind));

CREATE INDEX review_published_product_recent ON public.review USING btree (tenant_id, product_id, published_at DESC, id DESC) WHERE (state = 'published'::public.publication_state);

CREATE INDEX review_quote_product_rating ON public.review USING btree (tenant_id, product_id, published_rating DESC, submitted_at DESC, id DESC) WHERE ((state = 'published'::public.publication_state) AND (subject_kind = 'product'::public.subject_kind) AND (published_rating >= 4));

CREATE INDEX review_quote_product_verified_rating ON public.review USING btree (tenant_id, product_id, published_rating DESC, submitted_at DESC, id DESC) WHERE ((state = 'published'::public.publication_state) AND (subject_kind = 'product'::public.subject_kind) AND (app_verification_status = 'verified_buyer'::public.verification_status) AND (published_rating >= 4));

CREATE INDEX review_quote_store_rating ON public.review USING btree (tenant_id, published_rating DESC, submitted_at DESC, id DESC) WHERE ((state = 'published'::public.publication_state) AND (published_rating >= 4));

CREATE INDEX review_quote_store_verified_rating ON public.review USING btree (tenant_id, published_rating DESC, submitted_at DESC, id DESC) WHERE ((state = 'published'::public.publication_state) AND (app_verification_status = 'verified_buyer'::public.verification_status) AND (published_rating >= 4));

CREATE INDEX review_request_order_customer ON public.review_request_order USING btree (tenant_id, customer_id) WHERE (customer_id IS NOT NULL);

CREATE INDEX review_request_order_email ON public.review_request_order USING btree (tenant_id, email_hmac) WHERE (email_hmac IS NOT NULL);

CREATE INDEX review_request_order_retained_email_hmacs_idx ON public.review_request_order USING gin (retained_email_hmacs);

CREATE INDEX review_revision_search ON public.review_revision USING gin (to_tsvector('simple'::regconfig, ((COALESCE(title, ''::text) || ' '::text) || COALESCE(body, ''::text))));

CREATE INDEX review_revision_tenant_submitted ON public.review_revision USING btree (tenant_id, submitted_at);

CREATE UNIQUE INDEX review_signed_link_order_product_uniq ON public.review USING btree (tenant_id, order_id, product_id) WHERE ((verification_method = 'signed_link'::public.verification_method) AND (order_id IS NOT NULL) AND (product_id IS NOT NULL) AND (state <> 'erased'::public.publication_state));

CREATE INDEX review_tenant_customer ON public.review USING btree (tenant_id, author_customer_id);

CREATE INDEX review_tenant_decided_submitted ON public.review USING btree (tenant_id, submitted_at DESC, id DESC) INCLUDE (state, published_revision) WHERE (state = ANY (ARRAY['published'::public.publication_state, 'rejected'::public.publication_state, 'unpublished'::public.publication_state]));

CREATE INDEX review_tenant_email ON public.review USING btree (tenant_id, author_email_hmac);

CREATE INDEX review_tenant_product_state ON public.review USING btree (tenant_id, product_id, state);

CREATE INDEX review_tenant_state_submitted ON public.review USING btree (tenant_id, state, submitted_at);

CREATE INDEX revision_tenant_hash ON public.review_revision USING btree (tenant_id, body_hash);

CREATE INDEX sampling_campaign_tenant_created ON public.sampling_campaign USING btree (tenant_id, created_at DESC);

CREATE UNIQUE INDEX sampling_recipient_campaign_email ON public.sampling_recipient USING btree (tenant_id, campaign_id, email_hmac) WHERE (email_hmac IS NOT NULL);

CREATE INDEX sampling_recipient_campaign_status ON public.sampling_recipient USING btree (tenant_id, campaign_id, status);

CREATE INDEX sampling_recipient_invite_due ON public.sampling_recipient USING btree (tenant_id, invite_due_at) WHERE (status = 'shipped'::text);

CREATE INDEX sampling_recipient_retained_email_hmacs_idx ON public.sampling_recipient USING gin (retained_email_hmacs);

CREATE INDEX sampling_recipient_retention ON public.sampling_recipient USING btree (tenant_id, enrolled_at);

CREATE INDEX shop_intake_recent ON public.import_batch USING btree (tenant_id, created_at DESC, id) WHERE (source = 'shop_app'::text);

CREATE INDEX shopify_flow_action_run_log ON public.shopify_flow_action_run USING btree (tenant_id, created_at DESC);

CREATE INDEX shopify_flow_delivery_customer_idx ON public.shopify_flow_delivery USING btree (tenant_id, shopify_customer_id) WHERE (shopify_customer_id IS NOT NULL);

CREATE INDEX shopify_flow_delivery_due_idx ON public.shopify_flow_delivery USING btree (tenant_id, next_attempt_at, id) WHERE (status = ANY (ARRAY['pending'::text, 'failed'::text]));

CREATE INDEX shopify_flow_delivery_order_idx ON public.shopify_flow_delivery USING btree (tenant_id, shopify_order_id) WHERE (shopify_order_id IS NOT NULL);

CREATE INDEX shopify_flow_delivery_recent_idx ON public.shopify_flow_delivery USING btree (tenant_id, created_at DESC, id DESC);

CREATE INDEX shopify_flow_delivery_review_idx ON public.shopify_flow_delivery USING btree (tenant_id, review_id) WHERE (review_id IS NOT NULL);

CREATE INDEX sms_send_idempotency_phone_created_idx ON public.sms_send_idempotency USING btree (tenant_id, phone_hmac, created_at);

CREATE INDEX sms_send_idempotency_provider_message_idx ON public.sms_send_idempotency USING btree (tenant_id, provider_message_id);

CREATE INDEX suppression_customer ON public.suppression USING btree (tenant_id, customer_id);

CREATE INDEX suppression_email ON public.suppression USING btree (tenant_id, email_hmac);

CREATE INDEX syndication_export_log_tenant_channel ON public.syndication_export_log USING btree (tenant_id, channel, exported_at DESC);

CREATE INDEX video_asset_ready_mp4_due ON public.review_media_video_asset USING btree (tenant_id, mp4_next_attempt_at NULLS FIRST, updated_at) WHERE ((status = 'ready'::text) AND (external_asset_id IS NOT NULL));

CREATE INDEX video_asset_tenant_processing ON public.review_media_video_asset USING btree (tenant_id, status) WHERE (status = ANY (ARRAY['queued'::text, 'processing'::text]));

CREATE INDEX video_asset_tenant_review ON public.review_media_video_asset USING btree (tenant_id, review_id);

CREATE INDEX video_cleanup_due ON public.review_media_video_cleanup USING btree (tenant_id, next_attempt_at) WHERE (completed_at IS NULL);

CREATE INDEX widget_refresh_job_pending_idx ON public.widget_refresh_job USING btree (tenant_id, created_at) WHERE (status = 'pending'::text);

CREATE TRIGGER config_apply_receipt_append_only BEFORE DELETE OR UPDATE ON public.config_apply_receipt FOR EACH ROW EXECUTE FUNCTION public.reviews_strict_append_only();

CREATE TRIGGER config_apply_receipt_no_truncate BEFORE TRUNCATE ON public.config_apply_receipt FOR EACH STATEMENT EXECUTE FUNCTION public.reviews_strict_append_only();

CREATE TRIGGER decision_append_only BEFORE DELETE OR UPDATE ON public.decision FOR EACH ROW EXECUTE FUNCTION public.reviews_decision_append_only();

CREATE TRIGGER decision_no_truncate BEFORE TRUNCATE ON public.decision FOR EACH STATEMENT EXECUTE FUNCTION public.reviews_strict_append_only();

CREATE TRIGGER erase_review_follow_up AFTER UPDATE OF state ON public.review FOR EACH ROW WHEN (((new.state = 'erased'::public.publication_state) AND (old.state IS DISTINCT FROM new.state))) EXECUTE FUNCTION public.erase_review_follow_up();

CREATE TRIGGER erasure_tombstone_append_only BEFORE DELETE OR UPDATE ON public.erasure_tombstone FOR EACH ROW EXECUTE FUNCTION public.reviews_strict_append_only();

CREATE TRIGGER erasure_tombstone_no_truncate BEFORE TRUNCATE ON public.erasure_tombstone FOR EACH STATEMENT EXECUTE FUNCTION public.reviews_strict_append_only();

CREATE TRIGGER external_ref_not_tombstoned BEFORE INSERT OR UPDATE ON public.review_external_ref FOR EACH ROW EXECUTE FUNCTION public.reviews_refuse_tombstoned_ref();

CREATE TRIGGER host_install_bump_lifecycle_generation AFTER INSERT OR DELETE OR UPDATE OF install_state, uninstalled_at ON public.host_install FOR EACH ROW EXECUTE FUNCTION public.reviews_host_install_bump_lifecycle_generation();

CREATE TRIGGER product_rating_summary_prevent_live_delete BEFORE DELETE ON public.product_rating_summary FOR EACH ROW EXECUTE FUNCTION public.reviews_product_rating_summary_prevent_live_delete();

CREATE TRIGGER product_review_group_share_guard_update_trg BEFORE UPDATE ON public.product_review_group_share FOR EACH ROW EXECUTE FUNCTION public.product_review_group_share_guard_update();

CREATE TRIGGER publish_policy_append_only BEFORE DELETE OR UPDATE ON public.publish_policy FOR EACH ROW EXECUTE FUNCTION public.reviews_strict_append_only();

CREATE TRIGGER publish_policy_no_truncate BEFORE TRUNCATE ON public.publish_policy FOR EACH STATEMENT EXECUTE FUNCTION public.reviews_strict_append_only();

CREATE TRIGGER request_policy_append_only BEFORE DELETE OR UPDATE ON public.request_policy FOR EACH ROW EXECUTE FUNCTION public.reviews_strict_append_only();

CREATE TRIGGER request_policy_no_truncate BEFORE TRUNCATE ON public.request_policy FOR EACH STATEMENT EXECUTE FUNCTION public.reviews_strict_append_only();

CREATE TRIGGER review_affiliation_change_append_only BEFORE DELETE OR UPDATE ON public.review_affiliation_change FOR EACH ROW EXECUTE FUNCTION public.reviews_affiliation_change_append_only();

CREATE TRIGGER review_affiliation_change_no_truncate BEFORE TRUNCATE ON public.review_affiliation_change FOR EACH STATEMENT EXECUTE FUNCTION public.reviews_strict_append_only();

CREATE TRIGGER review_affiliation_command_append_only BEFORE DELETE OR UPDATE ON public.review_affiliation_command FOR EACH ROW EXECUTE FUNCTION public.reviews_strict_append_only();

CREATE TRIGGER review_affiliation_command_no_truncate BEFORE TRUNCATE ON public.review_affiliation_command FOR EACH STATEMENT EXECUTE FUNCTION public.reviews_strict_append_only();

CREATE TRIGGER review_erased_clear_moderation_alerts AFTER UPDATE OF state, scrubbed_at ON public.review FOR EACH ROW EXECUTE FUNCTION public.reviews_review_erased_clear_moderation_alerts();

CREATE TRIGGER review_erased_clear_shopper_signals AFTER UPDATE OF state, scrubbed_at ON public.review FOR EACH ROW EXECUTE FUNCTION public.reviews_review_erased_clear_shopper_signals();

CREATE TRIGGER review_erased_clear_translations AFTER UPDATE OF state, scrubbed_at ON public.review FOR EACH ROW EXECUTE FUNCTION public.reviews_review_erased_clear_translations();

CREATE TRIGGER review_helpfulness_vote_count AFTER INSERT OR DELETE OR UPDATE OF vote ON public.review_helpfulness_vote FOR EACH ROW EXECUTE FUNCTION public.reviews_helpfulness_vote_count();

CREATE TRIGGER review_import_key_not_tombstoned BEFORE INSERT OR UPDATE OF import_key ON public.review FOR EACH ROW WHEN ((new.import_key IS NOT NULL)) EXECUTE FUNCTION public.reviews_refuse_tombstoned_key();

CREATE TRIGGER review_product_rating_summary_delete AFTER DELETE ON public.review REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION public.reviews_product_rating_summary_after_delete();

CREATE TRIGGER review_product_rating_summary_insert AFTER INSERT ON public.review REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION public.reviews_product_rating_summary_after_insert();

CREATE TRIGGER review_product_rating_summary_update AFTER UPDATE ON public.review REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION public.reviews_product_rating_summary_after_update();

CREATE TRIGGER reviews_review_erasure_irreversible BEFORE DELETE OR UPDATE ON public.review FOR EACH ROW EXECUTE FUNCTION public.reviews_review_erasure_irreversible();

CREATE TRIGGER revision_append_only BEFORE DELETE OR UPDATE ON public.review_revision FOR EACH ROW EXECUTE FUNCTION public.reviews_revision_append_only();

CREATE TRIGGER revision_no_truncate BEFORE TRUNCATE ON public.review_revision FOR EACH STATEMENT EXECUTE FUNCTION public.reviews_strict_append_only();

CREATE TRIGGER stamp_outbound_webhook_delivery_defaults BEFORE INSERT ON public.outbound_webhook_delivery FOR EACH ROW EXECUTE FUNCTION public.reviews_stamp_outbound_webhook_delivery_defaults();

CREATE TRIGGER tenant_bump_lifecycle_generation BEFORE UPDATE ON public.tenant FOR EACH ROW EXECUTE FUNCTION public.reviews_tenant_bump_lifecycle_generation();

CREATE TRIGGER tenant_profile_revision_append_only BEFORE DELETE OR UPDATE ON public.tenant_profile_revision FOR EACH ROW EXECUTE FUNCTION public.reviews_strict_append_only();

CREATE TRIGGER tenant_profile_revision_no_truncate BEFORE TRUNCATE ON public.tenant_profile_revision FOR EACH STATEMENT EXECUTE FUNCTION public.reviews_strict_append_only();

CREATE TRIGGER tenant_redacted_clear_rating_sync_state AFTER UPDATE OF redacted_at ON public.tenant FOR EACH ROW WHEN (((old.redacted_at IS NULL) AND (new.redacted_at IS NOT NULL))) EXECUTE FUNCTION public.reviews_tenant_redacted_clear_sync_state();

CREATE TRIGGER video_asset_queue_cleanup AFTER DELETE ON public.review_media_video_asset FOR EACH ROW WHEN ((old.status <> 'deleted'::text)) EXECUTE FUNCTION public.queue_deleted_video_reference();

CREATE TRIGGER video_cleanup_identity_immutable BEFORE UPDATE ON public.review_media_video_cleanup FOR EACH ROW EXECUTE FUNCTION public.reviews_video_cleanup_identity_immutable();

CREATE TRIGGER video_cleanup_no_delete BEFORE DELETE ON public.review_media_video_cleanup FOR EACH ROW EXECUTE FUNCTION public.reviews_strict_append_only();

CREATE TRIGGER video_cleanup_no_truncate BEFORE TRUNCATE ON public.review_media_video_cleanup FOR EACH STATEMENT EXECUTE FUNCTION public.reviews_strict_append_only();

ALTER TABLE ONLY public.attribution_rollup_state
    ADD CONSTRAINT attribution_rollup_state_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.checkout_cro_daily_rollup
    ADD CONSTRAINT checkout_cro_daily_rollup_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.checkout_cro_exposure
    ADD CONSTRAINT checkout_cro_exposure_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.checkout_cro_order_attribution
    ADD CONSTRAINT checkout_cro_order_attribution_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.collection_command
    ADD CONSTRAINT collection_command_tenant_id_review_id_fkey FOREIGN KEY (tenant_id, review_id) REFERENCES public.review(tenant_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY public.collection_submit_rate
    ADD CONSTRAINT collection_submit_rate_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.config_apply_receipt
    ADD CONSTRAINT config_apply_receipt_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.custom_question_definition
    ADD CONSTRAINT custom_question_definition_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.customer_data_request_export
    ADD CONSTRAINT customer_data_request_export_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.customer_redaction_job
    ADD CONSTRAINT customer_redaction_job_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.decision
    ADD CONSTRAINT decision_reverts_decision_id_fkey FOREIGN KEY (reverts_decision_id) REFERENCES public.decision(id);

ALTER TABLE ONLY public.decision
    ADD CONSTRAINT decision_tenant_id_policy_version_fkey FOREIGN KEY (tenant_id, policy_version) REFERENCES public.publish_policy(tenant_id, version);

ALTER TABLE ONLY public.decision
    ADD CONSTRAINT decision_tenant_id_review_id_fkey FOREIGN KEY (tenant_id, review_id) REFERENCES public.review(tenant_id, id);

ALTER TABLE ONLY public.email_opt_out_inbox
    ADD CONSTRAINT email_opt_out_inbox_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.erasure_tombstone
    ADD CONSTRAINT erasure_tombstone_tenant_id_review_id_fkey FOREIGN KEY (tenant_id, review_id) REFERENCES public.review(tenant_id, id);

ALTER TABLE ONLY public.escalation
    ADD CONSTRAINT escalation_tenant_id_review_id_fkey FOREIGN KEY (tenant_id, review_id) REFERENCES public.review(tenant_id, id);

ALTER TABLE ONLY public.feed_entry
    ADD CONSTRAINT feed_entry_tenant_id_review_id_fkey FOREIGN KEY (tenant_id, review_id) REFERENCES public.review(tenant_id, id);

ALTER TABLE ONLY public.feed_token
    ADD CONSTRAINT feed_token_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.host_install
    ADD CONSTRAINT host_install_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.import_batch
    ADD CONSTRAINT import_batch_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.import_preview
    ADD CONSTRAINT import_preview_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.import_reply_restriction
    ADD CONSTRAINT import_reply_restriction_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.incentive_additional_receipt
    ADD CONSTRAINT incentive_additional_receipt_tenant_id_review_id_fkey FOREIGN KEY (tenant_id, review_id) REFERENCES public.incentive_issuance(tenant_id, review_id) ON DELETE CASCADE;

ALTER TABLE ONLY public.incentive_issuance
    ADD CONSTRAINT incentive_issuance_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.incentive_issuance
    ADD CONSTRAINT incentive_issuance_tenant_id_review_id_fkey FOREIGN KEY (tenant_id, review_id) REFERENCES public.review(tenant_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY public.incentive_program
    ADD CONSTRAINT incentive_program_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.integration_connector
    ADD CONSTRAINT integration_connector_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.integration_delivery
    ADD CONSTRAINT integration_delivery_tenant_id_connector_id_fkey FOREIGN KEY (tenant_id, connector_id) REFERENCES public.integration_connector(tenant_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY public.integration_delivery
    ADD CONSTRAINT integration_delivery_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.mail_feedback_dedupe
    ADD CONSTRAINT mail_feedback_dedupe_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.mail_send_idempotency
    ADD CONSTRAINT mail_send_idempotency_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.mail_suppression_v2
    ADD CONSTRAINT mail_suppression_v2_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.media_deletion_outbox
    ADD CONSTRAINT media_deletion_outbox_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.media_upload_intent
    ADD CONSTRAINT media_upload_intent_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.moderation_alert
    ADD CONSTRAINT moderation_alert_review_id_revision_n_fkey FOREIGN KEY (review_id, revision_n) REFERENCES public.review_revision(review_id, n) ON DELETE CASCADE;

ALTER TABLE ONLY public.moderation_alert
    ADD CONSTRAINT moderation_alert_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.moderation_alert
    ADD CONSTRAINT moderation_alert_tenant_id_review_id_fkey FOREIGN KEY (tenant_id, review_id) REFERENCES public.review(tenant_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY public.outbound_webhook_delivery
    ADD CONSTRAINT outbound_webhook_delivery_endpoint_fkey FOREIGN KEY (tenant_id, endpoint_id) REFERENCES public.outbound_webhook_endpoint(tenant_id, id) ON DELETE SET NULL (endpoint_id);

ALTER TABLE ONLY public.outbound_webhook_delivery
    ADD CONSTRAINT outbound_webhook_delivery_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.outbound_webhook_endpoint
    ADD CONSTRAINT outbound_webhook_endpoint_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.outbox
    ADD CONSTRAINT outbox_tenant_id_review_id_fkey FOREIGN KEY (tenant_id, review_id) REFERENCES public.review(tenant_id, id);

ALTER TABLE ONLY public.pending_host_order_event
    ADD CONSTRAINT pending_host_order_event_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.product_ai_refresh_state
    ADD CONSTRAINT product_ai_refresh_state_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.product_ai_summary
    ADD CONSTRAINT product_ai_summary_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.product_ai_topic
    ADD CONSTRAINT product_ai_topic_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.product_answer
    ADD CONSTRAINT product_answer_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.product_answer
    ADD CONSTRAINT product_answer_tenant_id_question_id_fkey FOREIGN KEY (tenant_id, question_id) REFERENCES public.product_question(tenant_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY public.product_name
    ADD CONSTRAINT product_name_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.product_question
    ADD CONSTRAINT product_question_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.product_rating_summary
    ADD CONSTRAINT product_rating_summary_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.product_rating_sync_state
    ADD CONSTRAINT product_rating_sync_state_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.product_review_group_member
    ADD CONSTRAINT product_review_group_member_tenant_id_group_id_fkey FOREIGN KEY (tenant_id, group_id) REFERENCES public.product_review_group(tenant_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY public.product_review_group_share
    ADD CONSTRAINT product_review_group_share_owner_tenant_id_fkey FOREIGN KEY (owner_tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.product_review_group_share
    ADD CONSTRAINT product_review_group_share_owner_tenant_id_group_id_fkey FOREIGN KEY (owner_tenant_id, group_id) REFERENCES public.product_review_group(tenant_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY public.product_review_group_share
    ADD CONSTRAINT product_review_group_share_target_tenant_id_fkey FOREIGN KEY (target_tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.product_review_group
    ADD CONSTRAINT product_review_group_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.publish_policy
    ADD CONSTRAINT publish_policy_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.rating_sync_log
    ADD CONSTRAINT rating_sync_log_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.remoderation_item
    ADD CONSTRAINT remoderation_item_import_batch_id_fkey FOREIGN KEY (import_batch_id) REFERENCES public.import_batch(id);

ALTER TABLE ONLY public.remoderation_item
    ADD CONSTRAINT remoderation_item_superseded_by_fkey FOREIGN KEY (superseded_by) REFERENCES public.remoderation_item(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.remoderation_item
    ADD CONSTRAINT remoderation_item_tenant_id_review_id_fkey FOREIGN KEY (tenant_id, review_id) REFERENCES public.review(tenant_id, id);

ALTER TABLE ONLY public.reply_command
    ADD CONSTRAINT reply_command_tenant_id_review_id_fkey FOREIGN KEY (tenant_id, review_id) REFERENCES public.review(tenant_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY public.reply_templates
    ADD CONSTRAINT reply_templates_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.reply
    ADD CONSTRAINT reply_tenant_id_review_id_fkey FOREIGN KEY (tenant_id, review_id) REFERENCES public.review(tenant_id, id);

ALTER TABLE ONLY public.request_policy
    ADD CONSTRAINT request_policy_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.request
    ADD CONSTRAINT request_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.request
    ADD CONSTRAINT request_tenant_id_policy_version_fkey FOREIGN KEY (tenant_id, policy_version) REFERENCES public.request_policy(tenant_id, version);

ALTER TABLE ONLY public.retail_syndication_delivery
    ADD CONSTRAINT retail_syndication_delivery_target_id_fkey FOREIGN KEY (target_id) REFERENCES public.retail_syndication_target(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.retail_syndication_delivery
    ADD CONSTRAINT retail_syndication_delivery_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.retail_syndication_delivery
    ADD CONSTRAINT retail_syndication_delivery_tenant_id_target_id_fkey FOREIGN KEY (tenant_id, target_id) REFERENCES public.retail_syndication_target(tenant_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY public.retail_syndication_target
    ADD CONSTRAINT retail_syndication_target_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.review_abuse_alert
    ADD CONSTRAINT review_abuse_alert_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.review_abuse_alert
    ADD CONSTRAINT review_abuse_alert_tenant_id_review_id_fkey FOREIGN KEY (tenant_id, review_id) REFERENCES public.review(tenant_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY public.review_abuse_report
    ADD CONSTRAINT review_abuse_report_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.review_abuse_report
    ADD CONSTRAINT review_abuse_report_tenant_id_review_id_fkey FOREIGN KEY (tenant_id, review_id) REFERENCES public.review(tenant_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY public.review_affiliation_change
    ADD CONSTRAINT review_affiliation_change_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.review_affiliation_change
    ADD CONSTRAINT review_affiliation_change_tenant_id_review_id_fkey FOREIGN KEY (tenant_id, review_id) REFERENCES public.review(tenant_id, id);

ALTER TABLE ONLY public.review_affiliation_command
    ADD CONSTRAINT review_affiliation_command_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.review_affiliation_command
    ADD CONSTRAINT review_affiliation_command_tenant_id_review_id_fkey FOREIGN KEY (tenant_id, review_id) REFERENCES public.review(tenant_id, id);

ALTER TABLE ONLY public.review_attribute
    ADD CONSTRAINT review_attribute_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.review_attribute
    ADD CONSTRAINT review_attribute_tenant_id_review_id_fkey FOREIGN KEY (tenant_id, review_id) REFERENCES public.review(tenant_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY public.review_attributed_order
    ADD CONSTRAINT review_attributed_order_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.review_attribution_daily_rollup
    ADD CONSTRAINT review_attribution_daily_rollup_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.review_engagement_event
    ADD CONSTRAINT review_engagement_event_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.review_erased_order_key
    ADD CONSTRAINT review_erased_order_key_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.review_erased_order_reward
    ADD CONSTRAINT review_erased_order_reward_tenant_id_key_id_fkey FOREIGN KEY (tenant_id, key_id) REFERENCES public.review_erased_order_key(tenant_id, key_id) ON DELETE CASCADE;

ALTER TABLE ONLY public.review_external_ref
    ADD CONSTRAINT review_external_ref_tenant_id_review_id_fkey FOREIGN KEY (tenant_id, review_id) REFERENCES public.review(tenant_id, id);

ALTER TABLE ONLY public.review_follow_up
    ADD CONSTRAINT review_follow_up_tenant_id_review_id_fkey FOREIGN KEY (tenant_id, review_id) REFERENCES public.review(tenant_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY public.review_helpfulness_summary
    ADD CONSTRAINT review_helpfulness_summary_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.review_helpfulness_summary
    ADD CONSTRAINT review_helpfulness_summary_tenant_id_review_id_fkey FOREIGN KEY (tenant_id, review_id) REFERENCES public.review(tenant_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY public.review_helpfulness_vote
    ADD CONSTRAINT review_helpfulness_vote_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.review_helpfulness_vote
    ADD CONSTRAINT review_helpfulness_vote_tenant_id_review_id_fkey FOREIGN KEY (tenant_id, review_id) REFERENCES public.review(tenant_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY public.review_media_blob
    ADD CONSTRAINT review_media_blob_media_id_fkey FOREIGN KEY (media_id) REFERENCES public.review_media(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.review_media_blob
    ADD CONSTRAINT review_media_blob_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.review_media
    ADD CONSTRAINT review_media_tenant_id_review_id_fkey FOREIGN KEY (tenant_id, review_id) REFERENCES public.review(tenant_id, id);

ALTER TABLE ONLY public.review_media_video_asset
    ADD CONSTRAINT review_media_video_asset_review_id_fkey FOREIGN KEY (review_id) REFERENCES public.review(id);

ALTER TABLE ONLY public.review_media_video_asset
    ADD CONSTRAINT review_media_video_asset_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.review_media_video_asset
    ADD CONSTRAINT review_media_video_asset_tenant_id_review_id_media_id_fkey FOREIGN KEY (tenant_id, review_id, media_id) REFERENCES public.review_media(tenant_id, review_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY public.review_media_video_cleanup
    ADD CONSTRAINT review_media_video_cleanup_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.review_onsite_verification
    ADD CONSTRAINT review_onsite_verification_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.review_onsite_verification
    ADD CONSTRAINT review_onsite_verification_tenant_id_review_id_fkey FOREIGN KEY (tenant_id, review_id) REFERENCES public.review(tenant_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY public.review_request_order
    ADD CONSTRAINT review_request_order_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.review_revision
    ADD CONSTRAINT review_revision_tenant_id_review_id_fkey FOREIGN KEY (tenant_id, review_id) REFERENCES public.review(tenant_id, id);

ALTER TABLE ONLY public.review
    ADD CONSTRAINT review_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.review_translation_lease
    ADD CONSTRAINT review_translation_lease_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.review_translation
    ADD CONSTRAINT review_translation_review_id_revision_n_fkey FOREIGN KEY (review_id, revision_n) REFERENCES public.review_revision(review_id, n) ON DELETE CASCADE;

ALTER TABLE ONLY public.review_translation
    ADD CONSTRAINT review_translation_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.review_translation
    ADD CONSTRAINT review_translation_tenant_id_review_id_fkey FOREIGN KEY (tenant_id, review_id) REFERENCES public.review(tenant_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY public.review_workspace
    ADD CONSTRAINT review_workspace_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.sampling_campaign
    ADD CONSTRAINT sampling_campaign_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.sampling_recipient
    ADD CONSTRAINT sampling_recipient_tenant_id_campaign_id_fkey FOREIGN KEY (tenant_id, campaign_id) REFERENCES public.sampling_campaign(tenant_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY public.sampling_recipient
    ADD CONSTRAINT sampling_recipient_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.screening_flag
    ADD CONSTRAINT screening_flag_review_id_revision_n_fkey FOREIGN KEY (review_id, revision_n) REFERENCES public.review_revision(review_id, n);

ALTER TABLE ONLY public.screening_flag
    ADD CONSTRAINT screening_flag_tenant_id_review_id_fkey FOREIGN KEY (tenant_id, review_id) REFERENCES public.review(tenant_id, id);

ALTER TABLE ONLY public.screening_result
    ADD CONSTRAINT screening_result_review_id_revision_n_fkey FOREIGN KEY (review_id, revision_n) REFERENCES public.review_revision(review_id, n);

ALTER TABLE ONLY public.screening_result
    ADD CONSTRAINT screening_result_tenant_id_review_id_fkey FOREIGN KEY (tenant_id, review_id) REFERENCES public.review(tenant_id, id);

ALTER TABLE ONLY public.shop_app_sync_lease
    ADD CONSTRAINT shop_app_sync_lease_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.shopify_flow_action_run
    ADD CONSTRAINT shopify_flow_action_run_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.shopify_flow_delivery
    ADD CONSTRAINT shopify_flow_delivery_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.sms_send_idempotency
    ADD CONSTRAINT sms_send_idempotency_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.sms_suppression
    ADD CONSTRAINT sms_suppression_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.store_rating_summary
    ADD CONSTRAINT store_rating_summary_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.suppression
    ADD CONSTRAINT suppression_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.syndication_export_log
    ADD CONSTRAINT syndication_export_log_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.tenant_billing_subscription
    ADD CONSTRAINT tenant_billing_subscription_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.tenant_profile_revision
    ADD CONSTRAINT tenant_profile_revision_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.tenant_sms_credential
    ADD CONSTRAINT tenant_sms_credential_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.widget_refresh_job
    ADD CONSTRAINT widget_refresh_job_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.workflow_signals
    ADD CONSTRAINT workflow_signals_run_id_fkey FOREIGN KEY (run_id) REFERENCES public.workflow_runs(run_id) ON DELETE CASCADE;

ALTER TABLE ONLY public.workflow_steps
    ADD CONSTRAINT workflow_steps_run_id_fkey FOREIGN KEY (run_id) REFERENCES public.workflow_runs(run_id) ON DELETE CASCADE;

ALTER TABLE public.api_replay_nonce ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.attribution_rollup_state ENABLE ROW LEVEL SECURITY;

CREATE POLICY attribution_rollup_state_tenant_isolation ON public.attribution_rollup_state USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.checkout_cro_daily_rollup ENABLE ROW LEVEL SECURITY;

CREATE POLICY checkout_cro_daily_rollup_tenant_isolation ON public.checkout_cro_daily_rollup USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.checkout_cro_exposure ENABLE ROW LEVEL SECURITY;

CREATE POLICY checkout_cro_exposure_tenant_isolation ON public.checkout_cro_exposure USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.checkout_cro_order_attribution ENABLE ROW LEVEL SECURITY;

CREATE POLICY checkout_cro_order_attribution_tenant_isolation ON public.checkout_cro_order_attribution USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.collection_command ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.collection_submit_rate ENABLE ROW LEVEL SECURITY;

CREATE POLICY collection_submit_rate_tenant_isolation ON public.collection_submit_rate USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.config_apply_receipt ENABLE ROW LEVEL SECURITY;

CREATE POLICY config_apply_receipt_tenant_isolation ON public.config_apply_receipt USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.custom_question_definition ENABLE ROW LEVEL SECURITY;

CREATE POLICY custom_question_definition_tenant_isolation ON public.custom_question_definition USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.customer_data_request_export ENABLE ROW LEVEL SECURITY;

CREATE POLICY customer_data_request_export_tenant_isolation ON public.customer_data_request_export USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.customer_redaction_job ENABLE ROW LEVEL SECURITY;

CREATE POLICY customer_redaction_job_tenant_isolation ON public.customer_redaction_job USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.decision ENABLE ROW LEVEL SECURITY;

CREATE POLICY decision_tenant_isolation ON public.decision USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.email_opt_out_inbox ENABLE ROW LEVEL SECURITY;

CREATE POLICY email_opt_out_inbox_tenant ON public.email_opt_out_inbox USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

CREATE POLICY erase_restriction ON public.import_reply_restriction FOR DELETE USING (((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)) AND ((EXISTS ( SELECT 1
   FROM public.tenant t
  WHERE ((t.id = import_reply_restriction.tenant_id) AND (t.redact_requested_at IS NOT NULL)))) OR (EXISTS ( SELECT 1
   FROM public.erasure_tombstone e
  WHERE ((e.tenant_id = import_reply_restriction.tenant_id) AND (public.import_reply_reference(e.tenant_id, e.source, e.source_id) = import_reply_restriction.reference_digest)))))));

ALTER TABLE public.erasure_tombstone ENABLE ROW LEVEL SECURITY;

CREATE POLICY erasure_tombstone_tenant_insert ON public.erasure_tombstone FOR INSERT WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

CREATE POLICY erasure_tombstone_tenant_select ON public.erasure_tombstone FOR SELECT USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.escalation ENABLE ROW LEVEL SECURITY;

CREATE POLICY escalation_tenant_isolation ON public.escalation USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.feed_entry ENABLE ROW LEVEL SECURITY;

CREATE POLICY feed_entry_tenant_isolation ON public.feed_entry USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.feed_token ENABLE ROW LEVEL SECURITY;

CREATE POLICY feed_token_tenant_isolation ON public.feed_token USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.host_install ENABLE ROW LEVEL SECURITY;

CREATE POLICY host_install_tenant_isolation ON public.host_install USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.host_token_custody ENABLE ROW LEVEL SECURITY;

CREATE POLICY host_token_custody_grant_isolation ON public.host_token_custody USING ((((tenant_key || '|'::text) || app) = NULLIF(current_setting('app.token_custody_grant'::text, true), ''::text))) WITH CHECK ((((tenant_key || '|'::text) || app) = NULLIF(current_setting('app.token_custody_grant'::text, true), ''::text)));

ALTER TABLE public.host_webhook_delivery ENABLE ROW LEVEL SECURITY;

CREATE POLICY host_webhook_delivery_tenant_key_isolation ON public.host_webhook_delivery USING ((tenant_key = NULLIF(current_setting('app.webhook_tenant_key'::text, true), ''::text))) WITH CHECK ((tenant_key = NULLIF(current_setting('app.webhook_tenant_key'::text, true), ''::text)));

ALTER TABLE public.host_webhook_replay ENABLE ROW LEVEL SECURITY;

CREATE POLICY host_webhook_replay_tenant_key_isolation ON public.host_webhook_replay USING ((tenant_key = NULLIF(current_setting('app.webhook_tenant_key'::text, true), ''::text))) WITH CHECK ((tenant_key = NULLIF(current_setting('app.webhook_tenant_key'::text, true), ''::text)));

ALTER TABLE public.import_batch ENABLE ROW LEVEL SECURITY;

CREATE POLICY import_batch_tenant_isolation ON public.import_batch USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.import_preview ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.import_reply_restriction ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.incentive_additional_receipt ENABLE ROW LEVEL SECURITY;

CREATE POLICY incentive_additional_receipt_tenant ON public.incentive_additional_receipt USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.incentive_issuance ENABLE ROW LEVEL SECURITY;

CREATE POLICY incentive_issuance_tenant_isolation ON public.incentive_issuance USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.incentive_program ENABLE ROW LEVEL SECURITY;

CREATE POLICY incentive_program_tenant_isolation ON public.incentive_program USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.integration_connector ENABLE ROW LEVEL SECURITY;

CREATE POLICY integration_connector_tenant_isolation ON public.integration_connector USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.integration_delivery ENABLE ROW LEVEL SECURITY;

CREATE POLICY integration_delivery_tenant_isolation ON public.integration_delivery USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.mail_feedback_dedupe ENABLE ROW LEVEL SECURITY;

CREATE POLICY mail_feedback_dedupe_tenant_isolation ON public.mail_feedback_dedupe USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.mail_send_idempotency ENABLE ROW LEVEL SECURITY;

CREATE POLICY mail_send_idempotency_tenant_isolation ON public.mail_send_idempotency USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.mail_suppression_v2 ENABLE ROW LEVEL SECURITY;

CREATE POLICY mail_suppression_v2_tenant_isolation ON public.mail_suppression_v2 USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.media_deletion_outbox ENABLE ROW LEVEL SECURITY;

CREATE POLICY media_deletion_outbox_tenant_isolation ON public.media_deletion_outbox USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.media_upload_intent ENABLE ROW LEVEL SECURITY;

CREATE POLICY media_upload_intent_tenant_isolation ON public.media_upload_intent USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.moderation_alert ENABLE ROW LEVEL SECURITY;

CREATE POLICY moderation_alert_tenant_isolation ON public.moderation_alert USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.outbound_webhook_delivery ENABLE ROW LEVEL SECURITY;

CREATE POLICY outbound_webhook_delivery_tenant_isolation ON public.outbound_webhook_delivery USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.outbound_webhook_endpoint ENABLE ROW LEVEL SECURITY;

CREATE POLICY outbound_webhook_endpoint_tenant_isolation ON public.outbound_webhook_endpoint USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.outbox ENABLE ROW LEVEL SECURITY;

CREATE POLICY outbox_tenant_isolation ON public.outbox USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.pending_host_order_event ENABLE ROW LEVEL SECURITY;

CREATE POLICY pending_host_order_event_tenant_isolation ON public.pending_host_order_event USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.product_ai_refresh_state ENABLE ROW LEVEL SECURITY;

CREATE POLICY product_ai_refresh_state_tenant_isolation ON public.product_ai_refresh_state USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.product_ai_summary ENABLE ROW LEVEL SECURITY;

CREATE POLICY product_ai_summary_tenant_isolation ON public.product_ai_summary USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.product_ai_topic ENABLE ROW LEVEL SECURITY;

CREATE POLICY product_ai_topic_tenant_isolation ON public.product_ai_topic USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.product_answer ENABLE ROW LEVEL SECURITY;

CREATE POLICY product_answer_tenant_isolation ON public.product_answer USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.product_name ENABLE ROW LEVEL SECURITY;

CREATE POLICY product_name_tenant_isolation ON public.product_name USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.product_question ENABLE ROW LEVEL SECURITY;

CREATE POLICY product_question_tenant_isolation ON public.product_question USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.product_rating_summary ENABLE ROW LEVEL SECURITY;

CREATE POLICY product_rating_summary_shared_group_read ON public.product_rating_summary FOR SELECT USING (((published_count > 0) AND (EXISTS ( SELECT 1
   FROM public.shared_readable_products() sp(owner_tenant_id, product_id)
  WHERE ((sp.owner_tenant_id = product_rating_summary.tenant_id) AND (sp.product_id = product_rating_summary.product_id))))));

CREATE POLICY product_rating_summary_tenant_isolation ON public.product_rating_summary USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.product_rating_sync_state ENABLE ROW LEVEL SECURITY;

CREATE POLICY product_rating_sync_state_tenant_isolation ON public.product_rating_sync_state USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.product_review_group ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.product_review_group_member ENABLE ROW LEVEL SECURITY;

CREATE POLICY product_review_group_member_share_target_read ON public.product_review_group_member FOR SELECT USING ((EXISTS ( SELECT 1
   FROM (public.product_review_group_share s
     JOIN public.tenant ot ON (((ot.id = s.owner_tenant_id) AND (ot.uninstalled_at IS NULL) AND (ot.redact_requested_at IS NULL) AND (ot.redacted_at IS NULL))))
  WHERE ((s.owner_tenant_id = product_review_group_member.tenant_id) AND (s.group_id = product_review_group_member.group_id) AND (s.target_tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)) AND (s.status = 'accepted'::text)))));

CREATE POLICY product_review_group_member_tenant_isolation ON public.product_review_group_member USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.product_review_group_share ENABLE ROW LEVEL SECURITY;

CREATE POLICY product_review_group_share_delete ON public.product_review_group_share FOR DELETE USING ((owner_tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

CREATE POLICY product_review_group_share_insert ON public.product_review_group_share FOR INSERT WITH CHECK (((owner_tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)) AND (status = 'pending'::text)));

CREATE POLICY product_review_group_share_read ON public.product_review_group_share FOR SELECT USING (((owner_tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)) OR (target_tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))));

CREATE POLICY product_review_group_share_target_read ON public.product_review_group FOR SELECT USING ((EXISTS ( SELECT 1
   FROM (public.product_review_group_share s
     JOIN public.tenant ot ON (((ot.id = s.owner_tenant_id) AND (ot.uninstalled_at IS NULL) AND (ot.redact_requested_at IS NULL) AND (ot.redacted_at IS NULL))))
  WHERE ((s.owner_tenant_id = product_review_group.tenant_id) AND (s.group_id = product_review_group.id) AND (s.target_tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)) AND (s.status = 'accepted'::text)))));

CREATE POLICY product_review_group_share_target_update ON public.product_review_group_share FOR UPDATE USING ((target_tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((target_tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

CREATE POLICY product_review_group_share_update ON public.product_review_group_share FOR UPDATE USING ((owner_tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((owner_tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

CREATE POLICY product_review_group_tenant_isolation ON public.product_review_group USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.publish_policy ENABLE ROW LEVEL SECURITY;

CREATE POLICY publish_policy_tenant_insert ON public.publish_policy FOR INSERT WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

CREATE POLICY publish_policy_tenant_select ON public.publish_policy FOR SELECT USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.rating_sync_log ENABLE ROW LEVEL SECURITY;

CREATE POLICY rating_sync_log_tenant_isolation ON public.rating_sync_log USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

CREATE POLICY read_restriction ON public.import_reply_restriction FOR SELECT USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.remoderation_item ENABLE ROW LEVEL SECURITY;

CREATE POLICY remoderation_item_tenant_isolation ON public.remoderation_item USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.reply ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.reply_command ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.reply_templates ENABLE ROW LEVEL SECURITY;

CREATE POLICY reply_tenant_isolation ON public.reply USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.request ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.request_policy ENABLE ROW LEVEL SECURITY;

CREATE POLICY request_policy_tenant_insert ON public.request_policy FOR INSERT WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

CREATE POLICY request_policy_tenant_select ON public.request_policy FOR SELECT USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

CREATE POLICY request_tenant_isolation ON public.request USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.retail_syndication_delivery ENABLE ROW LEVEL SECURITY;

CREATE POLICY retail_syndication_delivery_tenant_isolation ON public.retail_syndication_delivery USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.retail_syndication_target ENABLE ROW LEVEL SECURITY;

CREATE POLICY retail_syndication_target_tenant_isolation ON public.retail_syndication_target USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.review ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.review_abuse_alert ENABLE ROW LEVEL SECURITY;

CREATE POLICY review_abuse_alert_tenant_isolation ON public.review_abuse_alert USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.review_abuse_report ENABLE ROW LEVEL SECURITY;

CREATE POLICY review_abuse_report_tenant_isolation ON public.review_abuse_report USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.review_affiliation_change ENABLE ROW LEVEL SECURITY;

CREATE POLICY review_affiliation_change_tenant_isolation ON public.review_affiliation_change USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.review_affiliation_command ENABLE ROW LEVEL SECURITY;

CREATE POLICY review_affiliation_command_tenant_isolation ON public.review_affiliation_command USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.review_attribute ENABLE ROW LEVEL SECURITY;

CREATE POLICY review_attribute_tenant_isolation ON public.review_attribute USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.review_attributed_order ENABLE ROW LEVEL SECURITY;

CREATE POLICY review_attributed_order_tenant_isolation ON public.review_attributed_order USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.review_attribution_daily_rollup ENABLE ROW LEVEL SECURITY;

CREATE POLICY review_attribution_daily_rollup_tenant_isolation ON public.review_attribution_daily_rollup USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.review_engagement_event ENABLE ROW LEVEL SECURITY;

CREATE POLICY review_engagement_event_tenant_isolation ON public.review_engagement_event USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.review_erased_order_key ENABLE ROW LEVEL SECURITY;

CREATE POLICY review_erased_order_key_add ON public.review_erased_order_key FOR INSERT WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

CREATE POLICY review_erased_order_key_read ON public.review_erased_order_key FOR SELECT USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

CREATE POLICY review_erased_order_key_redact ON public.review_erased_order_key FOR DELETE USING (((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)) AND (EXISTS ( SELECT 1
   FROM public.tenant t
  WHERE ((t.id = review_erased_order_key.tenant_id) AND (t.redact_requested_at IS NOT NULL))))));

ALTER TABLE public.review_erased_order_reward ENABLE ROW LEVEL SECURITY;

CREATE POLICY review_erased_order_reward_add ON public.review_erased_order_reward FOR INSERT WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

CREATE POLICY review_erased_order_reward_read ON public.review_erased_order_reward FOR SELECT USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.review_external_ref ENABLE ROW LEVEL SECURITY;

CREATE POLICY review_external_ref_tenant_isolation ON public.review_external_ref USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.review_follow_up ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.review_helpfulness_summary ENABLE ROW LEVEL SECURITY;

CREATE POLICY review_helpfulness_summary_tenant_isolation ON public.review_helpfulness_summary USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.review_helpfulness_vote ENABLE ROW LEVEL SECURITY;

CREATE POLICY review_helpfulness_vote_tenant_isolation ON public.review_helpfulness_vote USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.review_media ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.review_media_blob ENABLE ROW LEVEL SECURITY;

CREATE POLICY review_media_blob_tenant_isolation ON public.review_media_blob USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

CREATE POLICY review_media_tenant_isolation ON public.review_media USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.review_media_video_asset ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.review_media_video_cleanup ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.review_onsite_verification ENABLE ROW LEVEL SECURITY;

CREATE POLICY review_onsite_verification_tenant_isolation ON public.review_onsite_verification USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.review_request_order ENABLE ROW LEVEL SECURITY;

CREATE POLICY review_request_order_tenant_isolation ON public.review_request_order USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.review_revision ENABLE ROW LEVEL SECURITY;

CREATE POLICY review_revision_shared_group_read ON public.review_revision FOR SELECT USING ((EXISTS ( SELECT 1
   FROM public.review r
  WHERE ((r.tenant_id = review_revision.tenant_id) AND (r.id = review_revision.review_id) AND (r.state = 'published'::public.publication_state) AND (r.subject_kind = 'product'::public.subject_kind) AND (r.published_revision = review_revision.n)))));

CREATE POLICY review_revision_tenant_isolation ON public.review_revision USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

CREATE POLICY review_shared_group_read ON public.review FOR SELECT USING (((state = 'published'::public.publication_state) AND (subject_kind = 'product'::public.subject_kind) AND (EXISTS ( SELECT 1
   FROM public.shared_readable_products() sp(owner_tenant_id, product_id)
  WHERE ((sp.owner_tenant_id = review.tenant_id) AND (sp.product_id = review.product_id))))));

CREATE POLICY review_tenant_isolation ON public.review USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.review_translation ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.review_translation_lease ENABLE ROW LEVEL SECURITY;

CREATE POLICY review_translation_lease_tenant_isolation ON public.review_translation_lease USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

CREATE POLICY review_translation_tenant_isolation ON public.review_translation USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.review_workspace ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.sampling_campaign ENABLE ROW LEVEL SECURITY;

CREATE POLICY sampling_campaign_tenant_isolation ON public.sampling_campaign USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.sampling_recipient ENABLE ROW LEVEL SECURITY;

CREATE POLICY sampling_recipient_tenant_isolation ON public.sampling_recipient USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.screening_flag ENABLE ROW LEVEL SECURITY;

CREATE POLICY screening_flag_tenant_isolation ON public.screening_flag USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.screening_result ENABLE ROW LEVEL SECURITY;

CREATE POLICY screening_result_tenant_isolation ON public.screening_result USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.shop_app_sync_lease ENABLE ROW LEVEL SECURITY;

CREATE POLICY shop_app_sync_lease_tenant_isolation ON public.shop_app_sync_lease USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.shopify_flow_action_run ENABLE ROW LEVEL SECURITY;

CREATE POLICY shopify_flow_action_run_tenant_isolation ON public.shopify_flow_action_run USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.shopify_flow_delivery ENABLE ROW LEVEL SECURITY;

CREATE POLICY shopify_flow_delivery_tenant_isolation ON public.shopify_flow_delivery USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.sms_send_idempotency ENABLE ROW LEVEL SECURITY;

CREATE POLICY sms_send_idempotency_tenant_isolation ON public.sms_send_idempotency USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.sms_suppression ENABLE ROW LEVEL SECURITY;

CREATE POLICY sms_suppression_tenant_isolation ON public.sms_suppression USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.store_rating_summary ENABLE ROW LEVEL SECURITY;

CREATE POLICY store_rating_summary_tenant_isolation ON public.store_rating_summary USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.suppression ENABLE ROW LEVEL SECURITY;

CREATE POLICY suppression_tenant_isolation ON public.suppression USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.syndication_export_log ENABLE ROW LEVEL SECURITY;

CREATE POLICY syndication_export_log_tenant_isolation ON public.syndication_export_log USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.tenant_billing_subscription ENABLE ROW LEVEL SECURITY;

CREATE POLICY tenant_billing_subscription_tenant_isolation ON public.tenant_billing_subscription USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.tenant_profile_revision ENABLE ROW LEVEL SECURITY;

CREATE POLICY tenant_profile_revision_tenant_insert ON public.tenant_profile_revision FOR INSERT WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

CREATE POLICY tenant_profile_revision_tenant_select ON public.tenant_profile_revision FOR SELECT USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

CREATE POLICY tenant_scope ON public.collection_command USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

CREATE POLICY tenant_scope ON public.import_preview USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

CREATE POLICY tenant_scope ON public.reply_command USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

CREATE POLICY tenant_scope ON public.reply_templates USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

CREATE POLICY tenant_scope ON public.review_follow_up USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

CREATE POLICY tenant_scope ON public.review_workspace USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.tenant_sms_credential ENABLE ROW LEVEL SECURITY;

CREATE POLICY tenant_sms_credential_tenant_isolation ON public.tenant_sms_credential USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

CREATE POLICY video_asset_tenant_isolation ON public.review_media_video_asset USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

CREATE POLICY video_cleanup_tenant_isolation ON public.review_media_video_cleanup USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.widget_refresh_job ENABLE ROW LEVEL SECURITY;

CREATE POLICY widget_refresh_job_tenant_isolation ON public.widget_refresh_job USING ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE public.workflow_runs ENABLE ROW LEVEL SECURITY;

CREATE POLICY workflow_runs_workspace_isolation ON public.workflow_runs USING (((workspace_id = (( SELECT public.archway_tenant_id() AS archway_tenant_id))::text) OR (current_setting('app.workflow_worker'::text, true) = 'true'::text))) WITH CHECK (((workspace_id = (( SELECT public.archway_tenant_id() AS archway_tenant_id))::text) OR (current_setting('app.workflow_worker'::text, true) = 'true'::text)));

ALTER TABLE public.workflow_signals ENABLE ROW LEVEL SECURITY;

CREATE POLICY workflow_signals_parent_isolation ON public.workflow_signals USING ((EXISTS ( SELECT 1
   FROM public.workflow_runs r
  WHERE (r.run_id = workflow_signals.run_id)))) WITH CHECK ((EXISTS ( SELECT 1
   FROM public.workflow_runs r
  WHERE (r.run_id = workflow_signals.run_id))));

ALTER TABLE public.workflow_steps ENABLE ROW LEVEL SECURITY;

CREATE POLICY workflow_steps_parent_isolation ON public.workflow_steps USING ((EXISTS ( SELECT 1
   FROM public.workflow_runs r
  WHERE (r.run_id = workflow_steps.run_id)))) WITH CHECK ((EXISTS ( SELECT 1
   FROM public.workflow_runs r
  WHERE (r.run_id = workflow_steps.run_id))));

CREATE POLICY write_restriction ON public.import_reply_restriction FOR INSERT WITH CHECK ((tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));
