-- Performance column, partial covering indexes, and narrow lookup helper for hot storefront,
-- Checkout CRO, moderation queue, and syndication feed paths.

-- 1. Denormalized published-only rating snapshot on `review`.
--    Strictly NULL for every non-published review (received/pending/rejected/unpublished/erased)
--    so FTC 16 CFR 465 blind moderation never observes an undecided rating on `review`, while
--    published PDP histograms and Checkout CRO quote queries avoid scanning `review_revision`.
alter table review
  add column if not exists published_rating smallint
  check (published_rating is null or published_rating between 1 and 5);

update review r
set published_rating = v.rating
from review_revision v
where r.state = 'published'
  and r.published_rating is null
  and v.review_id = r.id
  and v.n = r.published_revision;

-- 2. Covering partial index for public storefront PDP pagination and index-only product rating
--    histograms (eliminates full `review_revision` seq scan on every PDP read).
--    Includes only bounded fixed-size columns so unbounded display fields can never exceed B-tree tuple limits.
create index if not exists review_public_product_order
  on review (tenant_id, product_id, submitted_at desc, id desc)
  include (published_revision, published_rating)
  where state = 'published' and subject_kind = 'product';

-- 3. Partial B-tree indexes for Checkout CRO top published quote lookups: O(log N) seek per
--    cart product or store-wide ordered by (published_rating desc, submitted_at desc, id desc),
--    joining `review_revision` only once after LIMIT 1.
create index if not exists review_quote_product_rating
  on review (tenant_id, product_id, published_rating desc, submitted_at desc, id desc)
  where state = 'published' and subject_kind = 'product' and published_rating >= 4;

create index if not exists review_quote_product_verified_rating
  on review (tenant_id, product_id, published_rating desc, submitted_at desc, id desc)
  where state = 'published'
    and subject_kind = 'product'
    and app_verification_status = 'verified_buyer'
    and published_rating >= 4;

create index if not exists review_quote_store_rating
  on review (tenant_id, published_rating desc, submitted_at desc, id desc)
  where state = 'published' and published_rating >= 4;

create index if not exists review_quote_store_verified_rating
  on review (tenant_id, published_rating desc, submitted_at desc, id desc)
  where state = 'published'
    and app_verification_status = 'verified_buyer'
    and published_rating >= 4;

-- 4. Partial indexes for blind moderation queue and deadline sweep candidates so queues never
--    scan published history.
create index if not exists review_pending_queue
  on review (tenant_id, id)
  where state = 'pending';

create index if not exists review_published_edit_queue
  on review (tenant_id, id)
  where state = 'published' and current_revision > published_revision;

-- 5. Feed entry state index for fast Google/syndication feed selection and batch transitions.
create index if not exists feed_entry_tenant_state
  on feed_entry (tenant_id, state, review_id);

-- 6. Covering index on checkout_cro_exposure for single-query read-only warm render lookups by cart.
create index if not exists checkout_cro_exposure_tenant_cart
  on checkout_cro_exposure (tenant_id, cart_token)
  include (experiment_id, variant_key);

-- 7. Narrow SECURITY DEFINER lookup resolving an active, installed Commerce tenant in one query
--    without weakening FORCE ROW LEVEL SECURITY on `host_install`.
--    Places `pg_temp` last and schema-qualifies tables so callers cannot shadow `host_install`.
create or replace function resolve_installed_commerce_tenant(
  p_org_key text,
  p_org_uuid uuid
)
returns table (tenant_id uuid)
language sql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select t.id as tenant_id
  from public.tenant t
  where t.host = 'commerce'
    and t.uninstalled_at is null
    and (
      lower(t.shop_key) = lower(p_org_key)
      or (p_org_uuid is not null and t.id = p_org_uuid)
    )
    and exists (
      select 1
      from public.host_install i
      where i.tenant_id = t.id
        and i.host = 'commerce'
        and i.install_state = 'installed'
        and i.uninstalled_at is null
    )
  order by case when lower(t.shop_key) = lower(p_org_key) then 0 else 1 end
  limit 1;
$$;
