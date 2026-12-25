-- Wave 2-B: AI topics with smart filter chips, automatic AI summary refresh, and review-influenced
-- revenue attribution.
--
-- Every table here holds one tenant's rows only: FORCE row level security with the same tenant
-- policy as the rest of the schema, `on delete cascade` from `tenant`, and `shop/redact` deletes
-- each one (`processTenantRedaction`). No table stores shopper PII: sessions and carts are kept
-- only as tenant-scoped HMAC-SHA256 hex digests, never the raw token.

-- Up to 12 topics per product. The server counts mentions and derives the sentiment from the
-- star ratings of the published reviews that mention the topic, so a model can never hide or
-- soften a negative topic. A topic set is shown only while `input_hash` matches the published
-- reviews, the same freshness rule as `product_ai_summary`.
create table public.product_ai_topic (
  tenant_id uuid not null references public.tenant (id) on delete cascade,
  product_id text not null,
  slug text not null check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and length(slug) <= 48),
  label text not null check (length(label) between 2 and 48),
  sentiment text not null check (sentiment in ('positive', 'mixed', 'negative')),
  mention_count int not null check (mention_count >= 1),
  positive_count int not null check (positive_count >= 0),
  critical_count int not null check (critical_count >= 0),
  keywords text[] not null check (cardinality(keywords) between 1 and 8),
  sample_review_ids uuid[] not null default '{}' check (cardinality(sample_review_ids) <= 5),
  position smallint not null check (position between 0 and 11),
  source text not null check (source in ('model', 'keywords')),
  input_hash text not null,
  generation_seq bigint not null,
  generated_at timestamptz not null,
  primary key (tenant_id, product_id, slug),
  unique (tenant_id, product_id, position),
  check (positive_count + critical_count = mention_count)
);

-- What the background refresh last did for a product. It keeps the worker from rereading the
-- model for a product whose reviews did not change, and holds the cooldown and failure backoff.
-- `topics_generation_seq` comes from `product_ai_summary_generation_seq`: a topic set replaces the
-- stored one only when its number is higher, so an older run that finishes last cannot win.
create table public.product_ai_refresh_state (
  tenant_id uuid not null references public.tenant (id) on delete cascade,
  product_id text not null,
  topics_input_hash text,
  topics_generation_seq bigint not null default 0,
  published_count int not null default 0 check (published_count >= 0),
  attempted_at timestamptz not null,
  refreshed_at timestamptz,
  next_attempt_at timestamptz not null,
  failure_count int not null default 0 check (failure_count >= 0),
  primary key (tenant_id, product_id)
);
create index product_ai_refresh_due on public.product_ai_refresh_state (tenant_id, next_attempt_at);
-- Finds the products whose reviews changed since the last refresh pass.
create index if not exists review_product_updated
  on public.review (tenant_id, updated_at)
  where subject_kind = 'product';

-- One row per session, product, kind and UTC day. Repeats only raise `event_count`, so a session
-- cannot grow the table without bound. Rows older than the attribution retention are deleted.
create table public.review_engagement_event (
  tenant_id uuid not null references public.tenant (id) on delete cascade,
  day date not null,
  session_token_hash text not null check (session_token_hash ~ '^[0-9a-f]{64}$'),
  product_id text not null check (length(product_id) between 1 and 255),
  kind text not null check (
    kind in ('widget_viewed', 'filter_used', 'media_opened', 'qa_viewed', 'review_clicked')
  ),
  cart_token_hash text check (cart_token_hash ~ '^[0-9a-f]{64}$'),
  event_count int not null default 1 check (event_count between 1 and 1000),
  first_at timestamptz not null,
  last_at timestamptz not null,
  received_at timestamptz not null,
  primary key (tenant_id, day, session_token_hash, product_id, kind)
);
create index review_engagement_session
  on public.review_engagement_event (tenant_id, session_token_hash, last_at);
create index review_engagement_cart
  on public.review_engagement_event (tenant_id, cart_token_hash, last_at)
  where cart_token_hash is not null;
create index review_engagement_received
  on public.review_engagement_event (tenant_id, received_at);

-- One row per order matched to an engaged session. The primary key makes `orders/create` and
-- `orders/paid` deliveries of one order count once. `influenced` is true only when the session
-- interacted (not just viewed) with a product in the order. The revenue counts only the line
-- items of those products, so an attributed order never claims the whole basket.
create table public.review_attributed_order (
  tenant_id uuid not null references public.tenant (id) on delete cascade,
  order_id text not null check (length(order_id) between 1 and 255),
  ordered_at timestamptz not null,
  matched_by text not null check (matched_by in ('session_attribute', 'cart_token')),
  influenced boolean not null,
  influenced_revenue_cents bigint not null check (influenced_revenue_cents >= 0),
  currency_code text not null check (currency_code ~ '^[A-Z]{3}$'),
  product_ids text[] not null,
  attributed_at timestamptz not null,
  primary key (tenant_id, order_id)
);
create index review_attributed_order_at
  on public.review_attributed_order (tenant_id, attributed_at);

-- Per UTC day. Session counts are distinct per day, so a session active on two days counts
-- twice in a multi-day sum: the conversion rate it feeds can only read low, never high.
create table public.review_attribution_daily_rollup (
  tenant_id uuid not null references public.tenant (id) on delete cascade,
  day date not null,
  widget_views int not null default 0 check (widget_views >= 0),
  viewing_sessions int not null default 0 check (viewing_sessions >= 0),
  interacting_sessions int not null default 0 check (interacting_sessions >= 0),
  filter_uses int not null default 0 check (filter_uses >= 0),
  media_opens int not null default 0 check (media_opens >= 0),
  qa_views int not null default 0 check (qa_views >= 0),
  review_clicks int not null default 0 check (review_clicks >= 0),
  influenced_orders int not null default 0 check (influenced_orders >= 0),
  view_only_orders int not null default 0 check (view_only_orders >= 0),
  -- Currency code to cents, for influenced orders only.
  influenced_revenue jsonb not null default '{}'::jsonb check (jsonb_typeof(influenced_revenue) = 'object'),
  refreshed_at timestamptz not null,
  primary key (tenant_id, day)
);

-- How far the rollup refresh has read a tenant's raw rows. Every engagement row received, and
-- every order attributed, at or before `watermark_at` is counted in its day's rollup, so a pass
-- reads only rows stamped after it. The scans use review_engagement_received and
-- review_attributed_order_at. A pass that stops at its day cap leaves the watermark where it was.
create table if not exists public.attribution_rollup_state (
  tenant_id uuid primary key references public.tenant (id) on delete cascade,
  watermark_at timestamptz not null,
  updated_at timestamptz not null default now()
);

do $$
declare
  t text;
begin
  foreach t in array array[
    'product_ai_topic',
    'product_ai_refresh_state',
    'review_engagement_event',
    'review_attributed_order',
    'review_attribution_daily_rollup',
    'attribution_rollup_state'
  ]
  loop
    execute format('alter table public.%I enable row level security', t);
    execute format('alter table public.%I force row level security', t);
    execute format(
      'create policy %I on public.%I
         using (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid)
         with check (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid)',
      t || '_tenant_isolation',
      t
    );
  end loop;
end;
$$;

-- The same grants as scripts/grant-app-role.sql, so a database migrated without rerunning that
-- script still lets the app use these tables. An attributed order is written once per order id
-- and never changed: the app keeps delete for the retention sweep, `orders/cancelled`,
-- `customers/redact` and `shop/redact`, never update.
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'reviews_app') then
    grant select, insert, update, delete on
      public.product_ai_topic, public.product_ai_refresh_state,
      public.review_engagement_event, public.review_attribution_daily_rollup,
      public.attribution_rollup_state
      to reviews_app;
    grant select, insert, delete on public.review_attributed_order to reviews_app;
    revoke update on public.review_attributed_order from reviews_app;
  end if;
end;
$$;
