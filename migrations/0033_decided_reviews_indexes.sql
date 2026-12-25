-- Performance indexes for decided review list pagination (`decidedReviewPage`) and effective
-- decision lookups (`not exists (select 1 from decision x where x.reverts_decision_id = d.id)`).
--
-- Without a partial index on `decision.reverts_decision_id`, PostgreSQL executes a full sequential
-- scan of `decision` inside the lateral join for every decided review (~O(N^2)), tripping the 8s
-- statement_timeout on stores with >10k decided reviews.

create index if not exists decision_reverts_decision
  on public.decision (reverts_decision_id, tenant_id)
  where reverts_decision_id is not null;

create index if not exists decision_review_effective_lookup
  on public.decision (tenant_id, review_id, seq desc)
  where scope = 'review' and action <> 'revert';

create index if not exists review_tenant_decided_submitted
  on public.review (tenant_id, submitted_at desc, id desc)
  include (state, published_revision)
  where state in ('published', 'rejected', 'unpublished');
