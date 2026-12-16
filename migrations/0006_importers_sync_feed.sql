-- Unit R4: Trustpilot import source enum value, rotating Google feed path tokens (7-day grace),
-- and host rating sync receipts. All new tenant tables enforce PG18 `FORCE ROW LEVEL SECURITY`.

alter type review_source add value if not exists 'import_trustpilot';

create table feed_token (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenant (id),
  token_hash text not null unique,
  created_at timestamptz not null,
  expires_at timestamptz
);
create index feed_token_tenant on feed_token (tenant_id, created_at desc);

alter table feed_token enable row level security;
alter table feed_token force row level security;
create policy feed_token_tenant_isolation on feed_token
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

create table rating_sync_log (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenant (id),
  product_id text not null,
  host host_kind not null,
  rating_json text not null,
  rating_count int not null check (rating_count >= 0),
  compare_digest text,
  synced_at timestamptz not null
);
create index rating_sync_log_tenant_product on rating_sync_log (tenant_id, product_id, synced_at desc);

alter table rating_sync_log enable row level security;
alter table rating_sync_log force row level security;
create policy rating_sync_log_tenant_isolation on rating_sync_log
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
