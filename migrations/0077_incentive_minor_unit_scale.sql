SET LOCAL lock_timeout = '5s';

-- Incentive amounts in the currency's own minor units.
--
-- Before this migration Studio stored a fixed_amount_off reward and a minimum order in hundredths
-- of the major unit whatever the currency, while the Shopify providers read them in the currency's
-- minor units (JPY 0 decimals, KWD 3). For a 2-decimal currency both readings agree. For any other
-- they do not: JPY 10000 meant ¥100.00 when it was saved and reads as ¥10,000 now.
--
-- Each program and reservation now records the unit its amounts were saved in. A row whose reading
-- is the same either way upgrades to iso4217_minor here. A fixed_amount_off row in a currency with
-- other than 2 decimals stays legacy_hundredths: the app issues no coupon for it until the merchant
-- saves the program again under the new unit.
--
-- The list below is every currency Node 24's Intl data gives other than 2 decimals, plus the ISO
-- 4217 codes with other than 2 decimals (IQD, CLF, UYI, UYW). A 2-decimal currency listed here by
-- mistake is harmless: the app only refuses a legacy row whose currency has other than 2 decimals.

ALTER TABLE public.incentive_program
  ADD COLUMN IF NOT EXISTS amount_unit_scale text NOT NULL DEFAULT 'legacy_hundredths'
    CONSTRAINT incentive_program_amount_unit_scale_check
    CHECK (amount_unit_scale IN ('legacy_hundredths', 'iso4217_minor'));

ALTER TABLE public.incentive_issuance
  ADD COLUMN IF NOT EXISTS amount_unit_scale text NOT NULL DEFAULT 'legacy_hundredths'
    CONSTRAINT incentive_issuance_amount_unit_scale_check
    CHECK (amount_unit_scale IN ('legacy_hundredths', 'iso4217_minor'));

COMMENT ON COLUMN public.incentive_program.amount_unit_scale IS
  'The unit of reward_value and min_order_cents for an amount off: iso4217_minor (the currency''s minor unit) or legacy_hundredths (hundredths of the major unit, written before 0077). No coupon is issued from a legacy_hundredths program in a currency with other than 2 decimals.';
COMMENT ON COLUMN public.incentive_issuance.amount_unit_scale IS
  'The unit of reward_value for an amount off, copied from the program when the coupon was reserved. No coupon is created from a legacy_hundredths reservation in a currency with other than 2 decimals.';

-- A migration role subject to tenant filtering must fail instead of silently skipping rows.
SET LOCAL row_security = off;

UPDATE public.incentive_program
   SET amount_unit_scale = 'iso4217_minor'
 WHERE reward_type <> 'fixed_amount_off'
    OR currency_code IS NULL
    OR currency_code <> ALL (ARRAY[
    'AFN', 'ALL', 'BHD', 'BIF', 'CLF', 'CLP', 'COP', 'DJF', 'GNF', 'HUF', 'IDR', 'IQD', 'IRR',
    'ISK', 'JOD', 'JPY', 'KMF', 'KPW', 'KRW', 'KWD', 'LAK', 'LBP', 'LYD', 'MGA', 'MMK', 'OMR',
    'PKR', 'PYG', 'RWF', 'SLL', 'SOS', 'SYP', 'TND', 'UGX', 'UYI', 'UYW', 'VND', 'VUV', 'XAF',
    'XOF', 'XPF', 'YER'
    ]);

UPDATE public.incentive_issuance
   SET amount_unit_scale = 'iso4217_minor'
 WHERE reward_type <> 'fixed_amount_off'
    OR currency_code IS NULL
    OR currency_code <> ALL (ARRAY[
    'AFN', 'ALL', 'BHD', 'BIF', 'CLF', 'CLP', 'COP', 'DJF', 'GNF', 'HUF', 'IDR', 'IQD', 'IRR',
    'ISK', 'JOD', 'JPY', 'KMF', 'KPW', 'KRW', 'KWD', 'LAK', 'LBP', 'LYD', 'MGA', 'MMK', 'OMR',
    'PKR', 'PYG', 'RWF', 'SLL', 'SOS', 'SYP', 'TND', 'UGX', 'UYI', 'UYW', 'VND', 'VUV', 'XAF',
    'XOF', 'XPF', 'YER'
    ]);

-- Rows written from here on are saved by currency-aware code.
ALTER TABLE public.incentive_program ALTER COLUMN amount_unit_scale SET DEFAULT 'iso4217_minor';
ALTER TABLE public.incentive_issuance ALTER COLUMN amount_unit_scale SET DEFAULT 'iso4217_minor';
