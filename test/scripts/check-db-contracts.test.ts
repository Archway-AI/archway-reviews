import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { checkDbContracts, type DbContractInput } from "../../scripts/check-db-contracts-lib.ts";

const SCRIPT_PATH = resolve(import.meta.dirname, "../../scripts/check-db-contracts.ts");

const MINIMAL_GOOD_GRANT = `
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'reviews_app' and (rolsuper or rolbypassrls)) then
    raise exception 'reviews_app must be NOSUPERUSER NOBYPASSRLS';
  end if;
  execute format('revoke temporary on database %I from public', current_database());
  execute format('revoke temporary on database %I from reviews_app', current_database());
  revoke truncate, references, trigger on all tables in schema public from reviews_app;
  grant execute on function public.archway_tenant_id(), public.resolve_feed_token(text, text, timestamptz) to reviews_app;
end $$;
`;

const MINIMAL_GOOD_DEFINER = `
create or replace function public.resolve_feed_token(p_token_hash text, p_channel text, p_now timestamptz)
returns table (tenant_id uuid, channel text)
language sql
security definer
set search_path = pg_catalog, pg_temp
set row_security = off
as $$
  select null::uuid, null::text;
$$;
revoke all on function public.resolve_feed_token(text, text, timestamptz) from public;
`;

function validInput(overrides: Partial<DbContractInput> = {}): DbContractInput {
  return {
    codeFiles: new Map([
      [
        "src/store/db.ts",
        `export async function bindTenantScope(db, tenantId) { await db.query("select set_config('app.workspace_id', $1, true)", [tenantId]); }`,
      ],
      ["src/service/review-core.ts", `await bindTenantScope(db, tenantId);`],
      [
        "scripts/check-published-ratings.sql",
        `SET LOCAL app.workspace_id = '00000000-0000-0000-0000-000000000000';`,
      ],
    ]),
    migrations: new Map([["0032_harden_definer_search_path_and_temp.sql", MINIMAL_GOOD_DEFINER]]),
    schemaSql: "CREATE TABLE public.tenant (id uuid PRIMARY KEY);\n",
    grantAppRoleSql: MINIMAL_GOOD_GRANT,
    ...overrides,
  };
}

function makeTempTree(files: Readonly<Record<string, string>>): string {
  const root = mkdtempSync(join(tmpdir(), "db-contracts-"));
  for (const [rel, body] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, body, "utf8");
  }
  return root;
}

describe("static DB contracts checker", () => {
  it("accepts a clean canonical-scope codebase and hardened migrations", () => {
    expect(checkDbContracts(validInput())).toEqual([]);
  });

  it("rejects legacy app.tenant_id writers and duplicated raw app.workspace_id writers outside src/store/db.ts", () => {
    const violations = checkDbContracts(
      validInput({
        codeFiles: new Map([
          [
            "src/store/db.ts",
            `await db.query("select set_config('app.tenant_id', $1, true), set_config('app.workspace_id', $1, true)", [tenantId]);`,
          ],
          [
            "src/service/review-core.ts",
            `await db.query("select set_config('app.workspace_id', $1, true)", [tenantId]);`,
          ],
          [
            "scripts/fix-okendo-product-ids.sql",
            `set app.tenant_id = '00000000-0000-0000-0000-000000000000';`,
          ],
        ]),
      }),
    );

    expect(violations).toEqual([
      expect.objectContaining({
        file: "scripts/fix-okendo-product-ids.sql",
        detail: expect.stringContaining("app.tenant_id"),
      }),
      expect.objectContaining({
        file: "src/service/review-core.ts",
        detail: expect.stringContaining("set_config('app.workspace_id'"),
        rule: expect.stringContaining("bindTenantScope"),
      }),
      expect.objectContaining({
        file: "src/store/db.ts",
        detail: expect.stringContaining("app.tenant_id"),
      }),
    ]);
  });

  it("rejects unhardened SECURITY DEFINER functions (missing pg_catalog, pg_temp search_path or row_security=off)", () => {
    const pre0032 = `
create or replace function public.resolve_feed_token(p_token_hash text, p_channel text, p_now timestamptz)
returns table (tenant_id uuid, channel text)
language sql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select null::uuid, null::text;
$$;
`;
    const violations = checkDbContracts(
      validInput({
        migrations: new Map([["0016_security_hardening.sql", pre0032]]),
      }),
    );
    expect(violations.map((v) => v.detail)).toEqual([
      expect.stringContaining('unsafe search_path "pg_catalog, public, pg_temp"'),
      expect.stringContaining("lacks SET row_security = off"),
      expect.stringContaining("no REVOKE ALL ... FROM PUBLIC"),
    ]);
  });

  it("enforces lock_timeout, canonical scope, FORCE RLS, and COMMENT ON TABLE on post-freeze migrations (>= 0070)", () => {
    const bad0070 = `
create table public.new_feature_log (
  id uuid primary key,
  tenant_id uuid not null
);
create policy new_feature_isolation on public.new_feature_log
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
`;
    const violations = checkDbContracts(
      validInput({
        migrations: new Map([
          ["0032_harden_definer_search_path_and_temp.sql", MINIMAL_GOOD_DEFINER],
          ["0070_new_feature.sql", bad0070],
        ]),
      }),
    );
    expect(violations.map((v) => v.detail)).toEqual([
      expect.stringContaining("missing SET LOCAL lock_timeout"),
      expect.stringContaining("app.tenant_id"),
      expect.stringContaining("ENABLE and FORCE ROW LEVEL SECURITY"),
      expect.stringContaining("COMMENT ON TABLE"),
    ]);

    const good0070 = `
SET LOCAL lock_timeout = '5s';
CREATE TABLE public.new_feature_log (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL
);
ALTER TABLE public.new_feature_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.new_feature_log FORCE ROW LEVEL SECURITY;
CREATE POLICY new_feature_isolation ON public.new_feature_log
  USING (tenant_id = (SELECT public.archway_tenant_id()))
  WITH CHECK (tenant_id = (SELECT public.archway_tenant_id()));
COMMENT ON TABLE public.new_feature_log IS 'Feature audit ledger scoped by tenant. Legacy app.tenant_id is retired.';
`;
    expect(
      checkDbContracts(
        validInput({
          migrations: new Map([
            ["0032_harden_definer_search_path_and_temp.sql", MINIMAL_GOOD_DEFINER],
            ["0070_new_feature.sql", good0070],
          ]),
        }),
      ),
    ).toEqual([]);
  });

  it("rejects missing TEMP revokes in grant-app-role.sql and volatile PG18 lines in schema.sql", () => {
    const violations = checkDbContracts(
      validInput({
        grantAppRoleSql: "grant usage on schema public to reviews_app;",
        schemaSql: "\\restrict abc\nCREATE TABLE public.tenant (id uuid);\n",
      }),
    );
    expect(violations.some((v) => v.file === "scripts/grant-app-role.sql")).toBe(true);
    expect(violations.some((v) => v.file === "migrations/schema.sql")).toBe(true);
  });

  it("runs CLI against a temp directory and exits non-zero on violation", () => {
    const root = makeTempTree({
      "src/store/db.ts": `await db.query("select set_config('app.tenant_id', $1, true)", [id]);`,
      "migrations/0032_harden.sql": MINIMAL_GOOD_DEFINER,
      "migrations/schema.sql": "CREATE TABLE public.tenant (id uuid);\n",
      "scripts/grant-app-role.sql": MINIMAL_GOOD_GRANT,
    });
    try {
      expect(() =>
        execFileSync(process.execPath, [SCRIPT_PATH, "--root", root], {
          encoding: "utf8",
          stdio: "pipe",
        }),
      ).toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
