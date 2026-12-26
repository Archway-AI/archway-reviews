-- Historic order amounts cannot be distinguished from values scaled as USD.
-- Keep old writers unverified. Only corrected writers opt in on insertion.
alter table public.checkout_cro_order_attribution
  add column amount_in_minor_units boolean not null default false;

-- Counts remain available for days with mixed or unverified order amounts.
-- Old materializations stay unverified until refreshed from the order ledger.
alter table public.checkout_cro_daily_rollup
  add column amount_in_minor_units boolean not null default false,
  alter column currency_code drop not null,
  alter column revenue_cents drop not null,
  alter column revenue_sq_sum drop not null;
