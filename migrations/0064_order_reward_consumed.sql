-- A linked issuance counts until final erasure. The erasure transaction then
-- transfers that fact to the existing order without keeping a review or buyer ID.
alter table review_request_order
  add column review_reward_consumed boolean not null default false;
