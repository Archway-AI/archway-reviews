SET LOCAL lock_timeout = '5s';

-- The minimum order a coupon was reserved with.
--
-- A reservation recorded its reward, currency and unit but read the minimum order from the
-- program when it retried. A program changed between the first attempt and a retry made a coupon
-- with the old reward and the new minimum, terms the merchant never approved together.
--
-- Each reservation now records its minimum. A pending reservation whose program still holds the
-- same reward, currency and unit takes the program's minimum, the one it was reserved with. Any
-- other pending reservation made before this migration has no known minimum, so
-- min_order_snapshotted stays false and the app creates no coupon from it.

ALTER TABLE public.incentive_issuance
  ADD COLUMN IF NOT EXISTS min_order_cents integer
    CONSTRAINT incentive_issuance_min_order_cents_check
    CHECK (min_order_cents IS NULL OR min_order_cents >= 0),
  ADD COLUMN IF NOT EXISTS min_order_snapshotted boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.incentive_issuance.min_order_cents IS
  'The minimum order reserved with the coupon, in the unit of amount_unit_scale. Null is no minimum.';
COMMENT ON COLUMN public.incentive_issuance.min_order_snapshotted IS
  'Whether min_order_cents was recorded with the reservation. False only on a reservation made before 0078 whose program had changed since; no coupon is created from it.';

-- A migration role subject to tenant filtering must fail instead of silently skipping rows.
SET LOCAL row_security = off;

UPDATE public.incentive_issuance i
   SET min_order_cents = p.min_order_cents, min_order_snapshotted = true
  FROM public.incentive_program p
 WHERE p.tenant_id = i.tenant_id
   AND i.state = 'pending'
   AND i.reward_type = p.reward_type
   AND i.reward_value = p.reward_value
   AND i.currency_code IS NOT DISTINCT FROM p.currency_code
   AND i.amount_unit_scale = p.amount_unit_scale
   AND NOT (
     p.amount_unit_scale = 'legacy_hundredths'
     AND p.reward_type = 'fixed_amount_off'
     AND p.currency_code IS NOT NULL
     AND p.currency_code = ANY (ARRAY[
       'AFN', 'ALL', 'BHD', 'BIF', 'CLF', 'CLP', 'COP', 'DJF', 'GNF', 'HUF', 'IDR', 'IQD', 'IRR',
       'ISK', 'JOD', 'JPY', 'KMF', 'KPW', 'KRW', 'KWD', 'LAK', 'LBP', 'LYD', 'MGA', 'MMK', 'OMR',
       'PKR', 'PYG', 'RWF', 'SLL', 'SOS', 'SYP', 'TND', 'UGX', 'UYI', 'UYW', 'VND', 'VUV', 'XAF',
       'XOF', 'XPF', 'YER'
     ])
   );

-- Every reservation the app makes from here on records its minimum.
ALTER TABLE public.incentive_issuance ALTER COLUMN min_order_snapshotted SET DEFAULT true;
