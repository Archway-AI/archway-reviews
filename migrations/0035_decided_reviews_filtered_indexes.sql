-- The decided review list (GET /v1/admin/reviews) finds each review's effective decision: the
-- latest review-scope decision that is not a revert and that no revert undoes. 0033 adds the
-- review-scope decision walk (decision_review_effective_lookup) and the unfiltered page index
-- (review_tenant_decided_submitted). These three complement it:
--
-- decision_reverts_target answers "is this decision reverted?" with one probe. The correlated
-- check in src/store/decided-reviews.ts filters on tenant_id first, so the key leads with it.
-- The review_decided_* indexes read a page of decided reviews in list order with a state or
-- product filter, and count them without touching the heap more than needed.

create index if not exists decision_reverts_target
  on public.decision (tenant_id, reverts_decision_id)
  where reverts_decision_id is not null;

create index if not exists review_decided_state_submitted
  on public.review (tenant_id, state, submitted_at desc, id desc)
  where state in ('published', 'rejected', 'unpublished');

create index if not exists review_decided_product_submitted
  on public.review (tenant_id, product_id, submitted_at desc, id desc)
  where state in ('published', 'rejected', 'unpublished') and product_id is not null;
