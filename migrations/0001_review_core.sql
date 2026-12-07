-- R1: review store and moderation core (DESIGN-reviews.md §2.2, §2.3).
-- Every table carries tenant_id and every foreign key to a review includes it, so a row can never
-- point across tenants. Timestamps come from the app's clock, not from `now()`, so a test clock
-- reaches every rule. Closed sets are enums; test/store/enums.test.ts keeps them equal to the
-- TypeScript lists.

-- Tenancy -------------------------------------------------------------------------------------

create type host_kind as enum ('shopify', 'commerce');

-- R0 extends this table (install state, tokens, the Commerce client id). R1 needs only an
-- identity and the public key that keys the read API.
create table tenant (
  id uuid primary key default gen_random_uuid(),
  host host_kind not null,
  shop_key text not null,
  public_key text not null unique,
  created_at timestamptz not null,
  unique (host, shop_key)
);

-- Policies -------------------------------------------------------------------------------------

-- A new version is the approved act for every rule run (§5.3). Versions are never edited.
create table publish_policy (
  tenant_id uuid not null references tenant (id),
  version int not null check (version >= 1),
  config jsonb not null,
  approved_by_id text not null,
  approved_by_role text not null,
  created_at timestamptz not null,
  primary key (tenant_id, version)
);

-- R2 owns the shape of `config`.
create table request_policy (
  tenant_id uuid not null references tenant (id),
  version int not null check (version >= 1),
  config jsonb not null,
  approved_by_id text not null,
  approved_by_role text not null,
  created_at timestamptz not null,
  primary key (tenant_id, version)
);

-- Reviews --------------------------------------------------------------------------------------

create type subject_kind as enum ('product', 'store');
create type publication_state as enum
  ('received', 'pending', 'published', 'rejected', 'unpublished', 'erased');
create type review_source as enum
  ('request_email', 'onsite', 'api', 'import_judgeme', 'import_okendo');
create type collection_method as enum ('post_fulfillment', 'unsolicited');
create type verification_status as enum ('verified_buyer', 'verified_reviewer', 'unverified');
create type verification_method as enum ('order_match', 'signed_link', 'email_confirm', 'none');
create type affiliation_kind as enum ('none', 'employee', 'affiliated');

create table review (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenant (id),
  subject_kind subject_kind not null,
  product_id text,
  variant_id text,
  author_customer_id text,
  author_display_name text,
  author_email_hmac text,
  author_email_key_id text,
  order_id text,
  line_item_id text,
  language text,
  source review_source not null,
  collection_method collection_method not null,
  app_verification_status verification_status not null,
  verification_method verification_method not null,
  verified_at timestamptz,
  incentive jsonb not null default '{"kind": "none", "disclosed": false}',
  affiliation affiliation_kind not null default 'none',
  state publication_state not null,
  -- Text and rating live on review_revision, so an edit can wait for a decision while the public
  -- keeps seeing published_revision.
  current_revision int not null check (current_revision >= 1),
  published_revision int,
  submitted_at timestamptz not null,
  edited_at timestamptz,
  published_at timestamptz,
  erased_at timestamptz,
  scrubbed_at timestamptz,
  -- Derived by the importer (R10). Unique per tenant.
  import_key text,
  created_at timestamptz not null,
  updated_at timestamptz not null,
  unique (tenant_id, id),
  unique (tenant_id, import_key),
  constraint review_subject_matches_product
    check ((subject_kind = 'product') = (product_id is not null)),
  constraint review_published_has_revision
    check (state <> 'published' or published_revision is not null),
  constraint review_revisions_in_order
    check (published_revision is null or published_revision <= current_revision),
  constraint review_erased_has_time check ((state = 'erased') = (erased_at is not null)),
  -- After erasure the row is a tombstone: id, product id and dates only (§9).
  constraint review_scrubbed_is_tombstone check (
    scrubbed_at is null or (
      state = 'erased'
      and author_customer_id is null and author_display_name is null
      and author_email_hmac is null and author_email_key_id is null
      and order_id is null and line_item_id is null and variant_id is null
    )
  )
);
create index review_tenant_product_state on review (tenant_id, product_id, state);
create index review_tenant_state_submitted on review (tenant_id, state, submitted_at);
create index review_tenant_customer on review (tenant_id, author_customer_id);
create index review_tenant_email on review (tenant_id, author_email_hmac);

-- Append-only: an edit is a new row. Content is nulled only by erasure, which sets a setting that
-- the guard trigger below honours.
create table review_revision (
  tenant_id uuid not null,
  review_id uuid not null,
  n int not null check (n >= 1),
  title text,
  body text,
  rating smallint check (rating between 1 and 5),
  body_hash text,
  submitted_at timestamptz not null,
  erased_at timestamptz,
  primary key (review_id, n),
  foreign key (tenant_id, review_id) references review (tenant_id, id),
  constraint revision_has_content
    check (erased_at is not null or (rating is not null and body is not null and body_hash is not null)),
  constraint revision_erased_has_none
    check (erased_at is null or (title is null and body is null and rating is null and body_hash is null))
);
create index revision_tenant_hash on review_revision (tenant_id, body_hash);

create table review_external_ref (
  tenant_id uuid not null,
  review_id uuid not null,
  source text not null,
  source_id text not null,
  primary key (review_id, source, source_id),
  foreign key (tenant_id, review_id) references review (tenant_id, id),
  unique (tenant_id, source, source_id)
);

-- Screening (machine 2) ------------------------------------------------------------------------

create type screening_state as enum ('not_run', 'clean', 'flagged', 'not_applicable');
create type flag_check as enum ('profanity', 'personal_info', 'spam_links', 'duplicate');
create type flag_status as enum ('open', 'cleared', 'upheld');

-- A revision with no row here is `not_run`.
create table screening_result (
  tenant_id uuid not null,
  review_id uuid not null,
  revision_n int not null,
  state screening_state not null check (state <> 'not_run'),
  at timestamptz not null,
  primary key (review_id, revision_n),
  foreign key (tenant_id, review_id) references review (tenant_id, id),
  foreign key (review_id, revision_n) references review_revision (review_id, n)
);

create table screening_flag (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  review_id uuid not null,
  revision_n int not null,
  check_kind flag_check not null,
  span text,
  status flag_status not null default 'open',
  resolved_by text,
  resolved_at timestamptz,
  created_at timestamptz not null,
  foreign key (tenant_id, review_id) references review (tenant_id, id),
  foreign key (review_id, revision_n) references review_revision (review_id, n),
  check ((status = 'open') = (resolved_at is null))
);
create index flag_review on screening_flag (review_id, revision_n);

-- Decisions (machine 1's log) -------------------------------------------------------------------

create type rejection_reason as enum (
  'personal_info', 'abusive_or_obscene', 'unrelated', 'spam_or_advertising',
  'fake', 'confidential', 'discriminatory'
);
create type decision_action as enum ('publish', 'reject', 'unpublish', 'revert');
create type decision_scope as enum ('review', 'revision');
create type decision_actor_kind as enum ('person', 'rule', 'import');
create type rule_name as enum ('deadline', 'auto_publish');

-- Append-only. The effective decision is the latest one not reverted. Rules, structurally:
-- a reject or unpublish has a closed reason and evidence, a revert names the decision it undoes,
-- a rule decision names the rule and the policy version.
create table decision (
  seq bigint generated always as identity,
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  review_id uuid not null,
  revision_n int not null,
  scope decision_scope not null,
  action decision_action not null,
  reason_code rejection_reason,
  evidence jsonb,
  actor_kind decision_actor_kind not null,
  actor_id text,
  actor_role text,
  rule rule_name,
  policy_version int,
  state_before publication_state not null,
  state_after publication_state not null,
  reverts_decision_id uuid references decision (id),
  command_id text not null,
  at timestamptz not null,
  unique (tenant_id, command_id),
  foreign key (tenant_id, review_id) references review (tenant_id, id),
  foreign key (tenant_id, policy_version) references publish_policy (tenant_id, version),
  constraint decision_reason_required
    check ((action in ('reject', 'unpublish')) = (reason_code is not null)),
  constraint decision_evidence_required
    check ((action in ('reject', 'unpublish')) = (evidence is not null)),
  constraint decision_revert_names_target check ((action = 'revert') = (reverts_decision_id is not null)),
  constraint decision_actor_shape check (
    (actor_kind = 'person' and actor_id is not null and rule is null and policy_version is null)
    or (actor_kind = 'rule' and rule is not null and policy_version is not null and actor_id is null)
    or (actor_kind = 'import' and rule is null)
  ),
  constraint decision_revision_scope check (scope = 'review' or action in ('publish', 'reject'))
);
create index decision_review on decision (review_id, seq);
create index decision_tenant_seq on decision (tenant_id, seq);

-- Feed inclusion (machine 3) ---------------------------------------------------------------------

create type feed_state as enum ('not_sent', 'sent', 'sent_as_spam', 'withdrawn');

-- Product reviews only. `is_spam` is not a column: it is `state = 'sent_as_spam'`.
create table feed_entry (
  review_id uuid primary key,
  tenant_id uuid not null,
  state feed_state not null default 'not_sent',
  last_feed_id text,
  updated_at timestamptz not null,
  foreign key (tenant_id, review_id) references review (tenant_id, id)
);

-- Replies, media -----------------------------------------------------------------------------

-- R8 writes replies; R1 holds the table so the public API can filter on `shown_on_site`.
create table reply (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  review_id uuid not null,
  shown_on_site boolean not null,
  emailed boolean not null,
  body text not null,
  author_id text not null,
  posted_at timestamptz not null,
  edited_at timestamptz,
  foreign key (tenant_id, review_id) references review (tenant_id, id)
);
create index reply_review on reply (review_id);

create type media_kind as enum ('image', 'video');
create type media_status as enum ('pending', 'published', 'rejected');

create table review_media (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  review_id uuid not null,
  kind media_kind not null,
  storage_key text not null,
  status media_status not null default 'pending',
  width int,
  height int,
  foreign key (tenant_id, review_id) references review (tenant_id, id)
);
create index media_review on review_media (review_id);

-- Removal outbox (§2.5) -------------------------------------------------------------------------

create type outbox_kind as enum
  ('rewrite_widget_metafield', 'sync_rating', 'purge_cdn', 'revalidate_storefront');

-- Written in the same transaction as the change it propagates. R6 consumes it.
create table outbox (
  id bigint generated always as identity primary key,
  tenant_id uuid not null,
  review_id uuid not null,
  kind outbox_kind not null,
  product_id text,
  cause text not null,
  payload jsonb not null,
  created_at timestamptz not null,
  done_at timestamptz,
  attempts int not null default 0,
  foreign key (tenant_id, review_id) references review (tenant_id, id)
);
create index outbox_open on outbox (tenant_id, id) where done_at is null;

-- Entities for later units (columns follow §2.2; each unit may extend them) -------------------

create type request_state as enum (
  'waiting_for_trigger', 'scheduled', 'sent', 'submitted', 'bounced', 'complained', 'not_requested'
);
create type request_exit_reason as enum (
  'no_consent', 'suppressed', 'recent_request', 'already_reviewed', 'no_email',
  'product_excluded', 'no_engagement', 'order_cancelled', 'test_order', 'paused', 'send_failed'
);
create type request_step as enum ('first', 'reminder');

-- R2.
create table request (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenant (id),
  order_id text not null,
  line_item_ids text[] not null default '{}',
  policy_version int,
  step request_step not null,
  state request_state not null,
  exit_reason request_exit_reason,
  scheduled_at timestamptz,
  sent_at timestamptz,
  delivered_at timestamptz,
  opened_at timestamptz,
  clicked_at timestamptz,
  submitted_at timestamptz,
  bounced_at timestamptz,
  foreign key (tenant_id, policy_version) references request_policy (tenant_id, version),
  unique (tenant_id, order_id, step),
  constraint request_exit_reason_iff_not_requested
    check ((state = 'not_requested') = (exit_reason is not null))
);

create type suppression_reason as enum ('unsubscribe', 'bounce', 'complaint', 'host_consent');

-- R2.
create table suppression (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenant (id),
  email_hmac text,
  email_key_id text,
  customer_id text,
  reason suppression_reason not null,
  at timestamptz not null,
  check (email_hmac is not null or customer_id is not null)
);
create index suppression_email on suppression (tenant_id, email_hmac);
create index suppression_customer on suppression (tenant_id, customer_id);

-- R6. Published product reviews only.
create table product_rating_summary (
  tenant_id uuid not null references tenant (id),
  product_id text not null,
  variant_id text,
  average numeric(4, 3) not null,
  count int not null check (count >= 0),
  histogram int[] not null check (array_length(histogram, 1) = 5),
  computed_at timestamptz not null,
  synced_value text,
  synced_at timestamptz
);
-- v1 writes the product level only, where variant_id is null.
create unique index summary_product_level on product_rating_summary (tenant_id, product_id)
  where variant_id is null;

-- R9.
create table escalation (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  review_id uuid not null,
  revision int not null,
  trigger text not null,
  idempotency_key text not null,
  cx_case_id text,
  created_at timestamptz not null,
  foreign key (tenant_id, review_id) references review (tenant_id, id),
  unique (tenant_id, idempotency_key)
);

create type import_batch_status as enum ('running', 'failed', 'completed');

-- R10. A file hash is refused only against a completed batch (§7.2), so only a completed batch
-- is unique on it.
create table import_batch (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenant (id),
  source text not null,
  file_hash text not null,
  status import_batch_status not null,
  counts jsonb not null default '{}',
  unmapped jsonb not null default '[]',
  created_at timestamptz not null,
  finished_at timestamptz
);
create unique index import_batch_completed_file on import_batch (tenant_id, file_hash)
  where status = 'completed';

-- R10. A queue item, not a decision.
create table remoderation_item (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  review_id uuid not null,
  import_batch_id uuid not null references import_batch (id),
  source_status_before text not null,
  source_status_after text not null,
  created_at timestamptz not null,
  resolved_at timestamptz,
  foreign key (tenant_id, review_id) references review (tenant_id, id)
);

-- Append-only guards -------------------------------------------------------------------------------

-- decision and review_revision are never deleted, and never updated, except by erasure, which
-- scrubs text inside a transaction that sets reviews.erasing.
create function reviews_append_only() returns trigger language plpgsql as $$
begin
  if tg_op = 'UPDATE' and current_setting('reviews.erasing', true) = 'on' then
    return new;
  end if;
  raise exception '% is append-only', tg_table_name using errcode = '55000';
end;
$$;

create trigger decision_append_only before update or delete on decision
  for each row execute function reviews_append_only();
create trigger revision_append_only before update or delete on review_revision
  for each row execute function reviews_append_only();
