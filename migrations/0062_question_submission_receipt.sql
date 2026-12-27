-- Keep one client submission separate from the public question ID. Legacy posts
-- and imported questions have no receipt. Erasure keeps the opaque retry fence.
alter table product_question add column submission_digest text
  check (submission_digest is null or submission_digest ~ '^[0-9a-f]{64}$');
create unique index question_submission_receipt
  on product_question (tenant_id, submission_digest) where submission_digest is not null;
