import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { DEFAULT_PUBLISH_POLICY } from "../../src/domain/policy.ts";
import { createProductGroupService } from "../../src/service/product-groups.ts";
import { createQaAndAiService } from "../../src/service/qa-and-ai.ts";
import { createReviewCore } from "../../src/service/review-core.ts";
import { migrate } from "../../src/store/migrate.ts";
import { productPageBundle } from "../../src/store/public.ts";
import * as qaStore from "../../src/store/qa-and-ai.ts";
import { createWorld, lead, moderator, reviewInput, type World } from "../support/world.ts";

const MIGRATIONS_DIR = fileURLToPath(new URL("../../migrations/", import.meta.url));
const MIGRATION_0029 = "0029_security_hardening.sql";
const GRANT_SCRIPT = readFileSync(
  new URL("../../scripts/grant-app-role.sql", import.meta.url),
  "utf8",
);

describe("migration 0029 security hardening", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  async function publishedReview(tenantId: string, productId: string, n: number) {
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({
        subject: { kind: "product", productId },
        content: { title: "Nice", body: `Review number ${n} body`, rating: 5 },
        author: { customerId: `c-${n}`, displayName: "Sam", email: `s${n}@example.com` },
        order: { orderId: `o-${n}`, lineItemId: `l-${n}` },
        verification: {
          status: "verified_buyer",
          method: "signed_link",
          verifiedAt: w.clock.now(),
        },
      }),
    );
    await w.decide(tenantId, reviewId, { action: "publish" }, lead, `pub-${n}`);
    return reviewId;
  }

  it("serves no product page reviews or histogram once the tenant is uninstalled or redacted", async () => {
    const { id } = await w.tenant();
    await publishedReview(id, "mug", 1);
    const live = await productPageBundle(w.pool, id, "mug", { limit: 10 });
    expect(live.rows).toHaveLength(1);

    for (const column of ["uninstalled_at", "redact_requested_at", "redacted_at"]) {
      await w.pool.query(`update tenant set ${column} = now() where id = $1`, [id]);
      const gone = await productPageBundle(w.pool, id, "mug", { limit: 10 });
      expect(gone.rows, column).toEqual([]);
      expect(gone.summary.count, column).toBe(0);
      await w.pool.query(`update tenant set ${column} = null where id = $1`, [id]);
    }
    expect((await productPageBundle(w.pool, id, "mug", { limit: 10 })).rows).toHaveLength(1);
  });

  it("returns at most 50 published answers per question, oldest first", async () => {
    const { id } = await w.tenant();
    const qa = createQaAndAiService({
      pool: w.pool,
      keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
      clock: w.clock,
    });
    const q = await qa.submitQuestion(id, {
      productId: "mug",
      body: "Is it dishwasher safe?",
      authorDisplayName: "Sam",
      email: "ask@example.com",
    });
    await qa.moderateQuestion(id, q.id, "published", moderator);
    await w.pool.query(
      `insert into product_answer
         (tenant_id, question_id, author_kind, author_id, body, state, created_at)
       select $1, $2, 'merchant', 'm', 'Answer ' || lpad(n::text, 3, '0'), 'published',
         '2026-01-01T00:00:00Z'::timestamptz + n * interval '1 second'
       from generate_series(1, 60) n`,
      [id, q.id],
    );
    const [item] = await qaStore.publishedQa(w.pool, id, "mug", 10, 0);
    expect(item!.answers).toHaveLength(50);
    expect(item!.answers[0]!.body).toBe("Answer 001");
    expect(item!.answers[49]!.body).toBe("Answer 050");
  });

  it("rejects a review display name over 100 characters and leaves existing rows alone", async () => {
    const { id } = await w.tenant();
    const reviewId = await publishedReview(id, "mug", 2);
    await expect(
      w.pool.query("update review set author_display_name = $2 where id = $1", [
        reviewId,
        "x".repeat(101),
      ]),
    ).rejects.toMatchObject({ code: "23514" });
    await w.pool.query("update review set author_display_name = $2 where id = $1", [
      reviewId,
      "x".repeat(100),
    ]);
    const { rows } = await w.pool.query(
      "select convalidated from pg_constraint where conname = 'review_author_display_name_len'",
    );
    expect(rows).toEqual([{ convalidated: false }]);
  });

  it("trims a display name stored before 0029 so reviews_app can still moderate and erase it", async () => {
    const adminUrl = inject("pgAdminUrl");
    const name = `sh0029_upgrade_${process.pid}_${Date.now()}`;
    const before0029 = mkdtempSync(join(tmpdir(), "migrations-before-0029-"));
    cpSync(MIGRATIONS_DIR, before0029, {
      recursive: true,
      filter: (source) => !source.endsWith(".sql") || basename(source) < MIGRATION_0029,
    });
    const admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`create database ${name}`);
    const url = new URL(adminUrl);
    url.pathname = `/${name}`;
    const upgrade = new pg.Pool({ connectionString: url.toString(), max: 1 });
    const app = new pg.Pool({
      connectionString: url.toString(),
      options: "-c role=reviews_app",
      max: 2,
    });
    let dropping = false;
    for (const pool of [upgrade, app]) {
      pool.on("error", (err: Error & { code?: string }) => {
        if (dropping && err.code === "57P01") return;
        throw err;
      });
    }
    try {
      await migrate(upgrade, before0029);
      const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
      const tenant = await upgrade.query<{ id: string }>(
        `with t as (
           insert into tenant (host, shop_key, public_key, created_at)
           values ('shopify', 'legacy-name.myshopify.com', 'pk_legacy_name', $1) returning id
         )
         insert into publish_policy (tenant_id, version, config, approved_by_id, approved_by_role, created_at)
         select id, 1, $2, 'system', 'default', $1 from t
         returning tenant_id as id`,
        [w.clock.now(), DEFAULT_PUBLISH_POLICY],
      );
      const tenantId = tenant.rows[0]!.id;
      const legacy = await upgrade.query<{ id: string }>(
        `with legacy as (
           insert into review (tenant_id, subject_kind, product_id, author_display_name, source,
             collection_method, app_verification_status, verification_method, state,
             current_revision, submitted_at, created_at, updated_at)
           values ($1, 'product', 'mug', $2, 'onsite', 'unsolicited', 'unverified', 'none',
             'pending', 1, $3, $3, $3)
           returning tenant_id, id, submitted_at
         )
         insert into review_revision (tenant_id, review_id, n, body, body_hash, rating, submitted_at)
         select tenant_id, id, 1, 'Keeps the tea warm.', 'hash', 5, submitted_at from legacy
         returning review_id as id`,
        [tenantId, ` ${"n".repeat(101)}`, w.clock.now()],
      );
      const reviewId = legacy.rows[0]!.id;

      await upgrade.query(readFileSync(join(MIGRATIONS_DIR, MIGRATION_0029), "utf8"));
      expect((await migrate(upgrade)).applied[0]).toBe(MIGRATION_0029);
      expect((await migrate(upgrade)).applied).toEqual([]);
      const stored = await upgrade.query<{ name: string }>(
        "select author_display_name as name from review where id = $1",
        [reviewId],
      );
      expect(stored.rows).toEqual([{ name: "n".repeat(100) }]);

      await upgrade.query(`
        do $$
        begin
          if not exists (select 1 from pg_roles where rolname = 'reviews_app') then
            create role reviews_app nologin nosuperuser nocreatedb nocreaterole nobypassrls;
          end if;
        exception when duplicate_object or unique_violation then null;
        end $$;`);
      await upgrade.query(GRANT_SCRIPT);
      await upgrade.query(GRANT_SCRIPT);

      const appCore = createReviewCore({ pool: app, clock: w.clock, keyring });
      await appCore.decide(
        tenantId,
        reviewId,
        { action: "publish", revision: 1 },
        lead,
        "legacy-name-publish",
      );
      await appCore.eraseReview(tenantId, reviewId);
      const after = await upgrade.query<{ state: string }>(
        "select state::text from review where id = $1",
        [reviewId],
      );
      expect(after.rows).toEqual([{ state: "erased" }]);
    } finally {
      dropping = true;
      await app.end();
      await upgrade.end();
      await admin.query(`drop database if exists ${name} with (force)`);
      await admin.end();
      rmSync(before0029, { recursive: true, force: true });
    }
  });

  it("keeps FORCE ROW LEVEL SECURITY on every table the migration touches", async () => {
    const { rows } = await w.pool.query(
      `select relname from pg_class
       where relname in ('review', 'product_review_group', 'product_review_group_member',
                         'shop_app_sync_lease')
         and relnamespace = 'public'::regnamespace
         and relrowsecurity and relforcerowsecurity`,
    );
    expect(rows.map((r) => r.relname).toSorted()).toEqual([
      "product_review_group",
      "product_review_group_member",
      "review",
      "shop_app_sync_lease",
    ]);
  });

  it("scopes the Shop App sync lease to its tenant for reviews_app, with the grants a sync needs", async () => {
    await w.pool.query(`
      do $$
      begin
        if not exists (select 1 from pg_roles where rolname = 'reviews_app') then
          create role reviews_app nologin nosuperuser nocreatedb nocreaterole nobypassrls;
        end if;
      exception when duplicate_object or unique_violation then null;
      end $$;`);
    await w.pool.query(GRANT_SCRIPT);
    const { rows } = await w.pool.query(
      `select array(select polname::text from pg_policy where polrelid = c.oid) as policies,
         array(select p from unnest(array['select', 'insert', 'update', 'delete']) p
           where has_table_privilege('reviews_app', c.oid, p)) as granted
       from pg_class c where c.oid = 'public.shop_app_sync_lease'::regclass`,
    );
    expect(rows).toEqual([
      {
        policies: ["shop_app_sync_lease_tenant_isolation"],
        granted: ["select", "insert", "update", "delete"],
      },
    ]);

    const { id: mine } = await w.tenant();
    const { id: theirs } = await w.tenant();
    await w.pool.query(
      `insert into shop_app_sync_lease (tenant_id, product_id, lease_token, leased_until)
       values ($1, 'p', gen_random_uuid(), now() + interval '1 minute')`,
      [theirs],
    );
    const client = await w.pool.connect();
    try {
      await client.query("begin");
      await client.query("set local role reviews_app");
      await client.query("select set_config('app.workspace_id', $1, true)", [mine]);
      expect((await client.query("select 1 from shop_app_sync_lease")).rowCount).toBe(0);
      expect(
        (await client.query("update shop_app_sync_lease set leased_until = null")).rowCount,
      ).toBe(0);
      await client.query(
        "insert into shop_app_sync_lease (tenant_id, product_id) values ($1, 'p')",
        [mine],
      );
      await client.query("savepoint cross_tenant");
      await expect(
        client.query("insert into shop_app_sync_lease (tenant_id, product_id) values ($1, 'q')", [
          theirs,
        ]),
      ).rejects.toMatchObject({ code: "42501" });
      await client.query("rollback to savepoint cross_tenant");
      expect((await client.query("delete from shop_app_sync_lease")).rowCount).toBe(1);
    } finally {
      await client.query("rollback");
      client.release();
    }
  });

  it("hides a group shared by an uninstalled owner from the target under row level security", async () => {
    const groups = createProductGroupService({ pool: w.pool, clock: w.clock });
    const { id: owner } = await w.tenant();
    const { id: target } = await w.tenant();
    await groups.upsertGroup(owner, { groupKey: "g", scope: "regional_store", title: "G" });
    await groups.addMembers(owner, "g", [{ productId: "p-owner" }]);
    const share = await groups.grantShare(owner, {
      groupKey: "g",
      targetTenantId: target,
      targetProductId: "p-target",
    });
    await groups.acceptShare(target, share.id);

    const role = "reviews_0029_rls_tester";
    const client = await w.pool.connect();
    try {
      await client.query(`
        do $$ begin
          if not exists (select 1 from pg_roles where rolname = '${role}') then
            create role ${role} nosuperuser nocreatedb nocreaterole nobypassrls;
          end if;
        end $$;
      `);
      await client.query(`grant usage on schema public to ${role}`);
      await client.query(
        `grant select on product_review_group, product_review_group_member,
           product_review_group_share, tenant to ${role}`,
      );
      const visible = async () => {
        await client.query("begin");
        try {
          await client.query(`set local role ${role}`);
          await client.query("select set_config('app.workspace_id', $1, true)", [target]);
          const g = await client.query("select 1 from product_review_group");
          const m = await client.query("select 1 from product_review_group_member");
          return [g.rowCount, m.rowCount];
        } finally {
          await client.query("rollback");
        }
      };
      expect(await visible()).toEqual([1, 1]);
      await w.pool.query("update tenant set uninstalled_at = now() where id = $1", [owner]);
      expect(await visible()).toEqual([0, 0]);
    } finally {
      client.release();
    }
  });
});
