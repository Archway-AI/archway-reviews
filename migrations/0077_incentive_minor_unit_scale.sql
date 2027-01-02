SET LOCAL lock_timeout = '5s';

-- Incentive amounts in the currency's own minor units.
--
-- Before this migration Studio stored a fixed_amount_off reward and a minimum order in hundredths
-- of the major unit whatever the currency, while the Shopify providers read them in the currency's
-- minor units (JPY 0 decimals, KWD 3). For a 2-decimal currency both readings agree. For any other
-- they do not: JPY 10000 meant ¥100.00 when it was saved and reads as ¥10,000 now.
--
-- Each program and reservation now records the unit its amounts were saved in. Every existing row
-- is legacy_hundredths, and so is any row written without the column: the default stays
-- legacy_hundredths for good, and the app writes iso4217_minor explicitly on every save. The app
-- decides what a legacy row means with the ISO 4217 minor units of its currency. A legacy row in a
-- 2-decimal currency, or one that is not an amount off, reads the same either way and issues as
-- before. A fixed_amount_off row in a currency with other than 2 decimals issues no coupon until
-- the merchant saves the program again under the new unit.
--
-- This migration only changes the catalog: the columns have a constant default, so no row is
-- rewritten, and the checks are added NOT VALID, so no row is scanned. 0080 validates them in its
-- own transaction, under a lock that lets reads and writes continue.

ALTER TABLE public.incentive_program
  ADD COLUMN IF NOT EXISTS amount_unit_scale text NOT NULL DEFAULT 'legacy_hundredths';
ALTER TABLE public.incentive_program ADD CONSTRAINT incentive_program_amount_unit_scale_check
  CHECK (amount_unit_scale IN ('legacy_hundredths', 'iso4217_minor')) NOT VALID;

ALTER TABLE public.incentive_issuance
  ADD COLUMN IF NOT EXISTS amount_unit_scale text NOT NULL DEFAULT 'legacy_hundredths';
ALTER TABLE public.incentive_issuance ADD CONSTRAINT incentive_issuance_amount_unit_scale_check
  CHECK (amount_unit_scale IN ('legacy_hundredths', 'iso4217_minor')) NOT VALID;

COMMENT ON COLUMN public.incentive_program.amount_unit_scale IS
  'The unit of reward_value and min_order_cents for an amount off: iso4217_minor (the currency''s minor unit) or legacy_hundredths (hundredths of the major unit, written before 0077, and the default for a row written without it). No coupon is issued from a legacy_hundredths program in a currency with other than 2 decimals.';
COMMENT ON COLUMN public.incentive_issuance.amount_unit_scale IS
  'The unit of reward_value for an amount off, copied from the program when the coupon was reserved, and legacy_hundredths for a row written without it. No coupon is created from a legacy_hundredths reservation in a currency with other than 2 decimals.';
