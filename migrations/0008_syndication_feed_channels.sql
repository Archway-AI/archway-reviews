-- Unit R6: PowerReviews & Yotpo import sources, per-channel rotating syndication feed tokens
-- (Google v2.4, Meta Commerce, TikTok Shop, retail network syndication XML) and export receipts.
-- Every new tenant table enforces `FORCE ROW LEVEL SECURITY`.

alter type review_source add value if not exists 'import_powerreviews';
alter type review_source add value if not exists 'import_yotpo';

-- Existing tokens (and tokens written by the Google v2.4 service) stay on the Google channel.
alter table feed_token add column if not exists channel text not null default 'google_v2_4'
  check (channel in ('google_v2_4', 'meta_commerce', 'tiktok_shop', 'retail_syndication'));
create index if not exists feed_token_tenant_channel on feed_token (tenant_id, channel, created_at desc);

create table syndication_export_log (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenant (id),
  channel text not null
    check (channel in ('google_v2_4', 'meta_commerce', 'tiktok_shop', 'retail_syndication')),
  review_count int not null check (review_count >= 0),
  exported_at timestamptz not null
);
create index syndication_export_log_tenant_channel
  on syndication_export_log (tenant_id, channel, exported_at desc);

alter table syndication_export_log enable row level security;
alter table syndication_export_log force row level security;
create policy syndication_export_log_tenant_isolation on syndication_export_log
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
