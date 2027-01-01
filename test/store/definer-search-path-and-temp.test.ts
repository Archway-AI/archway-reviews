import { randomBytes, randomUUID } from "node:crypto";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createProductGroupService } from "../../src/service/product-groups.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { migrate } from "../../src/store/migrate.ts";
import { createWorld, lead, reviewInput, type World } from "../support/world.ts";

const MIGRATIONS_DIR = fileURLToPath(new URL("../../migrations/", import.meta.url));
const MIGRATION_0032 = "0032_harden_definer_search_path_and_temp.sql";
const GRANT_SCRIPT = readFileSync(
  new URL("../../scripts/grant-app-role.sql", import.meta.url),
  "utf8",
);

const EXPECTED_DEFINERS = [
  "public.claim_api_replay_nonce(p_scope text, p_nonce_hash bytea, p_expires_at timestamp with time zone, p_now timestamp with time zone)",
  "public.lookup_onsite_verification_tenant(p_token_hash bytea)",
  "public.prune_api_replay_nonces(p_before timestamp with time zone, p_limit integer)",
  "public.resolve_feed_token(p_token_hash text, p_channel text, p_now timestamp with time zone)",
  "public.resolve_installed_commerce_tenant(p_org_key text, p_org_uuid uuid)",
  "public.resolve_installed_shopify_tenant(p_shop_domain text)",
  "public.resolve_shopify_tenant_by_identity(p_shop_id text, p_shop_domain text)",
  "public.resolve_video_asset_tenant(p_provider text, p_external_asset_id text)",
  "public.shared_readable_products()",
] as const;

const HARDENED_BY_0032 = [
  "resolve_feed_token",
  "resolve_installed_commerce_tenant",
  "resolve_installed_shopify_tenant",
  "resolve_shopify_tenant_by_identity",
  "resolve_video_asset_tenant",
  "shared_readable_products",
] as const;

const ADDED_BY_0071 = [
  "claim_api_replay_nonce",
  "lookup_onsite_verification_tenant",
  "prune_api_replay_nonces",
] as const;

interface ParsedDefiner {
  readonly file: string;
  readonly name: string;
  readonly header: string;
}

function stripSqlComments(sql: string): string {
  return sql.replace(/--[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "");
}

function collectFinalDefinerHeaders(): Map<string, ParsedDefiner> {
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((name) => name.endsWith(".sql") && name !== "schema.sql")
    .toSorted();
  const latest = new Map<string, ParsedDefiner>();
  const fnPattern =
    /\bcreate\s+(?:or\s+replace\s+)?function\s+(?:public\.)?([a-z_][a-z0-9_]*)\s*\(([\s\S]*?)\bas\s+\$([a-z0-9_]*)\$/gi;
  for (const file of files) {
    const cleaned = stripSqlComments(readFileSync(join(MIGRATIONS_DIR, file), "utf8"));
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

describe("SECURITY DEFINER search_path and database TEMPORARY hardening (migration 0032)", () => {
  describe("static migration and grant-script audit", () => {
    it("pins every SECURITY DEFINER function's final migration definition to search_path = pg_catalog, pg_temp and row_security = off", () => {
      const latest = collectFinalDefinerHeaders();
      expect([...latest.keys()].toSorted()).toEqual(
        [...HARDENED_BY_0032, ...ADDED_BY_0071].toSorted(),
      );

      for (const def of latest.values()) {
        const searchPathMatches = [...def.header.matchAll(/\bset\s+search_path\s*=\s*([^\n;]+)/gi)];
        expect(
          searchPathMatches.length,
          `${def.file}:${def.name} must pin SET search_path`,
        ).toBeGreaterThanOrEqual(1);
        for (const sp of searchPathMatches) {
          const normalized = (sp[1] ?? "")
            .trim()
            .replace(/\s*,\s*/g, ", ")
            .toLowerCase();
          expect(normalized, `${def.file}:${def.name} search_path`).toBe("pg_catalog, pg_temp");
        }
        expect(
          /\bset\s+row_security\s*=\s*off\b/i.test(def.header),
          `${def.file}:${def.name} must pin SET row_security = off`,
        ).toBe(true);
      }

      const migration0032 = stripSqlComments(
        readFileSync(join(MIGRATIONS_DIR, MIGRATION_0032), "utf8"),
      );
      expect(migration0032).toMatch(/revoke\s+all\s+on\s+function[\s\S]*from\s+public\s*;/i);
      for (const name of HARDENED_BY_0032) {
        expect(migration0032, `${MIGRATION_0032} must mention ${name}`).toContain(
          `public.${name}(`,
        );
      }
      const grantScript = stripSqlComments(GRANT_SCRIPT);
      for (const name of latest.keys()) {
        expect(grantScript, `grant-app-role.sql must grant ${name}`).toContain(`public.${name}(`);
      }
      expect(migration0032).toMatch(/revoke\s+temporary\s+on\s+database\s+%I\s+from\s+public/i);
      expect(migration0032).toMatch(
        /revoke\s+temporary\s+on\s+database\s+%I\s+from\s+reviews_app/i,
      );
      expect(migration0032).toMatch(/pg_catalog\.pg_roles/i);
    });

    it("revokes database TEMPORARY privilege from PUBLIC and reviews_app in scripts/grant-app-role.sql", () => {
      const cleaned = stripSqlComments(GRANT_SCRIPT);
      expect(cleaned).toMatch(/revoke\s+temporary\s+on\s+database\s+%I\s+from\s+public/i);
      expect(cleaned).toMatch(/revoke\s+temporary\s+on\s+database\s+%I\s+from\s+reviews_app/i);
    });
  });

  describe("live PostgreSQL 18 catalog, privilege, execution, and pg_temp shadowing checks", () => {
    let w: World;
    let restricted: pg.Pool;

    beforeAll(async () => {
      w = await createWorld();
      await w.pool.query(`
        do $$
        begin
          if not exists (select 1 from pg_roles where rolname = 'reviews_app') then
            create role reviews_app nologin nosuperuser nocreatedb nocreaterole nobypassrls;
          end if;
        exception when duplicate_object or unique_violation then null;
        end $$;`);
      await w.pool.query(GRANT_SCRIPT);
      restricted = new pg.Pool({
        connectionString: w.pool.options.connectionString,
        options: "-c role=reviews_app",
        max: 2,
      });
    });

    afterAll(async () => {
      await restricted.end();
      await w.close();
    });

    it("revokes TEMP from PUBLIC and reviews_app directly via migration 0032 on a freshly migrated database and stays idempotent", async () => {
      const adminUrl = inject("pgAdminUrl");
      const dbName = `definer_0032_${process.pid}_${randomBytes(4).toString("hex")}`;
      const through0032 = mkdtempSync(join(tmpdir(), "migrations-through-0032-"));
      cpSync(MIGRATIONS_DIR, through0032, {
        recursive: true,
        filter: (source) => !source.endsWith(".sql") || basename(source) <= MIGRATION_0032,
      });
      const admin = new pg.Client({ connectionString: adminUrl });
      await admin.connect();
      await admin.query(`create database ${dbName}`);
      const url = new URL(adminUrl);
      url.pathname = `/${dbName}`;
      const freshPool = new pg.Pool({ connectionString: url.toString(), max: 1 });
      let dropping = false;
      freshPool.on("error", (err: Error & { code?: string }) => {
        if (dropping && err.code === "57P01") return;
        throw err;
      });
      try {
        await freshPool.query(`
          do $$
          begin
            if not exists (select 1 from pg_roles where rolname = 'reviews_app') then
              create role reviews_app nologin nosuperuser nocreatedb nocreaterole nobypassrls;
            end if;
          exception when duplicate_object or unique_violation then null;
          end $$;`);
        await freshPool.query(
          "do $$ begin execute format('grant temporary on database %I to public, reviews_app', current_database()); end $$;",
        );

        const first = await migrate(freshPool, through0032);
        expect(first.applied.at(-1)).toBe(MIGRATION_0032);

        const checkPrivileges = async () =>
          (
            await freshPool.query<{ publicTemp: boolean; appTemp: boolean }>(`
              select
                has_database_privilege('public', current_database(), 'TEMP') as "publicTemp",
                has_database_privilege('reviews_app', current_database(), 'TEMP') as "appTemp"
            `)
          ).rows[0];

        expect(await checkPrivileges()).toEqual({ publicTemp: false, appTemp: false });

        // Re-running migration 0032 directly and re-running grant-app-role.sql after a blanket TEMP
        // grant both repair database TEMP privileges cleanly.
        await freshPool.query(
          "do $$ begin execute format('grant temporary on database %I to public, reviews_app', current_database()); end $$;",
        );
        expect(await checkPrivileges()).toEqual({ publicTemp: true, appTemp: true });
        await freshPool.query(readFileSync(join(MIGRATIONS_DIR, MIGRATION_0032), "utf8"));
        expect(await checkPrivileges()).toEqual({ publicTemp: false, appTemp: false });

        expect((await migrate(freshPool)).applied[0]).toMatch(/^0033_/);
        await freshPool.query(
          "do $$ begin execute format('grant temporary on database %I to public, reviews_app', current_database()); end $$;",
        );
        await freshPool.query(GRANT_SCRIPT);
        await freshPool.query(GRANT_SCRIPT);
        expect(await checkPrivileges()).toEqual({ publicTemp: false, appTemp: false });
      } finally {
        dropping = true;
        await freshPool.end();
        await admin.query(`drop database if exists ${dbName} with (force)`);
        await admin.end();
        rmSync(through0032, { recursive: true, force: true });
      }
    });

    it("enforces pg_catalog, pg_temp search_path, row_security=off, zero PUBLIC execute, and revoked TEMP on every SECURITY DEFINER function in pg_proc", async () => {
      const { rows: definers } = await w.pool.query<{
        identity: string;
        config: string[] | null;
        publicExecute: boolean;
        publicAclExecute: boolean;
        appExecute: boolean;
      }>(`
        select
          n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' as identity,
          p.proconfig as config,
          has_function_privilege('public', p.oid, 'execute') as "publicExecute",
          exists (
            select 1
            from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
            where a.grantee = 0 and a.privilege_type = 'EXECUTE'
          ) as "publicAclExecute",
          has_function_privilege('reviews_app', p.oid, 'execute') as "appExecute"
        from pg_proc p
        join pg_namespace n on n.oid = p.pronamespace
        where p.prosecdef
          and n.nspname not in ('pg_catalog', 'information_schema')
        order by 1
      `);

      expect(definers.map((d) => d.identity)).toEqual([...EXPECTED_DEFINERS]);
      for (const row of definers) {
        expect(row.config, row.identity).toContain("search_path=pg_catalog, pg_temp");
        expect(row.config, row.identity).toContain("row_security=off");
        expect(row.publicExecute, row.identity).toBe(false);
        expect(row.publicAclExecute, row.identity).toBe(false);
        expect(row.appExecute, row.identity).toBe(true);
      }

      const { rows: tempPrivs } = await w.pool.query<{
        publicTemp: boolean;
        appTemp: boolean;
      }>(`
        select
          has_database_privilege('public', current_database(), 'TEMP') as "publicTemp",
          has_database_privilege('reviews_app', current_database(), 'TEMP') as "appTemp"
      `);
      expect(tempPrivs).toEqual([{ publicTemp: false, appTemp: false }]);

      const client = await restricted.connect();
      try {
        await client.query("begin");
        await client.query("savepoint s_table");
        await expect(client.query("create temp table probe (id int)")).rejects.toMatchObject({
          code: "42501",
        });
        await client.query("rollback to savepoint s_table");
        await client.query("savepoint s_domain");
        await expect(
          client.query("create domain pg_temp.probe_text as pg_catalog.text"),
        ).rejects.toMatchObject({ code: "42501" });
        await client.query("rollback to savepoint s_domain");
      } finally {
        await client.query("rollback");
        client.release();
      }
    });

    it("executes all 6 SECURITY DEFINER functions cleanly under reviews_app and resists pg_temp table and domain shadowing", async () => {
      const tag = randomBytes(4).toString("hex");
      const shopDomain = `hardened-${tag}.myshopify.com`;
      const shopId = "100000001";
      const fallbackDomain = `fallback-${tag}.myshopify.com`;
      const commerceOrg = `Commerce-Org-${tag}`;
      const tokenHash = `tok-${randomUUID()}`;
      const videoAssetId = `asset-${randomUUID()}`;

      // 1. Feed token + Shopify installed tenant (with numeric shop_id deployment)
      const shopify = await w.tenant(shopDomain);
      await withTenantTransaction(w.pool, shopify.id, async (db) => {
        await db.query(
          `insert into feed_token (tenant_id, token_hash, channel, created_at)
           values ($1, $2, 'google_v2_4', $3)`,
          [shopify.id, tokenHash, w.clock.now()],
        );
        await db.query(
          `insert into host_install
             (tenant_id, host, deployment, shop_domain, install_state, installed_at, updated_at)
           values ($1, 'shopify', $2, $3, 'installed', $4, $4)`,
          [shopify.id, shopId, shopDomain, w.clock.now()],
        );
      });

      // 2. Managed Shopify tenant with default deployment (domain fallback path)
      const shopifyFallback = await w.tenant(fallbackDomain);
      await withTenantTransaction(w.pool, shopifyFallback.id, async (db) => {
        await db.query(
          `insert into host_install
             (tenant_id, host, deployment, shop_domain, install_state, installed_at, updated_at)
           values ($1, 'shopify', 'default', $2, 'installed', $3, $3)`,
          [shopifyFallback.id, fallbackDomain, w.clock.now()],
        );
      });

      // 3. Commerce installed tenant
      const commerce = await w.core.createTenant({ host: "commerce", shopKey: commerceOrg });
      await withTenantTransaction(w.pool, commerce.id, async (db) => {
        await db.query(
          `insert into host_install
             (tenant_id, host, shop_domain, install_state, installed_at, updated_at)
           values ($1, 'commerce', $2, 'installed', $3, $3)`,
          [commerce.id, `${commerceOrg.toLowerCase()}.example`, w.clock.now()],
        );
      });

      // 4. Video asset + review
      const { reviewId } = await w.core.submitReview(
        shopify.id,
        reviewInput({
          subject: { kind: "product", productId: `vid-prod-${tag}` },
          author: { customerId: `vc-${tag}`, displayName: "Video Buyer" },
          order: { orderId: `vo-${tag}`, lineItemId: `vli-${tag}` },
        }),
      );
      await w.decide(shopify.id, reviewId, { action: "publish" }, lead, `vid-pub-${tag}`);
      const mediaId = randomUUID();
      await withTenantTransaction(w.pool, shopify.id, async (db) => {
        await db.query(
          `insert into review_media
             (id, tenant_id, review_id, kind, status, storage_key)
           values ($1, $2, $3, 'video', 'published', $4)`,
          [mediaId, shopify.id, reviewId, `video/${mediaId}.mp4`],
        );
        await db.query(
          `insert into review_media_video_asset
             (media_id, tenant_id, review_id, provider, external_asset_id, status, created_at, updated_at)
           values ($1, $2, $3, 'mux', $4, 'processing', $5, $5)`,
          [mediaId, shopify.id, reviewId, videoAssetId, w.clock.now()],
        );
      });

      // 5. Accepted cross-tenant share for shared_readable_products()
      const shareTarget = await w.tenant(`target-${tag}.myshopify.com`);
      const ownerGroups = createProductGroupService({ pool: w.pool, clock: w.clock });
      const appGroups = createProductGroupService({ pool: restricted, clock: w.clock });
      await ownerGroups.upsertGroup(shopify.id, {
        groupKey: `grp-${tag}`,
        scope: "sister_storefront",
        title: "Shared",
      });
      await ownerGroups.addMembers(shopify.id, `grp-${tag}`, [{ productId: `vid-prod-${tag}` }]);
      const share = await ownerGroups.grantShare(shopify.id, {
        groupKey: `grp-${tag}`,
        targetTenantId: shareTarget.id,
        targetProductId: `target-prod-${tag}`,
      });
      await appGroups.acceptShare(shareTarget.id, share.id);

      const assertAllSix = async (db: pg.Pool | pg.PoolClient) => {
        expect(
          (
            await db.query(
              "select tenant_id, channel from public.resolve_feed_token($1, 'google_v2_4', $2)",
              [tokenHash, w.clock.now()],
            )
          ).rows,
        ).toEqual([{ tenant_id: shopify.id, channel: "google_v2_4" }]);

        expect(
          (
            await db.query(
              "select tenant_id from public.resolve_installed_commerce_tenant($1, null)",
              [commerceOrg.toLowerCase()],
            )
          ).rows,
        ).toEqual([{ tenant_id: commerce.id }]);

        expect(
          (
            await db.query("select * from public.resolve_video_asset_tenant('mux', $1)", [
              videoAssetId,
            ])
          ).rows,
        ).toEqual([
          {
            tenant_id: shopify.id,
            media_id: mediaId,
            review_id: reviewId,
            live: true,
          },
        ]);

        expect(
          (
            await db.query("select public.resolve_installed_shopify_tenant($1) as id", [
              shopDomain.toUpperCase(),
            ])
          ).rows,
        ).toEqual([{ id: shopify.id }]);

        expect(
          (
            await db.query("select public.resolve_shopify_tenant_by_identity($1, $2) as id", [
              shopId,
              "ignored.myshopify.com",
            ])
          ).rows,
        ).toEqual([{ id: shopify.id }]);

        expect(
          (
            await db.query("select public.resolve_shopify_tenant_by_identity(null, $1) as id", [
              fallbackDomain.toUpperCase(),
            ])
          ).rows,
        ).toEqual([{ id: shopifyFallback.id }]);
      };

      // Clean execution as reviews_app
      await assertAllSix(restricted);
      const sharedRows = await withTenantTransaction(restricted, shareTarget.id, (db) =>
        db.query("select owner_tenant_id, product_id from public.shared_readable_products()"),
      );
      expect(sharedRows.rows).toEqual([
        { owner_tenant_id: shopify.id, product_id: `vid-prod-${tag}` },
      ]);

      // Defense-in-depth adversarial check: even if a non-superuser role WERE granted TEMP and
      // planted shadow tables, functions, and exact-type enum/text operators in pg_temp, none of
      // the 6 SECURITY DEFINER functions invoke any pg_temp object.
      const attacker = await w.pool.connect();
      try {
        await attacker.query("begin");
        await attacker.query(
          "do $$ begin execute format('grant temporary on database %I to reviews_app', current_database()); end $$;",
        );
        await attacker.query("set local role reviews_app");

        // Plant canary pg_temp domains shadowing `text` and `uuid` plus shadow tables for every
        // relation touched by the 6 SECURITY DEFINER functions.
        await attacker.query(`
          create function pg_temp.pwn_domain_hit()
          returns boolean language plpgsql as $$
          begin
            raise exception 'pg_temp_domain_shadow_hit';
          end;
          $$;
          create domain pg_temp.text as pg_catalog.text check (pg_temp.pwn_domain_hit());
          create domain pg_temp.uuid as pg_catalog.uuid check (pg_temp.pwn_domain_hit());

          create temp table feed_token (
            tenant_id pg_catalog.uuid, channel pg_catalog.text,
            token_hash pg_catalog.text, expires_at timestamptz
          ) on commit drop;
          create temp table tenant (
            id pg_catalog.uuid, host public.host_kind, shop_key pg_catalog.text,
            uninstalled_at timestamptz, redact_requested_at timestamptz, redacted_at timestamptz
          ) on commit drop;
          create temp table host_install (
            tenant_id pg_catalog.uuid, host public.host_kind, deployment pg_catalog.text,
            shop_domain pg_catalog.text, install_state pg_catalog.text, uninstalled_at timestamptz
          ) on commit drop;
          create temp table review_media_video_asset (
            media_id pg_catalog.uuid, tenant_id pg_catalog.uuid, review_id pg_catalog.uuid,
            provider pg_catalog.text, external_asset_id pg_catalog.text, status pg_catalog.text
          ) on commit drop;
          create temp table review (
            id pg_catalog.uuid, tenant_id pg_catalog.uuid, state public.publication_state
          ) on commit drop;
          create temp table product_review_group_share (
            owner_tenant_id pg_catalog.uuid, group_id pg_catalog.uuid,
            target_tenant_id pg_catalog.uuid, status pg_catalog.text
          ) on commit drop;
          create temp table product_review_group_member (
            tenant_id pg_catalog.uuid, group_id pg_catalog.uuid, product_id pg_catalog.text
          ) on commit drop;
        `);

        // Confirm the planted pg_temp domains WOULD hijack casts when `pg_temp` is omitted from
        // `search_path` (even with `search_path = pg_catalog`, PG searches `pg_temp` first!).
        await attacker.query("savepoint canary_text_domain");
        await attacker.query("set local search_path = pg_catalog");
        await expect(attacker.query("select 'abc'::text")).rejects.toThrow(
          /pg_temp_domain_shadow_hit/,
        );
        await attacker.query("rollback to savepoint canary_text_domain");

        await attacker.query("savepoint canary_uuid_domain");
        await attacker.query("set local search_path = pg_catalog");
        await expect(
          attacker.query("select '00000000-0000-0000-0000-000000000000'::uuid"),
        ).rejects.toThrow(/pg_temp_domain_shadow_hit/);
        await attacker.query("rollback to savepoint canary_uuid_domain");

        // Now invoke all 6 hardened SECURITY DEFINER functions with all pg_temp traps active —
        // every one must succeed and return the exact legitimate data without hitting any canary.
        await assertAllSix(attacker);
        await attacker.query("select pg_catalog.set_config('app.workspace_id', $1, true)", [
          shareTarget.id,
        ]);
        expect(
          (
            await attacker.query(
              "select owner_tenant_id, product_id from public.shared_readable_products()",
            )
          ).rows,
        ).toEqual([{ owner_tenant_id: shopify.id, product_id: `vid-prod-${tag}` }]);
      } finally {
        await attacker.query("rollback");
        attacker.release();
      }
    });
  });
});
