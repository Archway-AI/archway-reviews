SET LOCAL lock_timeout = '3s';

-- Round 5 schema foundation: scrub re-moderation items left on erased reviews, pin the versions a
-- re-moderation conflict was opened against, and add the durable widget refresh and Shopify Flow
-- delivery queues.

-- 1. Remove re-moderation items left behind by erased reviews ---------------------------------------
-- An erased review keeps no content, but an item opened before the erasure still holds the incoming
-- title, body and reply text. Delete every such item, open or resolved. A migration role subject to
-- tenant filtering must fail instead of silently skipping rows.

SET LOCAL row_security = off;

DELETE FROM public.remoderation_item m
 USING public.review r
 WHERE r.tenant_id = m.tenant_id
   AND r.id = m.review_id
   AND (r.scrubbed_at IS NOT NULL OR r.state = 'erased');

-- 2. Re-moderation items pin what they were opened against -----------------------------------------
-- Every column is new and NULL on existing rows, so each inline check holds for them.

ALTER TABLE public.remoderation_item
  ADD COLUMN IF NOT EXISTS expected_review_revision integer,
  ADD COLUMN IF NOT EXISTS incoming_reply_permission text
    CONSTRAINT remoderation_item_incoming_reply_permission_check CHECK (
      incoming_reply_permission IS NULL
      OR incoming_reply_permission IN ('public', 'private', 'email_only', 'unspecified')
    ),
  ADD COLUMN IF NOT EXISTS target_reply_id uuid,
  ADD COLUMN IF NOT EXISTS target_reply_edited_at timestamptz,
  ADD COLUMN IF NOT EXISTS incoming_incentive_disclosed boolean,
  ADD COLUMN IF NOT EXISTS incoming_incentive_kind text,
  ADD COLUMN IF NOT EXISTS incoming_affiliation text
    CONSTRAINT remoderation_item_incoming_affiliation_check CHECK (
      incoming_affiliation IS NULL OR incoming_affiliation IN ('none', 'employee', 'affiliated')
    ),
  ADD COLUMN IF NOT EXISTS superseded_at timestamptz,
  ADD COLUMN IF NOT EXISTS superseded_by uuid
    CONSTRAINT remoderation_item_superseded_by_fkey
    REFERENCES public.remoderation_item (id) ON DELETE SET NULL;

COMMENT ON COLUMN public.remoderation_item.expected_review_revision IS
  'The review''s current_revision when the item was opened. Resolving against a later revision is a conflict.';
COMMENT ON COLUMN public.remoderation_item.incoming_reply_permission IS
  'Who may see the incoming reply: public, private, email_only or unspecified.';
COMMENT ON COLUMN public.remoderation_item.target_reply_id IS
  'The existing reply the incoming reply would replace, as it was when the item was opened.';
COMMENT ON COLUMN public.remoderation_item.target_reply_edited_at IS
  'The target reply''s edited_at when the item was opened. A later edit means a person changed it.';
COMMENT ON COLUMN public.remoderation_item.incoming_incentive_disclosed IS
  'Whether the incoming version discloses an incentive.';
COMMENT ON COLUMN public.remoderation_item.incoming_incentive_kind IS
  'The incentive kind the incoming version names.';
COMMENT ON COLUMN public.remoderation_item.incoming_affiliation IS
  'The reviewer affiliation the incoming version names: none, employee or affiliated.';
COMMENT ON COLUMN public.remoderation_item.superseded_at IS
  'When a newer item for the same review replaced this one. A superseded item is history and never changes.';
COMMENT ON COLUMN public.remoderation_item.superseded_by IS
  'The item that replaced this one.';

-- At most one active item per review. Before the index exists, supersede every older open item of a
-- review that holds more than one, keeping the newest.

WITH ranked AS (
  SELECT id,
         first_value(id) OVER w AS newest,
         row_number() OVER w AS position
    FROM public.remoderation_item
   WHERE resolved_at IS NULL AND superseded_at IS NULL
  WINDOW w AS (PARTITION BY tenant_id, review_id ORDER BY created_at DESC, id DESC)
)
UPDATE public.remoderation_item m
   SET superseded_at = now(), superseded_by = ranked.newest
  FROM ranked
 WHERE m.id = ranked.id
   AND ranked.position > 1;

CREATE UNIQUE INDEX remoderation_item_one_active_per_review
  ON public.remoderation_item (tenant_id, review_id)
  WHERE resolved_at IS NULL AND superseded_at IS NULL;

CREATE INDEX remoderation_item_superseded_by_idx
  ON public.remoderation_item (superseded_by)
  WHERE superseded_by IS NOT NULL;

-- 3. Durable widget-config refresh jobs -------------------------------------------------------------

CREATE TABLE public.widget_refresh_job (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant (id) ON DELETE CASCADE,
  profile_version integer NOT NULL CHECK (profile_version >= 1),
  reason text NOT NULL,
  after_product_id text NOT NULL DEFAULT '',
  processed_count integer NOT NULL DEFAULT 0 CHECK (processed_count >= 0),
  failed_count integer NOT NULL DEFAULT 0 CHECK (failed_count >= 0),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'completed', 'superseded')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);

CREATE INDEX widget_refresh_job_pending_idx
  ON public.widget_refresh_job (tenant_id, created_at)
  WHERE status = 'pending';

ALTER TABLE public.widget_refresh_job ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.widget_refresh_job FORCE ROW LEVEL SECURITY;
CREATE POLICY widget_refresh_job_tenant_isolation ON public.widget_refresh_job
  USING (tenant_id = (SELECT public.archway_tenant_id()))
  WITH CHECK (tenant_id = (SELECT public.archway_tenant_id()));

COMMENT ON TABLE public.widget_refresh_job IS
  'Resumable jobs that refresh every product widget after a widget profile change, paged by product id.';

-- 4. Durable Shopify Flow delivery outbox -----------------------------------------------------------

CREATE TABLE public.shopify_flow_delivery (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant (id) ON DELETE CASCADE,
  event_id text NOT NULL,
  handle text NOT NULL,
  payload_json jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (
    status IN ('pending', 'delivered', 'skipped_missing_fields', 'failed', 'dead_letter')
  ),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz,
  UNIQUE (tenant_id, event_id)
);

CREATE INDEX shopify_flow_delivery_due_idx
  ON public.shopify_flow_delivery (tenant_id, next_attempt_at, id)
  WHERE status IN ('pending', 'failed');
CREATE INDEX shopify_flow_delivery_recent_idx
  ON public.shopify_flow_delivery (tenant_id, created_at DESC, id DESC);

ALTER TABLE public.shopify_flow_delivery ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.shopify_flow_delivery FORCE ROW LEVEL SECURITY;
CREATE POLICY shopify_flow_delivery_tenant_isolation ON public.shopify_flow_delivery
  USING (tenant_id = (SELECT public.archway_tenant_id()))
  WITH CHECK (tenant_id = (SELECT public.archway_tenant_id()));

COMMENT ON TABLE public.shopify_flow_delivery IS
  'Outbox of Shopify Flow trigger deliveries, one row per event, retried until delivered or dead-lettered.';

-- 5. Grants ----------------------------------------------------------------------------------------
-- scripts/grant-app-role.sql grants the same after every migrate. This covers a deploy that runs
-- the migration alone.

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles WHERE rolname OPERATOR(pg_catalog.=) 'reviews_app'::name
  ) THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.widget_refresh_job TO reviews_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.shopify_flow_delivery TO reviews_app;
  END IF;
END;
$$;
