-- Count provider calls until the response and receipt commit together. A
-- transport timeout or worker crash leaves the outcome unknown until grant end.
alter table public.incentive_issuance
  add column unresolved_creates bigint not null default 0,
  add constraint incentive_issuance_unresolved_creates_nonnegative
    check (unresolved_creates >= 0) not valid;
