SET LOCAL lock_timeout = '5s';

-- Round 2 hardening: data request export ownership, bounded privacy sweeps, MP4 polling,
-- durable storefront config sync, and validation of the checks 0071 and 0072 added NOT VALID.

-- 1. Validate the checks added NOT VALID ----------------------------------------------------------
-- VALIDATE CONSTRAINT takes SHARE UPDATE EXCLUSIVE, so reads and writes continue during the scan.

ALTER TABLE public.product_question VALIDATE CONSTRAINT product_question_asker_email_key;
ALTER TABLE public.product_answer VALIDATE CONSTRAINT product_answer_author_kind_check;

-- 2. Data request exports name the customer they describe -----------------------------------------
-- customers/redact deletes a customer's held exports by customer id or email HMAC.

ALTER TABLE public.customer_data_request_export
  ADD COLUMN IF NOT EXISTS customer_id text,
  ADD COLUMN IF NOT EXISTS email_hmac bytea;

CREATE INDEX IF NOT EXISTS customer_data_request_export_tenant_customer
  ON public.customer_data_request_export (tenant_id, customer_id)
  WHERE customer_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS customer_data_request_export_tenant_email
  ON public.customer_data_request_export (tenant_id, email_hmac)
  WHERE email_hmac IS NOT NULL;
-- The Studio list pages by (created_at DESC, id); this index replaces the one without id.
CREATE INDEX IF NOT EXISTS customer_data_request_export_tenant_page
  ON public.customer_data_request_export (tenant_id, created_at DESC, id);
DROP INDEX IF EXISTS public.customer_data_request_export_tenant_created;

-- 3. Bounded sweep of expired asker emails --------------------------------------------------------

CREATE INDEX IF NOT EXISTS product_question_asker_email_exp
  ON public.product_question (tenant_id, asker_email_expires_at)
  WHERE asker_email_ciphertext IS NOT NULL;

-- 4. MP4 rendition polling backs off per asset ----------------------------------------------------

ALTER TABLE public.review_media_video_asset
  ADD COLUMN IF NOT EXISTS mp4_next_attempt_at timestamptz;

CREATE INDEX IF NOT EXISTS video_asset_ready_mp4_due
  ON public.review_media_video_asset (tenant_id, mp4_next_attempt_at NULLS FIRST, updated_at)
  WHERE status = 'ready' AND external_asset_id IS NOT NULL;

-- 5. Storefront config metafield sync survives restarts -------------------------------------------
-- NULL means the current storefront config was never written to the shop.

ALTER TABLE public.host_install
  ADD COLUMN IF NOT EXISTS storefront_config_digest text;

-- 6. On-site verification remembers the address under every keyring key ------------------------
-- The raw address is gone by the time the link is clicked, and the buyer's order may be hashed
-- under a key that is no longer current. email_hmac stays the current key's HMAC; it counts the
-- confirmation emails one address received today.

ALTER TABLE public.review_onsite_verification
  ADD COLUMN IF NOT EXISTS email_hmacs text[];

CREATE INDEX IF NOT EXISTS review_onsite_verification_tenant_email_created
  ON public.review_onsite_verification (tenant_id, email_hmac, created_at);

-- 7. Remove verification tokens left behind by erased reviews -------------------------------------
-- A migration role subject to tenant filtering must fail instead of silently skipping rows.

SET LOCAL row_security = off;

DELETE FROM public.review_onsite_verification v
 USING public.review r
 WHERE r.tenant_id = v.tenant_id
   AND r.id = v.review_id
   AND r.state = 'erased';
