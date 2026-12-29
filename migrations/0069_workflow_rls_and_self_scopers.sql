-- Accept canonical and legacy tenant scope before application writers switch.
alter policy workflow_runs_workspace_isolation on public.workflow_runs
  using (
    workspace_id = (select public.archway_tenant_id())::text
    or current_setting('app.workflow_worker', true) = 'true'
  )
  with check (
    workspace_id = (select public.archway_tenant_id())::text
    or current_setting('app.workflow_worker', true) = 'true'
  );

-- A self-scoper only sets workspace_id when neither tenant setting is active.
-- On error, the PL/pgSQL exception block rolls back that local change before rethrowing.

CREATE OR REPLACE FUNCTION public.reviews_tenant_redacted_clear_sync_state() RETURNS trigger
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

CREATE OR REPLACE FUNCTION public.read_checkout_cro_bundle(p_tenant_id uuid, p_cart_token text, p_cart_product_ids text[]) RETURNS TABLE("tenantId" uuid, "lifecycleGeneration" bigint, "planTier" text, "subscriptionStatus" text, profile jsonb, "publishedCount" integer, "verifiedCount" integer, "ratingSum" integer, "verifiedRatingSum" integer, assignments jsonb, quotes jsonb)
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

CREATE OR REPLACE FUNCTION public.read_shopify_checkout_cro_bundle(p_shop_domain text, p_cart_token text, p_cart_product_ids text[]) RETURNS TABLE("tenantId" uuid, "lifecycleGeneration" bigint, "planTier" text, "subscriptionStatus" text, profile jsonb, "publishedCount" integer, "verifiedCount" integer, "ratingSum" integer, "verifiedRatingSum" integer, assignments jsonb, quotes jsonb)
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

CREATE OR REPLACE FUNCTION public.assign_checkout_cro_variant(p_tenant_id uuid, p_lock_key text, p_experiment_id text, p_cart_token text, p_candidate_variant_key text, p_valid_variant_keys text[], p_slot text, p_currency_code text, p_subtotal_cents bigint, p_exposed_at timestamp with time zone, p_expected_lifecycle_generation bigint, p_shop_domain text DEFAULT NULL::text, p_quote_review_ids uuid[] DEFAULT NULL::uuid[], p_quote_revisions integer[] DEFAULT NULL::integer[]) RETURNS TABLE("variantKey" text, "newlyExposed" boolean, "installationActive" boolean, "quotesCurrent" boolean)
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

CREATE OR REPLACE FUNCTION public.fetch_shared_product_reviews(p_tenant_id uuid, p_product_id text, p_limit integer, p_offset integer) RETURNS TABLE("groupIds" uuid[], id uuid, "sourceTenantId" uuid, "sourceProductId" text, "isSharedFromSibling" boolean, "isCrossStoreShare" boolean, rating smallint, title text, body text, "authorDisplayName" text, "verifiedBuyer" boolean, "insiderLabel" text, "incentiveDisclosed" boolean, incentive jsonb, "publishedAt" timestamp with time zone)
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

CREATE OR REPLACE FUNCTION public.fetch_published_questions(p_tenant_id uuid, p_product_id text, p_limit integer, p_offset integer) RETURNS TABLE(id uuid, "productId" text, body text, "authorDisplayName" text, state text, "submittedAt" timestamp with time zone, "publishedAt" timestamp with time zone, answers jsonb)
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

CREATE OR REPLACE FUNCTION public.fetch_product_group_rollup(p_tenant_id uuid, p_product_id text) RETURNS TABLE("groupIds" uuid[], "groupKeys" text[], histogram integer[], "verifiedCount" integer, "verifiedRatingSum" integer, "crossStore" boolean)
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

CREATE OR REPLACE FUNCTION public.fetch_product_page_bundle(p_tenant_id uuid, p_product_id text, p_after_submitted_at timestamp with time zone, p_after_id uuid, p_limit integer) RETURNS TABLE(reviews jsonb, histogram integer[])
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
