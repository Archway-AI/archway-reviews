import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createProductGroupService } from "../../src/service/product-groups.ts";
import { createReviewCore, type ReviewCore } from "../../src/service/review-core.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { createWorld, lead, reviewInput, type World } from "../support/world.ts";

const GRANT_SCRIPT = readFileSync(
  new URL("../../scripts/grant-app-role.sql", import.meta.url),
  "utf8",
);

const NO_DELETE = [
  "config_apply_receipt",
  "decision",
  "email_opt_out_inbox",
  "erasure_tombstone",
  "incentive_additional_receipt",
  "publish_policy",
  "request_policy",
  "review",
  "review_affiliation_change",
  "review_affiliation_command",
  "review_erased_order_reward",
  "review_media_video_cleanup",
  "review_revision",
  "schema_migrations",
  "tenant",
  "tenant_profile_revision",
];
const NO_UPDATE = [
  "collection_command",
  "config_apply_receipt",
  "email_opt_out_inbox",
  "erasure_tombstone",
  "import_reply_restriction",
  "incentive_additional_receipt",
  "publish_policy",
  "reply_command",
  "request_policy",
  "review_abuse_alert",
  "review_abuse_report",
  "review_affiliation_command",
  // The attributed-order ledger is insert-once: a stored order never changes.
  "review_attributed_order",
  "review_erased_order_key",
  "review_erased_order_reward",
  "schema_migrations",
  "tenant_profile_revision",
];

type Refusal = readonly [statement: string, code: string];

async function refusals(
  pool: pg.Pool,
  tenantId: string,
  params: readonly unknown[],
  cases: readonly Refusal[],
) {
  const client = await pool.connect();
  try {
    await client.query("begin");
    await client.query("select set_config('app.workspace_id', $1, true)", [tenantId]);
    for (const [statement, code] of cases) {
      await client.query("savepoint s");
      const arity = Math.max(0, ...[...statement.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])));
      const used = params.slice(0, arity);
      await expect(client.query(statement, used), statement).rejects.toMatchObject({ code });
      await client.query("rollback to savepoint s");
    }
  } finally {
    await client.query("rollback");
    client.release();
  }
}

describe("migration 0023 and scripts/grant-app-role.sql", () => {
  let w: World;
  let restricted: pg.Pool;
  let core: ReviewCore;

  async function publishedReview(tenantId: string, tag: string) {
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({
        subject: { kind: "product", productId: `prod-${tag}` },
        author: { customerId: `cust-${tag}`, displayName: `Buyer ${tag}` },
        order: { orderId: `order-${tag}`, lineItemId: `li-${tag}` },
      }),
    );
    await w.decide(tenantId, reviewId, { action: "publish" }, lead, `pub-${tag}`);
    return reviewId;
  }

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
    core = createReviewCore({
      pool: restricted,
      clock: w.clock,
      keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
    });
  });

  afterAll(async () => {
    await restricted.end();
    await w.close();
  });

  it("lets reviews_app insert and read erasure tombstones of its own tenant only, and lets no one update, delete or truncate one", async () => {
    const { id: tenantId } = await w.tenant();
    const { id: otherTenant } = await w.tenant();
    const reviewId = await publishedReview(tenantId, "tomb");
    const otherReview = await publishedReview(otherTenant, "tomb-other");
    await withTenantTransaction(w.pool, otherTenant, (db) =>
      db.query(
        `insert into erasure_tombstone (tenant_id, review_id, import_key, created_at)
         values ($1, $2, 'other-key', now())`,
        [otherTenant, otherReview],
      ),
    );

    await withTenantTransaction(restricted, tenantId, (db) =>
      db.query(
        `insert into erasure_tombstone (tenant_id, review_id, import_key, created_at)
         values ($1, $2, 'own-key', now())`,
        [tenantId, reviewId],
      ),
    );
    const seen = await withTenantTransaction(restricted, tenantId, (db) =>
      db.query('select tenant_id as "tenantId", import_key as "importKey" from erasure_tombstone'),
    );
    expect(seen.rows).toEqual([{ tenantId, importKey: "own-key" }]);

    await refusals(
      restricted,
      tenantId,
      [otherTenant, otherReview],
      [
        [
          `insert into erasure_tombstone (tenant_id, review_id, import_key, created_at)
           values ($1, $2, 'forged-key', now())`,
          "42501",
        ],
        ["update erasure_tombstone set import_key = 'rewritten'", "42501"],
        ["delete from erasure_tombstone", "42501"],
        ["truncate erasure_tombstone", "42501"],
      ],
    );

    const owner = await w.pool.connect();
    try {
      await owner.query("begin");
      await owner.query("grant update, delete on public.erasure_tombstone to reviews_app");
      await owner.query("set local role reviews_app");
      await owner.query("select set_config('app.workspace_id', $1, true)", [tenantId]);
      expect((await owner.query("select 1 from erasure_tombstone")).rowCount).toBe(1);
      expect(
        (await owner.query("update erasure_tombstone set import_key = 'rewritten'")).rowCount,
      ).toBe(0);
      expect((await owner.query("delete from erasure_tombstone")).rowCount).toBe(0);
      await owner.query("rollback");
    } finally {
      owner.release();
    }

    await refusals(
      w.pool,
      tenantId,
      [],
      [
        ["update erasure_tombstone set import_key = 'rewritten'", "55000"],
        ["delete from erasure_tombstone", "55000"],
        ["truncate erasure_tombstone", "55000"],
        ["truncate erasure_tombstone cascade", "55000"],
      ],
    );
    const owner2 = await w.pool.connect();
    try {
      await owner2.query("begin");
      await owner2.query("select set_config('reviews.erasing', 'on', true)");
      await expect(
        owner2.query("update erasure_tombstone set import_key = 'rewritten'"),
      ).rejects.toMatchObject({ code: "55000" });
      await owner2.query("rollback");
    } finally {
      owner2.release();
    }
    const { rows } = await w.pool.query<{ importKey: string }>(
      `select import_key as "importKey" from erasure_tombstone
       where tenant_id in ($1, $2) order by import_key`,
      [tenantId, otherTenant],
    );
    expect(rows).toEqual([{ importKey: "other-key" }, { importKey: "own-key" }]);
  });

  it("erases and scrubs a review as reviews_app, then refuses to delete it, revive it or clear its erasure", async () => {
    const { id: tenantId } = await w.tenant();
    const reviewId = await publishedReview(tenantId, "erase");
    const liveReview = await publishedReview(tenantId, "live");

    await core.eraseReview(tenantId, reviewId);
    const open = await core.outbox(tenantId, { open: true });
    await core.markOutboxDone(
      tenantId,
      open.map((job) => job.id),
    );
    await core.finalizeErasure(tenantId, reviewId);
    const erased = await w.pool.query(
      `select state, erased_at is not null as "erased", scrubbed_at is not null as "scrubbed",
         author_customer_id as "authorCustomerId"
       from review where id = $1`,
      [reviewId],
    );
    expect(erased.rows).toEqual([
      { state: "erased", erased: true, scrubbed: true, authorCustomerId: null },
    ]);

    const erasedCases: readonly Refusal[] = [
      ["update review set state = 'published' where id = $1", "55000"],
      ["update review set state = 'pending' where id = $1", "55000"],
      ["update review set erased_at = null where id = $1", "55000"],
      ["update review set scrubbed_at = null where id = $1", "55000"],
    ];
    await refusals(
      restricted,
      tenantId,
      [reviewId],
      [...erasedCases, ["delete from review where id = $1", "42501"]],
    );
    await refusals(
      w.pool,
      tenantId,
      [reviewId],
      [...erasedCases, ["delete from review where id = $1", "55000"]],
    );
    await refusals(w.pool, tenantId, [liveReview], [["delete from review where id = $1", "55000"]]);

    await withTenantTransaction(restricted, tenantId, async (db) => {
      const later = await db.query(
        "update review set updated_at = updated_at + interval '1 second' where id = $1",
        [reviewId],
      );
      expect(later.rowCount).toBe(1);
      const unpublished = await db.query(
        "update review set state = 'unpublished' where id = $1 and state = 'published'",
        [liveReview],
      );
      expect(unpublished.rowCount).toBe(1);
    });
    const after = await w.pool.query<{ id: string; state: string }>(
      "select id, state from review where id in ($1, $2) order by state::text",
      [reviewId, liveReview],
    );
    expect(after.rows).toEqual([
      { id: reviewId, state: "erased" },
      { id: liveReview, state: "unpublished" },
    ]);
  });

  it("never drops or re-points a provider video cleanup, while its retry columns still update", async () => {
    const { id: tenantId } = await w.tenant();
    const { id: otherTenant } = await w.tenant();
    const cleanupId = randomUUID();
    const created = new Date("2026-12-01T09:00:00.000Z");
    await withTenantTransaction(restricted, tenantId, (db) =>
      db.query(
        `insert into review_media_video_cleanup
           (id, tenant_id, provider, ref_kind, external_ref_id, next_attempt_at, created_at)
         values ($1, $2, 'mux', 'asset', 'asset-1', $3, $3)`,
        [cleanupId, tenantId, created],
      ),
    );

    const retried = new Date("2026-12-01T10:00:00.000Z");
    await withTenantTransaction(restricted, tenantId, async (db) => {
      const failed = await db.query(
        `update review_media_video_cleanup
         set attempts = attempts + 1, next_attempt_at = $2, last_error = 'provider_error'
         where id = $1`,
        [cleanupId, retried],
      );
      expect(failed.rowCount).toBe(1);
      const done = await db.query(
        "update review_media_video_cleanup set completed_at = $2, last_error = null where id = $1",
        [cleanupId, retried],
      );
      expect(done.rowCount).toBe(1);
    });
    const row = await w.pool.query(
      `select attempts, next_attempt_at as "nextAttemptAt", last_error as "lastError",
         completed_at as "completedAt"
       from review_media_video_cleanup where id = $1`,
      [cleanupId],
    );
    expect(row.rows).toEqual([
      { attempts: 1, nextAttemptAt: retried, lastError: null, completedAt: retried },
    ]);

    const identity: readonly Refusal[] = [
      [`update review_media_video_cleanup set id = '${randomUUID()}' where id = $1`, "55000"],
      [`update review_media_video_cleanup set tenant_id = '${otherTenant}' where id = $1`, "55000"],
      [
        "update review_media_video_cleanup set provider = 'cloudflare_stream' where id = $1",
        "55000",
      ],
      ["update review_media_video_cleanup set ref_kind = 'upload' where id = $1", "55000"],
      ["update review_media_video_cleanup set external_ref_id = 'asset-2' where id = $1", "55000"],
      [
        "update review_media_video_cleanup set created_at = created_at - interval '1 day' where id = $1",
        "55000",
      ],
    ];
    await refusals(
      restricted,
      tenantId,
      [cleanupId],
      [
        ...identity,
        ["delete from review_media_video_cleanup where id = $1", "42501"],
        ["truncate review_media_video_cleanup", "42501"],
      ],
    );
    await refusals(
      w.pool,
      tenantId,
      [cleanupId],
      [
        ...identity,
        ["delete from review_media_video_cleanup where id = $1", "55000"],
        ["truncate review_media_video_cleanup", "55000"],
      ],
    );
    expect(
      (await w.pool.query("select 1 from review_media_video_cleanup where id = $1", [cleanupId]))
        .rowCount,
    ).toBe(1);
  });

  it("keeps a revoked product_review_group_share revoked, even when its target tries to accept it again", async () => {
    const { id: owner } = await w.tenant();
    const { id: target } = await w.tenant();
    const ownerGroups = createProductGroupService({ pool: w.pool, clock: w.clock });
    const appGroups = createProductGroupService({ pool: restricted, clock: w.clock });
    await ownerGroups.upsertGroup(owner, {
      groupKey: "fam",
      scope: "sister_storefront",
      title: "F",
    });
    await ownerGroups.addMembers(owner, "fam", [{ productId: "owner-sku" }]);
    const share = await ownerGroups.grantShare(owner, {
      groupKey: "fam",
      targetTenantId: target,
      targetProductId: "target-sku",
    });

    expect((await appGroups.acceptShare(target, share.id)).status).toBe("accepted");
    expect(await appGroups.revokeIncomingShare(target, share.id)).toEqual({ revoked: true });

    const reopen: readonly Refusal[] = [
      ["update product_review_group_share set status = 'accepted' where id = $1", "42501"],
      [
        `update product_review_group_share
         set status = 'accepted', accepted_at = now(), revoked_at = null where id = $1`,
        "42501",
      ],
      ["update product_review_group_share set status = 'pending' where id = $1", "42501"],
    ];
    await refusals(restricted, target, [share.id], reopen);
    await refusals(w.pool, target, [share.id], reopen);
    const { rows } = await w.pool.query(
      "select status from product_review_group_share where id = $1",
      [share.id],
    );
    expect(rows).toEqual([{ status: "revoked" }]);
  });

  it("runs both tenant lookups with row_security=off, and both still resolve for reviews_app", async () => {
    const { rows: config } = await w.pool.query<{ name: string; config: string[] }>(
      `select proname as name, proconfig as config from pg_proc
       where oid in (
         'public.resolve_feed_token(text, text, timestamptz)'::regprocedure,
         'public.resolve_installed_commerce_tenant(text, uuid)'::regprocedure
       )
       order by proname`,
    );
    expect(config.map((row) => row.name)).toEqual([
      "resolve_feed_token",
      "resolve_installed_commerce_tenant",
    ]);
    for (const row of config) expect(row.config, row.name).toContain("row_security=off");

    const { id: feedTenant } = await w.tenant();
    const tokenHash = `hash-${randomUUID()}`;
    await withTenantTransaction(w.pool, feedTenant, (db) =>
      db.query(
        `insert into feed_token (tenant_id, token_hash, channel, created_at)
         values ($1, $2, 'google_v2_4', now())`,
        [feedTenant, tokenHash],
      ),
    );
    const commerce = await w.core.createTenant({ host: "commerce", shopKey: "Org-Lookup" });
    await withTenantTransaction(w.pool, commerce.id, (db) =>
      db.query(
        `insert into host_install (tenant_id, host, shop_domain, installed_at, updated_at)
         values ($1, 'commerce', 'org-lookup.example', now(), now())`,
        [commerce.id],
      ),
    );

    const direct = await restricted.query("select 1 from feed_token where token_hash = $1", [
      tokenHash,
    ]);
    expect(direct.rowCount).toBe(0);
    const feed = await restricted.query(
      "select tenant_id, channel from resolve_feed_token($1, 'google_v2_4', now())",
      [tokenHash],
    );
    expect(feed.rows).toEqual([{ tenant_id: feedTenant, channel: "google_v2_4" }]);
    const installed = await restricted.query(
      "select tenant_id from resolve_installed_commerce_tenant('org-lookup', null)",
    );
    expect(installed.rows).toEqual([{ tenant_id: commerce.id }]);
    const byUuid = await restricted.query(
      "select tenant_id from resolve_installed_commerce_tenant('unknown-org', $1)",
      [commerce.id],
    );
    expect(byUuid.rows).toEqual([{ tenant_id: commerce.id }]);
  });

  it("pins the 0025 SECURITY DEFINER functions: no PUBLIC execute, a fixed search path and row_security=off", async () => {
    const { rows } = await w.pool.query(
      `select p.proname as name, p.prosecdef as definer, p.provolatile as volatility,
              p.proconfig as config,
              has_function_privilege('public', p.oid, 'execute') as "publicExecute",
              has_function_privilege('reviews_app', p.oid, 'execute') as "appExecute"
       from pg_proc p
       where p.oid in (
         'public.shared_readable_products()'::regprocedure,
         'public.resolve_installed_shopify_tenant(text)'::regprocedure
       )
       order by p.proname`,
    );
    expect(rows).toEqual(
      ["resolve_installed_shopify_tenant", "shared_readable_products"].map((name) => ({
        name,
        definer: true,
        volatility: "s",
        config: ["search_path=pg_catalog, pg_temp", "row_security=off"],
        publicExecute: false,
        appExecute: true,
      })),
    );
  });

  it("opens to reviews_app only the published reviews of products in a share its tenant accepted from an active owner", async () => {
    const { id: owner } = await w.tenant();
    const { id: target } = await w.tenant();
    const { id: stranger } = await w.tenant();
    const shared = await publishedReview(owner, "share-open");
    const unshared = await publishedReview(owner, "share-closed");
    const { reviewId: pending } = await w.core.submitReview(
      owner,
      reviewInput({
        subject: { kind: "product", productId: "prod-share-open" },
        author: { customerId: "cust-share-pending", displayName: "Buyer pending" },
        order: { orderId: "order-share-pending", lineItemId: "li-share-pending" },
      }),
    );
    const ownerGroups = createProductGroupService({ pool: w.pool, clock: w.clock });
    const appGroups = createProductGroupService({ pool: restricted, clock: w.clock });
    await ownerGroups.upsertGroup(owner, { groupKey: "open", scope: "bundle", title: "Open" });
    await ownerGroups.addMembers(owner, "open", [{ productId: "prod-share-open" }]);
    const share = await ownerGroups.grantShare(owner, {
      groupKey: "open",
      targetTenantId: target,
      targetProductId: "target-sku",
    });

    const read = (tenantId: string) =>
      withTenantTransaction(restricted, tenantId, async (db) => ({
        products: (
          await db.query<{ owner_tenant_id: string; product_id: string }>(
            "select owner_tenant_id, product_id from public.shared_readable_products()",
          )
        ).rows,
        reviews: (
          await db.query<{ id: string }>("select id from review where tenant_id = $1", [owner])
        ).rows.map((row) => row.id),
        revisions: (
          await db.query<{ review_id: string }>(
            "select review_id from review_revision where tenant_id = $1",
            [owner],
          )
        ).rows.map((row) => row.review_id),
      }));
    const nothing = { products: [], reviews: [], revisions: [] };

    expect(await read(target)).toEqual(nothing);
    await appGroups.acceptShare(target, share.id);
    expect(await read(target)).toEqual({
      products: [{ owner_tenant_id: owner, product_id: "prod-share-open" }],
      reviews: [shared],
      revisions: [shared],
    });
    expect(await read(stranger)).toEqual(nothing);
    const anonymous = await restricted.query(
      "select (select count(*)::int from public.shared_readable_products()) as products, (select count(*)::int from review) as reviews",
    );
    expect(anonymous.rows).toEqual([{ products: 0, reviews: 0 }]);
    const own = await read(owner);
    expect(own.products).toEqual([]);
    expect(own.reviews.toSorted()).toEqual([shared, unshared, pending].toSorted());

    await expect(
      withTenantTransaction(restricted, stranger, (db) =>
        db.query(
          `create temp table product_review_group_share
             (owner_tenant_id uuid, group_id uuid, target_tenant_id uuid, status text)
           on commit drop`,
        ),
      ),
    ).rejects.toMatchObject({ code: "42501" });

    const shadowClient = await w.pool.connect();
    try {
      await shadowClient.query("begin");
      await shadowClient.query(
        "do $$ begin execute format('grant temporary on database %I to reviews_app', current_database()); end $$;",
      );
      await shadowClient.query("set local role reviews_app");
      await shadowClient.query("select set_config('app.workspace_id', $1, true)", [stranger]);
      await shadowClient.query(
        `create temp table product_review_group_share
           (owner_tenant_id uuid, group_id uuid, target_tenant_id uuid, status text)
         on commit drop`,
      );
      await shadowClient.query(
        `insert into pg_temp.product_review_group_share
         select tenant_id, id, $1, 'accepted' from product_review_group`,
        [stranger],
      );
      const { rows: shadowed } = await shadowClient.query(
        "select * from public.shared_readable_products()",
      );
      expect(shadowed).toEqual([]);
    } finally {
      await shadowClient.query("rollback");
      shadowClient.release();
    }

    await w.pool.query("update tenant set redact_requested_at = now() where id = $1", [owner]);
    expect(await read(target)).toEqual(nothing);
    await w.pool.query("update tenant set redact_requested_at = null where id = $1", [owner]);
    expect((await read(target)).reviews).toEqual([shared]);
    await appGroups.revokeIncomingShare(target, share.id);
    expect(await read(target)).toEqual(nothing);
  });

  it("resolves a Shopify shop to its tenant in one call only while the shop is installed and the tenant active", async () => {
    const tag = randomUUID().slice(0, 8);
    const shop = `Shop-${tag}.myshopify.com`;
    const installed = await w.core.createTenant({ host: "shopify", shopKey: shop });
    const never = await w.core.createTenant({
      host: "shopify",
      shopKey: `never-${tag}.myshopify.com`,
    });
    const removed = await w.core.createTenant({
      host: "shopify",
      shopKey: `removed-${tag}.myshopify.com`,
    });
    const commerce = await w.core.createTenant({ host: "commerce", shopKey: `org-${tag}` });
    const install = (tenantId: string, host: string, domain: string, state: string) =>
      withTenantTransaction(w.pool, tenantId, (db) =>
        db.query(
          `insert into host_install
             (tenant_id, host, shop_domain, install_state, installed_at, updated_at, uninstalled_at)
           values ($1, $2, $3, $4, now(), now(), case when $4 = 'installed' then null else now() end)`,
          [tenantId, host, domain, state],
        ),
      );
    await install(installed.id, "shopify", shop.toLowerCase(), "installed");
    await install(removed.id, "shopify", `removed-${tag}.myshopify.com`, "uninstalled");
    await install(commerce.id, "commerce", `org-${tag}`, "installed");

    const resolve = async (domain: string) =>
      (
        await restricted.query<{ tenantId: string | null }>(
          `select public.resolve_installed_shopify_tenant($1) as "tenantId"`,
          [domain],
        )
      ).rows[0]?.tenantId;

    expect((await restricted.query("select 1 from host_install")).rowCount).toBe(0);
    expect(await resolve(shop.toLowerCase())).toBe(installed.id);
    expect(await resolve(shop.toUpperCase())).toBe(installed.id);
    expect(await resolve(`never-${tag}.myshopify.com`)).toBeNull();
    expect(await resolve(`removed-${tag}.myshopify.com`)).toBeNull();
    expect(await resolve(`org-${tag}`)).toBeNull();
    expect(await resolve("unknown.myshopify.com")).toBeNull();
    expect(never.id).not.toBe(installed.id);

    const blockedClient = await restricted.connect();
    try {
      await blockedClient.query("begin");
      await expect(
        blockedClient.query(
          `create temp table host_install
             (tenant_id uuid, host text, shop_domain text, install_state text, uninstalled_at timestamptz)
           on commit drop`,
        ),
      ).rejects.toMatchObject({ code: "42501" });
    } finally {
      await blockedClient.query("rollback");
      blockedClient.release();
    }

    const client = await w.pool.connect();
    try {
      await client.query("begin");
      await client.query(
        "do $$ begin execute format('grant temporary on database %I to reviews_app', current_database()); end $$;",
      );
      await client.query("set local role reviews_app");
      await client.query(
        `create temp table host_install
           (tenant_id uuid, host text, shop_domain text, install_state text, uninstalled_at timestamptz)
         on commit drop`,
      );
      await client.query(
        "insert into pg_temp.host_install values ($1, 'shopify', $2, 'installed', null)",
        [never.id, `never-${tag}.myshopify.com`],
      );
      const forged = await client.query(
        `select public.resolve_installed_shopify_tenant($1) as "tenantId"`,
        [`never-${tag}.myshopify.com`],
      );
      expect(forged.rows).toEqual([{ tenantId: null }]);
    } finally {
      await client.query("rollback");
      client.release();
    }

    for (const column of ["redact_requested_at", "uninstalled_at"]) {
      await w.pool.query(`update tenant set ${column} = now() where id = $1`, [installed.id]);
      expect(await resolve(shop), column).toBeNull();
      if (column === "redact_requested_at") {
        await w.pool.query("update tenant set redact_requested_at = null where id = $1", [
          installed.id,
        ]);
        expect(await resolve(shop)).toBe(installed.id);
      }
    }
  });

  it("drops the unhardened reviews_append_only()", async () => {
    const { rows } = await w.pool.query(
      `select to_regprocedure('public.reviews_append_only()') as legacy,
              to_regprocedure('public.reviews_strict_append_only()') is not null as strict`,
    );
    expect(rows).toEqual([{ legacy: null, strict: true }]);
  });

  it("repairs a blanket grant, withholds delete and append-only update from reviews_app, and is safe to run twice", async () => {
    await w.pool.query("grant all privileges on all tables in schema public to reviews_app");
    await w.pool.query("grant all privileges on all sequences in schema public to reviews_app");
    await w.pool.query(GRANT_SCRIPT);
    await w.pool.query(GRANT_SCRIPT);

    const { rows } = await w.pool.query<{
      relname: string;
      firstColumn: string;
      privileges: string[];
    }>(
      `select c.relname,
         (select attname from pg_attribute
          where attrelid = c.oid and attnum > 0 and not attisdropped order by attnum limit 1)
           as "firstColumn",
         array(
           select p from unnest(array['select', 'insert', 'update', 'delete', 'truncate',
                                      'references', 'trigger']) as p
           where has_table_privilege('reviews_app', c.oid, p)
         ) as privileges
       from pg_class c
       where c.relkind in ('r', 'p') and c.relnamespace = 'public'::regnamespace
       order by c.relname`,
    );
    const lacking = (privilege: string) =>
      rows.filter((row) => !row.privileges.includes(privilege)).map((row) => row.relname);
    expect(rows.length).toBeGreaterThan(50);
    expect(lacking("delete")).toEqual(NO_DELETE);
    expect(lacking("update")).toEqual(NO_UPDATE);
    const writable = await w.pool.query<{ columnName: string }>(
      `select attname as "columnName" from pg_attribute
       where attrelid = 'public.incentive_additional_receipt'::regclass
         and attnum > 0 and not attisdropped
         and has_column_privilege('reviews_app', attrelid, attnum, 'UPDATE')
       order by attname`,
    );
    expect(writable.rows.map((row) => row.columnName)).toEqual([
      "revocation_attempts",
      "revocation_next_attempt_at",
      "revocation_pending",
      "revoked_at",
    ]);
    expect(lacking("select")).toEqual([]);
    expect(lacking("insert")).toEqual(["schema_migrations"]);
    expect(
      rows.filter((row) =>
        row.privileges.some((p) => p === "truncate" || p === "references" || p === "trigger"),
      ),
    ).toEqual([]);
    for (const table of ["host_webhook_delivery", "host_webhook_replay"]) {
      expect(rows.find((row) => row.relname === table)?.privileges).toEqual([
        "select",
        "insert",
        "update",
        "delete",
      ]);
    }

    const columnOf = new Map(rows.map((row) => [row.relname, row.firstColumn]));
    const { id: tenantId } = await w.tenant();
    await refusals(
      restricted,
      tenantId,
      [],
      [
        ...NO_DELETE.map((t): Refusal => [`delete from public.${t} where false`, "42501"]),
        ...NO_UPDATE.map((t): Refusal => {
          const column = columnOf.get(t) ?? "id";
          return [`update public.${t} set ${column} = ${column} where false`, "42501"];
        }),
        ["truncate public.host_webhook_delivery", "42501"],
        ["truncate public.outbox", "42501"],
      ],
    );
  });

  it("enforces the tenant lifecycle and runs a complete tenant redaction as reviews_app", async () => {
    const groups = createProductGroupService({ pool: restricted, clock: w.clock });
    const gone = await w.tenant();
    const kept = await w.tenant();
    await publishedReview(gone.id, "gone");
    await publishedReview(kept.id, "kept");
    for (const [owner, target, product] of [
      [gone, kept, "prod-kept"],
      [kept, gone, "prod-gone"],
    ] as const) {
      await groups.upsertGroup(owner.id, {
        groupKey: "fam",
        scope: "sister_storefront",
        title: "Fam",
      });
      await groups.addMembers(owner.id, "fam", [
        { productId: owner === gone ? "prod-gone" : "prod-kept" },
      ]);
      const share = await groups.grantShare(owner.id, {
        groupKey: "fam",
        targetTenantId: target.id,
        targetProductId: product,
      });
      await groups.acceptShare(target.id, share.id);
    }
    const runId = randomUUID();
    await w.pool.query(
      `insert into workflow_runs (run_id, workspace_id, workflow_name, idempotency_key, status)
       values ($1, $2, 'send_review_request', $3, 'sleeping')`,
      [runId, gone.id, `req:${runId}`],
    );
    await w.pool.query(
      "insert into workflow_steps (run_id, step_id, status) values ($1, 'evaluate', 'completed')",
      [runId],
    );
    expect(await groups.rollup(kept.id, "prod-kept")).toMatchObject({
      publishedCount: 2,
      includesCrossStoreShares: true,
    });

    await w.pool.query("update tenant set uninstalled_at = $2 where id = $1", [
      gone.id,
      w.clock.now(),
    ]);
    expect(await groups.rollup(kept.id, "prod-kept")).toMatchObject({
      publishedCount: 1,
      includesCrossStoreShares: false,
    });
    await expect(
      core.submitReview(gone.id, reviewInput({ subject: { kind: "product", productId: "late" } })),
    ).rejects.toMatchObject({ code: "illegal_transition", detail: { reason: "tenant_inactive" } });

    expect(await core.requestTenantRedaction(gone.id)).toBe(true);
    const redact = () =>
      core.processTenantRedaction(gone.id, {
        deleteHostGrant: () => Promise.resolve(true),
        drainCacheInvalidations: async () => {
          const open = await core.outbox(gone.id, { open: true });
          await core.markOutboxDone(
            gone.id,
            open.map((job) => job.id),
          );
        },
      });
    await redact();
    expect(await redact()).toMatchObject({ completed: true, remainingReviews: 0 });

    const { rows } = await w.pool.query(
      `select
         (select redacted_at is not null from tenant where id = $1) as redacted,
         (select count(*)::int from workflow_runs where workspace_id = $1::text) as runs,
         (select count(*)::int from workflow_steps where run_id = $3) as steps,
         (select count(*)::int from product_review_group where tenant_id = $1) as groups,
         (select count(*)::int from product_review_group_share where owner_tenant_id = $1) as outgoing,
         (select array_agg(status) from product_review_group_share where target_tenant_id = $1) as incoming,
         (select count(*)::int from product_review_group where tenant_id = $2) as "keptGroups",
         (select count(*)::int from review where tenant_id = $1 and state <> 'erased') as live`,
      [gone.id, kept.id, runId],
    );
    expect(rows[0]).toEqual({
      redacted: true,
      runs: 0,
      steps: 0,
      groups: 0,
      outgoing: 0,
      incoming: ["revoked"],
      keptGroups: 1,
      live: 0,
    });
  });
});
