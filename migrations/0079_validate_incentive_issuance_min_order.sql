SET LOCAL lock_timeout = '5s';

-- Validates the minimum order check 0078 added NOT VALID. This transaction scans the table under
-- SHARE UPDATE EXCLUSIVE, so reads and writes continue while it runs.

ALTER TABLE public.incentive_issuance
  VALIDATE CONSTRAINT incentive_issuance_min_order_cents_check;
