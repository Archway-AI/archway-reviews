-- Uncached hot reads at 100,000 reviews.
--
-- 1. `product_rating_summary` becomes the live count of a product's published reviews. Statement
--    triggers on `review` keep it exact, so a product page and a group rollup read one row per
--    product by primary key and no longer recount `review`.
-- 2. The hot reads run as one statement each. A SECURITY INVOKER function sets `app.tenant_id`
--    for its own statement and reads as the calling role, so FORCE ROW LEVEL SECURITY still
--    decides every row. Called with no tenant in scope, it sets the tenant and clears it again
--    before it returns, so the rest of an enclosing transaction stays unscoped. Called inside a
--    transaction that is already scoped, it changes nothing and refuses any other tenant with
--    `tenant_scope_mismatch` (42501). It catches no exception, so it opens no subtransaction: an
--    error aborts the statement and PostgreSQL reverts the setting.
--
-- The functions that only read are VOLATILE because they call `set_config`. Every relation is
-- schema-qualified and `pg_temp` is last on the search path, so a caller cannot shadow one.
--
-- Each read function runs with `plan_cache_mode = force_generic_plan`. On 100,045 rows the
-- default mode kept re-planning the quote lookup on every call (3 ms against 0.5 ms), because
-- its custom plan always costs less than the generic one. Every statement here is an index seek
-- keyed by its parameters, so one cached plan fits every tenant and product. The page cursor is
-- held in plain variables: a row comparison against `coalesce(...)` is not an index condition
-- in a generic plan.

-- 1. Live product rating summary ------------------------------------------------------------------

-- Writers of `review` wait here, so the backfill below and the new triggers miss no row.
lock table public.review in share row exclusive mode;

do $$
begin
  if exists (select 1 from public.product_rating_summary where variant_id is not null) then
    raise exception 'product_rating_summary holds variant rows. Only product rows are supported.';
  end if;
end;
$$;

-- A published review always carries the rating of its published revision. A row written before
-- 0015, or by hand, may lack it. Such a row would show on a shared review page and be missing
-- from every count, so it is repaired here and refused from now on.
update public.review r
set published_rating = v.rating
from public.review_revision v
where r.state = 'published'
  and (r.published_rating is null or r.published_rating not between 1 and 5)
  and v.review_id = r.id
  and v.n = r.published_revision
  and v.rating between 1 and 5;

do $$
declare
  v_unrated bigint;
begin
  select count(*) into v_unrated
  from public.review r
  where r.state = 'published'
    and (r.published_rating is null or r.published_rating not between 1 and 5);
  if v_unrated > 0 then
    raise exception
      '% published review rows have no published_rating between 1 and 5 and no published revision that holds one. Repair or unpublish them, then run this migration again.',
      v_unrated;
  end if;
end;
$$;

-- `is not null` is explicit: a null rating would make the check null, and a null check passes.
alter table public.review
  add constraint review_published_rating_present
  check (state <> 'published' or (published_rating is not null and published_rating between 1 and 5));

-- The receipt of the last host write moves to its own table. Only the owner reads it: a store
-- that holds a share reads the owner's counts and never the owner's host sync state.
create table public.product_rating_sync_state (
  tenant_id uuid not null references public.tenant (id) on delete cascade,
  product_id text not null,
  synced_value text,
  synced_at timestamptz,
  primary key (tenant_id, product_id)
);
alter table public.product_rating_sync_state enable row level security;
alter table public.product_rating_sync_state force row level security;
create policy product_rating_sync_state_tenant_isolation on public.product_rating_sync_state
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

insert into public.product_rating_sync_state (tenant_id, product_id, synced_value, synced_at)
select s.tenant_id, s.product_id, s.synced_value, s.synced_at
from public.product_rating_summary s
where s.synced_value is not null or s.synced_at is not null;

-- `average`, `count` and `computed_at` were a copy taken at each host sync. The live counts
-- replace them.
drop index public.summary_product_level;
alter table public.product_rating_summary
  drop constraint product_rating_summary_tenant_id_fkey,
  drop column variant_id,
  drop column average,
  drop column count,
  drop column computed_at,
  drop column synced_value,
  drop column synced_at,
  add column published_count integer not null default 0 check (published_count >= 0),
  add column verified_count integer not null default 0 check (verified_count >= 0),
  add column rating_sum integer not null default 0 check (rating_sum >= 0),
  add column verified_rating_sum integer not null default 0 check (verified_rating_sum >= 0),
  add column updated_at timestamptz not null default now(),
  alter column histogram set default '{0,0,0,0,0}',
  add primary key (tenant_id, product_id),
  add foreign key (tenant_id) references public.tenant (id) on delete cascade;

update public.product_rating_summary set histogram = '{0,0,0,0,0}';

insert into public.product_rating_summary
  (tenant_id, product_id, published_count, verified_count, rating_sum, verified_rating_sum, histogram)
select
  r.tenant_id,
  r.product_id,
  count(*)::int,
  count(*) filter (where r.app_verification_status = 'verified_buyer')::int,
  sum(r.published_rating)::int,
  coalesce(sum(r.published_rating) filter (where r.app_verification_status = 'verified_buyer'), 0)::int,
  array[
    count(*) filter (where r.published_rating = 1)::int,
    count(*) filter (where r.published_rating = 2)::int,
    count(*) filter (where r.published_rating = 3)::int,
    count(*) filter (where r.published_rating = 4)::int,
    count(*) filter (where r.published_rating = 5)::int
  ]
from public.review r
where r.state = 'published'
  and r.subject_kind = 'product'
  and r.product_id is not null
  and r.published_rating between 1 and 5
group by r.tenant_id, r.product_id
on conflict (tenant_id, product_id) do update set
  published_count = excluded.published_count,
  verified_count = excluded.verified_count,
  rating_sum = excluded.rating_sum,
  verified_rating_sum = excluded.verified_rating_sum,
  histogram = excluded.histogram;

-- A store that holds an accepted share reads the owner's summary rows that count a published
-- review, on the same terms as `review_shared_group_read`.
create policy product_rating_summary_shared_group_read on public.product_rating_summary
  for select
  using (
    product_rating_summary.published_count > 0
    and exists (
      select 1
      from public.shared_readable_products() sp
      where sp.owner_tenant_id = product_rating_summary.tenant_id
        and sp.product_id = product_rating_summary.product_id
    )
  );

-- One trigger function per statement kind, from one template. Each adds the statement's net
-- change to the summary: rows that became counted add, rows that stopped being counted subtract.
-- A review counts while it is a published product review with a rating.
--
-- Before it writes, the function takes one transaction advisory lock per changed product, in
-- ascending key order. Every writer orders every key the same way, whether the summary row
-- exists yet or not, so two statements that overlap cannot wait on each other in a cycle. The
-- write is a separate statement, so under READ COMMITTED it sees every row committed while it
-- waited. A statement that changes no count takes no lock and writes nothing.
--
-- Under the locks, existing summary rows are locked in key order and then updated. Only a product
-- with no row yet is inserted, because PostgreSQL checks a proposed row's constraints before it
-- looks for a conflict, and a net decrease would fail `published_count >= 0` there. The row locks
-- and the conflict clause stay as a second guard for a writer that does not take the advisory lock.
do $do$
declare
  v_kind text;
  v_changes text;
  v_net text;
begin
  foreach v_kind in array array['insert', 'update', 'delete'] loop
    v_changes := case v_kind
      when 'insert' then 'select 1 as sign, n.* from new_rows n'
      when 'delete' then 'select -1 as sign, o.* from old_rows o'
      else 'select -1 as sign, o.* from old_rows o union all select 1 as sign, n.* from new_rows n'
    end;
    v_net := format(
      $net$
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
            from (%s) c
            where c.state = 'published'
              and c.subject_kind = 'product'
              and c.product_id is not null
              and c.published_rating between 1 and 5
            group by c.tenant_id, c.product_id
          ) d
          where d.n <> 0 or d.v <> 0 or d.s <> 0 or d.vs <> 0 or d.h <> '{0,0,0,0,0}'::int[]
      $net$,
      v_changes
    );
    execute format(
      $fn$
      create function public.reviews_product_rating_summary_after_%1$s()
      returns trigger
      language plpgsql
      security invoker
      set search_path = pg_catalog, public, pg_temp
      as $body$
      declare
        v_lock_key bigint;
        v_locked boolean := false;
      begin
        for v_lock_key in
          select distinct
            hashtextextended('product_rating_summary:' || k.tenant_id::text || ':' || k.product_id, 0)
              as lock_key
          from (%2$s) k
          order by 1
        loop
          perform pg_advisory_xact_lock(v_lock_key);
          v_locked := true;
        end loop;
        if not v_locked then
          return null;
        end if;

        with net as materialized (%2$s),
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
      $body$
      $fn$,
      v_kind,
      v_net
    );
    execute format(
      'revoke all on function public.reviews_product_rating_summary_after_%s() from public',
      v_kind
    );
  end loop;
end;
$do$;

-- PostgreSQL refuses a column list on a trigger that has transition tables, so the update
-- trigger fires on every update of `review`. An update that changes no counted value nets to
-- zero and writes nothing.
create trigger review_product_rating_summary_insert
  after insert on public.review
  referencing new table as new_rows
  for each statement execute function public.reviews_product_rating_summary_after_insert();
create trigger review_product_rating_summary_update
  after update on public.review
  referencing old table as old_rows new table as new_rows
  for each statement execute function public.reviews_product_rating_summary_after_update();
create trigger review_product_rating_summary_delete
  after delete on public.review
  referencing old table as old_rows
  for each statement execute function public.reviews_product_rating_summary_after_delete();

-- A summary row that still counts a published review cannot be deleted directly. The previous
-- release deleted every summary row of a tenant on each redaction pass. Here that would leave the
-- reviews of later passes with no row to subtract from, and their erasure would fail
-- `published_count >= 0` on every retry. A direct delete runs this trigger at depth 1 and is
-- refused. The cascade from a deleted tenant runs it at depth 2 and passes.
create function public.reviews_product_rating_summary_prevent_live_delete()
returns trigger
language plpgsql
security invoker
set search_path = pg_catalog, public, pg_temp
as $$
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
revoke all on function public.reviews_product_rating_summary_prevent_live_delete() from public;

create trigger product_rating_summary_prevent_live_delete
  before delete on public.product_rating_summary
  for each row execute function public.reviews_product_rating_summary_prevent_live_delete();

-- 2. Tenant lifecycle generation -----------------------------------------------------------------

-- `lifecycle_generation` rises by one each time a tenant is uninstalled, asked to redact, redacted
-- or reinstalled. Work that waits reads it before the wait and compares it after. An equal value
-- means the tenant went through none of those in between. A timestamp cannot say that: a tenant
-- that was redacted and reinstalled is active again, and a frozen clock repeats its value. Only
-- the trigger moves it: an update that sets the column directly keeps the old value.
alter table public.tenant
  add column lifecycle_generation bigint not null default 1 check (lifecycle_generation >= 1);

create function public.reviews_tenant_bump_lifecycle_generation()
returns trigger
language plpgsql
security invoker
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if old.uninstalled_at is distinct from new.uninstalled_at
    or old.redact_requested_at is distinct from new.redact_requested_at
    or old.redacted_at is distinct from new.redacted_at
  then
    new.lifecycle_generation := old.lifecycle_generation + 1;
  else
    new.lifecycle_generation := old.lifecycle_generation;
  end if;
  return new;
end;
$$;
revoke all on function public.reviews_tenant_bump_lifecycle_generation() from public;

create trigger tenant_bump_lifecycle_generation
  before update on public.tenant
  for each row execute function public.reviews_tenant_bump_lifecycle_generation();

-- A redacted tenant keeps no sync receipt, whichever release completes the redaction. The
-- previous release sets `redacted_at` and does not know `product_rating_sync_state`. Called with
-- no tenant in scope, the function sets the tenant for its delete and clears it again.
create function public.reviews_tenant_redacted_clear_sync_state()
returns trigger
language plpgsql
security invoker
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_prev_tenant text := coalesce(current_setting('app.tenant_id', true), '');
begin
  if v_prev_tenant <> '' and v_prev_tenant::uuid <> new.id then
    raise exception 'tenant_scope_mismatch' using errcode = '42501';
  end if;
  if v_prev_tenant = '' then
    perform set_config('app.tenant_id', new.id::text, true);
  end if;
  delete from public.product_rating_sync_state where tenant_id = new.id;
  if v_prev_tenant = '' then
    perform set_config('app.tenant_id', '', true);
  end if;
  return null;
end;
$$;
revoke all on function public.reviews_tenant_redacted_clear_sync_state() from public;

create trigger tenant_redacted_clear_rating_sync_state
  after update of redacted_at on public.tenant
  for each row
  when (old.redacted_at is null and new.redacted_at is not null)
  execute function public.reviews_tenant_redacted_clear_sync_state();

-- 3. One-statement hot reads ----------------------------------------------------------------------

-- A product page: newest published reviews after the cursor, with replies and media, and the
-- product's histogram from its summary row. A null cursor reads from the newest review.
create function public.fetch_product_page_bundle(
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
begin
  if p_tenant_id is null or (v_prev_tenant <> '' and v_prev_tenant::uuid <> p_tenant_id) then
    raise exception 'tenant_scope_mismatch' using errcode = '42501';
  end if;
  if v_prev_tenant = '' then
    perform set_config('app.tenant_id', p_tenant_id::text, true);
  end if;
  return query
  with page as (
    select r.id, r.subject_kind, r.product_id, v.rating, v.title, v.body,
      r.author_display_name, (r.app_verification_status = 'verified_buyer') as verified,
      r.affiliation, r.incentive, r.language, r.submitted_at
    from public.review r
    join public.review_revision v on v.review_id = r.id and v.n = r.published_revision
    where r.tenant_id = p_tenant_id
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
       where s.tenant_id = p_tenant_id and s.product_id = p_product_id),
      '{0,0,0,0,0}'::int[]
    );
  if v_prev_tenant = '' then
    perform set_config('app.tenant_id', '', true);
  end if;
end;
$$;

-- The groups that feed a product: the tenant's own groups that hold it, and groups that another
-- store shared to it and that are still accepted. Reads under the caller's `app.tenant_id`. It
-- carries no SET clause so the planner can inline it. Every name in it is schema-qualified.
create function public.product_feeding_groups(p_tenant_id uuid, p_product_id text)
returns table (tenant_id uuid, group_id uuid)
language sql
stable
security invoker
rows 4
as $$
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

-- A product's rating across its own reviews, same-tenant siblings and shared cross-store
-- products. Each source product is listed once, so overlapping groups count a review once.
create function public.fetch_product_group_rollup(p_tenant_id uuid, p_product_id text)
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
begin
  if p_tenant_id is null or (v_prev_tenant <> '' and v_prev_tenant::uuid <> p_tenant_id) then
    raise exception 'tenant_scope_mismatch' using errcode = '42501';
  end if;
  if v_prev_tenant = '' then
    perform set_config('app.tenant_id', p_tenant_id::text, true);
  end if;
  return query
  with feeding_groups as materialized (
    select f.tenant_id, f.group_id from public.product_feeding_groups(p_tenant_id, p_product_id) f
  ),
  sources as (
    select p_tenant_id as tenant_id, p_product_id as product_id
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
begin
  if p_tenant_id is null or (v_prev_tenant <> '' and v_prev_tenant::uuid <> p_tenant_id) then
    raise exception 'tenant_scope_mismatch' using errcode = '42501';
  end if;
  if v_prev_tenant = '' then
    perform set_config('app.tenant_id', p_tenant_id::text, true);
  end if;
  return query
  with feeding_groups as materialized (
    select f.tenant_id, f.group_id from public.product_feeding_groups(p_tenant_id, p_product_id) f
  ),
  sources as (
    select p_tenant_id as tenant_id, p_product_id as product_id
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
      p.published_at
    from page p
    join public.review_revision v on v.review_id = p.id and v.n = p.published_revision
  ) item (
    id, source_tenant_id, source_product_id, is_sibling, is_cross_store, rating, title, body,
    author_display_name, verified_buyer, insider_label, incentive_disclosed, published_at
  ) on true
  order by item.published_at desc nulls last, item.id desc;
  if v_prev_tenant = '' then
    perform set_config('app.tenant_id', '', true);
  end if;
end;
$$;

-- Published questions of a product, newest first, each with its published answers.
create function public.fetch_published_questions(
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
     from public.product_answer a
     where a.tenant_id = q.tenant_id and a.question_id = q.id and a.state = 'published')
  from public.product_question q
  where q.tenant_id = p_tenant_id and q.product_id = p_product_id and q.state = 'published'
  order by q.submitted_at desc, q.id
  limit p_limit offset p_offset;
  if v_prev_tenant = '' then
    perform set_config('app.tenant_id', '', true);
  end if;
end;
$$;

-- 4. One-statement Checkout CRO read and cold-cart assignment ---------------------------------------

-- The top published quote for a `quote_card`, as JSON, or null. One function per pair of
-- "verified only" and minimum rating, from one template, so each holds a constant predicate that
-- matches a partial index. The cart's products are tried first and the store is the fallback. An
-- empty cart reads the store only. Each reads under the caller's `app.tenant_id`.
do $do$
declare
  v_verified boolean;
  v_rating int;
begin
  foreach v_verified in array array[true, false] loop
    foreach v_rating in array array[4, 5] loop
      execute format(
        $fn$
        create function public.checkout_cro_top_quote_%1$s_%2$s(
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
      execute format(
        'revoke all on function public.checkout_cro_top_quote_%s_%s(uuid, text[]) from public',
        case when v_verified then 'verified' else 'any' end,
        v_rating
      );
    end loop;
  end loop;
end;
$do$;

create function public.checkout_cro_top_quote(
  p_tenant_id uuid,
  p_cart_product_ids text[],
  p_verified_only boolean,
  p_min_rating int
)
returns jsonb
language plpgsql
stable
security invoker
set search_path = pg_catalog, public, pg_temp
set plan_cache_mode = force_generic_plan
as $$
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

-- Everything a warm checkout render reads, in one row: the tenant's lifecycle generation, the
-- plan, the active profile, the store summary, the cart's sticky experiment variants, and the top
-- quote for each distinct `quote_card` the profile's checkout section holds. It takes no row lock
-- and writes nothing. `profile` is null for a tenant with no profile yet.
--
-- No row for a tenant that does not exist, is uninstalled, asked for redaction or is redacted.
-- That check and every value of the row come from one statement, so from one snapshot: a profile
-- that was added after an uninstall is never returned. `checkout_cro_top_quote` is STABLE and
-- reads in the same snapshot.
create function public.read_checkout_cro_bundle(
  p_tenant_id uuid,
  p_cart_token text,
  p_cart_product_ids text[]
)
returns table (
  "tenantId" uuid,
  "lifecycleGeneration" bigint,
  "planTier" text,
  "subscriptionStatus" text,
  profile jsonb,
  "publishedCount" int,
  "verifiedCount" int,
  "ratingSum" int,
  "verifiedRatingSum" int,
  assignments jsonb,
  quotes jsonb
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
  if v_prev_tenant = '' then
    perform set_config('app.tenant_id', '', true);
  end if;
end;
$$;

-- The same row for a Shopify shop domain, or no row when the shop is not installed. A shop that
-- is not installed changes no setting.
--
-- The first lookup only finds the tenant to scope the read to. The read repeats the lookup in
-- its own statement, so the installed shop, the active tenant and every value of the row come
-- from one snapshot. PostgreSQL takes a new snapshot for each statement of a VOLATILE function,
-- so this function holds the read itself and does not call `read_checkout_cro_bundle`: a call
-- would read in a later snapshot than the lookup. `resolve_installed_shopify_tenant` is STABLE
-- and reads in the snapshot of the statement that calls it.
create function public.read_shopify_checkout_cro_bundle(
  p_shop_domain text,
  p_cart_token text,
  p_cart_product_ids text[]
)
returns table (
  "tenantId" uuid,
  "lifecycleGeneration" bigint,
  "planTier" text,
  "subscriptionStatus" text,
  profile jsonb,
  "publishedCount" int,
  "verifiedCount" int,
  "ratingSum" int,
  "verifiedRatingSum" int,
  assignments jsonb,
  quotes jsonb
)
language plpgsql
volatile
security invoker
set search_path = pg_catalog, public, pg_temp
set plan_cache_mode = force_generic_plan
as $$
declare
  v_prev_tenant text := coalesce(current_setting('app.tenant_id', true), '');
  v_tenant_id uuid := public.resolve_installed_shopify_tenant(p_shop_domain);
begin
  if v_tenant_id is null then
    return;
  end if;
  if v_prev_tenant <> '' and v_prev_tenant::uuid <> v_tenant_id then
    raise exception 'tenant_scope_mismatch' using errcode = '42501';
  end if;
  if v_prev_tenant = '' then
    perform set_config('app.tenant_id', v_tenant_id::text, true);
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
  if v_prev_tenant = '' then
    perform set_config('app.tenant_id', '', true);
  end if;
end;
$$;

-- A cold cart's first render: resolves or writes the cart's sticky variant in one statement.
-- Renders of one cart wait on the advisory lock in turn, also before any exposure row exists, so
-- only the first one writes. `p_lock_key` is the key the application has always locked on.
--
-- The caller read its quotes before this wait, and a shop can be uninstalled, redacted and
-- reinstalled during it. So after the wait, in a new statement that sees what was committed
-- meanwhile, the function locks the tenant row FOR SHARE and requires an active tenant whose
-- `lifecycle_generation` still equals the one the caller read. With `p_shop_domain` it also
-- requires that the shop is still installed for this tenant. If any of that fails it writes
-- nothing and returns `installationActive` false, and the caller must discard what it read. The
-- row lock holds the tenant in that state until the statement, or the caller's transaction, ends.
--
-- One review can also be erased, unpublished or edited during the wait while the tenant stays
-- active. `p_quote_review_ids` are the reviews whose text the caller read before it, and
-- `p_quote_revisions` the `published_revision` it read of each, in the same order.
-- `quotesCurrent` is true when each of them is still published at that revision in a statement
-- after the wait, and the caller must read its quotes again when it is false. A null revision
-- only requires that the review is still published. `quotesCurrent` is false whenever
-- `installationActive` is.
--
-- For an active tenant a stored variant that is still valid wins. Otherwise the candidate is
-- stored, and a null candidate stores nothing and returns a null `variantKey`.
create function public.assign_checkout_cro_variant(
  p_tenant_id uuid,
  p_lock_key text,
  p_experiment_id text,
  p_cart_token text,
  p_candidate_variant_key text,
  p_valid_variant_keys text[],
  p_slot text,
  p_currency_code text,
  p_subtotal_cents bigint,
  p_exposed_at timestamptz,
  p_expected_lifecycle_generation bigint,
  p_shop_domain text default null,
  p_quote_review_ids uuid[] default null,
  p_quote_revisions int[] default null
)
returns table (
  "variantKey" text,
  "newlyExposed" boolean,
  "installationActive" boolean,
  "quotesCurrent" boolean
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
  v_assigned text;
  v_variant text;
  v_written bigint := 0;
  v_quotes_current boolean := false;
begin
  if p_tenant_id is null or (v_prev_tenant <> '' and v_prev_tenant::uuid <> p_tenant_id) then
    raise exception 'tenant_scope_mismatch' using errcode = '42501';
  end if;
  if v_prev_tenant = '' then
    perform set_config('app.tenant_id', p_tenant_id::text, true);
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
  if v_prev_tenant = '' then
    perform set_config('app.tenant_id', '', true);
  end if;
  return query select v_variant, v_written > 0, v_active, v_quotes_current;
end;
$$;

-- 5. Grants -----------------------------------------------------------------------------------------

revoke all on function
  public.fetch_product_page_bundle(uuid, text, timestamptz, uuid, int),
  public.product_feeding_groups(uuid, text),
  public.fetch_product_group_rollup(uuid, text),
  public.fetch_shared_product_reviews(uuid, text, int, int),
  public.fetch_published_questions(uuid, text, int, int),
  public.checkout_cro_top_quote(uuid, text[], boolean, int),
  public.read_checkout_cro_bundle(uuid, text, text[]),
  public.read_shopify_checkout_cro_bundle(text, text, text[]),
  public.assign_checkout_cro_variant(uuid, text, text, text, text, text[], text, text, bigint, timestamptz, bigint, text, uuid[], int[])
  from public;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'reviews_app') then
    grant select, insert, update, delete on
      public.product_rating_summary, public.product_rating_sync_state
      to reviews_app;
    grant execute on function
      public.fetch_product_page_bundle(uuid, text, timestamptz, uuid, int),
      public.product_feeding_groups(uuid, text),
      public.fetch_product_group_rollup(uuid, text),
      public.fetch_shared_product_reviews(uuid, text, int, int),
      public.fetch_published_questions(uuid, text, int, int),
      public.checkout_cro_top_quote(uuid, text[], boolean, int),
      public.checkout_cro_top_quote_verified_4(uuid, text[]),
      public.checkout_cro_top_quote_verified_5(uuid, text[]),
      public.checkout_cro_top_quote_any_4(uuid, text[]),
      public.checkout_cro_top_quote_any_5(uuid, text[]),
      public.read_checkout_cro_bundle(uuid, text, text[]),
      public.read_shopify_checkout_cro_bundle(text, text, text[]),
      public.assign_checkout_cro_variant(uuid, text, text, text, text, text[], text, text, bigint, timestamptz, bigint, text, uuid[], int[])
      to reviews_app;
  end if;
end;
$$;
