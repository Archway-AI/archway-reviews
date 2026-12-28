# Archway Reviews Database Architecture (PostgreSQL 18)

Archway Reviews runs on **PostgreSQL 18+** with forward-only SQL migrations in `migrations/` (`0001`..`0071`), least-privilege runtime role isolation (`reviews_app`, `NOSUPERUSER NOBYPASSRLS`), and `ENABLE + FORCE ROW LEVEL SECURITY` on every tenant-scoped table.

## Store selection

[0070](../migrations/0070_review_feature.sql) adds nullable approval fields, a constant version default, a check on new writes and a trigger on the existing RLS-protected review. The short table lock is separate from validation. [0071](../migrations/0071_review_feature_recent.sql) validates existing rows and checks the partial index. See the [rollout and recovery steps](store-selection.md#rollout-and-recovery) before running either on a busy store. These migrations require separate approval for production.

## Connector delivery history

Migration `0069` keeps `integration_delivery_log` for store-wide reads and adds an ordered index for [connector history](integration-delivery-evidence.md#verification). Each delivery insert maintains both indexes. Check storage, write traffic, replication lag and maintenance headroom before rollout. The five-second lock timeout limits each wait for a lock. A regular index build can block writes for the entire build.

For a large or busy table, an authorized database operator should first check the count of historical `connector_kind` values outside `INTEGRATION_KINDS` in [the domain](../src/domain/ecosystem-integrations.ts). Avoid logging the values themselves. Investigate any exceptions before proceeding. Excessively large text keys can prevent a B-tree build. Preserve the original rows.

Run the count under the authorized migration role with full visibility. Compare this list with the deployed domain before using it.

```sql
SELECT count(*) AS unexpected_kinds FROM public.integration_delivery
WHERE connector_kind IS NULL
   OR connector_kind NOT IN ('klaviyo', 'archway_helpdesk', 'gorgias', 'zendesk', 'loyalty');
```

After approval, prebuild outside the migration transaction using a dedicated operator session.

```sql
CREATE INDEX CONCURRENTLY integration_delivery_connector_log
  ON public.integration_delivery (tenant_id, connector_kind, created_at DESC, id DESC);

SELECT indisvalid, indisready, pg_get_indexdef(indexrelid)
FROM pg_index
WHERE indrelid = 'public.integration_delivery'::regclass
  AND indexrelid = 'public.integration_delivery_connector_log'::regclass;
```

Require one row, both flags true and the exact B-tree definition in [0069](../migrations/0069_integration_delivery_connector_log.sql). Then run the normal migrator. It reuses a matching prebuild and refuses an invalid or different index without recording the migration. On failure, stop and inspect the build and blocking transactions. Resolve the cause and have the operator repair the prebuild under the change procedure before retrying. A code rollback can leave both indexes in place. Keep the migration history intact.

## Tenant Scope Helper (`public.archway_tenant_id()`)

Migration `0068_rls_tenant_helper_and_comments.sql` defines `public.archway_tenant_id() RETURNS uuid` (`LANGUAGE plpgsql STABLE SECURITY INVOKER PARALLEL RESTRICTED SET search_path = pg_catalog`) and rewrites all standard UUID tenant-scoped RLS policies in-place to `(SELECT public.archway_tenant_id())` so PostgreSQL 18 evaluates the helper as an `InitPlan` rather than per row, with zero duplicate permissive policies.

### Strict Dual-GUC Truth Table

During the rolling-upgrade transition from legacy `app.tenant_id` to canonical `app.workspace_id`, `public.archway_tenant_id()` enforces a fail-closed, conflict-rejecting truth table (no silent `COALESCE` preference):

| `app.workspace_id`      | `app.tenant_id`           | Result                                                                              |
| ----------------------- | ------------------------- | ----------------------------------------------------------------------------------- |
| Missing / empty         | Missing / empty           | `NULL` (fail-closed: `SELECT` sees 0 rows, `INSERT`/`UPDATE` rejected with `42501`) |
| Valid UUID `A`          | Missing / empty           | Returns `A`                                                                         |
| Missing / empty         | Valid UUID `A`            | Returns `A` (rolling-upgrade compatibility)                                         |
| Valid UUID `A`          | Valid UUID `A`            | Returns `A`                                                                         |
| Valid UUID `A`          | Valid UUID `B` (`A <> B`) | Raises `22023` (`conflicting tenant scope GUCs`)                                    |
| Malformed non-empty     | Missing / empty / valid   | Raises `22P02` (`invalid_text_representation`)                                      |
| Missing / empty / valid | Malformed non-empty       | Raises `22P02` (`invalid_text_representation`)                                      |

### Runtime Dual-Write Scoping

All runtime transaction scopers (`withTenantTransaction` and `withRepeatableReadTenantTransaction` in `src/store/db.ts`, plus tenant-setup scopes in `src/service/review-core.ts`) dual-write both `app.workspace_id` and `app.tenant_id` identically in a single round-trip with `is_local = true` inside explicit transactions, ensuring transaction-pool safety across PgBouncer and Neon.

## Identity Boundaries (Astra Wave 3A)

Reviews intentionally preserves `tenant_id uuid` as its internal Reviews tenant identifier rather than mechanically renaming it to `workspace_id`.

### Distinct `tenant_id` vs Host `workspace_id` in `email_opt_out_inbox`

Migration `0020_email_opt_out_inbox.sql` already models **both** identities in its primary key:

```sql
tenant_id uuid NOT NULL REFERENCES tenant(id),
workspace_id uuid NOT NULL,
event_id uuid NOT NULL,
PRIMARY KEY (tenant_id, workspace_id, event_id)
```

`src/service/email-opt-out.ts` validates both UUIDs independently, hashes `[tenantId, workspaceId, eventId, customerId]` into `recipient_digest`, and uses the composite primary key for conflict and replay detection:

- `tenant_id` identifies the Reviews application tenant (`public.tenant.id`) and governs RLS isolation (`tenant_id = (SELECT public.archway_tenant_id())`).
- `workspace_id` identifies the external host workspace that emitted `archway.email.opt_out.v1`.

Collapsing `tenant_id` into `workspace_id` is structurally invalid because the two columns represent different security and domain boundaries.

## Preserved Specialized Authorization Policies

Standard tenant-UUID tables use `(SELECT public.archway_tenant_id())`. The following specialized authorization boundaries from migrations `0009`, `0017`, `0023`, and `0025`/`0032` are intentionally preserved intact and must not be flattened into the generic UUID helper:

1. **Workflow engine worker opt-in (`0009_rls_and_token_lookup_hardening.sql`)**:
   - `public.workflow_runs` (`workflow_runs_workspace_isolation`): isolates by text `workspace_id = NULLIF(current_setting('app.tenant_id', true), '')` OR explicit worker opt-in `current_setting('app.workflow_worker', true) = 'true'`.
   - `public.workflow_steps` (`workflow_steps_parent_isolation`) and `public.workflow_signals` (`workflow_signals_parent_isolation`): delegate authorization via `EXISTS (SELECT 1 FROM workflow_runs r WHERE r.run_id = ...)`.
2. **Encrypted host token custody (`0017_token_custody.sql`)**:
   - `public.host_token_custody` (`host_token_custody_grant_isolation`): isolates by `tenant_key || '|' || app = NULLIF(current_setting('app.token_custody_grant', true), '')`, set transaction-locally in `src/store/token-custody.ts`.
3. **Host webhook delivery and replay ledgers (`0023_security_audit_hardening.sql`)**:
   - `public.host_webhook_delivery` (`host_webhook_delivery_tenant_key_isolation`) and `public.host_webhook_replay` (`host_webhook_replay_tenant_key_isolation`): isolate by `tenant_key = NULLIF(current_setting('app.webhook_tenant_key', true), '')`, set transaction-locally in `src/store/webhook-ledger.ts`.
4. **Cross-tenant shared product review groups (`0025`, `0029`, `0032`, `0068`)**:
   - `public.review` (`review_shared_group_read`), `public.review_revision` (`review_revision_shared_group_read`), and `public.product_rating_summary` (`product_rating_summary_shared_group_read`) allow target tenants to read accepted shares from active owners via the hardened `SECURITY DEFINER` function `public.shared_readable_products()` (which now reads `(SELECT public.archway_tenant_id())`).

## Schema Snapshot and Live PG18 Contract Gate

- **Frozen migration history**: Historical migrations `0001..0067` are never edited. Every schema change lands as a new numbered forward-only migration with `SET LOCAL lock_timeout = '5s'`.
- **Canonical schema snapshot**: `migrations/schema.sql` is a deterministic PostgreSQL 18 `pg_dump --schema-only --no-owner --no-privileges --exclude-table=public.schema_migrations` output stripped of volatile PG18 headers (`--` comments, `\restrict`/`\unrestrict`, session timeout `SET` lines, `pg_attver`). `src/store/migrate.ts` ignores `schema.sql`.
- **Live PG18 contract gate**: `test/store/pg-contract-gate.test.ts` verifies under `reviews_app` (`NOSUPERUSER NOBYPASSRLS`) on live PostgreSQL 18:
  - Two-tenant isolation across dual-write, `app.workspace_id`-only, and `app.tenant_id`-only scopes.
  - Fail-closed behavior when both GUCs are unset (`0` rows / `42501`).
  - Conflict rejection (`22023`) when `app.workspace_id <> app.tenant_id`.
  - Malformed UUID rejection (`22P02`) on either GUC without short-circuiting.
  - Single-backend physical connection reuse (`max: 1`) across commits, rollbacks, and `ROLLBACK TO SAVEPOINT`.
  - Complete `COMMENT ON TABLE` coverage across all Reviews tables, preserved `0009`/`0017`/`0023` specialized policies, and zero drift against `migrations/schema.sql`.
