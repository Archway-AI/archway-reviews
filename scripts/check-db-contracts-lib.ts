// Pure static PostgreSQL 18 / RLS / SECURITY DEFINER / grant-app-role / tenant-scope contract
// verifier. Runs in milliseconds without PostgreSQL so drift fails fast in static CI.

export interface DbContractViolation {
  readonly file: string;
  readonly detail: string;
  readonly rule: string;
}

export interface DbContractInput {
  /** Relative POSIX path -> UTF-8 source for TS/JS/SQL files under `src/` and `scripts/`. */
  readonly codeFiles: ReadonlyMap<string, string>;
  /** Numbered migration filename (e.g. `0068_...sql`) -> SQL text (excluding `schema.sql`). */
  readonly migrations: ReadonlyMap<string, string>;
  /** Contents of `migrations/schema.sql`, or null if missing. */
  readonly schemaSql: string | null;
  /** Contents of `scripts/grant-app-role.sql`, or null if missing. */
  readonly grantAppRoleSql: string | null;
}

/** Step 5 froze migrations 0001..0069; new schema changes start at 0070 with strict gates. */
export const FROZEN_MIGRATION_MAX = 69;

const MIGRATION_FILE_RE = /^(\d{4})_[a-z0-9_]+\.sql$/;
const TENANT_SCOPE_OWNER = "src/store/db.ts";
const SELF_CONTRACT_FILES = new Set([
  "scripts/check-db-contracts-lib.ts",
  "scripts/check-db-contracts.ts",
]);

function stripSqlComments(sql: string): string {
  return sql.replace(/--[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "");
}

function stripSqlCommentStatements(sql: string): string {
  return sql.replace(/\bcomment\s+on\s+[^;]*?\bis\s+'(?:''|[^'])*'\s*;/gi, "");
}

function stripTsComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:\\])\/\/[^\n]*/g, "$1");
}

function normalizeSearchPath(raw: string): string {
  return raw
    .trim()
    .replaceAll("'", "")
    .replaceAll('"', "")
    .replace(/\s*,\s*/g, ", ")
    .toLowerCase();
}

interface ParsedDefiner {
  readonly file: string;
  readonly name: string;
  readonly header: string;
}

function collectFinalDefiners(migrations: ReadonlyMap<string, string>): Map<string, ParsedDefiner> {
  const sortedNames = [...migrations.keys()].toSorted();
  const latest = new Map<string, ParsedDefiner>();
  const fnPattern =
    /\bcreate\s+(?:or\s+replace\s+)?function\s+(?:public\.)?([a-z_][a-z0-9_]*)\s*\(([\s\S]*?)\bas\s+\$([a-z0-9_]*)\$/gi;
  for (const file of sortedNames) {
    const cleaned = stripSqlComments(migrations.get(file) ?? "");
    for (const match of cleaned.matchAll(fnPattern)) {
      const name = (match[1] ?? "").toLowerCase();
      const header = match[0] ?? "";
      if (/\bsecurity\s+definer\b/i.test(header)) {
        latest.set(name, { file, name, header });
      }
    }
  }
  return latest;
}

function checkTenantScopeWriters(
  codeFiles: ReadonlyMap<string, string>,
  violations: DbContractViolation[],
): void {
  const legacyWriteRe =
    /(?:set_config\(\s*['"]app\.tenant_id['"]|\bset\s+(?:local\s+)?app\.tenant_id\s*(?:=|\bto\b))/i;
  const rawWorkspaceWriteRe = /\bset_config\(\s*['"]app\.workspace_id['"]/i;

  for (const [file, raw] of [...codeFiles.entries()].toSorted(([a], [b]) => a.localeCompare(b))) {
    if (SELF_CONTRACT_FILES.has(file)) continue;
    const isSql = file.endsWith(".sql");
    const cleaned = isSql ? stripSqlComments(raw) : stripTsComments(raw);

    if (legacyWriteRe.test(cleaned)) {
      violations.push({
        file,
        detail: "writes legacy app.tenant_id GUC",
        rule: isSql
          ? "Use canonical app.workspace_id (Step 5 cutover retired app.tenant_id writers)"
          : `Use bindTenantScope / withTenantTransaction from ${TENANT_SCOPE_OWNER} (canonical app.workspace_id only)`,
      });
    }

    if (!isSql && file !== TENANT_SCOPE_OWNER && rawWorkspaceWriteRe.test(cleaned)) {
      violations.push({
        file,
        detail: "issues raw set_config('app.workspace_id', ...) outside src/store/db.ts",
        rule: `Call bindTenantScope / withTenantTransaction from ${TENANT_SCOPE_OWNER} instead of duplicating tenant-scope SQL`,
      });
    }
  }
}

function checkMigrationsAndDefiners(
  migrations: ReadonlyMap<string, string>,
  grantAppRoleSql: string | null,
  violations: DbContractViolation[],
): void {
  const sortedNames = [...migrations.keys()].toSorted();
  const postFreezeNumbers = new Map<number, string>();
  const allMigrationSqlCleaned: string[] = [];

  for (const file of sortedNames) {
    const sql = migrations.get(file) ?? "";
    const cleaned = stripSqlComments(sql);
    allMigrationSqlCleaned.push(cleaned);

    const match = MIGRATION_FILE_RE.exec(file);
    if (!match) {
      violations.push({
        file: `migrations/${file}`,
        detail: `invalid migration filename ${file}`,
        rule: "Name forward-only migrations as NNNN_snake_case.sql (see docs/database.md)",
      });
      continue;
    }

    const num = Number(match[1]);
    if (num <= FROZEN_MIGRATION_MAX) continue;

    const existing = postFreezeNumbers.get(num);
    if (existing !== undefined) {
      violations.push({
        file: `migrations/${file}`,
        detail: `duplicate migration number ${match[1]} (already used by ${existing})`,
        rule: "Assign a unique sequential migration number > 0069",
      });
    } else {
      postFreezeNumbers.set(num, file);
    }

    if (!/\bset\s+local\s+lock_timeout\s*(?:=|to)\s*/i.test(cleaned)) {
      violations.push({
        file: `migrations/${file}`,
        detail: "missing SET LOCAL lock_timeout guard",
        rule: "Add `SET LOCAL lock_timeout = '5s';` at the top of every new migration (docs/database.md)",
      });
    }

    if (/['"]app\.tenant_id['"]|\bapp\.tenant_id\b/i.test(stripSqlCommentStatements(cleaned))) {
      violations.push({
        file: `migrations/${file}`,
        detail: "references retired legacy GUC app.tenant_id in a post-freeze migration",
        rule: "Use (SELECT public.archway_tenant_id()) in RLS policies and app.workspace_id in self-scopers",
      });
    }

    const createdTables = new Set<string>();
    for (const tableMatch of cleaned.matchAll(
      /\bcreate\s+table\s+(?:if\s+not\s+exists\s+)?(?:public\.)?([a-z_][a-z0-9_]*)\b/gi,
    )) {
      const tableName = (tableMatch[1] ?? "").toLowerCase();
      if (tableName && tableName !== "schema_migrations") createdTables.add(tableName);
    }

    for (const table of createdTables) {
      const escaped = table.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const enableRls = new RegExp(
        `\\balter\\s+table\\s+(?:only\\s+)?(?:public\\.)?${escaped}\\s+enable\\s+row\\s+level\\s+security\\b`,
        "i",
      );
      const forceRls = new RegExp(
        `\\balter\\s+table\\s+(?:only\\s+)?(?:public\\.)?${escaped}\\s+force\\s+row\\s+level\\s+security\\b`,
        "i",
      );
      const commentTable = new RegExp(
        `\\bcomment\\s+on\\s+table\\s+(?:public\\.)?${escaped}\\s+is\\b`,
        "i",
      );
      if (!enableRls.test(cleaned) || !forceRls.test(cleaned)) {
        violations.push({
          file: `migrations/${file}`,
          detail: `new table public.${table} lacks ENABLE and FORCE ROW LEVEL SECURITY`,
          rule: "Add `ALTER TABLE public.<table> ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY` in the same migration",
        });
      }
      if (!commentTable.test(cleaned)) {
        violations.push({
          file: `migrations/${file}`,
          detail: `new table public.${table} lacks COMMENT ON TABLE`,
          rule: "Add `COMMENT ON TABLE public.<table> IS '...'` (enforced by test/store/pg-contract-gate.test.ts)",
        });
      }
    }
  }

  const allCleaned = allMigrationSqlCleaned.join("\n");
  const grantCleaned = grantAppRoleSql === null ? "" : stripSqlComments(grantAppRoleSql);
  const definers = collectFinalDefiners(migrations);

  for (const def of definers.values()) {
    const searchPaths = [...def.header.matchAll(/\bset\s+search_path\s*(?:=|to)\s*([^\n;]+)/gi)];
    if (searchPaths.length === 0) {
      violations.push({
        file: `migrations/${def.file}`,
        detail: `SECURITY DEFINER function public.${def.name}() lacks pinned SET search_path`,
        rule: "Pin `SET search_path = pg_catalog, pg_temp` and `SET row_security = off` on every SECURITY DEFINER function (migration 0032)",
      });
    } else {
      for (const sp of searchPaths) {
        const normalized = normalizeSearchPath(sp[1] ?? "");
        if (normalized !== "pg_catalog, pg_temp") {
          violations.push({
            file: `migrations/${def.file}`,
            detail: `SECURITY DEFINER function public.${def.name}() has unsafe search_path "${normalized}"`,
            rule: "Pin `SET search_path = pg_catalog, pg_temp` (never include `public`; place `pg_temp` last)",
          });
        }
      }
    }

    if (!/\bset\s+row_security\s*(?:=|to)\s*'?off'?\b/i.test(def.header)) {
      violations.push({
        file: `migrations/${def.file}`,
        detail: `SECURITY DEFINER function public.${def.name}() lacks SET row_security = off`,
        rule: "Add `SET row_security = off` alongside `SET search_path = pg_catalog, pg_temp` on every SECURITY DEFINER function",
      });
    }

    const escapedName = def.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const revokePublic = new RegExp(
      `\\brevoke\\s+all\\s+on\\s+function[\\s\\S]*?\\b(?:public\\.)?${escapedName}\\s*\\([\\s\\S]*?\\bfrom\\s+public\\b`,
      "i",
    );
    if (!revokePublic.test(allCleaned)) {
      violations.push({
        file: `migrations/${def.file}`,
        detail: `SECURITY DEFINER function public.${def.name}() has no REVOKE ALL ... FROM PUBLIC in migrations`,
        rule: "Revoke default PUBLIC execute privilege on every SECURITY DEFINER function",
      });
    }

    if (grantAppRoleSql !== null) {
      const grantExec = new RegExp(`\\bpublic\\.${escapedName}\\s*\\(`, "i");
      if (!grantExec.test(grantCleaned)) {
        violations.push({
          file: "scripts/grant-app-role.sql",
          detail: `missing GRANT EXECUTE for SECURITY DEFINER function public.${def.name}()`,
          rule: "Keep scripts/grant-app-role.sql synchronized with all SECURITY DEFINER lookup functions",
        });
      }
    }
  }
}

function checkGrantAppRole(
  grantAppRoleSql: string | null,
  violations: DbContractViolation[],
): void {
  if (grantAppRoleSql === null) {
    violations.push({
      file: "scripts/grant-app-role.sql",
      detail: "missing scripts/grant-app-role.sql",
      rule: "Maintain least-privilege reviews_app grants in scripts/grant-app-role.sql",
    });
    return;
  }

  const cleaned = stripSqlComments(grantAppRoleSql);
  if (!/rolsuper\s+or\s+rolbypassrls/i.test(cleaned)) {
    violations.push({
      file: "scripts/grant-app-role.sql",
      detail: "missing guard refusing rolsuper or rolbypassrls on reviews_app",
      rule: "Refuse granting privileges when reviews_app holds rolsuper or rolbypassrls",
    });
  }
  if (!/revoke\s+temporary\s+on\s+database\s+%I\s+from\s+public/i.test(cleaned)) {
    violations.push({
      file: "scripts/grant-app-role.sql",
      detail: "does not revoke database TEMPORARY privilege from PUBLIC",
      rule: "Revoke TEMPORARY on database from PUBLIC and reviews_app (migration 0032 hardening)",
    });
  }
  if (!/revoke\s+temporary\s+on\s+database\s+%I\s+from\s+reviews_app/i.test(cleaned)) {
    violations.push({
      file: "scripts/grant-app-role.sql",
      detail: "does not revoke database TEMPORARY privilege from reviews_app",
      rule: "Revoke TEMPORARY on database from PUBLIC and reviews_app (migration 0032 hardening)",
    });
  }
  if (!/revoke\s+truncate\b[\s\S]*?\bfrom\s+reviews_app/i.test(cleaned)) {
    violations.push({
      file: "scripts/grant-app-role.sql",
      detail: "does not revoke TRUNCATE on public tables from reviews_app",
      rule: "Revoke TRUNCATE, REFERENCES, TRIGGER from reviews_app (TRUNCATE bypasses RLS and triggers)",
    });
  }
  if (!/\bpublic\.archway_tenant_id\s*\(\s*\)/i.test(cleaned)) {
    violations.push({
      file: "scripts/grant-app-role.sql",
      detail: "does not grant EXECUTE on public.archway_tenant_id() to reviews_app",
      rule: "Grant EXECUTE on public.archway_tenant_id() to reviews_app (migration 0068)",
    });
  }
}

function checkSchemaSnapshot(schemaSql: string | null, violations: DbContractViolation[]): void {
  if (schemaSql === null || schemaSql.trim().length === 0) {
    violations.push({
      file: "migrations/schema.sql",
      detail: "missing or empty canonical migrations/schema.sql snapshot",
      rule: "Keep normalized PG18 schema snapshot committed in migrations/schema.sql (docs/database.md)",
    });
    return;
  }

  for (const line of schemaSql.replace(/\r\n/g, "\n").split("\n")) {
    if (/^\\(?:un)?restrict\b/.test(line)) {
      violations.push({
        file: "migrations/schema.sql",
        detail: `contains volatile pg_dump meta-command (${line.trim()})`,
        rule: "Strip PG18 \\restrict/\\unrestrict lines when regenerating migrations/schema.sql",
      });
      break;
    }
    if (line.includes("pg_attver")) {
      violations.push({
        file: "migrations/schema.sql",
        detail: "contains volatile PG18 pg_attver marker",
        rule: "Strip volatile pg_attver lines when regenerating migrations/schema.sql",
      });
      break;
    }
    if (
      /^SET\s+(?:transaction_timeout|idle_in_transaction_session_timeout|default_table_access_method)\s*=/.test(
        line,
      )
    ) {
      violations.push({
        file: "migrations/schema.sql",
        detail: `contains volatile session header (${line.trim()})`,
        rule: "Strip volatile PG18 session timeout/access-method SET headers from migrations/schema.sql",
      });
      break;
    }
  }
}

export function checkDbContracts(input: DbContractInput): DbContractViolation[] {
  const violations: DbContractViolation[] = [];
  checkTenantScopeWriters(input.codeFiles, violations);
  checkMigrationsAndDefiners(input.migrations, input.grantAppRoleSql, violations);
  checkGrantAppRole(input.grantAppRoleSql, violations);
  checkSchemaSnapshot(input.schemaSql, violations);
  return violations;
}
