import { readFileSync } from "node:fs";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { assignExperimentVariant } from "../../src/domain/checkout-cro.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { parseProfile } from "../../src/domain/reviews-profile.ts";
import { createCheckoutCroService } from "../../src/service/checkout-cro.ts";
import { createImportService } from "../../src/service/importers.ts";
import { createProductGroupService } from "../../src/service/product-groups.ts";
import { createPublicReads } from "../../src/service/public-reads.ts";
import { createQaAndAiService } from "../../src/service/qa-and-ai.ts";
import { createReviewCore, type ReviewCore } from "../../src/service/review-core.ts";
import { createBillingService } from "../../src/service/webhooks-and-billing.ts";
import { productSummary } from "../../src/store/public.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { createWorld, lead, reviewInput, type World } from "../support/world.ts";

const GRANT_SCRIPT = readFileSync(
  new URL("../../scripts/grant-app-role.sql", import.meta.url),
  "utf8",
);

const SINGLE_STATEMENT_FUNCTIONS = [
  "fetch_product_page_bundle(uuid, text, timestamptz, uuid, int)",
  "fetch_product_group_rollup(uuid, text)",
  "fetch_shared_product_reviews(uuid, text, int, int)",
  "fetch_published_questions(uuid, text, int, int)",
  "read_checkout_cro_bundle(uuid, text, text[])",
  "read_shopify_checkout_cro_bundle(text, text, text[])",
  "assign_checkout_cro_variant(uuid, text, text, text, text, text[], text, text, bigint, timestamptz)",
];

interface SummaryRow {
  readonly tenantId: string;
  readonly productId: string;
  readonly publishedCount: number;
  readonly verifiedCount: number;
  readonly ratingSum: number;
  readonly verifiedRatingSum: number;
  readonly histogram: number[];
}

describe("migration 0026: live product_rating_summary and one-statement reads", () => {
  let w: World;
  let app: pg.Pool;
  let core: ReviewCore;
  let groups: ReturnType<typeof createProductGroupService>;
  let reads: ReturnType<typeof createPublicReads>;
  let nextTag = 0;

  /** Summary rows that hold a count, read by the owner. */
  async function summaryRows(): Promise<SummaryRow[]> {
    const { rows } = await w.pool.query<SummaryRow>(
      `select tenant_id as "tenantId", product_id as "productId",
         published_count as "publishedCount", verified_count as "verifiedCount",
         rating_sum as "ratingSum", verified_rating_sum as "verifiedRatingSum", histogram
       from product_rating_summary
       where published_count > 0
       order by tenant_id, product_id`,
    );
    return rows;
  }

  /** The same rows, counted again from `review`. */
  async function recountedRows(): Promise<SummaryRow[]> {
    const { rows } = await w.pool.query<SummaryRow>(
      `select tenant_id as "tenantId", product_id as "productId",
         count(*)::int as "publishedCount",
         count(*) filter (where app_verification_status = 'verified_buyer')::int as "verifiedCount",
         sum(published_rating)::int as "ratingSum",
         coalesce(
           sum(published_rating) filter (where app_verification_status = 'verified_buyer'), 0
         )::int as "verifiedRatingSum",
         array[
           count(*) filter (where published_rating = 1)::int,
           count(*) filter (where published_rating = 2)::int,
           count(*) filter (where published_rating = 3)::int,
           count(*) filter (where published_rating = 4)::int,
           count(*) filter (where published_rating = 5)::int
         ] as histogram
       from review
       where state = 'published' and subject_kind = 'product' and published_rating between 1 and 5
       group by tenant_id, product_id
       order by tenant_id, product_id`,
    );
    return rows;
  }

  async function expectNoDrift() {
    expect(await summaryRows()).toEqual(await recountedRows());
  }

  async function histogramOf(tenantId: string, productId: string) {
    const summary = await withTenantTransaction(app, tenantId, (db) =>
      productSummary(db, tenantId, productId),
    );
    return summary.histogram;
  }

  async function submit(tenantId: string, productId: string, rating: number) {
    const tag = `prs-${(nextTag += 1)}`;
    const { reviewId } = await core.submitReview(
      tenantId,
      reviewInput({
        subject: { kind: "product", productId },
        content: { title: "Title", body: `Review ${tag} of ${productId}.`, rating },
        author: { customerId: `cust-${tag}`, displayName: `Buyer ${tag}` },
        order: { orderId: `order-${tag}`, lineItemId: `li-${tag}` },
      }),
    );
    return { reviewId, tag };
  }

  async function published(tenantId: string, productId: string, rating: number) {
    const { reviewId, tag } = await submit(tenantId, productId, rating);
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
    app = new pg.Pool({
      connectionString: w.pool.options.connectionString,
      options: "-c role=reviews_app",
      max: 3,
    });
    core = createReviewCore({
      pool: app,
      clock: w.clock,
      keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
    });
    groups = createProductGroupService({ pool: app, clock: w.clock });
    reads = createPublicReads(app);
  });

  afterAll(async () => {
    await app.end();
    await w.close();
  });

  it("forces row level security on the summary and keeps a tenant to its own rows", async () => {
    const { rows } = await w.pool.query<{ enabled: boolean; forced: boolean; key: string }>(
      `select c.relrowsecurity as enabled, c.relforcerowsecurity as forced,
         pg_get_constraintdef(k.oid) as key
       from pg_class c
       join pg_constraint k on k.conrelid = c.oid and k.contype = 'p'
       where c.oid = 'public.product_rating_summary'::regclass`,
    );
    expect(rows).toEqual([
      { enabled: true, forced: true, key: "PRIMARY KEY (tenant_id, product_id)" },
    ]);

    const a = (await w.tenant()).id;
    const b = (await w.tenant()).id;
    await published(a, "rls-a", 5);
    await published(b, "rls-b", 3);

    expect((await app.query("select 1 from product_rating_summary")).rows).toEqual([]);
    const seenByA = await withTenantTransaction(app, a, (db) =>
      db.query<{ productId: string }>(
        `select product_id as "productId" from product_rating_summary`,
      ),
    );
    expect(seenByA.rows).toEqual([{ productId: "rls-a" }]);
    await expect(
      withTenantTransaction(app, a, (db) =>
        db.query("insert into product_rating_summary (tenant_id, product_id) values ($1, 'x')", [
          b,
        ]),
      ),
    ).rejects.toMatchObject({ code: "42501" });
    const stolen = await withTenantTransaction(app, a, (db) =>
      db.query("update product_rating_summary set published_count = 99 where tenant_id = $1", [b]),
    );
    expect(stolen.rowCount).toBe(0);
    await expectNoDrift();
  });

  it("follows publish, edit, unpublish, revert, reject and erase exactly", async () => {
    const tenantId = (await w.tenant()).id;
    const product = "lifecycle";
    const five = await published(tenantId, product, 5);
    const two = await published(tenantId, product, 2);
    expect(await histogramOf(tenantId, product)).toEqual({
      "1": 0,
      "2": 1,
      "3": 0,
      "4": 0,
      "5": 1,
    });
    await expectNoDrift();

    const pending = await submit(tenantId, product, 1);
    expect(await histogramOf(tenantId, product)).toEqual({
      "1": 0,
      "2": 1,
      "3": 0,
      "4": 0,
      "5": 1,
    });
    await w.decide(
      tenantId,
      pending.reviewId,
      { action: "reject", reason: "unrelated", evidence: { kind: "span", quote: "Review" } },
      lead,
      `reject-${pending.tag}`,
    );
    expect(await histogramOf(tenantId, product)).toEqual({
      "1": 0,
      "2": 1,
      "3": 0,
      "4": 0,
      "5": 1,
    });
    await expectNoDrift();

    await core.submitRevision(tenantId, two, { body: "Edited after a week of use.", rating: 4 });
    expect(await histogramOf(tenantId, product)).toEqual({
      "1": 0,
      "2": 1,
      "3": 0,
      "4": 0,
      "5": 1,
    });
    await w.decide(tenantId, two, { action: "publish" }, lead, "publish-edit");
    expect(await histogramOf(tenantId, product)).toEqual({
      "1": 0,
      "2": 0,
      "3": 0,
      "4": 1,
      "5": 1,
    });
    await expectNoDrift();

    const removal = await w.decide(
      tenantId,
      five,
      { action: "unpublish", reason: "unrelated", evidence: { kind: "span", quote: "Review" } },
      lead,
      "unpublish-five",
    );
    expect(await histogramOf(tenantId, product)).toEqual({
      "1": 0,
      "2": 0,
      "3": 0,
      "4": 1,
      "5": 0,
    });
    await expectNoDrift();
    await w.decide(
      tenantId,
      five,
      { action: "revert", decisionId: removal.id },
      lead,
      "revert-five",
    );
    expect(await histogramOf(tenantId, product)).toEqual({
      "1": 0,
      "2": 0,
      "3": 0,
      "4": 1,
      "5": 1,
    });
    await expectNoDrift();

    await core.eraseReview(tenantId, five);
    expect(await histogramOf(tenantId, product)).toEqual({
      "1": 0,
      "2": 0,
      "3": 0,
      "4": 1,
      "5": 0,
    });
    await core.eraseReview(tenantId, two);
    expect(await histogramOf(tenantId, product)).toEqual({
      "1": 0,
      "2": 0,
      "3": 0,
      "4": 0,
      "5": 0,
    });
    await expectNoDrift();

    const page = await reads.productPage(tenantId, product, {});
    expect(page.summary).toEqual({
      count: 0,
      average: null,
      histogram: { "1": 0, "2": 0, "3": 0, "4": 0, "5": 0 },
    });
  });

  it("counts a 500-row import and a multi-row statement once per statement, with no drift", async () => {
    const tenantId = (await w.tenant()).id;
    const importer = createImportService({
      pool: app,
      clock: w.clock,
      keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
      core,
      resolveProductId: ({ productId }) => productId,
    });
    const run = await importer.importNormalizedRows(tenantId, {
      source: "import_judgeme",
      fileHash: "prs-bulk-import",
      rows: Array.from({ length: 500 }, (_, i) => ({
        source: "import_judgeme" as const,
        sourceId: `prs-bulk-${i}`,
        subjectKind: "product" as const,
        productId: `bulk-${i % 7}`,
        productHandle: null,
        sku: null,
        title: `Imported ${i}`,
        body: `Imported review ${i}: sturdy, well packed and exactly as described.`,
        rating: 1 + (i % 5),
        submittedAt: new Date("2026-11-01T00:00:00.000Z"),
        authorName: `Importer ${i}`,
        authorEmail: `importer-${i}@example.com`,
        sourceStatus: "published" as const,
        replyBody: null,
        replyDate: null,
        replyIsPublic: true,
        imageUrls: [],
        vendorVerifiedClaim: i % 2 === 0,
      })),
    });
    expect(run.counts.created).toBe(500);
    await expectNoDrift();

    const client = await w.pool.connect();
    try {
      await client.query("begin");
      await client.query("set local track_functions = 'pl'");
      const moved = await client.query(
        `update review set state = 'unpublished', published_rating = null
         where tenant_id = $1 and state = 'published' and product_id in ('bulk-0', 'bulk-1')`,
        [tenantId],
      );
      expect(moved.rowCount).toBeGreaterThan(100);
      const calls = await client.query<{ calls: number }>(
        `select calls::int from pg_stat_xact_user_functions
         where funcname = 'reviews_product_rating_summary_after_update'`,
      );
      expect(calls.rows).toEqual([{ calls: 1 }]);
      const left = await client.query<{ rows: number }>(
        `select count(*)::int as rows from product_rating_summary
         where tenant_id = $1 and product_id in ('bulk-0', 'bulk-1') and published_count > 0`,
        [tenantId],
      );
      expect(left.rows).toEqual([{ rows: 0 }]);
      await client.query("commit");
    } finally {
      await client.query("rollback").catch(() => {});
      client.release();
    }
    await expectNoDrift();
  });

  it("applies concurrent publishes of one product without losing a count", async () => {
    const tenantId = (await w.tenant()).id;
    const pendingReviews = await Promise.all(
      Array.from({ length: 12 }, (_, i) => submit(tenantId, "contended", 1 + (i % 5))),
    );
    await Promise.all(
      pendingReviews.map(({ reviewId, tag }) =>
        w.decide(tenantId, reviewId, { action: "publish" }, lead, `pub-${tag}`),
      ),
    );
    const histogram = await histogramOf(tenantId, "contended");
    expect(Object.values(histogram).reduce((sum, n) => sum + n, 0)).toBe(12);
    await expectNoDrift();
  });

  it("lets a share target read the owner's summary until the share is revoked or the owner uninstalls", async () => {
    const owner = (await w.tenant()).id;
    const target = (await w.tenant()).id;
    const stranger = (await w.tenant()).id;
    await published(owner, "owner-sku", 5);
    await published(owner, "owner-sku", 4);
    await published(owner, "owner-private", 1);
    await published(target, "target-sku", 3);
    await groups.upsertGroup(owner, { groupKey: "family", scope: "sister_storefront", title: "F" });
    await groups.addMembers(owner, "family", [{ productId: "owner-sku" }]);
    const share = await groups.grantShare(owner, {
      groupKey: "family",
      targetTenantId: target,
      targetProductId: "target-sku",
    });

    const visibleTo = async (tenantId: string) =>
      (
        await withTenantTransaction(app, tenantId, (db) =>
          db.query<{ productId: string }>(
            `select product_id as "productId" from product_rating_summary order by product_id`,
          ),
        )
      ).rows.map((row) => row.productId);

    expect(await visibleTo(target)).toEqual(["target-sku"]);
    expect(await groups.rollup(target, "target-sku")).toMatchObject({
      publishedCount: 1,
      includesCrossStoreShares: false,
    });

    await groups.acceptShare(target, share.id);
    expect(await visibleTo(target)).toEqual(["owner-sku", "target-sku"]);
    expect(await visibleTo(stranger)).toEqual([]);
    expect(await groups.rollup(target, "target-sku")).toMatchObject({
      publishedCount: 3,
      verifiedCount: 0,
      averageRating: 4,
      histogram: { 1: 0, 2: 0, 3: 1, 4: 1, 5: 1 },
      includesCrossStoreShares: true,
    });
    await expect(
      withTenantTransaction(app, target, (db) =>
        db.query("update product_rating_summary set published_count = 0 where tenant_id = $1", [
          owner,
        ]),
      ),
    ).resolves.toMatchObject({ rowCount: 0 });

    await groups.revokeIncomingShare(target, share.id);
    expect(await visibleTo(target)).toEqual(["target-sku"]);
    expect(await groups.rollup(target, "target-sku")).toMatchObject({
      publishedCount: 1,
      includesCrossStoreShares: false,
    });

    const again = await groups.grantShare(owner, {
      groupKey: "family",
      targetTenantId: stranger,
      targetProductId: "stranger-sku",
    });
    await groups.acceptShare(stranger, again.id);
    expect(await visibleTo(stranger)).toEqual(["owner-sku"]);
    await w.pool.query("update tenant set uninstalled_at = $2 where id = $1", [
      owner,
      w.clock.now(),
    ]);
    expect(await visibleTo(stranger)).toEqual([]);
    expect(await groups.rollup(stranger, "stranger-sku")).toMatchObject({
      publishedCount: 0,
      includesCrossStoreShares: false,
    });

    expect(await core.requestTenantRedaction(owner)).toBe(true);
    const redact = () =>
      core.processTenantRedaction(owner, {
        batchSize: 1,
        maxBatches: 1,
        deleteHostGrant: () => Promise.resolve(true),
        drainCacheInvalidations: async () => {
          const open = await core.outbox(owner, { open: true });
          await core.markOutboxDone(
            owner,
            open.map((job) => job.id),
          );
        },
      });
    let completed = false;
    for (let pass = 0; pass < 8 && !completed; pass++) completed = (await redact()).completed;
    expect(completed).toBe(true);
    const leftover = await w.pool.query(
      "select product_id from product_rating_summary where tenant_id = $1",
      [owner],
    );
    expect(leftover.rows).toEqual([]);
    await expectNoDrift();
  });

  it("reads the summary by primary key, with no sequential scan of review, for a page and a rollup", async () => {
    const tenantId = (await w.tenant()).id;
    for (const rating of [5, 4, 4]) await published(tenantId, "planned", rating);
    const client = await w.pool.connect();
    try {
      await client.query("begin");
      await client.query("set local role reviews_app");
      await client.query("set local enable_seqscan = off");
      await client.query("select set_config('app.tenant_id', $1, true)", [tenantId]);
      const plan = await client.query<{ "QUERY PLAN": string }>(
        "explain select histogram from product_rating_summary where tenant_id = $1 and product_id = $2",
        [tenantId, "planned"],
      );
      const planText = plan.rows.map((row) => row["QUERY PLAN"]).join("\n");
      expect(planText).toContain("product_rating_summary_pkey");
      expect(planText).not.toContain("Seq Scan");

      const scans = async () => {
        const { rows } = await client.query<{ reviewSeqScans: number; summaryKeyScans: number }>(
          `select
             (select seq_scan::int from pg_stat_xact_all_tables
              where schemaname = 'public' and relname = 'review') as "reviewSeqScans",
             pg_stat_get_xact_numscans('public.product_rating_summary_pkey'::regclass)::int
               as "summaryKeyScans"`,
        );
        return rows[0] ?? { reviewSeqScans: -1, summaryKeyScans: -1 };
      };
      const before = await scans();
      for (let execution = 0; execution < 10; execution++) {
        const page = await client.query<{ histogram: number[] }>(
          "select histogram from public.fetch_product_page_bundle($1, $2, null, null, 11)",
          [tenantId, "planned"],
        );
        expect(page.rows[0]?.histogram).toEqual([0, 0, 0, 2, 1]);
        const rollup = await client.query<{ histogram: number[] }>(
          "select histogram from public.fetch_product_group_rollup($1, $2)",
          [tenantId, "planned"],
        );
        expect(rollup.rows[0]?.histogram).toEqual([0, 0, 0, 2, 1]);
      }
      const after = await scans();
      expect(after.reviewSeqScans).toBe(before.reviewSeqScans);
      expect(after.summaryKeyScans - before.summaryKeyScans).toBe(20);
    } finally {
      await client.query("rollback").catch(() => {});
      client.release();
    }
  });

  it("runs every one-statement function as the caller, grants none to public, and leaves no tenant on a pooled connection", async () => {
    const { rows } = await w.pool.query<{
      signature: string;
      definer: boolean;
      volatility: string;
      settings: string[];
      publicExecute: boolean;
      appExecute: boolean;
    }>(
      `select f.signature, p.prosecdef as definer, p.provolatile as volatility,
         p.proconfig as settings,
         has_function_privilege('public', p.oid, 'execute') as "publicExecute",
         has_function_privilege('reviews_app', p.oid, 'execute') as "appExecute"
       from unnest($1::text[]) as f(signature)
       join pg_proc p on p.oid = to_regprocedure('public.' || f.signature)`,
      [SINGLE_STATEMENT_FUNCTIONS],
    );
    expect(rows).toHaveLength(SINGLE_STATEMENT_FUNCTIONS.length);
    for (const row of rows) {
      expect(row).toMatchObject({
        definer: false,
        volatility: "v",
        publicExecute: false,
        appExecute: true,
      });
      expect(row.settings).toContain("search_path=pg_catalog, public, pg_temp");
    }

    const a = await w.tenant("prs-a.myshopify.com");
    const b = await w.tenant("prs-b.myshopify.com");
    await published(a.id, "shared-name", 5);
    await published(b.id, "shared-name", 1);
    const qa = createQaAndAiService({
      pool: app,
      clock: w.clock,
      keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
    });
    const cro = createCheckoutCroService({
      pool: app,
      clock: w.clock,
      core,
      tenantSecret: () => "s".repeat(64),
    });
    const one = new pg.Pool({
      connectionString: w.pool.options.connectionString,
      options: "-c role=reviews_app",
      max: 1,
    });
    try {
      const oneReads = createPublicReads(one);
      const oneGroups = createProductGroupService({ pool: one, clock: w.clock });
      for (let round = 0; round < 6; round++) {
        const [tenant, rating] = round % 2 === 0 ? [a, 5] : [b, 1];
        const page = await oneReads.productPage(tenant.id, "shared-name", {});
        expect(page.reviews.map((review) => review.rating)).toEqual([rating]);
        expect(page.summary.count).toBe(1);
        expect(await oneGroups.rollup(tenant.id, "shared-name")).toMatchObject({
          publishedCount: 1,
          averageRating: rating,
        });
        expect(await oneGroups.sharedReviews(tenant.id, "shared-name")).toHaveLength(1);
        const retained = await one.query<{ tenant: string | null }>(
          "select current_setting('app.tenant_id', true) as tenant",
        );
        expect(retained.rows[0]?.tenant ?? "").toBe("");
        expect((await one.query("select 1 from review")).rows).toEqual([]);
      }
    } finally {
      await one.end();
    }
    expect(await qa.listPublishedQa(a.id, "shared-name")).toEqual([]);
    await expect(
      cro.renderBlocks(a.id, {
        slot: "before_express_checkout",
        cartToken: "prs-cart",
        cartLines: [{ productId: "shared-name", quantity: 1 }],
        subtotal: 1000,
        currencyCode: "USD",
      }),
    ).resolves.toMatchObject({ blocks: expect.any(Array) });
    const retained = await app.query<{ tenant: string | null }>(
      "select current_setting('app.tenant_id', true) as tenant",
    );
    expect(retained.rows[0]?.tenant ?? "").toBe("");
  });

  it("serves each warm hot read in one statement and one pool checkout", async () => {
    const shopKey = "rtt-commerce.example.com";
    const tenantSecret = "r".repeat(64);
    const tenant = await w.core.createTenant({ host: "commerce", shopKey });
    const baseProfile = parseProfile(
      JSON.parse(
        readFileSync(
          new URL("../../examples/magic-story-pilot.reviews-profile.json", import.meta.url),
          "utf8",
        ),
      ),
    );
    const profile = { ...baseProfile, host: { ...baseProfile.host, shopDomain: shopKey } };
    const plan = await w.core.planProfile(tenant.id, profile);
    await w.core.applyProfile(tenant.id, profile, plan, lead);

    const { reviewId } = await core.submitReview(
      tenant.id,
      reviewInput({
        subject: { kind: "product", productId: "rtt-sku" },
        content: { title: "Great", body: "Sturdy and well packed.", rating: 5 },
        author: { customerId: "cust-rtt", displayName: "Riley" },
        verification: {
          status: "verified_buyer",
          method: "signed_link",
          verifiedAt: w.clock.now(),
        },
      }),
    );
    await w.decide(tenant.id, reviewId, { action: "publish" }, lead, "pub-rtt");

    const one = new pg.Pool({
      connectionString: w.pool.options.connectionString,
      options: "-c role=reviews_app",
      max: 1,
    });
    try {
      const billing = createBillingService({ pool: one, clock: w.clock });
      await billing.recordSubscriptionUpdate(tenant.id, { planTier: "scale", status: "active" });
      const oneReads = createPublicReads(one);
      const oneGroups = createProductGroupService({ pool: one, clock: w.clock });
      const oneQa = createQaAndAiService({
        pool: one,
        clock: w.clock,
        keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
      });
      const oneCro = createCheckoutCroService({
        pool: one,
        clock: w.clock,
        core,
        tenantSecret: () => tenantSecret,
        entitlementsForSubscription: billing.entitlementsForSubscription,
      });

      const question = await oneQa.submitQuestion(tenant.id, {
        productId: "rtt-sku",
        body: "Does this fit standard shelves?",
        authorDisplayName: "Alex",
      });
      await oneQa.moderateQuestion(tenant.id, question.id, "published", lead);
      await oneCro.refreshStoreSummary(tenant.id);

      const exp = profile.checkoutCro.experiments[0];
      expect(exp).toBeDefined();
      const warmCartToken = Array.from({ length: 256 }, (_, i) => `rtt-warm-${i}`).find(
        (candidate) =>
          exp !== undefined &&
          assignExperimentVariant(
            tenantSecret,
            tenant.id,
            exp.experimentId,
            candidate,
            exp.variants,
          ) === "product_quote",
      );
      expect(warmCartToken).toBeDefined();
      const cartBase = {
        slot: "before_express_checkout" as const,
        cartLines: [{ productId: "rtt-sku", quantity: 1 }],
        subtotal: 4999,
        currencyCode: "USD",
      };
      await oneCro.renderBlocks(tenant.id, { ...cartBase, cartToken: warmCartToken ?? "rtt-warm" });

      const statements: string[] = [];
      let checkouts = 0;
      const recorded = new WeakSet<pg.PoolClient>();
      one.on("acquire", (client) => {
        checkouts += 1;
        if (recorded.has(client)) return;
        recorded.add(client);
        const query = client.query.bind(client) as (...args: unknown[]) => unknown;
        client.query = ((...args: unknown[]) => {
          statements.push(String(args[0]));
          return query(...args);
        }) as typeof client.query;
      });
      const measure = async <T>(fn: () => Promise<T>) => {
        checkouts = 0;
        statements.length = 0;
        const result = await fn();
        return { result, checkouts, statements: [...statements] };
      };

      const pdp = await measure(() => oneReads.productPage(tenant.id, "rtt-sku", {}));
      expect(pdp.result.reviews).toHaveLength(1);
      expect(pdp.result.summary.count).toBe(1);
      expect(pdp.checkouts).toBe(1);
      expect(pdp.statements).toEqual([
        expect.stringContaining("public.fetch_product_page_bundle("),
      ]);

      const rollup = await measure(() => oneGroups.rollup(tenant.id, "rtt-sku"));
      expect(rollup.result.publishedCount).toBe(1);
      expect(rollup.checkouts).toBe(1);
      expect(rollup.statements).toEqual([
        expect.stringContaining("public.fetch_product_group_rollup("),
      ]);

      const shared = await measure(() => oneGroups.sharedReviews(tenant.id, "rtt-sku"));
      expect(shared.result).toHaveLength(1);
      expect(shared.checkouts).toBe(1);
      expect(shared.statements).toEqual([
        expect.stringContaining("public.fetch_shared_product_reviews("),
      ]);

      const qa = await measure(() => oneQa.listPublishedQa(tenant.id, "rtt-sku"));
      expect(qa.result).toHaveLength(1);
      expect(qa.checkouts).toBe(1);
      expect(qa.statements).toEqual([expect.stringContaining("public.fetch_published_questions(")]);

      const warmCro = await measure(() =>
        oneCro.renderBlocks(tenant.id, { ...cartBase, cartToken: warmCartToken ?? "rtt-warm" }),
      );
      expect(warmCro.result.blocks).toMatchObject([
        { type: "rating_banner" },
        { type: "quote_card", matchedProductId: "rtt-sku" },
      ]);
      expect(warmCro.checkouts).toBe(1);
      expect(warmCro.statements).toEqual([
        expect.stringContaining("public.read_checkout_cro_bundle("),
      ]);

      const coldCro = await measure(() =>
        oneCro.renderBlocks(tenant.id, {
          ...cartBase,
          cartToken: `cold-${warmCartToken ?? "rtt-warm"}`,
        }),
      );
      expect(coldCro.result.blocks.length).toBeGreaterThan(0);
      expect(coldCro.checkouts).toBe(2);
      expect(coldCro.statements).toEqual([
        expect.stringContaining("public.read_checkout_cro_bundle("),
        expect.stringContaining("public.assign_checkout_cro_variant("),
      ]);
    } finally {
      await one.end();
    }
  });
});
