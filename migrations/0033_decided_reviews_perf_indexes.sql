-- The decided review list (GET /v1/admin/reviews) finds each review's effective decision: the
-- latest review-scope decision that is not a revert and that no revert undoes. With no index on
-- reverts_decision_id, every candidate decision scanned the whole decision table, so a store with
-- 10,000 reviews ran past the 8 s statement timeout and the list answered 500.
--
-- decision_reverts_target answers "is this decision reverted?" with one probe.
-- decision_tenant_review_scope_seq walks a review's candidate decisions newest first.
-- The review_decided_* indexes read a page of decided reviews in list order, with or without a
-- state or product filter, and count them without touching the heap more than needed.

create index if not exists decision_reverts_target
  on public.decision (tenant_id, reverts_decision_id)
  where reverts_decision_id is not null;

create index if not exists decision_tenant_review_scope_seq
  on public.decision (tenant_id, review_id, seq desc)
  where scope = 'review' and action <> 'revert';

create index if not exists review_decided_submitted
  on public.review (tenant_id, submitted_at desc, id desc)
  where state in ('published', 'rejected', 'unpublished');

create index if not exists review_decided_state_submitted
  on public.review (tenant_id, state, submitted_at desc, id desc)
  where state in ('published', 'rejected', 'unpublished');

create index if not exists review_decided_product_submitted
  on public.review (tenant_id, product_id, submitted_at desc, id desc)
  where state in ('published', 'rejected', 'unpublished') and product_id is not null;
