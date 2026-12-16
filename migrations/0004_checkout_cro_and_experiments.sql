-- Unit R3: Checkout CRO live rating rollups, sticky experiment exposures, server-truthful
-- `orders/create` attribution, and daily lift rollups.
-- All new tenant tables enforce PostgreSQL 18 `FORCE ROW LEVEL SECURITY`.

-- Fast index for `<50ms` product-matched & store-wide top verified published quotes.
create index review_checkout_quote_lookup
  on review (tenant_id, state, subject_kind, product_id, app_verification_status, submitted_at desc)
  where state = 'published';

create table store_rating_summary (
  tenant_id uuid primary key references tenant (id),
  published_count int not null default 0 check (published_count >= 0),
  verified_count int not null default 0 check (verified_count >= 0),
  rating_sum int not null default 0 check (rating_sum >= 0),
  verified_rating_sum int not null default 0 check (verified_rating_sum >= 0),
  histogram int[] not null default '{0,0,0,0,0}' check (array_length(histogram, 1) = 5),
  updated_at timestamptz not null
);

alter table store_rating_summary enable row level security;
alter table store_rating_summary force row level security;
create policy store_rating_summary_tenant_isolation on store_rating_summary
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

create table checkout_cro_exposure (
  tenant_id uuid not null references tenant (id),
  experiment_id text not null,
  cart_token text not null,
  variant_key text not null,
  slot text not null,
  currency_code text not null,
  subtotal_cents bigint not null check (subtotal_cents >= 0),
  exposed_at timestamptz not null,
  primary key (tenant_id, experiment_id, cart_token)
);
create index checkout_cro_exposure_exp_variant
  on checkout_cro_exposure (tenant_id, experiment_id, variant_key, exposed_at);

alter table checkout_cro_exposure enable row level security;
alter table checkout_cro_exposure force row level security;
create policy checkout_cro_exposure_tenant_isolation on checkout_cro_exposure
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

create table checkout_cro_order_attribution (
  tenant_id uuid not null references tenant (id),
  experiment_id text not null,
  order_id text not null,
  variant_key text not null,
  cart_token text,
  currency_code text not null,
  order_total_cents bigint not null check (order_total_cents >= 0),
  attributed_at timestamptz not null,
  primary key (tenant_id, experiment_id, order_id)
);
create index checkout_cro_order_exp_variant
  on checkout_cro_order_attribution (tenant_id, experiment_id, variant_key, attributed_at);

alter table checkout_cro_order_attribution enable row level security;
alter table checkout_cro_order_attribution force row level security;
create policy checkout_cro_order_attribution_tenant_isolation on checkout_cro_order_attribution
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

create table checkout_cro_daily_rollup (
  tenant_id uuid not null references tenant (id),
  experiment_id text not null,
  variant_key text not null,
  day_utc date not null,
  currency_code text not null,
  sessions int not null default 0 check (sessions >= 0),
  orders int not null default 0 check (orders >= 0),
  revenue_cents bigint not null default 0 check (revenue_cents >= 0),
  revenue_sq_sum numeric not null default 0 check (revenue_sq_sum >= 0),
  updated_at timestamptz not null,
  primary key (tenant_id, experiment_id, variant_key, day_utc)
);

alter table checkout_cro_daily_rollup enable row level security;
alter table checkout_cro_daily_rollup force row level security;
create policy checkout_cro_daily_rollup_tenant_isolation on checkout_cro_daily_rollup
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
