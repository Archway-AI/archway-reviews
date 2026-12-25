-- What the app a review was imported from had done with it, while the review still waits here.
-- The deadline does not publish such a review. A person decides, and publishing clears the mark.
alter table public.review add column if not exists held_back_as text
  check (held_back_as in ('rejected', 'hidden', 'archived'));

-- Until now the canonical import stored such a review as rejected or unpublished without a
-- decision. The decided list needs one, so the review showed nowhere and nobody could bring it
-- back. It moves to the queue. A review that the source deleted stays as it is.
update public.review r
set state = 'pending',
    held_back_as = case when r.state = 'rejected' then 'rejected' else 'hidden' end
from public.review_revision v
where r.source = 'import_okendo'
  and r.state in ('rejected', 'unpublished')
  and r.source_deleted_at is null
  and v.review_id = r.id
  and v.n = r.current_revision
  and v.body is not null
  and r.state is distinct from (
    select d.state_after from public.decision d
    where d.tenant_id = r.tenant_id and d.review_id = r.id
    order by d.seq desc limit 1
  );
