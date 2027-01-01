SET LOCAL lock_timeout = '5s';

-- Round 4 schema foundation: Shopify install authorization and lead tracking, the rich
-- overlapping-export diff on re-moderation items, and a buffer for out-of-order order webhooks.

-- 1. host_install authorization and Shopify lead tracking ----------------------------------------

ALTER TABLE public.host_install ADD COLUMN IF NOT EXISTS authorized_at timestamptz;
ALTER TABLE public.host_install ADD COLUMN IF NOT EXISTS token_exchange_error text;
ALTER TABLE public.host_install
  ADD COLUMN IF NOT EXISTS lead_user_ids text[] NOT NULL DEFAULT '{}'::text[];

-- A live install that already holds granted scopes finished its token exchange before this column
-- existed. Mark it authorized so an upgrading store keeps working.
UPDATE public.host_install
   SET authorized_at = COALESCE(updated_at, installed_at)
 WHERE authorized_at IS NULL
   AND install_state = 'installed'
   AND uninstalled_at IS NULL
   AND cardinality(scopes) > 0;

COMMENT ON COLUMN public.host_install.authorized_at IS
  'When the host token exchange last succeeded for this install. NULL means the install is not authorized yet.';
COMMENT ON COLUMN public.host_install.token_exchange_error IS
  'The last host token exchange failure for this install, cleared when an exchange succeeds.';
COMMENT ON COLUMN public.host_install.lead_user_ids IS
  'Host staff user ids recorded as leads for this install.';

-- 2. Re-moderation items carry the incoming version of an overlapping export ----------------------
-- Every column is new in this migration, so each existing row holds the default or NULL and
-- passes the checks below. They are added NOT VALID and validated here, before any write.

ALTER TABLE public.remoderation_item
  ADD COLUMN IF NOT EXISTS conflict_kind text NOT NULL DEFAULT 'status',
  ADD COLUMN IF NOT EXISTS incoming_rating smallint,
  ADD COLUMN IF NOT EXISTS incoming_title text,
  ADD COLUMN IF NOT EXISTS incoming_body text,
  ADD COLUMN IF NOT EXISTS incoming_reply_body text,
  ADD COLUMN IF NOT EXISTS incoming_reply_public boolean,
  ADD COLUMN IF NOT EXISTS incoming_reply_posted_at timestamptz,
  ADD COLUMN IF NOT EXISTS resolution text,
  ADD COLUMN IF NOT EXISTS resolved_by text;

ALTER TABLE public.remoderation_item
  ADD CONSTRAINT remoderation_item_conflict_kind_check
    CHECK (conflict_kind IN ('status', 'content', 'rating', 'reply', 'multiple')) NOT VALID,
  ADD CONSTRAINT remoderation_item_incoming_rating_check
    CHECK (incoming_rating IS NULL OR (incoming_rating BETWEEN 1 AND 5)) NOT VALID,
  ADD CONSTRAINT remoderation_item_resolution_check
    CHECK (resolution IS NULL OR resolution IN ('keep_existing', 'accept_incoming', 'hold_offline'))
    NOT VALID;

ALTER TABLE public.remoderation_item VALIDATE CONSTRAINT remoderation_item_conflict_kind_check;
ALTER TABLE public.remoderation_item VALIDATE CONSTRAINT remoderation_item_incoming_rating_check;
ALTER TABLE public.remoderation_item VALIDATE CONSTRAINT remoderation_item_resolution_check;

CREATE INDEX IF NOT EXISTS remoderation_item_open_idx
  ON public.remoderation_item (tenant_id, created_at DESC)
  WHERE resolved_at IS NULL;

-- 3. Buffer for Shopify order webhooks that arrive before their order -----------------------------

CREATE TABLE public.pending_host_order_event (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant (id) ON DELETE CASCADE,
  order_id text NOT NULL,
  topic text NOT NULL CHECK (
    topic IN ('orders/fulfilled', 'orders/cancelled', 'fulfillments/update', 'fulfillment_events/create')
  ),
  event_key text NOT NULL,
  payload_json jsonb NOT NULL,
  received_at timestamptz NOT NULL,
  reconciled_at timestamptz,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error text,
  UNIQUE (tenant_id, order_id, topic, event_key)
);

CREATE INDEX pending_host_order_event_open_order_idx
  ON public.pending_host_order_event (tenant_id, order_id)
  WHERE reconciled_at IS NULL;
CREATE INDEX pending_host_order_event_reconcile_idx
  ON public.pending_host_order_event (received_at ASC)
  WHERE reconciled_at IS NULL;

ALTER TABLE public.pending_host_order_event ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pending_host_order_event FORCE ROW LEVEL SECURITY;
CREATE POLICY pending_host_order_event_tenant_isolation ON public.pending_host_order_event
  USING (tenant_id = (SELECT public.archway_tenant_id()))
  WITH CHECK (tenant_id = (SELECT public.archway_tenant_id()));

COMMENT ON TABLE public.pending_host_order_event IS
  'Host order webhooks received before their order is known, held until a reconcile pass applies them.';

-- 4. Grants ----------------------------------------------------------------------------------------
-- scripts/grant-app-role.sql grants the same after every migrate. This covers a deploy that runs
-- the migration alone.

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles WHERE rolname OPERATOR(pg_catalog.=) 'reviews_app'::name
  ) THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.pending_host_order_event TO reviews_app;
  END IF;
END;
$$;
