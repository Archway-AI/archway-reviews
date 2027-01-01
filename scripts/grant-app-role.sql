-- Grants for the application role, reviews_app. Run as the owner after every `pnpm migrate`.
-- Safe to repeat. Create the role before the first migration (docs/pilot-cutover-runbook.md).
do $$
declare
  t text;
begin
  -- Every tenant table, sampling_campaign and sampling_recipient included, relies on FORCE row
  -- level security. A role that bypasses it would read every tenant, so refuse to grant to one.
  if exists (
    select 1 from pg_roles where rolname = 'reviews_app' and (rolsuper or rolbypassrls)
  ) then
    raise exception 'reviews_app must be NOSUPERUSER NOBYPASSRLS';
  end if;
  execute format('grant connect on database %I to reviews_app', current_database());
  -- Block pg_temp object creation by PUBLIC and the runtime role alongside pinned SECURITY DEFINER
  -- search_path settings.
  execute format('revoke temporary on database %I from public', current_database());
  execute format('revoke temporary on database %I from reviews_app', current_database());
  grant usage on schema public to reviews_app;
  grant usage, select on all sequences in schema public to reviews_app;
  grant select, insert, update on all tables in schema public to reviews_app;
  -- Truncate skips row level security and row triggers. This repairs a blanket `grant all`.
  revoke truncate, references, trigger on all tables in schema public from reviews_app;
  -- Delete is withheld from every table the app must never drop a row from: the tenant, the review
  -- and its append-only history, the versioned policies and profile, the erasure tombstones, the
  -- provider video cleanup queue and the affiliation record. The revokes repair a database that
  -- had a blanket grant.
  -- The 0043 ecosystem tables (integration_connector, integration_delivery and
  -- shopify_flow_action_run) keep delete on purpose: Studio removes a connector, a failed Flow
  -- action releases its claim, and shop/redact clears all three.
  for t in
    select tablename from pg_tables
    where schemaname = 'public'
      and tablename not in (
        'config_apply_receipt',
        'tenant',
        'review',
        'decision',
        'review_revision',
        'publish_policy',
        'request_policy',
        'tenant_profile_revision',
        'erasure_tombstone',
        'review_media_video_cleanup',
        'review_affiliation_change',
        'review_affiliation_command',
        'email_opt_out_inbox',
        'schema_migrations'
      )
  loop
    execute format('grant delete on public.%I to reviews_app', t);
  end loop;
  revoke delete on
    public.tenant, public.review, public.decision, public.review_revision,
    public.review_media_video_cleanup, public.review_affiliation_change
    from reviews_app;
  -- Cached AI review translations and their claim leases (`review_translation`,
  -- `review_translation_lease`, migration 0041) keep the default select, insert, update and
  -- delete: review erasure, lease release and `shop/redact` must be able to delete them.
  grant select, insert, update, delete on public.review_translation, public.review_translation_lease
    to reviews_app;
  -- The 0043 ecosystem tables, granted in full as migration 0043 does (see the note above).
  grant select, insert, update, delete on
    public.integration_connector, public.integration_delivery, public.shopify_flow_action_run
    to reviews_app;
  -- Strictly append-only tables take inserts and reads only.
  revoke update, delete on
    public.config_apply_receipt, public.email_opt_out_inbox, public.publish_policy, public.request_policy,
    public.tenant_profile_revision, public.erasure_tombstone, public.review_affiliation_command
    from reviews_app;
  -- Only shop redaction can remove erased-order key labels and their dependent markers.
  revoke update on public.review_erased_order_key from reviews_app;
  revoke update, delete on public.review_erased_order_reward from reviews_app;
  -- Additional coupon receipts leave with their issuance. Only retry state can change.
  revoke update, delete on public.incentive_additional_receipt from reviews_app;
  grant update (revoked_at, revocation_pending, revocation_attempts, revocation_next_attempt_at)
    on public.incentive_additional_receipt to reviews_app;
  -- Attempt identities are immutable until erasure.
  revoke update on public.collection_command, public.reply_command, public.import_reply_restriction from reviews_app;
  grant update (email_status) on public.reply_command to reviews_app;
  grant execute on function public.import_reply_reference(uuid,text,text),
    public.import_reply_permission(bytea,text,text,bytea) to reviews_app;
  -- A shopper report and its threshold alert are never rewritten. Erasure deletes them.
  revoke update on public.review_abuse_report, public.review_abuse_alert from reviews_app;
  -- Sampling campaigns and rosters (migration 0044): retention, `customers/redact` and
  -- `shop/redact` delete their rows.
  grant select, insert, update, delete on public.sampling_campaign, public.sampling_recipient
    to reviews_app;
  -- Durable customer redaction jobs and pre-upload media intents (migration 0045): lifecycle
  -- workers reconcile, complete and delete their rows.
  grant select, insert, update, delete on
    public.customer_redaction_job, public.media_upload_intent
    to reviews_app;
  -- SMS opt-outs and send records. Delete exists only for shop/redact (and a redacted customer's
  -- send records); an opt-out row is never deleted while the tenant lives.
  grant select, insert, update, delete on public.sms_suppression, public.sms_send_idempotency
    to reviews_app;
  -- An attributed order is written once per order id and never changed. The app keeps delete for
  -- the retention sweep and `shop/redact`.
  revoke update on public.review_attributed_order from reviews_app;
  -- The rollup watermark (migration 0042) moves on every refresh; `shop/redact` deletes it.
  grant select, insert, update, delete on public.attribution_rollup_state to reviews_app;
  -- The migration ledger belongs to the owner. The app may read it and must never rewrite it.
  revoke insert, update, delete on public.schema_migrations from reviews_app;
  -- Migration 0071: GDPR export, on-site verification and SMS credential rows are deleted by
  -- expiry sweeps and `shop/redact`. Replay nonces have no policy, so the app reaches them only
  -- through their SECURITY DEFINER helpers. Before 0071 has run (an upgrade rehearsal grants
  -- first), 0071 grants these itself.
  if to_regclass('public.api_replay_nonce') is not null then
    grant select, insert, update, delete on
      public.customer_data_request_export, public.review_onsite_verification,
      public.tenant_sms_credential
      to reviews_app;
    grant execute on function
      public.claim_api_replay_nonce(text, bytea, timestamptz, timestamptz),
      public.prune_api_replay_nonces(timestamptz, integer),
      public.lookup_onsite_verification_tenant(bytea)
      to reviews_app;
  end if;
  -- Migration 0074: the out-of-order host order webhook buffer is a working queue, granted in
  -- full so `shop/redact` can clear it. Before 0074 has run, 0074 grants this itself.
  if to_regclass('public.pending_host_order_event') is not null then
    grant select, insert, update, delete on public.pending_host_order_event to reviews_app;
  end if;
  -- Migration 0075: the widget-config refresh job and the Shopify Flow delivery outbox are working
  -- queues, granted in full so `shop/redact` can clear them. Before 0075 has run, 0075 grants these
  -- itself.
  if to_regclass('public.widget_refresh_job') is not null then
    grant select, insert, update, delete on public.widget_refresh_job to reviews_app;
  end if;
  if to_regclass('public.shopify_flow_delivery') is not null then
    grant select, insert, update, delete on public.shopify_flow_delivery to reviews_app;
  end if;
  -- The tenant lookups that run before a tenant is known, and the share lookup that the review
  -- read policy calls.
  grant execute on function
    public.resolve_feed_token(text, text, timestamptz),
    public.resolve_installed_commerce_tenant(text, uuid),
    public.resolve_installed_shopify_tenant(text),
    public.resolve_shopify_tenant_by_identity(text, text),
    public.resolve_video_asset_tenant(text, text),
    public.shared_readable_products()
    to reviews_app;
  -- The one-statement hot reads, tenant scope helper, and cold-cart variant assignment. Each is
  -- SECURITY INVOKER: it runs as reviews_app under FORCE row level security.
  grant execute on function
    public.archway_tenant_id(),
    public.fetch_product_page_bundle(uuid, text, timestamptz, uuid, int),
    public.fetch_product_page_bundle(uuid, text, timestamptz, uuid, int, text),
    public.product_feeding_groups(uuid, text),
    public.fetch_product_group_rollup(uuid, text),
    public.fetch_shared_product_reviews(uuid, text, int, int),
    public.fetch_published_questions(uuid, text, int, int),
    public.checkout_cro_top_quote(uuid, text[], boolean, int),
    public.checkout_cro_top_quote_verified_4(uuid, text[]),
    public.checkout_cro_top_quote_verified_5(uuid, text[]),
    public.checkout_cro_top_quote_any_4(uuid, text[]),
    public.checkout_cro_top_quote_any_5(uuid, text[]),
    public.read_checkout_cro_bundle(uuid, text, text[]),
    public.read_shopify_checkout_cro_bundle(text, text, text[]),
    public.assign_checkout_cro_variant(uuid, text, text, text, text, text[], text, text, bigint, timestamptz, bigint, text, uuid[], int[])
    to reviews_app;
end $$;
