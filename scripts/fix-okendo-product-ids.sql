-- Stores the plain Shopify product number for Okendo reviews kept as `shopify-<digits>`.
-- One store and one transaction per run, safe to run again. It only counts unless
-- `reviews.apply` is `on`. Run it as the database owner on a direct (not pooled) connection:
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 \
--     -c "set app.workspace_id = '<tenant id>'" \
--     -c "set reviews.apply = 'off'" \
--     -f scripts/fix-okendo-product-ids.sql
--
-- Check the dry-run counts before changing `reviews.apply` to `on` and running it again.
-- A missing `app.workspace_id` or an unknown store stops the script with an error.
--
-- It leads to writes in the shop. The waiting rating jobs of these products fail today, because
-- Shopify does not know the prefixed ID. With the plain number the next job run sends their ratings
-- to the shop. The dry run counts these jobs and their products on their own lines. Many jobs of
-- one product can end in a single write.
--
-- There is no way back other than a restore point, so take one first.

begin;

-- No import writes this store's reviews while it runs.
-- The imports lock on the ID in small letters, so it is read as an ID here too.
select pg_advisory_xact_lock(
  hashtextextended(current_setting('app.workspace_id')::uuid::text || ':import', 0));

do $$
begin
  if not exists (select 1 from tenant where id = current_setting('app.workspace_id')::uuid) then
    raise exception 'No store has the ID in app.workspace_id.';
  end if;
end;
$$;

-- The affected IDs come from Okendo reviews. Other tables change only for these products, and are
-- read from this list so that the order of the statements below does not matter.
select set_config('reviews.prefixed_ids', coalesce(string_agg(distinct product_id, ','), ''), true)
from review
where tenant_id = current_setting('app.workspace_id')::uuid
  and source = 'import_okendo'
  and product_id ~ '^shopify-[0-9]{1,20}$';

with fix as (
  select
    current_setting('app.workspace_id')::uuid as tenant,
    string_to_array(current_setting('reviews.prefixed_ids'), ',') as ids
)
select 'review' as "table", count(*) as rows
from review t, fix
where t.tenant_id = fix.tenant and t.source = 'import_okendo' and t.product_id = any(fix.ids)
union all
select 'product_rating_summary', count(*)
from product_rating_summary t, fix
where t.tenant_id = fix.tenant and t.product_id = any(fix.ids)
union all
select 'outbox (waiting jobs)', count(*)
from outbox t, fix
where t.tenant_id = fix.tenant and t.done_at is null and t.product_id = any(fix.ids)
  and exists (select 1 from review r
    where r.tenant_id = t.tenant_id and r.id = t.review_id and r.source = 'import_okendo')
union all
select 'outbox (of these, jobs that write to the shop)', count(*)
from outbox t, fix
where t.tenant_id = fix.tenant and t.done_at is null and t.product_id = any(fix.ids)
  and t.kind in ('sync_rating', 'rewrite_widget_metafield')
  and exists (select 1 from review r
    where r.tenant_id = t.tenant_id and r.id = t.review_id and r.source = 'import_okendo')
union all
select 'products these jobs write', count(distinct t.product_id)
from outbox t, fix
where t.tenant_id = fix.tenant and t.done_at is null and t.product_id = any(fix.ids)
  and t.kind in ('sync_rating', 'rewrite_widget_metafield')
  and exists (select 1 from review r
    where r.tenant_id = t.tenant_id and r.id = t.review_id and r.source = 'import_okendo')
union all
select 'product_question', count(*)
from product_question t, fix
where t.tenant_id = fix.tenant and t.product_id = any(fix.ids)
union all
select 'product_ai_summary', count(*)
from product_ai_summary t, fix
where t.tenant_id = fix.tenant and t.product_id = any(fix.ids)
union all
select 'product_review_group_member', count(*)
from product_review_group_member t, fix
where t.tenant_id = fix.tenant and t.product_id = any(fix.ids)
union all
select 'product_review_group_share (not changed)', count(*)
from product_review_group_share t, fix
where t.target_tenant_id = fix.tenant and t.target_product_id = any(fix.ids);

-- The triggers on `review` move each published review to the plain number's rating summary row, so
-- a product stored under both forms ends up with the sum. `updated_at` stays as it is: the canonical
-- import reads it to decide whether a record is newer than the stored review.
update review set product_id = substr(product_id, 9)
where tenant_id = current_setting('app.workspace_id')::uuid
  and source = 'import_okendo'
  and product_id = any(string_to_array(current_setting('reviews.prefixed_ids'), ','))
  and current_setting('reviews.apply', true) = 'on';

delete from product_rating_summary
where tenant_id = current_setting('app.workspace_id')::uuid
  and product_id = any(string_to_array(current_setting('reviews.prefixed_ids'), ','))
  and published_count = 0
  and current_setting('reviews.apply', true) = 'on';

-- A waiting job follows its review: the job of a review from another source keeps its ID.
update outbox o set
  product_id = substr(o.product_id, 9),
  payload = o.payload
    || jsonb_build_object('productId', substr(o.product_id, 9))
    || case when o.payload ? 'surrogateKeys' then jsonb_build_object('surrogateKeys', (
         select jsonb_agg(
           case when k.key = 'product:' || o.product_id
             then 'product:' || substr(o.product_id, 9) else k.key end
           order by k.n)
         from jsonb_array_elements_text(o.payload -> 'surrogateKeys') with ordinality as k(key, n)
       )) else '{}'::jsonb end
where o.tenant_id = current_setting('app.workspace_id')::uuid
  and o.done_at is null
  and o.product_id = any(string_to_array(current_setting('reviews.prefixed_ids'), ','))
  and exists (select 1 from review r
    where r.tenant_id = o.tenant_id and r.id = o.review_id and r.source = 'import_okendo')
  and current_setting('reviews.apply', true) = 'on';

update product_question set product_id = substr(product_id, 9)
where tenant_id = current_setting('app.workspace_id')::uuid
  and product_id = any(string_to_array(current_setting('reviews.prefixed_ids'), ','))
  and current_setting('reviews.apply', true) = 'on';

-- Erasing a review deletes the summary of the review's own product ID. A summary left under an ID
-- that these reviews no longer have, or moved away from reviews that keep it, would survive that. So
-- it moves only where the plain number has none and no review of another source stays behind.
delete from product_ai_summary s
where s.tenant_id = current_setting('app.workspace_id')::uuid
  and s.product_id = any(string_to_array(current_setting('reviews.prefixed_ids'), ','))
  and (
    exists (
      select 1 from product_ai_summary n
      where n.tenant_id = s.tenant_id and n.product_id = substr(s.product_id, 9))
    or exists (
      select 1 from review r where r.tenant_id = s.tenant_id and r.product_id = s.product_id))
  and current_setting('reviews.apply', true) = 'on';

update product_ai_summary s set product_id = substr(s.product_id, 9)
where s.tenant_id = current_setting('app.workspace_id')::uuid
  and s.product_id = any(string_to_array(current_setting('reviews.prefixed_ids'), ','))
  and current_setting('reviews.apply', true) = 'on';

-- A group that already holds the plain number keeps that member.
delete from product_review_group_member m
where m.tenant_id = current_setting('app.workspace_id')::uuid
  and m.product_id = any(string_to_array(current_setting('reviews.prefixed_ids'), ','))
  and exists (
    select 1 from product_review_group_member n
    where n.tenant_id = m.tenant_id and n.group_id = m.group_id
      and n.product_id = substr(m.product_id, 9))
  and current_setting('reviews.apply', true) = 'on';

update product_review_group_member set product_id = substr(product_id, 9)
where tenant_id = current_setting('app.workspace_id')::uuid
  and product_id = any(string_to_array(current_setting('reviews.prefixed_ids'), ','))
  and current_setting('reviews.apply', true) = 'on';

commit;
