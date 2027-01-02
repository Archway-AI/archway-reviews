SET LOCAL lock_timeout = '5s';

-- Round 6 schema foundation: link Shopify Flow deliveries to the review, customer and order they
-- carry so erasure can find them, give delivery workers a lease, and keep an import's
-- reconciliation report on its batch.

-- 1. Shopify Flow delivery erasure links and worker lease ------------------------------------------
-- Every column is new and NULL on existing rows.

ALTER TABLE public.shopify_flow_delivery
  ADD COLUMN IF NOT EXISTS review_id uuid,
  ADD COLUMN IF NOT EXISTS shopify_customer_id text,
  ADD COLUMN IF NOT EXISTS shopify_order_id text,
  ADD COLUMN IF NOT EXISTS lease_token uuid,
  ADD COLUMN IF NOT EXISTS leased_until timestamptz;

COMMENT ON COLUMN public.shopify_flow_delivery.review_id IS
  'The review the payload names. Erasing the review deletes the delivery.';
COMMENT ON COLUMN public.shopify_flow_delivery.shopify_customer_id IS
  'The Shopify customer id the payload names. Redacting the customer deletes the delivery.';
COMMENT ON COLUMN public.shopify_flow_delivery.shopify_order_id IS
  'The Shopify order id the payload names. Redacting the order deletes the delivery.';
COMMENT ON COLUMN public.shopify_flow_delivery.lease_token IS
  'The token of the worker that holds the delivery. Only that worker may record the outcome.';
COMMENT ON COLUMN public.shopify_flow_delivery.leased_until IS
  'When the worker lease ends. After it, another worker may take the delivery.';

-- Fill the links from the payloads already queued, then delete the deliveries of erased reviews.
-- A migration role subject to tenant filtering must fail instead of silently skipping rows.

SET LOCAL row_security = off;

UPDATE public.shopify_flow_delivery
   SET review_id = CASE
         WHEN payload_json->>'Review ID'
              ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
         THEN (payload_json->>'Review ID')::uuid
       END,
       shopify_customer_id = NULLIF(payload_json->>'customer_id', ''),
       shopify_order_id = NULLIF(payload_json->>'order_id', '')
 WHERE payload_json ?| ARRAY['Review ID', 'customer_id', 'order_id'];

DELETE FROM public.shopify_flow_delivery d
 USING public.review r
 WHERE r.tenant_id = d.tenant_id
   AND r.id = d.review_id
   AND (r.scrubbed_at IS NOT NULL OR r.state = 'erased');

CREATE INDEX shopify_flow_delivery_review_idx
  ON public.shopify_flow_delivery (tenant_id, review_id)
  WHERE review_id IS NOT NULL;
CREATE INDEX shopify_flow_delivery_customer_idx
  ON public.shopify_flow_delivery (tenant_id, shopify_customer_id)
  WHERE shopify_customer_id IS NOT NULL;
CREATE INDEX shopify_flow_delivery_order_idx
  ON public.shopify_flow_delivery (tenant_id, shopify_order_id)
  WHERE shopify_order_id IS NOT NULL;

-- 2. Import reconciliation report -----------------------------------------------------------------

ALTER TABLE public.import_batch
  ADD COLUMN IF NOT EXISTS reconciliation_report jsonb;

COMMENT ON COLUMN public.import_batch.reconciliation_report IS
  'The reconciliation report of the finished import: what matched, changed, conflicted or was skipped.';
