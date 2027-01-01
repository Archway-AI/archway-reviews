SET LOCAL lock_timeout = '5s';

-- Wave 2 foundation: HA replay nonces, GDPR data request exports, MP4 renditions, Q&A answer
-- notifications, on-site review verification, and per-tenant SMS credentials.

-- 1. Replay nonces shared across app replicas ----------------------------------------------------
-- No policy admits any row to reviews_app, so forced row level security hides and refuses every
-- row. The app reaches the table only through the two SECURITY DEFINER helpers below.

CREATE TABLE public.api_replay_nonce (
  scope text NOT NULL,
  nonce_hash bytea NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (scope, nonce_hash)
);

CREATE INDEX api_replay_nonce_expires_at ON public.api_replay_nonce (expires_at);

ALTER TABLE public.api_replay_nonce ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.api_replay_nonce FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.api_replay_nonce IS
  'Cross-replica replay guard for signed API requests. Reached only through claim_api_replay_nonce and prune_api_replay_nonces.';

CREATE FUNCTION public.claim_api_replay_nonce(
  p_scope text,
  p_nonce_hash bytea,
  p_expires_at timestamptz,
  p_now timestamptz
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET row_security = off
AS $$
DECLARE
  v_inserted pg_catalog.int8;
BEGIN
  DELETE FROM public.api_replay_nonce
   WHERE scope OPERATOR(pg_catalog.=) p_scope
     AND nonce_hash OPERATOR(pg_catalog.=) p_nonce_hash
     AND expires_at OPERATOR(pg_catalog.<=) p_now;
  INSERT INTO public.api_replay_nonce (scope, nonce_hash, expires_at)
  VALUES (p_scope, p_nonce_hash, p_expires_at)
  ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS v_inserted = ROW_COUNT;
  RETURN v_inserted OPERATOR(pg_catalog.=) 1;
END;
$$;

COMMENT ON FUNCTION public.claim_api_replay_nonce(text, bytea, timestamptz, timestamptz) IS
  'Returns true only for the first live claim of (scope, nonce_hash). An expired claim is replaced.';

CREATE FUNCTION public.prune_api_replay_nonces(p_before timestamptz, p_limit integer DEFAULT 5000)
RETURNS integer
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET row_security = off
AS $$
  WITH doomed AS (
    SELECT n.scope, n.nonce_hash
      FROM public.api_replay_nonce n
     WHERE n.expires_at OPERATOR(pg_catalog.<=) p_before
     ORDER BY n.expires_at
     LIMIT p_limit
       FOR UPDATE SKIP LOCKED
  ), deleted AS (
    DELETE FROM public.api_replay_nonce n
     USING doomed d
     WHERE n.scope OPERATOR(pg_catalog.=) d.scope
       AND n.nonce_hash OPERATOR(pg_catalog.=) d.nonce_hash
    RETURNING 1
  )
  SELECT pg_catalog.count(*)::pg_catalog.int4 FROM deleted;
$$;

COMMENT ON FUNCTION public.prune_api_replay_nonces(timestamptz, integer) IS
  'Deletes at most p_limit replay nonces that expired at or before p_before and returns the count.';

-- 2. GDPR customers/data_request exports ---------------------------------------------------------

CREATE TABLE public.customer_data_request_export (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES public.tenant (id) ON DELETE CASCADE,
  shopify_data_request_id text,
  payload_json jsonb NOT NULL,
  review_count integer NOT NULL DEFAULT 0,
  question_count integer NOT NULL DEFAULT 0,
  sampling_count integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);

CREATE INDEX customer_data_request_export_tenant_created
  ON public.customer_data_request_export (tenant_id, created_at DESC);
CREATE INDEX customer_data_request_export_expires_at
  ON public.customer_data_request_export (expires_at);

ALTER TABLE public.customer_data_request_export ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.customer_data_request_export FORCE ROW LEVEL SECURITY;
CREATE POLICY customer_data_request_export_tenant_isolation ON public.customer_data_request_export
  USING (tenant_id = (SELECT public.archway_tenant_id()))
  WITH CHECK (tenant_id = (SELECT public.archway_tenant_id()));

COMMENT ON TABLE public.customer_data_request_export IS
  'Assembled customer data request exports, held until expires_at for merchant download.';

-- 3. MP4 rendition URL for review videos ---------------------------------------------------------

ALTER TABLE public.review_media ADD COLUMN IF NOT EXISTS mp4_url text;

-- 4. Encrypted asker email for Q&A answer notifications -------------------------------------------

ALTER TABLE public.product_question
  ADD COLUMN IF NOT EXISTS asker_email_ciphertext bytea,
  ADD COLUMN IF NOT EXISTS asker_email_key_id text,
  ADD COLUMN IF NOT EXISTS asker_email_expires_at timestamptz,
  ADD CONSTRAINT product_question_asker_email_key
    CHECK ((asker_email_ciphertext IS NULL) = (asker_email_key_id IS NULL)) NOT VALID;
-- 0073 validates this check in its own transaction, under a lock that lets writes continue.

-- 5. Storefront product URL ----------------------------------------------------------------------

ALTER TABLE public.product_name ADD COLUMN IF NOT EXISTS product_url text;

-- 6. On-site review verification -----------------------------------------------------------------

CREATE TABLE public.review_onsite_verification (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES public.tenant (id) ON DELETE CASCADE,
  review_id uuid NOT NULL,
  token_hash bytea NOT NULL UNIQUE,
  email_hmac bytea NOT NULL,
  expires_at timestamptz NOT NULL,
  verified_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, review_id) REFERENCES public.review (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX review_onsite_verification_tenant_review
  ON public.review_onsite_verification (tenant_id, review_id);
CREATE INDEX review_onsite_verification_expires_at
  ON public.review_onsite_verification (expires_at);

ALTER TABLE public.review_onsite_verification ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.review_onsite_verification FORCE ROW LEVEL SECURITY;
CREATE POLICY review_onsite_verification_tenant_isolation ON public.review_onsite_verification
  USING (tenant_id = (SELECT public.archway_tenant_id()))
  WITH CHECK (tenant_id = (SELECT public.archway_tenant_id()));

COMMENT ON TABLE public.review_onsite_verification IS
  'Single-use email verification tokens that mark an on-site review as verified.';

CREATE FUNCTION public.lookup_onsite_verification_tenant(p_token_hash bytea)
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET row_security = off
AS $$
  SELECT v.tenant_id
    FROM public.review_onsite_verification v
    JOIN public.tenant t ON t.id OPERATOR(pg_catalog.=) v.tenant_id
   WHERE v.token_hash OPERATOR(pg_catalog.=) p_token_hash
     AND t.uninstalled_at IS NULL
     AND t.redact_requested_at IS NULL
     AND t.redacted_at IS NULL;
$$;

COMMENT ON FUNCTION public.lookup_onsite_verification_tenant(bytea) IS
  'Resolves the tenant of an on-site verification token before tenant scope is bound. Token expiry is checked under tenant scope.';

-- 7. Per-tenant SMS provider credentials ---------------------------------------------------------

CREATE TABLE public.tenant_sms_credential (
  tenant_id uuid PRIMARY KEY REFERENCES public.tenant (id) ON DELETE CASCADE,
  provider text NOT NULL,
  account_sid text,
  auth_token_ciphertext bytea,
  auth_token_key_id text,
  sender_numbers text[] NOT NULL DEFAULT '{}',
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT tenant_sms_credential_auth_token_key
    CHECK ((auth_token_ciphertext IS NULL) = (auth_token_key_id IS NULL))
);

ALTER TABLE public.tenant_sms_credential ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tenant_sms_credential FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_sms_credential_tenant_isolation ON public.tenant_sms_credential
  USING (tenant_id = (SELECT public.archway_tenant_id()))
  WITH CHECK (tenant_id = (SELECT public.archway_tenant_id()));

COMMENT ON TABLE public.tenant_sms_credential IS
  'Per-tenant SMS provider account, encrypted auth token, and sender numbers.';

-- 8. Privileges ----------------------------------------------------------------------------------

REVOKE ALL ON FUNCTION
  public.claim_api_replay_nonce(text, bytea, timestamptz, timestamptz),
  public.prune_api_replay_nonces(timestamptz, integer),
  public.lookup_onsite_verification_tenant(bytea)
  FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles WHERE rolname OPERATOR(pg_catalog.=) 'reviews_app'::name
  ) THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON
      public.customer_data_request_export,
      public.review_onsite_verification,
      public.tenant_sms_credential
      TO reviews_app;
    GRANT EXECUTE ON FUNCTION
      public.claim_api_replay_nonce(text, bytea, timestamptz, timestamptz),
      public.prune_api_replay_nonces(timestamptz, integer),
      public.lookup_onsite_verification_tenant(bytea)
      TO reviews_app;
  END IF;
END;
$$;
