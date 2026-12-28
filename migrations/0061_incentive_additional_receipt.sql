-- A provider can acknowledge the same reserved code with distinct IDs. Retain
-- each extra ID under its issuance, with an independent bounded retry history.
create table public.incentive_additional_receipt (
  tenant_id uuid not null,
  review_id uuid not null,
  external_discount_id text not null,
  revoked_at timestamptz,
  revocation_pending boolean not null default true,
  revocation_attempts integer not null default 0 check (revocation_attempts >= 0),
  revocation_next_attempt_at timestamptz,
  primary key (tenant_id, review_id, external_discount_id),
  foreign key (tenant_id, review_id)
    references public.incentive_issuance (tenant_id, review_id) on delete cascade,
  check (revoked_at is null or not revocation_pending)
);

create index incentive_additional_receipt_due
  on public.incentive_additional_receipt (tenant_id, revocation_next_attempt_at, review_id)
  where revocation_pending;

alter table public.incentive_additional_receipt enable row level security;
alter table public.incentive_additional_receipt force row level security;
create policy incentive_additional_receipt_tenant on public.incentive_additional_receipt
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'reviews_app') then
    grant select, insert on public.incentive_additional_receipt to reviews_app;
    grant update (revoked_at, revocation_pending, revocation_attempts, revocation_next_attempt_at)
      on public.incentive_additional_receipt to reviews_app;
  end if;
end $$;
