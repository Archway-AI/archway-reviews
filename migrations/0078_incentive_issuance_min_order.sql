SET LOCAL lock_timeout = '5s';

-- The minimum order a coupon was reserved with.
--
-- A reservation recorded its reward, currency and unit but read the minimum order from the
-- program when it retried. A program changed between the first attempt and a retry made a coupon
-- with the old reward and the new minimum, terms the merchant never approved together.
--
-- Each reservation the app makes from here on records its minimum and sets min_order_snapshotted.
-- This migration copies nothing from the program: a program whose reward still matches may have
-- changed only its minimum, so no pending reservation made before it has a known minimum. Every
-- one stays min_order_snapshotted = false, and the app creates no coupon from it until a person
-- reconciles it.
--
-- The check is added NOT VALID, so this transaction takes its lock without scanning the table.
-- 0079 validates it in its own transaction, under a lock that lets writes continue.

ALTER TABLE public.incentive_issuance
  ADD COLUMN IF NOT EXISTS min_order_cents integer,
  ADD COLUMN IF NOT EXISTS min_order_snapshotted boolean NOT NULL DEFAULT false;

ALTER TABLE public.incentive_issuance ADD CONSTRAINT incentive_issuance_min_order_cents_check
  CHECK (min_order_cents IS NULL OR min_order_cents >= 0) NOT VALID;

COMMENT ON COLUMN public.incentive_issuance.min_order_cents IS
  'The minimum order reserved with the coupon, in the unit of amount_unit_scale. Null is no minimum.';
COMMENT ON COLUMN public.incentive_issuance.min_order_snapshotted IS
  'Whether min_order_cents was recorded with the reservation. The default stays false, so a row written without it, such as every reservation made before 0078, creates no coupon until a person reconciles it.';
