-- Wave 2A / 2C / 2E / 3A PostgreSQL 18 tenant-scope helper, InitPlan RLS policy
-- consolidation, and table catalog comments.
--
-- Binding Astra 6.3 rules enforced here:
-- 1. `public.archway_tenant_id()` reads BOTH canonical `app.workspace_id` and legacy
--    `app.tenant_id` with STRICT conflict rejection (NO silent COALESCE):
--    - Both missing/empty -> NULL (fail-closed)
--    - Malformed non-empty UUID in either setting -> 22P02
--    - One populated -> returns UUID
--    - Both equal -> returns UUID
--    - Conflicting (`app.workspace_id <> app.tenant_id`) -> 22023
-- 2. All standard UUID tenant-scoped RLS policies are rewritten in-place to
--    `(SELECT public.archway_tenant_id())` (PG18 InitPlan, zero duplicate permissive policies).
-- 3. Specialized authorization predicates (`0009` workflow_runs/steps/signals worker opt-in,
--    `0017` host_token_custody grant isolation, `0023` host_webhook_delivery/replay tenant-key
--    isolation) and distinct `tenant_id` vs host `workspace_id` columns in
--    `0020_email_opt_out_inbox.sql` remain intact.

SET LOCAL lock_timeout = '5s';

-- 1. Strict dual-GUC tenant scope helper ----------------------------------------------------------

CREATE OR REPLACE FUNCTION public.archway_tenant_id()
RETURNS pg_catalog.uuid
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
PARALLEL RESTRICTED
SET search_path = pg_catalog
AS $$
DECLARE
  v_workspace_raw pg_catalog.text := NULLIF(pg_catalog.current_setting('app.workspace_id', true), '');
  v_tenant_raw pg_catalog.text := NULLIF(pg_catalog.current_setting('app.tenant_id', true), '');
  v_workspace pg_catalog.uuid;
  v_tenant pg_catalog.uuid;
BEGIN
  IF v_workspace_raw IS NULL AND v_tenant_raw IS NULL THEN
    RETURN NULL;
  END IF;
  IF v_workspace_raw IS NOT NULL THEN
    v_workspace := v_workspace_raw::pg_catalog.uuid;
  END IF;
  IF v_tenant_raw IS NOT NULL THEN
    v_tenant := v_tenant_raw::pg_catalog.uuid;
  END IF;
  IF v_workspace IS NOT NULL AND v_tenant IS NOT NULL AND v_workspace <> v_tenant THEN
    RAISE EXCEPTION 'conflicting tenant scope GUCs'
      USING ERRCODE = '22023';
  END IF;
  RETURN COALESCE(v_workspace, v_tenant);
END;
$$;

COMMENT ON FUNCTION public.archway_tenant_id() IS
  'Fail-closed PG18 tenant scope helper reading app.workspace_id and legacy app.tenant_id; rejects conflicting GUCs with 22023 and malformed UUIDs with 22P02.';

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles WHERE rolname OPERATOR(pg_catalog.=) 'reviews_app'::name
  ) THEN
    GRANT EXECUTE ON FUNCTION public.archway_tenant_id() TO reviews_app;
  END IF;
END;
$$;

-- 2. Update helper-consuming functions to read public.archway_tenant_id() -------------------------

CREATE OR REPLACE FUNCTION public.shared_readable_products()
RETURNS TABLE (owner_tenant_id uuid, product_id text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET row_security = off
AS $$
  SELECT m.tenant_id, m.product_id
  FROM public.product_review_group_share s
  JOIN public.tenant ot
    ON ot.id OPERATOR(pg_catalog.=) s.owner_tenant_id
   AND ot.uninstalled_at IS NULL
   AND ot.redact_requested_at IS NULL
   AND ot.redacted_at IS NULL
  JOIN public.product_review_group_member m
    ON m.tenant_id OPERATOR(pg_catalog.=) s.owner_tenant_id
   AND m.group_id OPERATOR(pg_catalog.=) s.group_id
  WHERE s.target_tenant_id OPERATOR(pg_catalog.=) (SELECT public.archway_tenant_id())
    AND s.status OPERATOR(pg_catalog.=) 'accepted'::text;
$$;

REVOKE ALL ON FUNCTION public.shared_readable_products() FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles WHERE rolname OPERATOR(pg_catalog.=) 'reviews_app'::name
  ) THEN
    GRANT EXECUTE ON FUNCTION public.shared_readable_products() TO reviews_app;
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.product_review_group_share_guard_update()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  caller_tenant uuid := public.archway_tenant_id();
BEGIN
  IF new.id IS DISTINCT FROM old.id
     OR new.owner_tenant_id IS DISTINCT FROM old.owner_tenant_id
     OR new.group_id IS DISTINCT FROM old.group_id
     OR new.target_tenant_id IS DISTINCT FROM old.target_tenant_id
     OR new.target_product_id IS DISTINCT FROM old.target_product_id
     OR new.created_at IS DISTINCT FROM old.created_at
  THEN
    RAISE EXCEPTION 'product review group share scope is immutable' USING ERRCODE = '42501';
  END IF;

  IF old.status = 'revoked' AND new.status IS DISTINCT FROM 'revoked' THEN
    RAISE EXCEPTION 'a revoked share cannot be reopened' USING ERRCODE = '42501';
  END IF;

  IF caller_tenant IS NOT NULL AND caller_tenant = old.owner_tenant_id THEN
    IF new.status = 'accepted' AND old.status IS DISTINCT FROM 'accepted' THEN
      RAISE EXCEPTION 'only share target may accept a share' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN new;
END;
$$;

-- 3. Rewrite standard tenant-isolation RLS policies in-place to (SELECT public.archway_tenant_id())
--    Specialized 0009 (workflow_runs/steps/signals), 0017 (host_token_custody), and 0023
--    (host_webhook_delivery/replay) policies are intentionally untouched.

DO $$
DECLARE
  rec record;
BEGIN
  -- 3a. Standard FOR ALL tenant_id isolation policies (83 tables).
  FOR rec IN
    SELECT * FROM (VALUES
      ('attribution_rollup_state', 'attribution_rollup_state_tenant_isolation'),
      ('checkout_cro_daily_rollup', 'checkout_cro_daily_rollup_tenant_isolation'),
      ('checkout_cro_exposure', 'checkout_cro_exposure_tenant_isolation'),
      ('checkout_cro_order_attribution', 'checkout_cro_order_attribution_tenant_isolation'),
      ('collection_command', 'tenant_scope'),
      ('collection_submit_rate', 'collection_submit_rate_tenant_isolation'),
      ('config_apply_receipt', 'config_apply_receipt_tenant_isolation'),
      ('custom_question_definition', 'custom_question_definition_tenant_isolation'),
      ('customer_redaction_job', 'customer_redaction_job_tenant_isolation'),
      ('decision', 'decision_tenant_isolation'),
      ('email_opt_out_inbox', 'email_opt_out_inbox_tenant'),
      ('escalation', 'escalation_tenant_isolation'),
      ('feed_entry', 'feed_entry_tenant_isolation'),
      ('feed_token', 'feed_token_tenant_isolation'),
      ('host_install', 'host_install_tenant_isolation'),
      ('import_batch', 'import_batch_tenant_isolation'),
      ('import_preview', 'tenant_scope'),
      ('incentive_additional_receipt', 'incentive_additional_receipt_tenant'),
      ('incentive_issuance', 'incentive_issuance_tenant_isolation'),
      ('incentive_program', 'incentive_program_tenant_isolation'),
      ('integration_connector', 'integration_connector_tenant_isolation'),
      ('integration_delivery', 'integration_delivery_tenant_isolation'),
      ('mail_feedback_dedupe', 'mail_feedback_dedupe_tenant_isolation'),
      ('mail_send_idempotency', 'mail_send_idempotency_tenant_isolation'),
      ('mail_suppression_v2', 'mail_suppression_v2_tenant_isolation'),
      ('media_deletion_outbox', 'media_deletion_outbox_tenant_isolation'),
      ('media_upload_intent', 'media_upload_intent_tenant_isolation'),
      ('moderation_alert', 'moderation_alert_tenant_isolation'),
      ('outbound_webhook_delivery', 'outbound_webhook_delivery_tenant_isolation'),
      ('outbound_webhook_endpoint', 'outbound_webhook_endpoint_tenant_isolation'),
      ('outbox', 'outbox_tenant_isolation'),
      ('product_ai_refresh_state', 'product_ai_refresh_state_tenant_isolation'),
      ('product_ai_summary', 'product_ai_summary_tenant_isolation'),
      ('product_ai_topic', 'product_ai_topic_tenant_isolation'),
      ('product_answer', 'product_answer_tenant_isolation'),
      ('product_name', 'product_name_tenant_isolation'),
      ('product_question', 'product_question_tenant_isolation'),
      ('product_rating_summary', 'product_rating_summary_tenant_isolation'),
      ('product_rating_sync_state', 'product_rating_sync_state_tenant_isolation'),
      ('product_review_group', 'product_review_group_tenant_isolation'),
      ('product_review_group_member', 'product_review_group_member_tenant_isolation'),
      ('rating_sync_log', 'rating_sync_log_tenant_isolation'),
      ('remoderation_item', 'remoderation_item_tenant_isolation'),
      ('reply', 'reply_tenant_isolation'),
      ('reply_command', 'tenant_scope'),
      ('reply_templates', 'tenant_scope'),
      ('request', 'request_tenant_isolation'),
      ('retail_syndication_delivery', 'retail_syndication_delivery_tenant_isolation'),
      ('retail_syndication_target', 'retail_syndication_target_tenant_isolation'),
      ('review', 'review_tenant_isolation'),
      ('review_abuse_alert', 'review_abuse_alert_tenant_isolation'),
      ('review_abuse_report', 'review_abuse_report_tenant_isolation'),
      ('review_affiliation_change', 'review_affiliation_change_tenant_isolation'),
      ('review_affiliation_command', 'review_affiliation_command_tenant_isolation'),
      ('review_attribute', 'review_attribute_tenant_isolation'),
      ('review_attributed_order', 'review_attributed_order_tenant_isolation'),
      ('review_attribution_daily_rollup', 'review_attribution_daily_rollup_tenant_isolation'),
      ('review_engagement_event', 'review_engagement_event_tenant_isolation'),
      ('review_external_ref', 'review_external_ref_tenant_isolation'),
      ('review_follow_up', 'tenant_scope'),
      ('review_helpfulness_summary', 'review_helpfulness_summary_tenant_isolation'),
      ('review_helpfulness_vote', 'review_helpfulness_vote_tenant_isolation'),
      ('review_media', 'review_media_tenant_isolation'),
      ('review_media_blob', 'review_media_blob_tenant_isolation'),
      ('review_media_video_asset', 'video_asset_tenant_isolation'),
      ('review_media_video_cleanup', 'video_cleanup_tenant_isolation'),
      ('review_request_order', 'review_request_order_tenant_isolation'),
      ('review_revision', 'review_revision_tenant_isolation'),
      ('review_translation', 'review_translation_tenant_isolation'),
      ('review_translation_lease', 'review_translation_lease_tenant_isolation'),
      ('review_workspace', 'tenant_scope'),
      ('sampling_campaign', 'sampling_campaign_tenant_isolation'),
      ('sampling_recipient', 'sampling_recipient_tenant_isolation'),
      ('screening_flag', 'screening_flag_tenant_isolation'),
      ('screening_result', 'screening_result_tenant_isolation'),
      ('shop_app_sync_lease', 'shop_app_sync_lease_tenant_isolation'),
      ('shopify_flow_action_run', 'shopify_flow_action_run_tenant_isolation'),
      ('sms_send_idempotency', 'sms_send_idempotency_tenant_isolation'),
      ('sms_suppression', 'sms_suppression_tenant_isolation'),
      ('store_rating_summary', 'store_rating_summary_tenant_isolation'),
      ('suppression', 'suppression_tenant_isolation'),
      ('syndication_export_log', 'syndication_export_log_tenant_isolation'),
      ('tenant_billing_subscription', 'tenant_billing_subscription_tenant_isolation')
    ) AS v(tbl, pol)
  LOOP
    EXECUTE format(
      'ALTER POLICY %I ON public.%I USING (tenant_id = (SELECT public.archway_tenant_id())) WITH CHECK (tenant_id = (SELECT public.archway_tenant_id()))',
      rec.pol,
      rec.tbl
    );
  END LOOP;

  -- 3b. Append-only FOR SELECT / FOR INSERT tenant_id policy pairs.
  FOR rec IN
    SELECT * FROM (VALUES
      ('erasure_tombstone', 'erasure_tombstone_tenant_select', 'erasure_tombstone_tenant_insert'),
      ('publish_policy', 'publish_policy_tenant_select', 'publish_policy_tenant_insert'),
      ('request_policy', 'request_policy_tenant_select', 'request_policy_tenant_insert'),
      ('tenant_profile_revision', 'tenant_profile_revision_tenant_select', 'tenant_profile_revision_tenant_insert'),
      ('review_erased_order_reward', 'review_erased_order_reward_read', 'review_erased_order_reward_add'),
      ('import_reply_restriction', 'read_restriction', 'write_restriction'),
      ('review_erased_order_key', 'review_erased_order_key_read', 'review_erased_order_key_add')
    ) AS v(tbl, select_pol, insert_pol)
  LOOP
    EXECUTE format(
      'ALTER POLICY %I ON public.%I USING (tenant_id = (SELECT public.archway_tenant_id()))',
      rec.select_pol,
      rec.tbl
    );
    EXECUTE format(
      'ALTER POLICY %I ON public.%I WITH CHECK (tenant_id = (SELECT public.archway_tenant_id()))',
      rec.insert_pol,
      rec.tbl
    );
  END LOOP;
END;
$$;

-- 3c. Multi-condition and owner/target tenant policies (preserving all domain predicates).

ALTER POLICY erase_restriction ON public.import_reply_restriction
  USING (
    tenant_id = (SELECT public.archway_tenant_id())
    AND (
      EXISTS (
        SELECT 1
        FROM public.tenant t
        WHERE t.id = import_reply_restriction.tenant_id
          AND t.redact_requested_at IS NOT NULL
      )
      OR EXISTS (
        SELECT 1
        FROM public.erasure_tombstone e
        WHERE e.tenant_id = import_reply_restriction.tenant_id
          AND public.import_reply_reference(e.tenant_id, e.source, e.source_id) = import_reply_restriction.reference_digest
      )
    )
  );

ALTER POLICY review_erased_order_key_redact ON public.review_erased_order_key
  USING (
    tenant_id = (SELECT public.archway_tenant_id())
    AND EXISTS (
      SELECT 1
      FROM public.tenant t
      WHERE t.id = review_erased_order_key.tenant_id
        AND t.redact_requested_at IS NOT NULL
    )
  );

ALTER POLICY product_review_group_share_read ON public.product_review_group_share
  USING (
    owner_tenant_id = (SELECT public.archway_tenant_id())
    OR target_tenant_id = (SELECT public.archway_tenant_id())
  );

ALTER POLICY product_review_group_share_insert ON public.product_review_group_share
  WITH CHECK (
    owner_tenant_id = (SELECT public.archway_tenant_id())
    AND status = 'pending'::text
  );

ALTER POLICY product_review_group_share_update ON public.product_review_group_share
  USING (owner_tenant_id = (SELECT public.archway_tenant_id()))
  WITH CHECK (owner_tenant_id = (SELECT public.archway_tenant_id()));

ALTER POLICY product_review_group_share_target_update ON public.product_review_group_share
  USING (target_tenant_id = (SELECT public.archway_tenant_id()))
  WITH CHECK (target_tenant_id = (SELECT public.archway_tenant_id()));

ALTER POLICY product_review_group_share_delete ON public.product_review_group_share
  USING (owner_tenant_id = (SELECT public.archway_tenant_id()));

ALTER POLICY product_review_group_share_target_read ON public.product_review_group
  USING (
    EXISTS (
      SELECT 1
      FROM public.product_review_group_share s
      JOIN public.tenant ot
        ON ot.id = s.owner_tenant_id
       AND ot.uninstalled_at IS NULL
       AND ot.redact_requested_at IS NULL
       AND ot.redacted_at IS NULL
      WHERE s.owner_tenant_id = product_review_group.tenant_id
        AND s.group_id = product_review_group.id
        AND s.target_tenant_id = (SELECT public.archway_tenant_id())
        AND s.status = 'accepted'::text
    )
  );

ALTER POLICY product_review_group_member_share_target_read ON public.product_review_group_member
  USING (
    EXISTS (
      SELECT 1
      FROM public.product_review_group_share s
      JOIN public.tenant ot
        ON ot.id = s.owner_tenant_id
       AND ot.uninstalled_at IS NULL
       AND ot.redact_requested_at IS NULL
       AND ot.redacted_at IS NULL
      WHERE s.owner_tenant_id = product_review_group_member.tenant_id
        AND s.group_id = product_review_group_member.group_id
        AND s.target_tenant_id = (SELECT public.archway_tenant_id())
        AND s.status = 'accepted'::text
    )
  );

-- 4. Concise catalog comments for all Reviews tables (guarded with to_regclass) -------------------

DO $$
DECLARE
  rec record;
BEGIN
  FOR rec IN
    SELECT * FROM (VALUES
      ('attribution_rollup_state', 'Per-tenant watermark tracking incremental review attribution daily rollup refreshes.'),
      ('checkout_cro_daily_rollup', 'Daily aggregated Checkout CRO impression, conversion, and revenue rollup metrics per variant.'),
      ('checkout_cro_exposure', 'Tenant-scoped Checkout CRO variant assignment and exposure records for active experiments.'),
      ('checkout_cro_order_attribution', 'Order-level attribution records linking Checkout CRO exposures to completed orders.'),
      ('collection_command', 'Append-only idempotency receipts for review collection dispatch commands.'),
      ('collection_submit_rate', 'Per-tenant rate-limiting buckets for public review submission intake.'),
      ('config_apply_receipt', 'Append-only receipts recording Estate Config-as-Code apply plans, digests, and outcomes.'),
      ('custom_question_definition', 'Merchant-configured custom review question definitions and variant applicability.'),
      ('customer_redaction_job', 'Durable job state coordinating GDPR/CCPA customer redaction sweeps across tenant data.'),
      ('decision', 'Append-only moderation decision ledger capturing publish, reject, unpublish, and revert actions.'),
      ('email_opt_out_inbox', 'Append-only email opt-out inbox keyed by distinct Reviews tenant_id, host workspace_id, and event_id.'),
      ('erasure_tombstone', 'Append-only erasure tombstones preventing re-import of redacted reviews.'),
      ('escalation', 'Moderation escalation items requiring lead reviewer attention.'),
      ('feed_entry', 'Rendered syndication feed entries prepared for Google, Meta, and retail channels.'),
      ('feed_token', 'Hashed rotating bearer tokens authenticating external syndication feed pulls.'),
      ('host_install', 'Per-tenant host installation records for Shopify and Archway Commerce deployments.'),
      ('host_token_custody', 'AES-256-GCM encrypted host OAuth token custody records isolated by app.token_custody_grant.'),
      ('host_webhook_delivery', 'Durable host webhook delivery claim log isolated by app.webhook_tenant_key.'),
      ('host_webhook_replay', 'Durable host webhook replay ledger for privacy and lifecycle webhooks isolated by app.webhook_tenant_key.'),
      ('import_batch', 'Migration and CSV review import batch jobs and completion receipts.'),
      ('import_preview', 'Staged preview rows inspected prior to committing a review import batch.'),
      ('import_reply_restriction', 'Hashed restrictions preventing merchant replies to imported reviews lacking consent.'),
      ('incentive_additional_receipt', 'Idempotency and revocation retry receipts for follow-up review incentive coupons.'),
      ('incentive_issuance', 'Issued discount coupon codes and redemption linkage for incentivized reviews.'),
      ('incentive_program', 'Tenant-scoped review incentive program rules and coupon templates.'),
      ('integration_connector', 'Configured third-party ecosystem integration connectors (Klaviyo, Shopify Flow, webhooks).'),
      ('integration_delivery', 'Durable delivery queue and attempt logs for ecosystem integration events.'),
      ('mail_feedback_dedupe', 'Deduplication ledger for inbound email bounce and complaint feedback webhooks.'),
      ('mail_send_idempotency', 'Idempotency keys preventing duplicate outbound review request email sends.'),
      ('mail_suppression_v2', 'Hashed email suppression list honoring opt-outs, bounces, and complaints.'),
      ('media_deletion_outbox', 'Outbox ensuring external object storage cleanup for deleted or erased review media.'),
      ('media_upload_intent', 'Short-lived pre-signed media upload intents fenced to tenant and submission.'),
      ('moderation_alert', 'Tenant-scoped operational alerts raised by moderation and anomaly detectors.'),
      ('outbound_webhook_delivery', 'Durable outbound webhook delivery attempts and response status tracking.'),
      ('outbound_webhook_endpoint', 'Merchant-configured outbound webhook endpoints and signing metadata.'),
      ('outbox', 'Transactional domain event outbox for asynchronous projection and side-effect workers.'),
      ('product_ai_refresh_state', 'Per-product refresh watermark and lease state for AI review summaries and topics.'),
      ('product_ai_summary', 'Generated AI review summaries cached per tenant and product.'),
      ('product_ai_topic', 'Extracted AI review sentiment topics and quote anchors per product.'),
      ('product_answer', 'Merchant and shopper answers to storefront product questions.'),
      ('product_name', 'Cached canonical product titles synchronized from host stores for admin views.'),
      ('product_question', 'Storefront product Q&A questions submitted by shoppers.'),
      ('product_rating_summary', 'Materialized per-product rating counts, averages, and 1-5 star histograms.'),
      ('product_rating_sync_state', 'Per-product metafield sync watermarks for Shopify and Commerce rating exports.'),
      ('product_review_group', 'Merchant-defined product review sharing groups across products or regional stores.'),
      ('product_review_group_member', 'Products belonging to a product_review_group.'),
      ('product_review_group_share', 'Cross-tenant sharing invitations and acceptance state for product review groups.'),
      ('publish_policy', 'Append-only versioned auto-publish and moderation rules per tenant.'),
      ('rating_sync_log', 'Audit log of rating metafield and feed synchronization runs.'),
      ('remoderation_item', 'Queue of previously decided reviews flagged for re-moderation after policy or edit changes.'),
      ('reply', 'Merchant public and private replies attached to customer reviews.'),
      ('reply_command', 'Idempotent reply dispatch commands and email delivery status receipts.'),
      ('reply_templates', 'Saved merchant reply templates for moderation workflows.'),
      ('request', 'Per-order review collection requests tracking first send, reminder, and exit reasons.'),
      ('request_policy', 'Append-only versioned review request cadence, consent, and channel policies.'),
      ('retail_syndication_delivery', 'Delivery receipts and SFTP batch records for retail syndication exports.'),
      ('retail_syndication_target', 'Configured retail syndication partner destinations and SFTP credentials metadata.'),
      ('review', 'Canonical customer review aggregate tracking publication state, verification, and erasure.'),
      ('review_abuse_alert', 'Append-only threshold alerts triggered when a review accumulates shopper abuse reports.'),
      ('review_abuse_report', 'Append-only shopper abuse reports filed against published reviews.'),
      ('review_affiliation_change', 'Immutable audit history of reviewer affiliation disclosure updates.'),
      ('review_affiliation_command', 'Append-only idempotency receipts for reviewer affiliation change commands.'),
      ('review_attribute', 'Structured custom attribute answers (fit, sizing, quality) attached to a review.'),
      ('review_attributed_order', 'Insert-once ledger of orders attributed to storefront review interactions.'),
      ('review_attribution_daily_rollup', 'Daily aggregated review-influenced engagement and order revenue rollups.'),
      ('review_engagement_event', 'Storefront review interaction telemetry feeding attribution rollups.'),
      ('review_erased_order_key', 'Hashed order keys retained across review erasure to enforce single-reward limits.'),
      ('review_erased_order_reward', 'Append-only reward consumption markers bound to erased order keys.'),
      ('review_external_ref', 'Mapping from imported external review source identifiers to internal review IDs.'),
      ('review_follow_up', 'Merchant follow-up tasks and outreach state linked to specific reviews.'),
      ('review_helpfulness_summary', 'Materialized helpfulness yes/no vote totals per review.'),
      ('review_helpfulness_vote', 'Deduplicated shopper helpfulness votes on published reviews.'),
      ('review_media', 'Photo and video media attachments associated with reviews.'),
      ('review_media_blob', 'Inline or staged binary media blob storage for review uploads.'),
      ('review_media_video_asset', 'Transcoded video asset metadata, playback URLs, and lifecycle state.'),
      ('review_media_video_cleanup', 'Immutable provider cleanup ledger ensuring external video assets are deleted.'),
      ('review_request_order', 'Order snapshots ingested for review collection scheduling and signed-link verification.'),
      ('review_revision', 'Append-only immutable revisions of review title, body, and star rating.'),
      ('review_translation', 'Cached machine translations per review revision and target ISO 639-1 language.'),
      ('review_translation_lease', 'Short-lived distributed claim leases preventing duplicate translation model calls.'),
      ('review_workspace', 'Moderation workspace view state and saved filter metadata per tenant.'),
      ('sampling_campaign', 'Product sampling campaign definitions for seeded verified reviews.'),
      ('sampling_recipient', 'Sampling campaign recipient rosters and claim lifecycle records.'),
      ('screening_flag', 'Individual automated spam, profanity, or integrity flags raised on reviews.'),
      ('screening_result', 'Automated screening evaluation summaries attached to review revisions.'),
      ('shop_app_sync_lease', 'Distributed per-product claim lease serializing Shop App metafield writes.'),
      ('shopify_flow_action_run', 'Idempotency and execution ledger for inbound Shopify Flow actions.'),
      ('sms_send_idempotency', 'Idempotency keys preventing duplicate outbound SMS review requests.'),
      ('sms_suppression', 'Hashed SMS phone suppression list honoring STOP opt-outs and carrier blocks.'),
      ('store_rating_summary', 'Materialized store-wide published review count, rating average, and histogram.'),
      ('suppression', 'Tenant-scoped recipient suppression ledger preventing unwanted collection outreach.'),
      ('syndication_export_log', 'Execution log of generated Google, Meta, and retail syndication feed exports.'),
      ('tenant', 'Root tenant registry mapping Reviews tenant UUIDs to host shop keys and lifecycle timestamps.'),
      ('tenant_billing_subscription', 'Per-tenant billing subscription tier, entitlement limits, and status.'),
      ('tenant_profile_revision', 'Append-only versioned tenant configuration profile snapshots.'),
      ('workflow_runs', 'Durable workflow execution records isolated by workspace_id or app.workflow_worker.'),
      ('workflow_signals', 'Inbound workflow signals scoped through their parent workflow_runs row.'),
      ('workflow_steps', 'Recorded workflow step checkpoints scoped through their parent workflow_runs row.')
    ) AS v(tbl, descr)
  LOOP
    IF to_regclass('public.' || quote_ident(rec.tbl)) IS NOT NULL THEN
      EXECUTE format('COMMENT ON TABLE public.%I IS %L', rec.tbl, rec.descr);
    END IF;
  END LOOP;
END;
$$;
