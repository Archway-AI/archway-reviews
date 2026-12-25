-- The decided review list (GET /v1/admin/reviews) finds each review's effective decision: the
-- latest review-scope decision that is not a revert and that no revert undoes. 0033 adds the
-- review-scope decision walk (decision_review_effective_lookup), the revert probe
-- (decision_reverts_decision) and the unfiltered page index (review_tenant_decided_submitted).
-- These two complement it:
--
-- The review_decided_* indexes read a page of decided reviews in list order with a state or
-- product filter, and count them without touching the heap more than needed.

create index if not exists review_decided_state_submitted
  on public.review (tenant_id, state, submitted_at desc, id desc)
  where state in ('published', 'rejected', 'unpublished');

create index if not exists review_decided_product_submitted
  on public.review (tenant_id, product_id, submitted_at desc, id desc)
  where state in ('published', 'rejected', 'unpublished') and product_id is not null;
