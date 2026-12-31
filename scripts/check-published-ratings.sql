-- Read-only cutover check. On the app-role connection, use the verified Reviews tenant UUID:
--   BEGIN READ ONLY;
--   SET LOCAL statement_timeout = '5s';
--   SET LOCAL app.workspace_id = '<tenant UUID>';
--   \i scripts/check-published-ratings.sql
--   COMMIT;
-- Require exactly one result row. No tenant context or hidden tenant means no result.
select count(r.id)::bigint as published,
       count(r.id) filter (where v.rating is distinct from r.published_rating)::bigint as mismatches
from public.tenant t
left join public.review r on r.tenant_id = t.id and r.state = 'published'
left join public.review_revision v
  on v.tenant_id = r.tenant_id and v.review_id = r.id and v.n = r.published_revision
where t.id = (select public.archway_tenant_id())
group by t.id;
