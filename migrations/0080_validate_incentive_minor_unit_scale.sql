SET LOCAL lock_timeout = '5s';

-- Validates the amount_unit_scale checks 0077 added NOT VALID. This transaction scans both tables
-- under SHARE UPDATE EXCLUSIVE, so reads and writes on incentive_program and incentive_issuance
-- continue while it runs.

ALTER TABLE public.incentive_program
  VALIDATE CONSTRAINT incentive_program_amount_unit_scale_check;

ALTER TABLE public.incentive_issuance
  VALIDATE CONSTRAINT incentive_issuance_amount_unit_scale_check;
