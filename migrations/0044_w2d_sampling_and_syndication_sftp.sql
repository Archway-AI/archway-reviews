-- Wave 2-D: product sampling campaigns, the `sftp_direct` retail syndication transport and the
-- `free` plan tier.
--
-- FORCE ROW LEVEL SECURITY: both sampling tables are visible only to the transaction whose
-- `app.tenant_id` names the row's tenant. reviews_app is NOBYPASSRLS (scripts/grant-app-role.sql
-- refuses to grant otherwise), so with the setting unset every statement sees zero rows.
-- `shop/redact` deletes both tables with the tenant, and both cascade from the tenant row like the
-- tables of 0039 to 0043.

-- 1. Free plan tier ------------------------------------------------------------------------------
alter table public.tenant_billing_subscription
  drop constraint if exists tenant_billing_subscription_plan_tier_check;
alter table public.tenant_billing_subscription
  add constraint tenant_billing_subscription_plan_tier_check
  check (plan_tier in ('free', 'starter', 'growth', 'scale', 'enterprise'));

-- 2. Sampling review source ----------------------------------------------------------------------
-- A review written through a sampling link. Not used in this transaction (ALTER TYPE ... ADD VALUE).
alter type public.review_source add value if not exists 'sampling';

-- 3. Sampling campaigns --------------------------------------------------------------------------
create table public.sampling_campaign (
  id uuid primary key,
  tenant_id uuid not null references public.tenant (id) on delete cascade,
  name text not null check (length(name) between 1 and 120),
  product_ids text[] not null check (cardinality(product_ids) between 1 and 50),
  -- Shown in the invitation email and on the review form, linted for neutrality. Every review
  -- surface shows the fixed free-product disclosure from the review incentive.
  disclosure_text text not null check (length(disclosure_text) between 8 and 240),
  invite_delay_days int not null default 7 check (invite_delay_days between 0 and 60),
  status text not null check (status in ('draft', 'active', 'completed', 'cancelled')),
  created_at timestamptz not null,
  updated_at timestamptz not null,
  activated_at timestamptz,
  completed_at timestamptz,
  cancelled_at timestamptz,
  unique (tenant_id, id)
);
create index sampling_campaign_tenant_created
  on public.sampling_campaign (tenant_id, created_at desc);

-- One person who received a free product. The address is AES-256-GCM ciphertext under the
-- tenant key; `email_hmac` is the keyed hash that deduplicates the roster and matches
-- suppressions. The ciphertext is scrubbed 90 days after the invite or the terminal state, and
-- the row is deleted 365 days after enrollment.
create table public.sampling_recipient (
  id uuid primary key,
  tenant_id uuid not null references public.tenant (id) on delete cascade,
  campaign_id uuid not null,
  product_id text not null check (length(product_id) between 1 and 255),
  email_enc text,
  email_enc_key_id text,
  email_hmac text,
  email_hmac_key_id text,
  order_reference text check (order_reference is null or length(order_reference) between 1 and 128),
  shipment_reference text
    check (shipment_reference is null or length(shipment_reference) between 1 and 128),
  status text not null
    check (status in ('enrolled', 'shipped', 'invited', 'submitted', 'opted_out')),
  enrolled_at timestamptz not null,
  shipped_at timestamptz,
  invite_due_at timestamptz,
  claim_token uuid,
  invited_at timestamptz,
  submitted_at timestamptz,
  opted_out_at timestamptz,
  review_id uuid,
  invite_attempts int not null default 0 check (invite_attempts >= 0),
  last_invite_error text check (last_invite_error is null or length(last_invite_error) <= 200),
  email_scrubbed_at timestamptz,
  updated_at timestamptz not null,
  unique (tenant_id, id),
  foreign key (tenant_id, campaign_id)
    references public.sampling_campaign (tenant_id, id) on delete cascade,
  constraint sampling_recipient_email_fields check (
    (email_scrubbed_at is null
      and email_enc is not null and email_enc_key_id is not null
      and email_hmac is not null and email_hmac_key_id is not null)
    or (email_scrubbed_at is not null
      and email_enc is null and email_enc_key_id is null)
  ),
  constraint sampling_recipient_shipped_has_time
    check (status = 'enrolled' or status = 'opted_out' or shipped_at is not null),
  constraint sampling_recipient_submitted_has_review
    check (status <> 'submitted' or (review_id is not null and submitted_at is not null))
);
create unique index sampling_recipient_campaign_email
  on public.sampling_recipient (tenant_id, campaign_id, email_hmac)
  where email_hmac is not null;
create index sampling_recipient_campaign_status
  on public.sampling_recipient (tenant_id, campaign_id, status);
create index sampling_recipient_invite_due
  on public.sampling_recipient (tenant_id, invite_due_at)
  where status = 'shipped';
create index sampling_recipient_retention
  on public.sampling_recipient (tenant_id, enrolled_at);

alter table public.sampling_campaign enable row level security;
alter table public.sampling_campaign force row level security;
create policy sampling_campaign_tenant_isolation on public.sampling_campaign
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

alter table public.sampling_recipient enable row level security;
alter table public.sampling_recipient force row level security;
create policy sampling_recipient_tenant_isolation on public.sampling_recipient
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

-- 4. Native SFTP retail syndication --------------------------------------------------------------
-- `sftp_direct` uploads the partner payload over SFTP to a pinned host key. `endpoint_url` holds
-- the display form `sftp://host:port/path`; the connection uses the SFTP columns. The private key
-- lives in the existing sealed credential columns.
alter table public.retail_syndication_target
  drop constraint if exists retail_syndication_target_transport_check;
alter table public.retail_syndication_target
  add constraint retail_syndication_target_transport_check
  check (transport in ('https_push', 'signed_put', 'sftp_manifest', 'sftp_direct'));

alter table public.retail_syndication_target
  add column if not exists sftp_host text
    check (sftp_host is null or length(sftp_host) between 1 and 253),
  add column if not exists sftp_port int check (sftp_port is null or sftp_port between 1 and 65535),
  add column if not exists sftp_username text
    check (sftp_username is null or sftp_username ~ '^[A-Za-z0-9._][A-Za-z0-9._-]{0,63}$'),
  add column if not exists sftp_remote_path text
    check (sftp_remote_path is null or length(sftp_remote_path) between 1 and 256),
  add column if not exists sftp_host_key_sha256 text
    check (sftp_host_key_sha256 is null or sftp_host_key_sha256 ~ '^SHA256:[A-Za-z0-9+/]{43}$'),
  add column if not exists sftp_host_public_key text
    check (sftp_host_public_key is null or length(sftp_host_public_key) between 16 and 8192);

alter table public.retail_syndication_target
  add constraint retail_syndication_target_sftp_fields check (
    (transport = 'sftp_direct'
      and sftp_host is not null and sftp_port is not null and sftp_username is not null
      and sftp_remote_path is not null and sftp_host_key_sha256 is not null
      and sftp_host_public_key is not null)
    or (transport <> 'sftp_direct'
      and sftp_host is null and sftp_port is null and sftp_username is null
      and sftp_remote_path is null and sftp_host_key_sha256 is null
      and sftp_host_public_key is null)
  );

-- 5. Free product disclosure in hot reads --------------------------------------------------------
-- 16 CFR 465.5: a review collected for a free product must show its disclosure on every surface.
-- The four `checkout_cro_top_quote_*` functions returned only `incentiveDisclosed`. They now also
-- return the review's `incentive` object, so the application derives the visible label from the
-- same helper as every other surface. Signature, return type, volatility and grants are the same
-- as in 0026, and `create or replace` keeps the grants. `checkout_cro_top_quote` and both
-- `read_*checkout_cro_bundle` functions pass the quote through untouched.
do $do$
declare
  v_verified boolean;
  v_rating int;
begin
  foreach v_verified in array array[true, false] loop
    foreach v_rating in array array[4, 5] loop
      execute format(
        $fn$
        create or replace function public.checkout_cro_top_quote_%1$s_%2$s(
          p_tenant_id uuid,
          p_cart_product_ids text[]
        )
        returns jsonb
        language plpgsql
        stable
        security invoker
        set search_path = pg_catalog, public, pg_temp
        set plan_cache_mode = force_generic_plan
        as $body$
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
                    and %3$s
                    %4$s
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
                  and %3$s
                  %4$s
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
        $body$
        $fn$,
        case when v_verified then 'verified' else 'any' end,
        v_rating,
        case when v_rating = 5 then 'r.published_rating = 5' else 'r.published_rating >= 4' end,
        case when v_verified then $$and r.app_verification_status = 'verified_buyer'$$ else '' end
      );
    end loop;
  end loop;
end;
$do$;

-- 6. Free product disclosure on shared product-group reviews --------------------------------------
-- 16 CFR 465.5: a SKU-family or bundle page shows reviews of sibling products. Those rows now also
-- carry the review's `incentive` object, so the application shows the same free-product label as
-- on the product's own page. The return type changes, so the function is dropped and created
-- again with the 0026 body, volatility, settings and grants. Like every other public read, it
-- returns no review and no group unless the tenant is installed and not being redacted: the public
-- key cache keeps an inactive shop's tenant id for up to 60 seconds.
drop function public.fetch_shared_product_reviews(uuid, text, int, int);

-- Published reviews of a product and of every product that feeds it, newest first, each once.
-- The first row carries the group ids even when the page is empty, and then `id` is null.
create function public.fetch_shared_product_reviews(
  p_tenant_id uuid,
  p_product_id text,
  p_limit int,
  p_offset int
)
returns table (
  "groupIds" uuid[],
  id uuid,
  "sourceTenantId" uuid,
  "sourceProductId" text,
  "isSharedFromSibling" boolean,
  "isCrossStoreShare" boolean,
  rating smallint,
  title text,
  body text,
  "authorDisplayName" text,
  "verifiedBuyer" boolean,
  "insiderLabel" text,
  "incentiveDisclosed" boolean,
  incentive jsonb,
  "publishedAt" timestamptz
)
language plpgsql
volatile
security invoker
set search_path = pg_catalog, public, pg_temp
set plan_cache_mode = force_generic_plan
as $$
declare
  v_prev_tenant text := coalesce(current_setting('app.tenant_id', true), '');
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
  if v_prev_tenant = '' then
    perform set_config('app.tenant_id', '', true);
  end if;
end;
$$;

revoke all on function public.fetch_shared_product_reviews(uuid, text, int, int) from public;

-- 7. Published questions of an active tenant only --------------------------------------------------
-- The public key cache keeps a shop's tenant id for up to 60 seconds after an uninstall or a
-- shop/redact. The 0029 body read the questions anyway. It now returns no row unless the tenant is
-- installed and not being redacted, checked in the same statement like every other public read.
-- SECURITY INVOKER as before: it runs as reviews_app under FORCE row level security, so only the
-- added predicate changes. Signature, return type, settings and grants are the same as in 0029,
-- and `create or replace` keeps the grants.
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
    and exists (
      select 1 from public.tenant t
      where t.id = p_tenant_id
        and t.uninstalled_at is null and t.redact_requested_at is null and t.redacted_at is null
    )
  order by q.submitted_at desc, q.id
  limit p_limit offset p_offset;
  if v_prev_tenant = '' then
    perform set_config('app.tenant_id', '', true);
  end if;
end;
$$;

-- 8. Product group rollup of an active tenant only ------------------------------------------------
-- The same gap as 7, on the rating rollup a SKU-family or bundle page shows. The 0026 body summed
-- the product's own rating summary and every feeding group's, whatever the tenant's state. It now
-- returns no group, a zero histogram and zero counts unless the tenant is installed and not being
-- redacted. Signature, return type, settings and grants are the same as in 0026.
create or replace function public.fetch_product_group_rollup(p_tenant_id uuid, p_product_id text)
returns table (
  "groupIds" uuid[],
  "groupKeys" text[],
  histogram int[],
  "verifiedCount" int,
  "verifiedRatingSum" int,
  "crossStore" boolean
)
language plpgsql
volatile
security invoker
set search_path = pg_catalog, public, pg_temp
set plan_cache_mode = force_generic_plan
as $$
declare
  v_prev_tenant text := coalesce(current_setting('app.tenant_id', true), '');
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
  if v_prev_tenant = '' then
    perform set_config('app.tenant_id', '', true);
  end if;
end;
$$;

revoke all on function public.fetch_product_group_rollup(uuid, text) from public;

-- 9. Grants ---------------------------------------------------------------------------------------
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'reviews_app') then
    grant select, insert, update, delete on public.sampling_campaign, public.sampling_recipient
      to reviews_app;
    grant execute on function
      public.fetch_shared_product_reviews(uuid, text, int, int),
      public.fetch_product_group_rollup(uuid, text)
      to reviews_app;
  end if;
end;
$$;
