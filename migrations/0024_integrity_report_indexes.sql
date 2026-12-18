-- The integrity report reads one tenant's revisions and moderation decisions by time window. At
-- 100,000 reviews it read every revision of the tenant through revision_tenant_hash and scanned
-- the whole decision table. These two indexes turn both reads into range scans.

create index review_revision_tenant_submitted
  on public.review_revision (tenant_id, submitted_at);

create index decision_tenant_at
  on public.decision (tenant_id, at);
