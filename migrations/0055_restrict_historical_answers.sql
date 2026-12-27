-- A migration role subject to tenant filtering must fail instead of
-- silently skipping rows. Hold definition edits until the snapshot is stored.
set local row_security = off;
lock table public.custom_question_definition in share mode;
update public.review_attribute a
set visibility = case when q.scope='variants' then 'variant' else 'aggregate' end
from public.custom_question_definition q
where q.tenant_id=a.tenant_id and q.attribute_key=a.attribute_key
  and ((q.scope='variants' and a.visibility <> 'variant')
       or (q.display_on_review_card=false and a.visibility='public'));
