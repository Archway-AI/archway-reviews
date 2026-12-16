-- Hardening migration (PR #10): addresses PG18 FORCE ROW LEVEL SECURITY, append-only revision
-- immutability, privileged rotating-token lookup for NOBYPASSRLS roles, post-erasure link
-- revocation, tenant uninstall tracking, and signed-link first-submission deduplication.

-- 1. Enforce PG18 FORCE ROW LEVEL SECURITY on request_policy (append-only SELECT + INSERT).
alter table request_policy enable row level security;
alter table request_policy force row level security;

create policy request_policy_tenant_select on request_policy
  for select
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
create policy request_policy_tenant_insert on request_policy
  for insert
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

-- 2. Make tenant_profile_revision strictly append-only under FORCE RLS (SELECT + INSERT only;
--    no UPDATE or DELETE policy so even tenant-scoped app roles cannot rewrite audit history).
drop policy if exists tenant_profile_revision_tenant_isolation on tenant_profile_revision;

create policy tenant_profile_revision_tenant_select on tenant_profile_revision
  for select
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
create policy tenant_profile_revision_tenant_insert on tenant_profile_revision
  for insert
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

-- 3. Enforce PG18 FORCE ROW LEVEL SECURITY on workflow_runs, workflow_steps, and workflow_signals
--    with explicit worker-session opt-in (`app.workflow_worker = 'true'`) for cross-workspace polling.
alter table workflow_runs enable row level security;
alter table workflow_runs force row level security;

create policy workflow_runs_workspace_isolation on workflow_runs
  using (
    workspace_id = nullif(current_setting('app.tenant_id', true), '')
    or current_setting('app.workflow_worker', true) = 'true'
  )
  with check (
    workspace_id = nullif(current_setting('app.tenant_id', true), '')
    or current_setting('app.workflow_worker', true) = 'true'
  );

alter table workflow_steps enable row level security;
alter table workflow_steps force row level security;

create policy workflow_steps_parent_isolation on workflow_steps
  using (
    exists (
      select 1 from workflow_runs r
      where r.run_id = workflow_steps.run_id
    )
  )
  with check (
    exists (
      select 1 from workflow_runs r
      where r.run_id = workflow_steps.run_id
    )
  );

alter table workflow_signals enable row level security;
alter table workflow_signals force row level security;

create policy workflow_signals_parent_isolation on workflow_signals
  using (
    exists (
      select 1 from workflow_runs r
      where r.run_id = workflow_signals.run_id
    )
  )
  with check (
    exists (
      select 1 from workflow_runs r
      where r.run_id = workflow_signals.run_id
    )
  );

-- 4. Narrowly scoped SECURITY DEFINER lookup for rotating feed tokens so NOBYPASSRLS application
--    pools resolve (tenant_id, channel) before establishing tenant RLS context without weakening
--    FORCE ROW LEVEL SECURITY on `feed_token`.
create or replace function resolve_feed_token(
  p_token_hash text,
  p_channel text,
  p_now timestamptz
)
returns table (tenant_id uuid, channel text)
language sql
security definer
set search_path = public
as $$
  select ft.tenant_id, ft.channel
  from feed_token ft
  where ft.token_hash = p_token_hash
    and (p_channel is null or ft.channel = p_channel)
    and (ft.expires_at is null or ft.expires_at > p_now)
  limit 1;
$$;

-- 5. Post-erasure collection link revocation marker and tenant uninstall timestamp.
alter table review_request_order
  add column if not exists revoked_at timestamptz;

alter table tenant
  add column if not exists uninstalled_at timestamptz;

-- 6. Database-enforced uniqueness for signed collection-link first submissions per (order, product)
--    so concurrent first submits never create duplicate reviews instead of revisions.
create unique index if not exists review_signed_link_order_product_uniq
  on review (tenant_id, order_id, product_id)
  where verification_method = 'signed_link'
    and order_id is not null
    and product_id is not null
    and state <> 'erased';
