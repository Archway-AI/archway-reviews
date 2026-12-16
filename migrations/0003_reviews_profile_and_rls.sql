-- Canonical Config-as-Code profile revisions (`reviews-profile.json`, schemaVersion
-- `archway.reviews.profile.v1`) with PostgreSQL 18 `FORCE ROW LEVEL SECURITY`.
-- Versions are immutable append-only revisions; `publish_policy` and `request_policy` remain
-- synchronized inside the same transaction so screening, sweeps, and request scheduling always
-- read the active profile.

create table tenant_profile_revision (
  tenant_id uuid not null references tenant (id),
  version int not null check (version >= 1),
  profile jsonb not null,
  profile_sha256 text not null,
  approved_by_id text not null,
  approved_by_role text not null,
  created_at timestamptz not null,
  primary key (tenant_id, version)
);

alter table tenant_profile_revision enable row level security;
alter table tenant_profile_revision force row level security;

create policy tenant_profile_revision_tenant_isolation on tenant_profile_revision
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
