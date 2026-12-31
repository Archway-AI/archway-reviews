# Archway Reviews Database Architecture (PostgreSQL 18)

Archway Reviews runs on **PostgreSQL 18+** with forward-only SQL migrations in `migrations/` (`0001`..`0070`), least-privilege runtime role isolation (`reviews_app`, `NOSUPERUSER NOBYPASSRLS`), and `ENABLE + FORCE ROW LEVEL SECURITY` on every tenant-scoped table.

## Tenant Scope Helper (`public.archway_tenant_id()`)

Migration `0068_rls_tenant_helper_and_comments.sql` moved standard UUID tenant policies to `(SELECT public.archway_tenant_id())` so PostgreSQL 18 evaluates scope once per statement as an InitPlan. Migration `0070_retire_legacy_guc_reader.sql` completes Step 6 by replacing the helper in place.

### Step 6 tenant scope

`public.archway_tenant_id()` reads only `app.workspace_id`. The legacy `app.tenant_id` setting is retired and ignored, even when it conflicts with the canonical UUID or contains malformed text.

| `app.workspace_id`  | Result                                                                       |
| ------------------- | ---------------------------------------------------------------------------- |
| Missing or empty    | `NULL`. Private tenant rows are invisible. Tenant inserts fail with `42501`. |
| Valid UUID          | Returns that UUID.                                                           |
| Malformed non-empty | Raises `22P02` (`invalid_text_representation`).                              |

Before rolling back to any writer that depends on legacy fallback, deploy a forward migration that restores the dual reader on every affected database.

### Runtime scoping

The transaction wrappers in `src/store/db.ts` and the binders in `src/service/review-core.ts` set only `app.workspace_id` to the Reviews tenant UUID. Each bind uses one round trip with `is_local = true` inside an explicit transaction. Self-scoping SQL routines use the same setting when they need to establish scope and preserve any matching caller scope.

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

Standard tenant-UUID tables use `(SELECT public.archway_tenant_id())`. The database also enforces specialized authorization policies.

1. **Workflow engine worker opt-in (`0009`, `0069`)**
   - `public.workflow_runs` (`workflow_runs_workspace_isolation`): isolates by text `workspace_id = (SELECT public.archway_tenant_id())::text` OR explicit worker opt-in `current_setting('app.workflow_worker', true) = 'true'`.
   - `public.workflow_steps` (`workflow_steps_parent_isolation`) and `public.workflow_signals` (`workflow_signals_parent_isolation`): delegate authorization via `EXISTS (SELECT 1 FROM workflow_runs r WHERE r.run_id = ...)`.
2. **Encrypted host token custody (`0017_token_custody.sql`)**:
   - `public.host_token_custody` (`host_token_custody_grant_isolation`): isolates by `tenant_key || '|' || app = NULLIF(current_setting('app.token_custody_grant', true), '')`, set transaction-locally in `src/store/token-custody.ts`.
3. **Host webhook delivery and replay ledgers (`0023_security_audit_hardening.sql`)**:
   - `public.host_webhook_delivery` (`host_webhook_delivery_tenant_key_isolation`) and `public.host_webhook_replay` (`host_webhook_replay_tenant_key_isolation`): isolate by `tenant_key = NULLIF(current_setting('app.webhook_tenant_key', true), '')`, set transaction-locally in `src/store/webhook-ledger.ts`.
4. **Cross-tenant shared product review groups (`0025`, `0029`, `0032`, `0068`)**:
   - `public.review` (`review_shared_group_read`), `public.review_revision` (`review_revision_shared_group_read`), and `public.product_rating_summary` (`product_rating_summary_shared_group_read`) allow target tenants to read accepted shares from active owners via the hardened `SECURITY DEFINER` function `public.shared_readable_products()` (which now reads `(SELECT public.archway_tenant_id())`).

## Schema Snapshot and Live PG18 Contract Gate

- **Frozen migration history**: Step 6 preserves all 70 numbered migrations through `0069` byte for byte. Every schema change lands as a new numbered forward-only migration with `SET LOCAL lock_timeout = '5s'`.
- **Canonical schema snapshot**: `migrations/schema.sql` is a deterministic PostgreSQL 18 `pg_dump --schema-only --no-owner --no-privileges --exclude-table=public.schema_migrations` output stripped of volatile PG18 headers (`--` comments, `\restrict`/`\unrestrict`, session timeout `SET` lines, `pg_attver`). `src/store/migrate.ts` ignores `schema.sql`.
- **Live PG18 contract gate**: `test/store/pg-contract-gate.test.ts` verifies under `reviews_app` (`NOSUPERUSER NOBYPASSRLS`) on live PostgreSQL 18:
  - Canonical-only production writers and two-tenant isolation. Valid and malformed legacy values confer no scope and have no effect on canonical scope.
  - Fail-closed behavior for missing or empty canonical scope and `22P02` for malformed canonical UUIDs.
  - Single-backend physical connection reuse (`max: 1`) across commits, rollbacks, and `ROLLBACK TO SAVEPOINT`.
  - Complete `COMMENT ON TABLE` coverage across all Reviews tables, preserved `0009`/`0017`/`0023` specialized policies, and zero drift against `migrations/schema.sql`.
