-- A delivery is a `snapshot` a caller queued or a `removal` the system queued after an erasure or
-- `shop/redact`. The kind is part of the idempotency key, so a caller's batch key can never stand
-- in for, or block, a removal. A removal names the erased reviews it covers in `removed_review_ids`,
-- fixed when it is queued, so a later page size or erasure cannot shift what a batch removes. The
-- array is empty only for a PowerReviews `shop-redact` batch, which is an empty snapshot.
--
-- A target carries a dispatch lease so only one worker renders and sends for it at a time. Without
-- it a snapshot rendered before an erasure could reach the partner after that erasure's removal.

alter table public.retail_syndication_delivery
  add column delivery_kind text not null default 'snapshot'
    check (delivery_kind in ('snapshot', 'removal')),
  add column removed_review_ids uuid[],
  add constraint retail_syndication_delivery_removed_review_ids
    check ((delivery_kind = 'removal') = (removed_review_ids is not null)),
  drop constraint retail_syndication_delivery_tenant_id_target_id_batch_key_key,
  add constraint retail_syndication_delivery_batch
    unique (tenant_id, target_id, delivery_kind, batch_key);

alter table public.retail_syndication_target
  add column dispatch_lease_until timestamptz,
  add column dispatch_lease_token uuid,
  add constraint retail_syndication_target_dispatch_lease
    check ((dispatch_lease_until is null) = (dispatch_lease_token is null));
