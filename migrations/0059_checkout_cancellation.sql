-- Keep the exposure link for customer erasure after cancelling an order.
alter table public.checkout_cro_order_attribution
  add column cancelled_at timestamptz;

create index checkout_cro_by_order
  on public.checkout_cro_order_attribution (tenant_id, order_id);
