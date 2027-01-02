import { createHmac, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  SHOPIFY_DEPLOYMENT,
  Secret,
  createFetchRouter,
  createMemoryTokenCustody,
  parseTenantKey,
  shopifyHost,
  type ShopDomain,
  type TokenRecord,
} from "@archwayai/host-kit";
import { CaptureMailProvider } from "@archwayai/sender-port";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createAdminExperimentsHandler } from "../../src/api/checkout-blocks.ts";
import { createCollectionHandler } from "../../src/api/collection.ts";
import { createCustomerAccountReviewsHandler } from "../../src/api/customer-account.ts";
import { createPublicReadHandler } from "../../src/api/public-read.ts";
import { verifyCollectionLinkToken } from "../../src/domain/collection-link.ts";
import {
  csvRecords,
  parsePowerReviewsXml,
  type NormalizedImportRow,
} from "../../src/domain/import-key.ts";
import { renderStructuredIncentiveDisclosure } from "../../src/domain/incentive-disclosure.ts";
import { validateIncentiveProgramInput } from "../../src/domain/incentives.ts";
import { derivedKeyring, type Keyring } from "../../src/domain/keyring.ts";
import { inspectAndSanitizeImage, inspectVideoUpload } from "../../src/domain/media-upload.ts";
import { prepareOutboundPayload } from "../../src/domain/outbound-webhooks.ts";
import { redactPiiForAi } from "../../src/domain/qa-and-ai.ts";
import { validateHttpsMediaUrl } from "../../src/domain/ssrf.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import {
  composeReviewsApp,
  createNodeReviewsServer,
  databaseRoleProblems,
} from "../../src/runtime/server.ts";
import { createCheckoutCroService } from "../../src/service/checkout-cro.ts";
import { createCollectionService } from "../../src/service/collection.ts";
import { createGoogleFeedService } from "../../src/service/google-feed.ts";
import { createHostWebhookBridge } from "../../src/service/host-bridge.ts";
import { createImportService } from "../../src/service/importers.ts";
import {
  createIncentiveService,
  createShopifyDiscountCouponProvider,
} from "../../src/service/incentives.ts";
import { createInMemoryMediaStorage } from "../../src/service/media-storage.ts";
import { createProductGroupService } from "../../src/service/product-groups.ts";
import { createQaAndAiService } from "../../src/service/qa-and-ai.ts";
import { createRatingSyncService } from "../../src/service/rating-sync.ts";
import { createRequestService } from "../../src/service/requests.ts";
import { createReviewCore } from "../../src/service/review-core.ts";
import {
  createBillingService,
  createMemoryBillingProvider,
  createOutboundWebhookService,
  shopifySubscriptionName,
} from "../../src/service/webhooks-and-billing.ts";
import { createReviewsWorkerRunner } from "../../src/service/worker-runner.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { deletePreRedactionGrant } from "../../src/store/token-custody.ts";
import { agent, createWorld, lead, reviewInput, type World } from "../support/world.ts";
import { webhookLedgers } from "../support/webhook-ledgers.ts";

const SHOPIFY_SECRET = "shpss_security_hardening_test_secret";

function signedShopifyWebhook(params: {
  topic: string;
  shopDomain: string;
  webhookId: string;
  body: Record<string, unknown>;
}) {
  const raw = JSON.stringify(params.body);
  const hmac = createHmac("sha256", SHOPIFY_SECRET).update(raw, "utf8").digest("base64");
  return {
    rawBody: raw,
    headers: {
      "x-shopify-topic": params.topic,
      "x-shopify-shop-domain": params.shopDomain,
      "x-shopify-hmac-sha256": hmac,
      "x-shopify-webhook-id": params.webhookId,
      "x-shopify-api-version": "2026-10",
    },
  };
}

function hostToken(grantId: string, obtainedAt: Date): TokenRecord {
  return {
    mode: "non-expiring",
    shop: "sec-grant.myshopify.com" as ShopDomain,
    host: "shopify",
    deployment: SHOPIFY_DEPLOYMENT,
    accessToken: new Secret(`shpat_${grantId}`),
    scopes: ["read_orders"],
    obtainedAt,
    grantId,
  };
}

function shopAppRow(orderId: string | null): NormalizedImportRow {
  return {
    source: "shop_app",
    sourceId: "sa-redact-1",
    subjectKind: "product",
    productId: "prod-sa",
    productHandle: null,
    sku: null,
    title: null,
    body: "Bought it in the Shop app.",
    rating: 4,
    submittedAt: new Date("2026-11-21T10:00:00.000Z"),
    authorName: "Noor",
    authorEmail: null,
    sourceStatus: "pending",
    replyBody: null,
    replyDate: null,
    replyIsPublic: true,
    imageUrls: [],
    vendorVerifiedClaim: false,
    orderId,
  };
}

function signHs256Jwt(payload: Record<string, unknown>, secret: string): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = createHmac("sha256", secret).update(`${header}.${body}`).digest("base64url");
  return `${header}.${body}.${sig}`;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.byteLength, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function minimalPng(): Uint8Array {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(16, 0);
  ihdr.writeUInt32BE(16, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const idat = pngChunk(
    "IDAT",
    Buffer.from([0x78, 0x9c, 0x63, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01]),
  );
  const iend = pngChunk("IEND", Buffer.alloc(0));
  return new Uint8Array(Buffer.concat([sig, pngChunk("IHDR", ihdr), idat, iend]));
}

const graphqlFetch: typeof fetch = async () =>
  new Response(JSON.stringify({ data: { currentAppInstallation: { activeSubscriptions: [] } } }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

describe("PR #16 security audit hardening suite", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  it("hardens SECURITY DEFINER token resolvers: revokes PUBLIC execute, blocks pg_temp shadowing, and refuses uninstalled tenants", async () => {
    const { id: tenantId } = await w.tenant("sec-definer.myshopify.com");
    const feed = createGoogleFeedService({ pool: w.pool, clock: w.clock, core: w.core });
    const { token } = await feed.rotateToken(tenantId);

    const noExecRole = "reviews_sec_noexec_tester";
    const execRole = "reviews_sec_exec_tester";
    const admin = await w.pool.connect();
    try {
      for (const r of [noExecRole, execRole]) {
        await admin.query(`
          do $$
          begin
            if not exists (select 1 from pg_roles where rolname = '${r}') then
              create role ${r} nosuperuser nocreatedb nocreaterole nobypassrls;
            end if;
          exception when duplicate_object then null;
          end $$;
        `);
        await admin.query(`grant usage on schema public to ${r}`);
      }
      await admin.query(
        `grant execute on function public.resolve_feed_token(text, text, timestamptz) to ${execRole}`,
      );

      await admin.query("begin");
      await admin.query(`set local role ${noExecRole}`);
      await expect(
        admin.query("select * from public.resolve_feed_token('abc', 'google_v2_4', now())"),
      ).rejects.toMatchObject({ code: "42501" });
      await admin.query("rollback");

      await admin.query("begin");
      await admin.query(`set local role ${noExecRole}`);
      await expect(
        admin.query("select * from public.resolve_installed_commerce_tenant('org-1', null)"),
      ).rejects.toMatchObject({ code: "42501" });
      await admin.query("rollback");

      await admin.query(`grant select on public.review to ${noExecRole}`);
      for (const statement of [
        "select public.resolve_installed_shopify_tenant('shop.myshopify.com')",
        "select * from public.shared_readable_products()",
        "select id from public.review",
      ]) {
        await admin.query("begin");
        await admin.query(`set local role ${noExecRole}`);
        await expect(admin.query(statement), statement).rejects.toMatchObject({ code: "42501" });
        await admin.query("rollback");
      }

      await admin.query("begin");
      await admin.query(`set local role ${execRole}`);
      await admin.query(`
        create temp table feed_token (
          tenant_id uuid,
          channel text,
          token_hash text,
          expires_at timestamptz
        ) on commit drop
      `);
      await admin.query(
        `insert into pg_temp.feed_token values ($1, 'google_v2_4', 'forged_hash', null)`,
        [tenantId],
      );
      const spoof = await admin.query(
        "select * from public.resolve_feed_token('forged_hash', 'google_v2_4', now())",
      );
      expect(spoof.rows).toHaveLength(0);
      await admin.query("rollback");
    } finally {
      admin.release();
    }

    expect(await feed.generateFeedForToken(token)).not.toBeNull();
    await w.pool.query("update tenant set uninstalled_at = $2 where id = $1", [
      tenantId,
      w.clock.now(),
    ]);
    expect(await feed.generateFeedForToken(token)).toBeNull();
  });

  it("enforces FORCE RLS across all 0001/0002 tables and runs ReviewCore + PostgresWorkflowRunner under NOBYPASSRLS", async () => {
    const { id: tenantA } = await w.tenant("rls-core-a.myshopify.com");
    const { id: tenantB } = await w.tenant("rls-core-b.myshopify.com");

    const role = "reviews_sec_nobypass_app";
    const admin = await w.pool.connect();
    try {
      await admin.query(`
        do $$
        begin
          if not exists (select 1 from pg_roles where rolname = '${role}') then
            create role ${role} nosuperuser nocreatedb nocreaterole nobypassrls;
          end if;
        exception when duplicate_object then null;
        end $$;
      `);
      await admin.query(`grant usage on schema public to ${role}`);
      await admin.query(
        `grant select, insert, update, delete on all tables in schema public to ${role}`,
      );
      await admin.query(`grant usage, select on all sequences in schema public to ${role}`);
      await admin.query(
        `grant execute on function
           public.resolve_feed_token(text, text, timestamptz), public.shared_readable_products()
         to ${role}`,
      );

      await admin.query("begin");
      await admin.query(`set local role ${role}`);
      const tables = [
        "publish_policy",
        "review",
        "review_revision",
        "review_external_ref",
        "screening_result",
        "screening_flag",
        "decision",
        "feed_entry",
        "reply",
        "review_media",
        "outbox",
        "request",
        "suppression",
        "product_rating_summary",
        "product_rating_sync_state",
        "escalation",
        "import_batch",
        "remoderation_item",
        "erasure_tombstone",
      ];
      for (const tbl of tables) {
        const res = await admin.query(`select count(*)::int as n from public.${tbl}`);
        expect(res.rows[0]?.n, `table ${tbl} must isolate when app.workspace_id is unset`).toBe(0);
      }
      await admin.query("rollback");
    } finally {
      admin.release();
    }

    const restrictedPool = new pg.Pool({
      connectionString: w.pool.options.connectionString,
      options: `-c role=${role}`,
      max: 4,
    });

    try {
      const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(5) }, "k1");
      const restrictedCore = createReviewCore({
        pool: restrictedPool,
        clock: w.clock,
        keyring,
      });

      const subA = await restrictedCore.submitReview(
        tenantA,
        reviewInput({
          subject: { kind: "product", productId: "prod-rls-a" },
          content: { title: "A", body: "Tenant A review under NOBYPASSRLS.", rating: 5 },
        }),
      );
      const subB = await restrictedCore.submitReview(
        tenantB,
        reviewInput({
          subject: { kind: "product", productId: "prod-rls-b" },
          content: { title: "B", body: "Tenant B review under NOBYPASSRLS.", rating: 4 },
        }),
      );
      await restrictedCore.decide(
        tenantA,
        subA.reviewId,
        { action: "publish", revision: 1 },
        lead,
        "cmd-rls-pub-a",
      );

      await expect(restrictedCore.moderationItem(tenantA, subB.reviewId)).rejects.toMatchObject({
        code: "not_found",
      });
      expect((await restrictedCore.decidedReview(tenantA, subA.reviewId)).id).toBe(subA.reviewId);
      expect((await restrictedCore.auditTimeline(tenantA, subA.reviewId)).length).toBeGreaterThan(
        0,
      );

      const requests = createRequestService({
        pool: restrictedPool,
        clock: w.clock,
        keyring,
        core: restrictedCore,
        mailProvider: new CaptureMailProvider(),
        senderHmacSecret: "sender-hmac-secret-nobypassrls-32chars!!",
        appBaseUrl: "https://reviews.example.com",
      });
      await requests.recordOrderCreated(tenantA, {
        orderId: "ord-rls-wf-1",
        customerId: "cust-rls-1",
        email: "buyer-rls@example.com",
        hasMarketingConsent: true,
        isTestOrder: false,
        items: [{ lineItemId: "li-1", productId: "prod-rls-a", title: "Item", imageUrl: null }],
      });
      await requests.handleFulfillmentDelivered(tenantA, "ord-rls-wf-1");
      w.clock.advance(8 * 86_400_000);
      const processed = await requests.processDueJobs("rls-worker-1", 5);
      expect(processed).toBeGreaterThanOrEqual(1);
    } finally {
      await restrictedPool.end();
    }
  });

  it("leaves no public table without ENABLE and FORCE row level security, except schema_migrations and tenant", async () => {
    const unprotected = `select relname from pg_class
      where relkind in ('r', 'p') and relnamespace = 'public'::regnamespace
        and relname not in ('schema_migrations', 'tenant')
        and not (relrowsecurity and relforcerowsecurity)
      order by relname`;
    expect((await w.pool.query(unprotected)).rows).toEqual([]);

    const client = await w.pool.connect();
    try {
      await client.query("begin");
      await client.query("create table rls_probe (id int)");
      await client.query("alter table rls_probe enable row level security");
      expect((await client.query(unprotected)).rows).toEqual([{ relname: "rls_probe" }]);
    } finally {
      await client.query("rollback");
      client.release();
    }
  });

  it("reapplying app grants preserves tenant lookups and repairs excess queue, ledger and opt-out privileges", async () => {
    const script = readFileSync(
      new URL("../../scripts/grant-app-role.sql", import.meta.url),
      "utf8",
    );
    await w.pool.query(`
      do $$
      begin
        if not exists (select 1 from pg_roles where rolname = 'reviews_app') then
          create role reviews_app nologin nosuperuser nocreatedb nocreaterole nobypassrls;
        end if;
      exception when duplicate_object or unique_violation then null;
      end $$;`);
    await w.pool.query("grant delete on public.review_media_video_cleanup to reviews_app");
    await w.pool.query("grant insert, update, delete on public.schema_migrations to reviews_app");
    await w.pool.query("grant update, delete on public.email_opt_out_inbox to reviews_app");
    await w.pool.query(
      "grant update on public.collection_command, public.reply_command, public.import_reply_restriction to reviews_app",
    );
    await w.pool.query(
      `grant update, delete on public.review_affiliation_change, public.review_affiliation_command,
       public.config_apply_receipt to reviews_app`,
    );
    await w.pool.query(script);
    await w.pool.query(script);

    const { rows } = await w.pool.query<{
      relname: string;
      readable: boolean;
      insertable: boolean;
      updatable: boolean;
      deletable: boolean;
    }>(
      `select relname,
         has_table_privilege('reviews_app', oid, 'select') as readable,
         has_table_privilege('reviews_app', oid, 'insert') as insertable,
         has_table_privilege('reviews_app', oid, 'update') as updatable,
         has_table_privilege('reviews_app', oid, 'delete') as deletable
       from pg_class where relkind in ('r', 'p') and relnamespace = 'public'::regnamespace
       order by relname collate "C"`,
    );
    expect(rows.length).toBeGreaterThan(50);
    expect(rows.filter((r) => !r.readable)).toEqual([]);
    expect(rows.filter((r) => !r.insertable).map((r) => r.relname)).toEqual(["schema_migrations"]);
    expect(rows.filter((r) => !r.updatable).map((r) => r.relname)).toEqual([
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
      "review_attributed_order",
      "review_erased_order_key",
      "review_erased_order_reward",
      "schema_migrations",
      "tenant_profile_revision",
    ]);
    expect(rows.filter((r) => !r.deletable).map((r) => r.relname)).toEqual([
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
    ]);
    const configReceipts = await w.pool.query<{ privilege: string; held: boolean }>(
      `select privilege,
         has_table_privilege('reviews_app', 'public.config_apply_receipt', privilege) as held
       from unnest(array['select', 'insert', 'update', 'delete']) as privilege`,
    );
    expect(configReceipts.rows).toEqual([
      { privilege: "select", held: true },
      { privilege: "insert", held: true },
      { privilege: "update", held: false },
      { privilege: "delete", held: false },
    ]);
    const sequences = await w.pool.query(
      `select sequencename from pg_sequences
       where schemaname = 'public'
         and not has_sequence_privilege('reviews_app', format('%I.%I', schemaname, sequencename), 'usage')`,
    );
    expect(sequences.rowCount).toBe(0);

    const client = await w.pool.connect();
    try {
      await client.query("set role reviews_app");
      expect(await databaseRoleProblems(client, { video: true })).toEqual([]);
      await client.query("reset role");
      await client.query("begin");
      await client.query("revoke insert on public.review_erased_order_reward from reviews_app");
      await client.query("set local role reviews_app");
      expect(await databaseRoleProblems(client, { video: true })).toEqual([
        "Database role reviews_app requires migration 0065 and the erased order reward grants.",
      ]);
      await client.query("reset role");
      await client.query("grant insert on public.review_erased_order_reward to reviews_app");
      await client.query("revoke delete on public.product_rating_sync_state from reviews_app");
      await client.query("set local role reviews_app");
      expect(await databaseRoleProblems(client, { video: true })).toEqual([
        "Database role reviews_app lacks select, insert, update or delete on product_rating_sync_state.",
      ]);
      await client.query("reset role");
      await client.query("revoke delete on public.moderation_alert from reviews_app");
      await client.query("set local role reviews_app");
      expect(await databaseRoleProblems(client, { video: true })).toEqual([
        "Database role reviews_app lacks select, insert, update or delete on product_rating_sync_state.",
        "Database role reviews_app lacks select, insert or delete on moderation_alert.",
      ]);
    } finally {
      await client.query("rollback").catch(() => {});
      await client.query("reset role");
      client.release();
    }
  });

  it("enforces append-only triggers (blocks column tampering under reviews.erasing=on, TRUNCATE, and policy mutation)", async () => {
    const { id: tenantId } = await w.tenant("sec-append-only.myshopify.com");
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({
        subject: { kind: "product", productId: "prod-ao" },
        content: { title: "AO", body: "Testing append-only enforcement.", rating: 5 },
      }),
    );
    await w.decide(tenantId, reviewId, { action: "publish" }, lead, "ao-pub");
    await w.core.eraseReview(tenantId, reviewId);

    await expect(
      withTenantTransaction(w.pool, tenantId, async (db) => {
        await db.query("select set_config('reviews.erasing', 'on', true)");
        await db.query("update decision set action = 'reject' where review_id = $1", [reviewId]);
      }),
    ).rejects.toMatchObject({ code: "55000" });

    await expect(
      withTenantTransaction(w.pool, tenantId, async (db) => {
        await db.query("select set_config('reviews.erasing', 'on', true)");
        await db.query("update review_revision set n = 99 where review_id = $1", [reviewId]);
      }),
    ).rejects.toMatchObject({ code: "55000" });

    await expect(
      withTenantTransaction(w.pool, tenantId, (db) =>
        db.query("update publish_policy set config = '{}'::jsonb where tenant_id = $1", [tenantId]),
      ),
    ).rejects.toMatchObject({ code: "55000" });

    await expect(w.pool.query("truncate table decision cascade")).rejects.toMatchObject({
      code: "55000",
    });
    await expect(w.pool.query("truncate table publish_policy cascade")).rejects.toMatchObject({
      code: "55000",
    });
  });

  it("enforces two-party product_review_group_share consent and target revocation", async () => {
    const { id: owner } = await w.tenant("sec-share-owner.myshopify.com");
    const { id: target } = await w.tenant("sec-share-target.myshopify.com");
    const groups = createProductGroupService({ pool: w.pool, clock: w.clock });

    const { reviewId } = await w.core.submitReview(
      owner,
      reviewInput({
        subject: { kind: "product", productId: "owner-sku" },
        content: { title: "Great", body: "Verified owner product review.", rating: 5 },
      }),
    );
    await w.decide(owner, reviewId, { action: "publish" }, lead, "share-pub-1");
    await groups.upsertGroup(owner, { groupKey: "fam", scope: "sister_storefront", title: "Fam" });
    await groups.addMembers(owner, "fam", [{ productId: "owner-sku" }]);

    const share = await groups.grantShare(owner, {
      groupKey: "fam",
      targetTenantId: target,
      targetProductId: "target-sku",
    });
    expect(share.status).toBe("pending");
    expect((await groups.rollup(target, "target-sku")).publishedCount).toBe(0);

    await expect(
      withTenantTransaction(w.pool, owner, (db) =>
        db.query("update product_review_group_share set status = 'accepted' where id = $1", [
          share.id,
        ]),
      ),
    ).rejects.toMatchObject({ code: "42501" });

    await groups.acceptShare(target, share.id);
    await expect(
      withTenantTransaction(w.pool, owner, (db) =>
        db.query(
          "update product_review_group_share set target_product_id = 'hijacked-sku' where id = $1",
          [share.id],
        ),
      ),
    ).rejects.toMatchObject({ code: "42501" });
    expect((await groups.rollup(target, "target-sku")).publishedCount).toBe(1);
    expect(await groups.revokeIncomingShare(target, share.id)).toEqual({ revoked: true });
    expect((await groups.rollup(target, "target-sku")).publishedCount).toBe(0);
  });

  it("performs complete GDPR customers/redact & shop/redact erasure across media blobs, AI summaries, outbound webhooks, CRO, rotated keys, and incentives", async () => {
    const shop = "sec-gdpr.myshopify.com";
    const { id: tenantId } = await w.tenant(shop);
    const keyring = derivedKeyring(
      {
        k1: new Uint8Array(32).fill(1),
        k2: new Uint8Array(32).fill(2),
      },
      "k1",
    );
    const storage = createInMemoryMediaStorage();
    const core = createReviewCore({
      pool: w.pool,
      clock: w.clock,
      keyring,
      deleteMediaBlob: storage.deleteMediaBlob,
    });
    const cro = createCheckoutCroService({
      pool: w.pool,
      clock: w.clock,
      core,
      tenantSecret: () => "cro-sec-gdpr-secret",
    });
    const requests = createRequestService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core,
      mailProvider: new CaptureMailProvider(),
      senderHmacSecret: "sender-sec-gdpr-32byte-secret!!!",
      appBaseUrl: "https://reviews.example.com",
    });
    const collection = createCollectionService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core,
      putMediaBlob: storage.putMediaBlob,
    });
    const qaAndAi = createQaAndAiService({ pool: w.pool, keyring, clock: w.clock });
    const billing = createBillingService({ pool: w.pool, clock: w.clock });
    await billing.recordSubscriptionUpdate(tenantId, {
      planTier: "growth",
      status: "ACTIVE",
      externalSubscriptionId: "sub-gdpr",
    });
    const webhooks = createOutboundWebhookService({ pool: w.pool, keyring, clock: w.clock });
    await webhooks.createEndpoint(
      tenantId,
      { url: "https://hooks.merchant.example/gdpr", topics: ["review.submitted"] },
      lead,
    );
    const incentives = createIncentiveService({ pool: w.pool, clock: w.clock });
    await incentives.upsertProgram(
      tenantId,
      {
        enabled: true,
        rewardType: "percentage_off",
        rewardValue: 10,
        currencyCode: null,
        minOrderCents: null,
        codePrefix: "GDPR",
        expiresInDays: 14,
        requireMedia: false,
        disclosureText: renderStructuredIncentiveDisclosure({
          rewardType: "percentage_off",
          rewardValue: 10,
          requireMedia: false,
          presetId: "standard",
        }),
      },
      lead,
    );

    await requests.recordOrderCreated(tenantId, {
      orderId: "ord-gdpr-1",
      customerId: "cust-gdpr-1",
      email: "gdpr-buyer@example.com",
      displayName: "Pat",
      hasMarketingConsent: true,
      isTestOrder: false,
      items: [{ lineItemId: "li-g1", productId: "prod-gdpr", title: "Book", imageUrl: null }],
    });
    await requests.handleFulfillmentDelivered(tenantId, "ord-gdpr-1");
    const linkToken = requests.mintLinkForOrder(tenantId, "ord-gdpr-1")!;
    const { reviewId } = await collection.submitByToken(linkToken, {
      productId: "prod-gdpr",
      rating: 5,
      title: "My review",
      body: "Personal story that must be completely scrubbed.",
    });
    const uploaded = await collection.uploadMediaByToken(linkToken, reviewId, minimalPng());
    expect(storage.listKeys()).toContain(uploaded.storageKey);
    await incentives.issueForReview(tenantId, reviewId);
    await webhooks.enqueueEvent(tenantId, {
      eventId: "ev-gdpr-1",
      topic: "review.submitted",
      payload: { reviewId, customerId: "cust-gdpr-1", orderId: "ord-gdpr-1" },
    });
    await webhooks.enqueueEvent(tenantId, {
      eventId: "ev-gdpr-2",
      topic: "review.submitted",
      payload: { order_id: "ord-gdpr-1", order_total_cents: 2500 },
    });
    await withTenantTransaction(w.pool, tenantId, async (db) => {
      await db.query(
        `insert into product_ai_summary
           (tenant_id, product_id, summary_text, positive_themes, critical_themes, source_review_count,
            min_rating_seen, max_rating_seen, input_hash, model_id, generated_at)
         values ($1, 'prod-gdpr', 'Great summary mentioning buyer.', '["Good"]'::jsonb, '[]'::jsonb, 3, 4, 5, 'h1', 'm1', $2)`,
        [tenantId, w.clock.now()],
      );
      await db.query(
        `insert into checkout_cro_exposure
           (tenant_id, experiment_id, cart_token, variant_key, slot, currency_code, subtotal_cents, exposed_at)
         values ($1, 'exp_checkout_reviews_banner_v1', 'cart-gdpr-1', 'rating_plus_trust_grid', 'before_express_checkout', 'USD', 2500, $2)`,
        [tenantId, w.clock.now()],
      );
      await db.query(
        `insert into checkout_cro_order_attribution
           (tenant_id, order_id, cart_token, experiment_id, variant_key, order_total_cents, currency_code, attributed_at)
         values ($1, 'ord-gdpr-1', 'cart-gdpr-1', 'exp_checkout_reviews_banner_v1', 'rating_plus_trust_grid', 2500, 'USD', $2)`,
        [tenantId, w.clock.now()],
      );
    });

    const rotatedKeyring = derivedKeyring(
      {
        k1: new Uint8Array(32).fill(1),
        k2: new Uint8Array(32).fill(2),
      },
      "k2",
    );
    const rotatedRequests = createRequestService({
      pool: w.pool,
      clock: w.clock,
      keyring: rotatedKeyring,
      core,
      mailProvider: new CaptureMailProvider(),
      senderHmacSecret: "sender-sec-gdpr-32byte-secret!!!",
      appBaseUrl: "https://reviews.example.com",
    });
    const host = shopifyHost({
      clientId: "cid-gdpr",
      clientSecret: new Secret(SHOPIFY_SECRET),
      scopes: ["read_orders"],
      appOrigin: "https://reviews.example.com",
      router: createFetchRouter(),
    });
    const custody = createMemoryTokenCustody();
    const custodyGet = vi.spyOn(custody, "get");
    const custodyDelete = vi.spyOn(custody, "delete");
    const bridge = createHostWebhookBridge({
      host,
      pool: w.pool,
      core,
      requests: rotatedRequests,
      cro,
      qaAndAi,
      incentives,
      custody,
      clock: w.clock,
      ...webhookLedgers(w),
    });

    const redactWh = signedShopifyWebhook({
      topic: "customers/redact",
      shopDomain: shop,
      webhookId: "wh-gdpr-redact-1",
      body: {
        shop_id: 1,
        shop_domain: shop,
        customer: { id: "cust-gdpr-1", email: "gdpr-buyer@example.com" },
        orders_to_redact: ["ord-gdpr-1"],
      },
    });
    expect((await bridge.receive(redactWh)).status).toBe(200);

    const revRow = await w.pool.query<{ body: string | null }>(
      "select body from review_revision where review_id = $1",
      [reviewId],
    );
    expect(revRow.rows[0]?.body).toBeNull();
    expect(storage.listKeys()).not.toContain(uploaded.storageKey);

    const aiRows = await w.pool.query(
      "select 1 from product_ai_summary where tenant_id = $1 and product_id = 'prod-gdpr'",
      [tenantId],
    );
    expect(aiRows.rowCount).toBe(0);

    const whDelivery = await w.pool.query<{
      payload_json: Record<string, unknown>;
      status: string;
    }>("select payload_json, status from outbound_webhook_delivery where tenant_id = $1", [
      tenantId,
    ]);
    expect(whDelivery.rows).toEqual([
      { payload_json: {}, status: "dead_letter" },
      { payload_json: {}, status: "dead_letter" },
    ]);

    const croAttr = await w.pool.query(
      "select 1 from checkout_cro_order_attribution where tenant_id = $1 and order_id = 'ord-gdpr-1'",
      [tenantId],
    );
    expect(croAttr.rowCount).toBe(0);

    const orderRow = await w.pool.query<{
      customer_id: string | null;
      email_hmac: string | null;
    }>("select customer_id, email_hmac from review_request_order where tenant_id = $1", [tenantId]);
    expect(orderRow.rows[0]).toEqual({ customer_id: null, email_hmac: null });

    const reqRow = await w.pool.query<{ email_hmac: string | null; state: string }>(
      "select email_hmac, state::text from request where tenant_id = $1 and order_id = 'ord-gdpr-1'",
      [tenantId],
    );
    expect(reqRow.rows[0]).toEqual({ email_hmac: null, state: "not_requested" });

    await qaAndAi.submitQuestion(tenantId, {
      productId: "prod-gdpr",
      body: "Does this come in hardcover?",
      email: "shopper@example.com",
    });
    const shopRedactBefore = signedShopifyWebhook({
      topic: "shop/redact",
      shopDomain: shop,
      webhookId: "wh-shop-redact-before",
      body: { shop_id: 1, shop_domain: shop },
    });
    await bridge.receive(shopRedactBefore);
    expect(
      (await w.pool.query("select 1 from product_question where tenant_id = $1", [tenantId]))
        .rowCount,
    ).toBe(1);
    expect(custodyDelete).not.toHaveBeenCalled();

    await requests.handleAppUninstalled(tenantId);
    const grant = { tenant: custodyGet.mock.calls[0]![0].tenant, app: "reviews" };
    await custody.put(grant, hostToken("grant-gdpr", w.clock.now()));
    const shopRedactAfter = signedShopifyWebhook({
      topic: "shop/redact",
      shopDomain: shop,
      webhookId: "wh-shop-redact-after",
      body: { shop_id: 1, shop_domain: shop },
    });
    await bridge.receive(shopRedactAfter);
    expect(
      (await w.pool.query("select 1 from product_question where tenant_id = $1", [tenantId]))
        .rowCount,
    ).toBe(0);
    expect(custodyDelete).toHaveBeenCalledTimes(1);
    expect(custodyDelete).toHaveBeenCalledWith(grant, { grantId: "grant-gdpr" });
    expect(await custody.get(grant)).toBeUndefined();
    expect(
      (
        await w.pool.query("select 1 from outbound_webhook_endpoint where tenant_id = $1", [
          tenantId,
        ])
      ).rowCount,
    ).toBe(0);
  });

  it("fills a replayed Shop App review's order id, and customers/redact with no listed orders erases the customer's stored orders", async () => {
    const shop = "sec-redact-orders.myshopify.com";
    const { id: tenantId } = await w.tenant(shop);
    const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(5) }, "k1");
    const core = createReviewCore({ pool: w.pool, clock: w.clock, keyring });
    const cro = createCheckoutCroService({
      pool: w.pool,
      clock: w.clock,
      core,
      tenantSecret: () => "cro-redact-orders-secret",
    });
    const requests = createRequestService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core,
      mailProvider: new CaptureMailProvider(),
      senderHmacSecret: "sender-redact-orders-32bytes!!!!",
      appBaseUrl: "https://reviews.example.com",
    });
    const importer = createImportService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core,
      resolveProductId: ({ productId }) => productId,
    });
    await requests.recordOrderCreated(tenantId, {
      orderId: "7001",
      customerId: "cust-sa-1",
      email: "shop-app-buyer@example.com",
      displayName: "Noor",
      hasMarketingConsent: true,
      isTestOrder: false,
      items: [{ lineItemId: "li-sa-1", productId: "prod-sa", title: "Lamp", imageUrl: null }],
    });

    const first = await importer.importNormalizedRows(tenantId, {
      source: "shop_app",
      fileHash: "shop-app-redact-1",
      rows: [shopAppRow(null)],
      existingRefMode: "noop",
    });
    expect(first.counts).toMatchObject({ created: 1, merged: 0 });
    const replay = await importer.importNormalizedRows(tenantId, {
      source: "shop_app",
      fileHash: "shop-app-redact-2",
      rows: [shopAppRow("7001")],
      existingRefMode: "noop",
    });
    expect(replay.counts).toMatchObject({ created: 0, merged: 1, remoderationOpened: 0 });
    const review = async () =>
      (
        await w.pool.query<{ state: string; order_id: string | null }>(
          "select state::text as state, order_id from review where tenant_id = $1",
          [tenantId],
        )
      ).rows;
    expect(await review()).toEqual([{ state: "pending", order_id: "7001" }]);
    const remoderation = await w.pool.query(
      "select 1 from remoderation_item where tenant_id = $1",
      [tenantId],
    );
    expect(remoderation.rowCount).toBe(0);

    const billing = createBillingService({ pool: w.pool, clock: w.clock });
    await billing.recordSubscriptionUpdate(tenantId, {
      planTier: "growth",
      status: "ACTIVE",
      externalSubscriptionId: "sub-redact-orders",
    });
    const webhooks = createOutboundWebhookService({ pool: w.pool, keyring, clock: w.clock });
    await webhooks.createEndpoint(
      tenantId,
      { url: "https://hooks.merchant.example/orders", topics: ["review.submitted"] },
      lead,
    );
    await webhooks.enqueueEvent(tenantId, {
      eventId: "ev-redact-orders-1",
      topic: "review.submitted",
      payload: { order_id: "7001", order_total_cents: 4200 },
    });
    await withTenantTransaction(w.pool, tenantId, (db) =>
      db.query(
        `insert into checkout_cro_order_attribution
           (tenant_id, order_id, cart_token, experiment_id, variant_key, order_total_cents, currency_code, attributed_at)
         values ($1, '7001', 'cart-sa-1', 'exp_checkout_reviews_banner_v1', 'rating_plus_trust_grid', 4200, 'USD', $2)`,
        [tenantId, w.clock.now()],
      ),
    );

    const bridge = createHostWebhookBridge({
      host: shopifyHost({
        clientId: "cid-redact-orders",
        clientSecret: new Secret(SHOPIFY_SECRET),
        scopes: ["read_orders"],
        appOrigin: "https://reviews.example.com",
        router: createFetchRouter(),
      }),
      pool: w.pool,
      core,
      requests,
      cro,
      custody: createMemoryTokenCustody(),
      clock: w.clock,
      ...webhookLedgers(w),
    });
    const redact = await bridge.receive(
      signedShopifyWebhook({
        topic: "customers/redact",
        shopDomain: shop,
        webhookId: "wh-redact-orders-1",
        body: {
          shop_id: 1,
          shop_domain: shop,
          customer: { id: "cust-sa-1" },
          orders_to_redact: [],
        },
      }),
    );
    expect(redact.status).toBe(200);

    expect(await review()).toEqual([{ state: "erased", order_id: null }]);
    const delivery = await w.pool.query<{ payload_json: Record<string, unknown>; status: string }>(
      "select payload_json, status from outbound_webhook_delivery where tenant_id = $1",
      [tenantId],
    );
    expect(delivery.rows).toEqual([{ payload_json: {}, status: "dead_letter" }]);
    const attribution = await w.pool.query(
      "select 1 from checkout_cro_order_attribution where tenant_id = $1",
      [tenantId],
    );
    expect(attribution.rowCount).toBe(0);
  });

  it("keeps shop/redact open until the host grant is deleted and never deletes a reinstall's grant", async () => {
    const shop = "sec-grant-redact.myshopify.com";
    const { id: tenantId } = await w.tenant(shop);
    const core = createReviewCore({
      pool: w.pool,
      clock: w.clock,
      keyring: derivedKeyring({ k1: new Uint8Array(32).fill(9) }, "k1"),
    });
    const cro = createCheckoutCroService({
      pool: w.pool,
      clock: w.clock,
      core,
      tenantSecret: () => "cro-grant-redact-secret",
    });
    const parsed = parseTenantKey({
      kind: "shop",
      host: "shopify",
      deployment: SHOPIFY_DEPLOYMENT,
      shopId: "424242",
    });
    if (!parsed.ok) throw new Error("bad tenant key");
    const grant = { tenant: parsed.value, app: "reviews" };
    const custody = createMemoryTokenCustody();
    await custody.put(grant, hostToken("grant-before-uninstall", w.clock.now()));

    let failDelete = true;
    const failingCustody = {
      get: (g: typeof grant) => custody.get(g),
      delete: (g: typeof grant, expected?: { readonly grantId: string }) =>
        failDelete ? Promise.reject(new Error("custody unavailable")) : custody.delete(g, expected),
    };
    const deleteHostGrant = (id: string) =>
      deletePreRedactionGrant({ pool: w.pool, custody: failingCustody }, id, grant);
    const worker = createReviewsWorkerRunner({
      pool: w.pool,
      clock: w.clock,
      core,
      cro,
      requests: null,
      deleteHostGrant,
    });
    const lifecycle = async () =>
      (
        await w.pool.query<{ requested: Date | null; redacted: Date | null }>(
          "select redact_requested_at as requested, redacted_at as redacted from tenant where id = $1",
          [tenantId],
        )
      ).rows[0]!;

    await w.pool.query("update tenant set uninstalled_at = $2 where id = $1", [
      tenantId,
      w.clock.now(),
    ]);
    w.clock.set(new Date(w.clock.now().getTime() + 60_000).toISOString());
    expect(await core.requestTenantRedaction(tenantId)).toBe(true);

    await worker.runTick();
    expect((await lifecycle()).redacted).toBeNull();
    expect((await custody.get(grant))?.grantId).toBe("grant-before-uninstall");
    expect(
      await core.processTenantRedaction(tenantId, {
        deleteHostGrant: () => deleteHostGrant(tenantId),
      }),
    ).toMatchObject({
      completed: false,
      remainingHostGrants: 1,
    });
    expect((await lifecycle()).redacted).toBeNull();

    failDelete = false;
    await worker.runTick();
    expect(await custody.get(grant)).toBeUndefined();
    expect((await lifecycle()).redacted).not.toBeNull();

    w.clock.set(new Date(w.clock.now().getTime() + 60_000).toISOString());
    await w.pool.query(
      "update tenant set uninstalled_at = null, redact_requested_at = null, redacted_at = null where id = $1",
      [tenantId],
    );
    await custody.put(grant, hostToken("grant-reinstall", w.clock.now()));
    expect(await deleteHostGrant(tenantId)).toBe(true);
    expect((await custody.get(grant))?.grantId).toBe("grant-reinstall");

    await w.pool.query("update tenant set uninstalled_at = $2 where id = $1", [
      tenantId,
      w.clock.now(),
    ]);
    expect(await core.requestTenantRedaction(tenantId)).toBe(true);
    await custody.put(
      grant,
      hostToken("grant-after-request", new Date(w.clock.now().getTime() + 1_000)),
    );
    await worker.runTick();
    expect((await custody.get(grant))?.grantId).toBe("grant-after-request");
    expect((await lifecycle()).redacted).not.toBeNull();
  });

  it("hardens SSRF, XML/CSV DoS, media polyglots, and collection-link token CPU bounds", () => {
    for (const bad of [
      "https://localhost./img.png",
      "https://metadata.google.internal./computeMetadata/v1/",
      "https://metadata.goog/computeMetadata/v1/",
      "https://metadata/img.png",
      "https://[::ffff:0:127.0.0.1]/img.png",
      "https://[2002:7f00:1::1]/img.png",
      "https://[2001:0:4136:e378::1]/img.png",
      "https://198.18.0.1/img.png",
      "https://203.0.113.5/img.png",
    ]) {
      expect(validateHttpsMediaUrl(bad).ok, bad).toBe(false);
    }

    const redosXml = `<reviews><review ${"a=b ".repeat(5000)}a="${"x".repeat(5000)}" /></reviews>`;
    const t0 = performance.now();
    expect(() => parsePowerReviewsXml(redosXml)).not.toThrow();
    expect(performance.now() - t0).toBeLessThan(250);

    const deepXml = `${"<a>".repeat(40)}hi${"</a>".repeat(40)}`;
    expect(() => parsePowerReviewsXml(deepXml)).toThrow(/xml_depth_exceeded/);

    const wideCsv = Array.from({ length: 300 }, (_, i) => `c${i}`).join(",") + "\n";
    expect(() => [...csvRecords(wideCsv)]).toThrow(/csv_too_many_columns/);

    const asciiCell = "x".repeat(100 * 1024);
    const header = "a,b,c,d,e,f,g,h,i,j,k\n";
    const asciiRow = Array.from({ length: 5 }, () => asciiCell).join(",");
    expect([...csvRecords(header + `${asciiRow}\n`.repeat(4))]).toHaveLength(4);
    const longRow = Array.from({ length: 11 }, () => asciiCell).join(",");
    expect(() => [...csvRecords(header + longRow)]).toThrow(/csv_row_too_large/);
    const wideCharRow = Array.from({ length: 4 }, () => "€".repeat(100 * 1024)).join(",");
    expect(() => [...csvRecords(header + wideCharRow)]).toThrow(/csv_row_too_large/);

    const fakeJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xd9]);
    expect(inspectAndSanitizeImage(fakeJpeg).ok).toBe(false);

    const badWebp = Buffer.concat([
      Buffer.from("RIFF", "ascii"),
      Buffer.from([0x14, 0x00, 0x00, 0x00]),
      Buffer.from("WEBPEVIL", "ascii"),
      Buffer.from([0x04, 0x00, 0x00, 0x00, 0xde, 0xad, 0xbe, 0xef]),
    ]);
    expect(inspectAndSanitizeImage(badWebp).ok).toBe(false);

    const polyglotMp4 = Buffer.concat([
      Buffer.from([0x00, 0x00, 0x00, 0x18]),
      Buffer.from("ftypisom", "ascii"),
      Buffer.alloc(16),
      Buffer.from("<style>body{display:none}</style>", "ascii"),
    ]);
    expect(inspectVideoUpload(polyglotMp4).ok).toBe(false);

    let derivations = 0;
    const spyKeyring: Keyring = {
      currentKeyId: () => "k1",
      keyIds: () => ["k1"],
      tenantKey() {
        derivations++;
        return new Uint8Array(32);
      },
    };
    const badClaims = Buffer.from(
      JSON.stringify({ t: "not-a-uuid", r: "r1", o: "o1", k: "k1", exp: 9999999999 }),
    ).toString("base64url");
    expect(verifyCollectionLinkToken(spyKeyring, `${badClaims}.sig`, 1000).ok).toBe(false);
    expect(verifyCollectionLinkToken(spyKeyring, "a".repeat(2500) + ".sig", 1000).ok).toBe(false);
    expect(derivations).toBe(0);
  });

  it("blocks webhook cross-topic replay, test-subscription spoofing, GraphQL-refuted billing webhooks, and trial cancellation masking", async () => {
    const shop = "sec-webhooks-billing.myshopify.com";
    const { id: tenantId } = await w.tenant(shop);
    const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(3) }, "k1");
    const billingProvider = createMemoryBillingProvider();
    const billing = createBillingService({
      pool: w.pool,
      clock: w.clock,
      provider: billingProvider,
      testMode: false,
    });
    const cro = createCheckoutCroService({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
      tenantSecret: () => "cro-sec-wb",
    });
    const requests = createRequestService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      mailProvider: new CaptureMailProvider(),
      senderHmacSecret: "sender-sec-wb-32byte-secret!!!!!",
      appBaseUrl: "https://reviews.example.com",
    });

    await requests.recordOrderCreated(tenantId, {
      orderId: "ord-replay-1",
      customerId: "c-replay-1",
      email: "replay@example.com",
      hasMarketingConsent: true,
      isTestOrder: false,
      items: [{ lineItemId: "li-r1", productId: "prod-r1", title: "Item", imageUrl: null }],
    });

    const host = shopifyHost({
      clientId: "cid-wb",
      clientSecret: new Secret(SHOPIFY_SECRET),
      scopes: ["read_orders"],
      appOrigin: "https://reviews.example.com",
      router: createFetchRouter(),
    });
    const bridge = createHostWebhookBridge({
      host,
      pool: w.pool,
      core: w.core,
      requests,
      cro,
      billing,
      billingTestMode: false,
      resolveShopSession: async () => ({
        graphqlEndpoint: `https://${shop}/admin/api/{version}/graphql.json`,
        accessToken: "shpat_live_token",
      }),
      fetchImpl: graphqlFetch,
      custody: createMemoryTokenCustody(),
      clock: w.clock,
      ...webhookLedgers(w),
    });

    await bridge.receive(
      signedShopifyWebhook({
        topic: "orders/cancelled",
        shopDomain: shop,
        webhookId: "wh-replay-cancel",
        body: { id: "ord-replay-1", cancelled_at: null, cancel_reason: null },
      }),
    );
    const ordAfterReplay = await w.pool.query<{ cancelled_at: Date | null }>(
      "select cancelled_at from review_request_order where tenant_id = $1 and order_id = 'ord-replay-1'",
      [tenantId],
    );
    expect(ordAfterReplay.rows[0]?.cancelled_at).toBeNull();

    await bridge.receive(
      signedShopifyWebhook({
        topic: "app_subscriptions/update",
        shopDomain: shop,
        webhookId: "wh-test-sub",
        body: {
          app_subscription: {
            admin_graphql_api_id: "gid://shopify/AppSubscription/9991",
            name: shopifySubscriptionName("scale", "monthly"),
            status: "ACTIVE",
            test: true,
          },
        },
      }),
    );
    expect((await billing.getSubscription(tenantId)).subscription.planTier).toBe("starter");

    await bridge.receive(
      signedShopifyWebhook({
        topic: "app_subscriptions/update",
        shopDomain: shop,
        webhookId: "wh-spoof-sub",
        body: {
          app_subscription: {
            admin_graphql_api_id: "gid://shopify/AppSubscription/9992",
            name: shopifySubscriptionName("scale", "monthly"),
            status: "ACTIVE",
            test: false,
          },
        },
      }),
    );
    expect((await billing.getSubscription(tenantId)).subscription.planTier).toBe("starter");

    await billing.recordSubscriptionUpdate(tenantId, {
      planTier: "growth",
      status: "TRIAL",
      externalSubscriptionId: "gid://shopify/AppSubscription/trial-1",
    });
    await billing.createSubscriptionCheckout(
      tenantId,
      { planTier: "scale", returnUrl: "https://admin.example.com/billing" },
      lead,
    );
    const afterCancel = await billing.recordSubscriptionUpdate(tenantId, {
      planTier: "growth",
      status: "CANCELLED",
      externalSubscriptionId: "gid://shopify/AppSubscription/trial-1",
    });
    expect(afterCancel?.subscription.status).toBe("cancelled");
    expect(afterCancel?.entitlements.active).toBe(false);
  });

  it("enforces Customer Account token isolation, FTC webhook/incentive guards, AI PII redaction, media sandbox CSP, and CORS/header rules", async () => {
    const shop = "sec-api-surface.myshopify.com";
    const tenant = await w.tenant(shop);
    const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(8) }, "k1");

    const caHandler = createCustomerAccountReviewsHandler({
      pool: w.pool,
      keyring,
      clock: w.clock,
      appBaseUrl: "https://reviews.example.com",
      shopifyClientId: "ca-client",
      shopifyClientSecret: "ca-secret",
    });
    const nowSec = Math.floor(w.clock.now().getTime() / 1000);
    const adminToken = signHs256Jwt(
      {
        iss: `https://${shop}/admin`,
        dest: `https://${shop}`,
        aud: "ca-client",
        sub: "gid://shopify/Customer/42",
        exp: nowSec + 60,
        nbf: nowSec - 5,
      },
      "ca-secret",
    );
    expect(
      (
        await caHandler(
          new Request("https://reviews.example.com/v1/customer-account/orders/100/reviews", {
            headers: { authorization: `Bearer ${adminToken}` },
          }),
        )
      ).status,
    ).toBe(401);

    const bareSubToken = signHs256Jwt(
      {
        dest: `https://${shop}`,
        aud: "ca-client",
        sub: "42",
        exp: nowSec + 60,
        nbf: nowSec - 5,
      },
      "ca-secret",
    );
    expect(
      (
        await caHandler(
          new Request("https://reviews.example.com/v1/customer-account/orders/100/reviews", {
            headers: { authorization: `Bearer ${bareSubToken}` },
          }),
        )
      ).status,
    ).toBe(401);

    const shaped = prepareOutboundPayload("review.submitted", {
      reviewId: "r-1",
      star_rating: 1,
      published_rating: 2,
      review_score: 0.1,
      nested: { sentimentScore: -0.9, safe: "ok" },
    });
    expect(shaped.ok).toBe(true);
    if (shaped.ok) {
      expect(shaped.value).toEqual({ reviewId: "r-1", nested: { safe: "ok" } });
    }

    expect(() =>
      validateIncentiveProgramInput({
        enabled: true,
        rewardType: "percentage_off",
        rewardValue: 10,
        codePrefix: "OKAY",
        expiresInDays: 14,
        requireMedia: false,
        disclosureText: renderStructuredIncentiveDisclosure({
          rewardType: "percentage_off",
          rewardValue: 10,
          requireMedia: false,
          presetId: "standard",
        }),
        unexpectedField: true,
      }),
    ).toThrow();
    expect(() =>
      validateIncentiveProgramInput({
        enabled: true,
        rewardType: "percentage_off",
        rewardValue: 10,
        codePrefix: "OKAY",
        expiresInDays: 14,
        requireMedia: false,
        disclosureText: "Coupon granted only for 5-star reviews!",
      }),
    ).toThrow();

    const qaAndAi = createQaAndAiService({ pool: w.pool, keyring, clock: w.clock });
    const { reviewId: piiReview } = await w.core.submitReview(
      tenant.id,
      reviewInput({
        subject: { kind: "product", productId: "prod-ai-pii" },
        content: {
          title: "Call me",
          body: "Reach me at alice@example.com or 555-234-5678 right away.",
          rating: 3,
        },
      }),
    );
    const piiItem = await w.core.moderationItem(tenant.id, piiReview);
    const piiFlag = piiItem.review.pending.flags.find((f) => f.check === "personal_info");
    expect(piiFlag).toBeDefined();
    await w.decide(
      tenant.id,
      piiReview,
      {
        action: "reject",
        reason: "personal_info",
        evidence: { kind: "flag", flagId: piiFlag!.id },
      },
      lead,
      "rej-pii-ai",
    );
    let providerCalled = false;
    await expect(
      qaAndAi.draftReplyForReview(
        tenant.id,
        piiReview,
        async () => {
          providerCalled = true;
          return "Thank you";
        },
        lead,
      ),
    ).rejects.toMatchObject({ detail: { reason: "personal_info_redacted" } });
    expect(providerCalled).toBe(false);

    const { reviewId: pubWithPhone } = await w.core.submitReview(
      tenant.id,
      reviewInput({
        subject: { kind: "product", productId: "prod-ai-pii" },
        content: {
          title: "Fast delivery",
          body: "Loved the package, driver called 555-867-5309 on arrival.",
          rating: 5,
        },
      }),
    );
    await w.decide(tenant.id, pubWithPhone, { action: "publish" }, lead, "pub-ai-phone");
    let seenBody = "";
    await qaAndAi.draftReplyForReview(
      tenant.id,
      pubWithPhone,
      async (rev) => {
        seenBody = rev.body ?? "";
        return "Thank you so much for your kind review!";
      },
      lead,
    );
    expect(seenBody).not.toContain("555-867-5309");
    expect(seenBody).toContain("[redacted]");

    const storage = createInMemoryMediaStorage();
    const requests = createRequestService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      mailProvider: new CaptureMailProvider(),
      senderHmacSecret: "sender-sec-api-32byte-secret!!!!",
      appBaseUrl: "https://reviews.example.com",
    });
    const collection = createCollectionService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      putMediaBlob: storage.putMediaBlob,
    });
    await requests.recordOrderCreated(tenant.id, {
      orderId: "ord-media-hdr",
      customerId: "c-mh",
      email: "mh@example.com",
      hasMarketingConsent: true,
      isTestOrder: false,
      items: [{ lineItemId: "li-m1", productId: "prod-mh", title: "Shirt", imageUrl: null }],
    });
    await requests.handleFulfillmentDelivered(tenant.id, "ord-media-hdr");
    const token = requests.mintLinkForOrder(tenant.id, "ord-media-hdr")!;
    const { reviewId: mediaRevId } = await collection.submitByToken(token, {
      productId: "prod-mh",
      rating: 5,
      body: "Nice photo!",
    });
    const media = await collection.uploadMediaByToken(token, mediaRevId, minimalPng());
    await w.decide(tenant.id, mediaRevId, { action: "publish" }, lead, "pub-mh");
    await withTenantTransaction(w.pool, tenant.id, (db) =>
      db.query("update review_media set status = 'published' where id = $1", [media.mediaId]),
    );
    const publicRead = createPublicReadHandler({
      pool: w.pool,
      getMediaBlob: storage.getMediaBlob,
    });
    const mediaRes = await publicRead(
      new Request(`https://reviews.example.com/v1/${tenant.publicKey}/media/${media.mediaId}`),
    );
    expect(mediaRes.status).toBe(200);
    expect(mediaRes.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(mediaRes.headers.get("cross-origin-resource-policy")).toBe("cross-origin");
    expect(mediaRes.headers.get("surrogate-key")).toBe(
      `media:${media.mediaId} review:${mediaRevId}`,
    );

    const collectApi = createCollectionHandler({ collection, requests });
    const htmlRes = await collectApi(
      new Request(`https://reviews.example.com/v1/collect/${token}`, {
        headers: { accept: "text/html" },
      }),
    );
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get("x-frame-options")).toBe("DENY");
    const csp = htmlRes.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("'sha256-");
    expect(csp).not.toContain("unsafe-inline");

    await requests.handleOrderCancelled(tenant.id, "ord-media-hdr");
    await expect(collection.loadFormByToken(token)).rejects.toMatchObject({ code: "not_found" });

    const cro = createCheckoutCroService({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
      tenantSecret: () => "cro-sec-agent",
    });
    const expHandler = createAdminExperimentsHandler({
      cro,
      authenticate: async () => ({ tenantId: tenant.id, actor: agent }),
    });
    expect(
      (
        await expHandler(
          new Request("https://reviews.example.com/v1/admin/experiments/rollup", {
            method: "POST",
          }),
        )
      ).status,
    ).toBe(403);

    const masterB64 = Buffer.alloc(32, 9).toString("base64");
    // Only parsed: the app below runs on the world pool, so a local run needs no TEST_DATABASE_URL.
    const databaseUrl = process.env.TEST_DATABASE_URL ?? "postgresql://localhost/reviews";
    expect(() =>
      parseRuntimeConfig({
        DATABASE_URL: databaseUrl,
        APP_BASE_URL: "https://reviews.example.com",
        KEYRING_JSON: JSON.stringify({ k1: masterB64 }),
        KEYRING_PRIMARY_KEY_ID: "k1",
        CHECKOUT_SIGNING_SECRET: "REPLACE_WITH_32_PLUS_BYTE_SECRET_VALUE",
        SENDER_HMAC_SECRET: "a".repeat(32),
      }),
    ).toThrow(/CHECKOUT_SIGNING_SECRET/);

    const config = parseRuntimeConfig({
      DATABASE_URL: databaseUrl,
      HOST: "127.0.0.1",
      PORT: "3000",
      APP_BASE_URL: "http://127.0.0.1:3000",
      KEYRING_JSON: JSON.stringify({ k1: masterB64 }),
      KEYRING_PRIMARY_KEY_ID: "k1",
      CHECKOUT_SIGNING_SECRET: "checkout-signing-secret-32bytes-ok",
      SENDER_HMAC_SECRET: "sender-hmac-secret-32bytes-ok-ok",
    });
    const server = createNodeReviewsServer({
      ...composeReviewsApp(w.pool, config, w.clock),
      port: 0,
    });
    const addr = await server.start();
    try {
      const adminCors = await fetch(
        `http://127.0.0.1:${addr.port}/v1/admin/reviews/${randomUUID()}`,
        {
          method: "GET",
          headers: { origin: "https://evil.example" },
        },
      );
      expect(adminCors.headers.get("access-control-allow-origin")).toBeNull();

      const adminPreflight = await fetch(
        `http://127.0.0.1:${addr.port}/v1/admin/reviews/${randomUUID()}`,
        { method: "OPTIONS", headers: { origin: "https://evil.example" } },
      );
      expect(adminPreflight.headers.get("access-control-allow-origin")).toBeNull();

      const pubRes = await fetch(
        `http://127.0.0.1:${addr.port}/v1/${tenant.publicKey}/reviews/${mediaRevId}`,
      );
      expect(pubRes.status).toBe(200);
      expect(pubRes.headers.get("access-control-allow-origin")).toBe("*");
    } finally {
      await server.close();
    }
  });

  it("HTML-escapes postalAddress in dispatched review request emails and enforces incentive entitlements + revocation backoff", async () => {
    const tenant = await w.tenant("sec-mail-inc.myshopify.com");
    const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(4) }, "k1");

    const current = await w.core.exportProfile(tenant.id);
    const desired = {
      ...current.profile,
      requestPolicy: {
        ...current.profile.requestPolicy,
        enabled: true,
        senderAdapter: "capture" as const,
        senderName: "Sec Store",
        senderDomain: "reviews.example.com",
        delayDays: 0,
        postalAddress: '123 Main <script>alert(1)</script> & "Suite 5"',
      },
    };
    const plan = await w.core.planProfile(tenant.id, desired);
    await w.core.applyProfile(
      tenant.id,
      desired,
      { tenantId: tenant.id, baseVersion: current.version, planHash: plan.planHash },
      lead,
    );
    const sentHtml: string[] = [];
    const spyProvider = {
      provider: "capture" as const,
      async sendRaw(payload: { readonly html: string }) {
        sentHtml.push(payload.html);
        return { providerMessageId: "spy-1" };
      },
    };
    const requests = createRequestService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      mailProvider: spyProvider,
      senderHmacSecret: "sender-sec-mail-32byte-secret!!!",
      appBaseUrl: "https://reviews.example.com",
    });
    await requests.recordOrderCreated(tenant.id, {
      orderId: "ord-xss-mail",
      customerId: "c-xss-mail",
      email: "buyer-xss@example.com",
      hasMarketingConsent: true,
      isTestOrder: false,
      items: [{ lineItemId: "li-x1", productId: "prod-x1", title: "Book", imageUrl: null }],
    });
    await requests.handleFulfillmentDelivered(tenant.id, "ord-xss-mail");
    await requests.processDueJobs("xss-worker", 5);
    expect(sentHtml).toHaveLength(1);
    expect(sentHtml[0]!).not.toContain("<script>");
    expect(sentHtml[0]!).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");

    const billing = createBillingService({ pool: w.pool, clock: w.clock });
    await billing.recordSubscriptionUpdate(tenant.id, {
      planTier: "starter",
      status: "CANCELLED",
    });
    let revokeCalls = 0;
    const flakyProvider = {
      name: "flaky",
      async createSingleUseCoupon() {
        return { externalDiscountId: "ext-flaky-1" };
      },
      async revokeCoupon() {
        revokeCalls++;
        throw new Error("remote 500");
      },
    };
    const incentives = createIncentiveService({
      pool: w.pool,
      clock: w.clock,
      couponProvider: flakyProvider,
      getEntitlements: async (tid) => (await billing.getSubscription(tid)).entitlements,
    });
    await incentives.upsertProgram(
      tenant.id,
      {
        enabled: true,
        rewardType: "percentage_off",
        rewardValue: 10,
        currencyCode: null,
        minOrderCents: null,
        codePrefix: "SAFE",
        expiresInDays: 14,
        requireMedia: false,
        disclosureText: renderStructuredIncentiveDisclosure({
          rewardType: "percentage_off",
          rewardValue: 10,
          requireMedia: false,
          presetId: "standard",
        }),
      },
      lead,
    );
    const { reviewId } = await w.core.submitReview(
      tenant.id,
      reviewInput({
        subject: { kind: "product", productId: "prod-inc-sec" },
        content: { title: "Good", body: "Really solid product quality.", rating: 4 },
      }),
    );

    await expect(incentives.issueForReview(tenant.id, reviewId)).rejects.toMatchObject({
      code: "actor_not_allowed",
      detail: { reason: "plan_entitlement_required", capability: "incentiveCoupons" },
    });

    await billing.recordSubscriptionUpdate(tenant.id, {
      planTier: "starter",
      status: "ACTIVE",
      externalSubscriptionId: "sub-inc-active",
    });
    const issued = await incentives.issueForReview(tenant.id, reviewId);
    expect(issued.issued).toBe(true);
    await incentives.eraseForReview(tenant.id, reviewId);
    expect(revokeCalls).toBe(1);
    expect(await incentives.retryPendingRevocations(tenant.id)).toBe(0);
    expect(revokeCalls).toBe(2);
    expect(await incentives.retryPendingRevocations(tenant.id)).toBe(0);
    expect(revokeCalls).toBe(2);
  });

  it("handles linear-time email redaction, durable media deletion retries, and resumable post-uninstall shop/redact with confirmed CDN purges", async () => {
    const longNoAt = "a".repeat(100_000);
    const t0 = performance.now();
    expect(redactPiiForAi(longNoAt)).toBe(longNoAt);
    expect(performance.now() - t0).toBeLessThan(100);
    expect(redactPiiForAi("Contact (alice@example.com) or 555-234-5678.")).toBe(
      "Contact ([redacted]) or [redacted].",
    );

    const shop = "sec-durable-redact.myshopify.com";
    const { id: tenantId } = await w.tenant(shop);
    const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(6) }, "k1");

    let failBlobDelete = true;
    const deletedBlobs: string[] = [];
    const core = createReviewCore({
      pool: w.pool,
      clock: w.clock,
      keyring,
      deleteMediaBlob: async (storageKey) => {
        if (failBlobDelete) throw new Error("transient S3 503");
        deletedBlobs.push(storageKey);
      },
    });

    let failCdnPurge = true;
    const purgedKeys: string[] = [];
    const revalidatedTags: string[] = [];
    let hostMetafieldCalls = 0;
    const ratingSync = createRatingSyncService({
      pool: w.pool,
      clock: w.clock,
      core,
      writeHostMetafields: async (payload) => {
        if (payload.tenantId === tenantId) hostMetafieldCalls++;
      },
      writeWidgetMetafield: async (input) => {
        if (input.tenantId === tenantId) hostMetafieldCalls++;
      },
      purgeCdn: async (keys) => {
        if (failCdnPurge) throw new Error("transient CDN 503");
        purgedKeys.push(...keys);
      },
      revalidateStorefront: async (tags) => {
        revalidatedTags.push(...tags);
      },
    });

    const cro = createCheckoutCroService({
      pool: w.pool,
      clock: w.clock,
      core,
      tenantSecret: () => "cro-durable-redact",
    });
    const requests = createRequestService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core,
      mailProvider: new CaptureMailProvider(),
      senderHmacSecret: "sender-durable-redact-32bytes!!!",
      appBaseUrl: "https://reviews.example.com",
    });
    const collection = createCollectionService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core,
    });

    await requests.recordOrderCreated(tenantId, {
      orderId: "ord-dur-1",
      customerId: "c-dur-1",
      email: "dur@example.com",
      hasMarketingConsent: true,
      isTestOrder: false,
      items: [{ lineItemId: "li-d1", productId: "prod-dur-1", title: "Coat", imageUrl: null }],
    });
    await requests.handleFulfillmentDelivered(tenantId, "ord-dur-1");
    const token = requests.mintLinkForOrder(tenantId, "ord-dur-1")!;
    const { reviewId } = await collection.submitByToken(token, {
      productId: "prod-dur-1",
      rating: 5,
      body: "Warm winter coat!",
    });
    const media = await collection.uploadMediaByToken(token, reviewId, minimalPng());
    await core.decide(tenantId, reviewId, { action: "publish", revision: 1 }, lead, "pub-dur-1");
    failCdnPurge = false;
    await ratingSync.drainOutbox(tenantId);
    purgedKeys.length = 0;
    revalidatedTags.length = 0;
    hostMetafieldCalls = 0;

    await requests.handleAppUninstalled(tenantId);
    failCdnPurge = true;
    failBlobDelete = true;

    const host = shopifyHost({
      clientId: "cid-dur",
      clientSecret: new Secret(SHOPIFY_SECRET),
      scopes: ["read_orders"],
      appOrigin: "https://reviews.example.com",
      router: createFetchRouter(),
    });
    const bridge = createHostWebhookBridge({
      host,
      pool: w.pool,
      core,
      requests,
      cro,
      ratingSync,
      custody: createMemoryTokenCustody(),
      clock: w.clock,
      ...webhookLedgers(w),
    });

    await bridge.receive(
      signedShopifyWebhook({
        topic: "shop/redact",
        shopDomain: shop,
        webhookId: "wh-dur-shop-redact-1",
        body: { shop_id: 1, shop_domain: shop },
      }),
    );

    expect(hostMetafieldCalls).toBe(0);
    const tenantAfterFail = await w.pool.query<{ req: Date | null; done: Date | null }>(
      "select redact_requested_at as req, redacted_at as done from tenant where id = $1",
      [tenantId],
    );
    expect(tenantAfterFail.rows[0]?.req).not.toBeNull();
    expect(tenantAfterFail.rows[0]?.done).toBeNull();
    const openPurge = await w.pool.query(
      "select 1 from outbox where tenant_id = $1 and kind = 'purge_cdn' and done_at is null",
      [tenantId],
    );
    expect(openPurge.rowCount).toBe(1);

    failCdnPurge = false;
    const worker = createReviewsWorkerRunner({
      pool: w.pool,
      clock: w.clock,
      core,
      cro,
      requests: null,
      ratingSync,
    });
    await worker.runTick();
    expect(hostMetafieldCalls).toBe(0);
    expect(purgedKeys).toContain(`review:${reviewId}`);
    expect(deletedBlobs).toEqual([]);
    const pendingBlob = await w.pool.query<{ storage_key: string; done_at: Date | null }>(
      "select storage_key, done_at from media_deletion_outbox where tenant_id = $1",
      [tenantId],
    );
    expect(pendingBlob.rows).toEqual([{ storage_key: media.storageKey, done_at: null }]);
    expect(
      (
        await w.pool.query<{ done: Date | null }>(
          "select redacted_at as done from tenant where id = $1",
          [tenantId],
        )
      ).rows[0]?.done,
    ).toBeNull();

    failBlobDelete = false;
    w.clock.advance(5 * 60_000);
    await worker.runTick();
    expect(deletedBlobs).toEqual([media.storageKey]);
    expect(
      (
        await w.pool.query<{ done: Date | null }>(
          "select redacted_at as done from tenant where id = $1",
          [tenantId],
        )
      ).rows[0]?.done,
    ).not.toBeNull();
  });

  it("returns the canonical lower-case tenant id from admin S2S auth while the signature covers the id as sent", async () => {
    const { parseAdminIdentity, signAdminS2SRequest, verifyAdminS2SRequest } =
      await import("../../src/domain/s2s-auth.ts");
    const tenantId = randomUUID();
    const sent = tenantId.toUpperCase();
    expect(
      parseAdminIdentity({ tenantId: sent, actorId: "lead-1", actorKind: "person", role: "lead" })
        ?.tenantId,
    ).toBe(tenantId);
    const request = {
      secret: "s2s-test-signing-input",
      timestamp: 1_700_000_000,
      method: "POST",
      pathnameAndQuery: "/admin/reviews",
      tenantId: sent,
      actorId: "lead-1",
      actorKind: "person" as const,
      role: "lead" as const,
      rawBody: "{}",
    };
    const signature = signAdminS2SRequest(request);
    const identity = verifyAdminS2SRequest({
      ...request,
      signature,
      now: new Date(1_700_000_000_000),
    });
    expect(identity).toEqual({
      tenantId,
      actor: { kind: "person", id: "lead-1", role: "lead" },
    });
    expect(
      verifyAdminS2SRequest({
        ...request,
        tenantId,
        signature,
        now: new Date(1_700_000_000_000),
      }),
    ).toBeNull();
  });
});

describe("Shopify coupon amounts in the currency's minor units (R37-13)", () => {
  it.each([
    ["USD", 500, 2500, "5.00", "25.00"],
    ["JPY", 1, 1000, "1", "1000"],
    ["KRW", 500, 10000, "500", "10000"],
    ["KWD", 1, 5000, "0.001", "5.000"],
  ] as const)(
    "sends a %s coupon of %i minor units as %s",
    async (currencyCode, rewardValue, minOrderCents, amount, minimum) => {
      const sent: Record<string, unknown>[] = [];
      const provider = createShopifyDiscountCouponProvider({
        shopDomain: "sample-cups.myshopify.com",
        accessToken: "test-access-token",
        fetchImpl: async (_url, init) => {
          const { query, variables } = JSON.parse(String(init?.body)) as {
            query: string;
            variables: Record<string, unknown>;
          };
          if (query.includes("query ShopCurrency")) {
            return Response.json({ data: { shop: { currencyCode } } });
          }
          sent.push(variables);
          return Response.json({
            data: {
              discountCodeBasicCreate: {
                userErrors: [],
                codeDiscountNode: { id: "gid://shopify/DiscountCodeNode/1" },
              },
            },
          });
        },
      });
      await provider.createSingleUseCoupon({
        tenantId: "tenant",
        code: "THANKS-ABCDE234",
        rewardType: "fixed_amount_off",
        rewardValue,
        currencyCode,
        minOrderCents,
        startsAt: new Date(Date.now() - 60_000),
        expiresAt: new Date(Date.now() + 14 * 86_400_000),
      });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({
        input: {
          minimumRequirement: { subtotal: { greaterThanOrEqualToSubtotal: minimum } },
          customerGets: { value: { discountAmount: { amount } } },
        },
      });
    },
  );
});
