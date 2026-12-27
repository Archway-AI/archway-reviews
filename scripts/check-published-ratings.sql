-- Read-only cutover check in the existing app-role tenant transaction.
-- Require exactly one result row. No tenant context or hidden tenant means no result.
select count(r.id)::bigint as published,
       count(r.id) filter (where v.rating is distinct from r.published_rating)::bigint as mismatches
from public.tenant t
left join public.review r on r.tenant_id = t.id and r.state = 'published'
left join public.review_revision v
  on v.tenant_id = r.tenant_id and v.review_id = r.id and v.n = r.published_revision
where t.id = nullif(current_setting('app.tenant_id', true), '')::uuid
group by t.id;
