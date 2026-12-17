create table incentive_program (
  tenant_id uuid primary key references tenant (id) on delete cascade,
  enabled boolean not null default false,
  reward_type text not null check (reward_type in ('percentage_off', 'fixed_amount_off', 'free_shipping')),
  reward_value int not null check (reward_value >= 0),
  currency_code text,
  min_order_cents int check (min_order_cents is null or min_order_cents >= 0),
  code_prefix text not null check (code_prefix ~ '^[A-Z0-9]{2,12}$'),
  expires_in_days int not null check (expires_in_days between 1 and 365),
  require_media boolean not null default false,
  disclosure_text text not null,
  updated_at timestamptz not null,
  check (
    (reward_type = 'percentage_off' and reward_value between 1 and 100 and currency_code is null)
    or (reward_type = 'fixed_amount_off' and reward_value between 1 and 10000000
        and currency_code is not null and currency_code ~ '^[A-Z]{3}$')
    or (reward_type = 'free_shipping' and reward_value = 0 and currency_code is null)
  )
);

create table incentive_issuance (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenant (id) on delete cascade,
  review_id uuid not null,
  reward_type text not null check (reward_type in ('percentage_off', 'fixed_amount_off', 'free_shipping')),
  reward_value int not null check (reward_value >= 0),
  currency_code text,
  coupon_code text,
  external_discount_id text,
  provider text not null,
  state text not null check (state in ('pending', 'issued', 'revoked', 'erased')),
  issued_at timestamptz not null,
  expires_at timestamptz not null,
  revoked_at timestamptz,
  erased_at timestamptz,
  revocation_pending boolean not null default false,
  unique (tenant_id, review_id),
  foreign key (tenant_id, review_id) references review (tenant_id, id) on delete cascade
);
create index incentive_issuance_tenant_issued on incentive_issuance (tenant_id, issued_at desc);
create index incentive_issuance_revocation_pending
  on incentive_issuance (tenant_id, erased_at)
  where revocation_pending = true;

alter table incentive_program enable row level security;
alter table incentive_program force row level security;
create policy incentive_program_tenant_isolation on incentive_program
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

alter table incentive_issuance enable row level security;
alter table incentive_issuance force row level security;
create policy incentive_issuance_tenant_isolation on incentive_issuance
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
