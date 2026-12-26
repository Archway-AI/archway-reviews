import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it, vi } from "vitest";
import { assignExperimentVariant } from "../../src/domain/checkout-cro.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { parseProfile } from "../../src/domain/reviews-profile.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp } from "../../src/runtime/server.ts";
import { createCheckoutCroService } from "../../src/service/checkout-cro.ts";
import {
  createHostGraphqlRatingAdapter,
  type HostShopSession,
} from "../../src/service/host-rating-adapters.ts";
import { createImportService } from "../../src/service/importers.ts";
import { createProductGroupService } from "../../src/service/product-groups.ts";
import { createPublicReads } from "../../src/service/public-reads.ts";
import { createQaAndAiService } from "../../src/service/qa-and-ai.ts";
import { createRatingSyncService } from "../../src/service/rating-sync.ts";
import { createReviewCore, type ReviewCore } from "../../src/service/review-core.ts";
import { createBillingService } from "../../src/service/webhooks-and-billing.ts";
import { productSummary } from "../../src/store/public.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { migrate } from "../../src/store/migrate.ts";
import { createWorld, lead, reviewInput, type World } from "../support/world.ts";

const GRANT_SCRIPT = readFileSync(
  new URL("../../scripts/grant-app-role.sql", import.meta.url),
  "utf8",
);

const SINGLE_STATEMENT_FUNCTIONS = [
  "fetch_product_page_bundle(uuid, text, timestamptz, uuid, int)",
  "fetch_product_page_bundle(uuid, text, timestamptz, uuid, int, text)",
  "fetch_product_group_rollup(uuid, text)",
  "fetch_shared_product_reviews(uuid, text, int, int)",
  "fetch_published_questions(uuid, text, int, int)",
  "read_checkout_cro_bundle(uuid, text, text[])",
  "read_shopify_checkout_cro_bundle(text, text, text[])",
  "assign_checkout_cro_variant(uuid, text, text, text, text, text[], text, text, bigint, timestamptz, bigint, text, uuid[], int[])",
];

const PILOT_PROFILE = parseProfile(
  JSON.parse(
    readFileSync(
      new URL("../../examples/magic-story-pilot.reviews-profile.json", import.meta.url),
      "utf8",
    ),
  ),
);

const RUNBOOK_SQL = [
  ...readFileSync(new URL("../../docs/pilot-cutover-runbook.md", import.meta.url), "utf8").matchAll(
    /```sql\n([\s\S]*?)```/g,
  ),
].flatMap((block) => block[1] ?? []);

/** The one SQL block of the cutover runbook that starts with `opening`. */
function runbookSql(opening: string): string {
  const blocks = RUNBOOK_SQL.filter((sql) => sql.startsWith(opening));
  const [sql] = blocks;
  if (sql === undefined || blocks.length !== 1) {
    throw new Error(`The runbook holds ${blocks.length} SQL blocks that start with "${opening}".`);
  }
  return sql;
}

/** The pilot profile for `shopKey` with no experiment and one more static block: a quote card. */
function staticCheckoutProfile(shopKey: string, quoteHeading: string) {
  const quoteCard = PILOT_PROFILE.checkoutCro.experiments
    .flatMap((experiment) => experiment.variants)
    .flatMap((variant) => variant.blocks)
    .flatMap((entry) => (entry.block.type === "quote_card" ? [entry.block] : []))[0];
  if (!quoteCard) throw new Error("The pilot profile has no quote card.");
  return {
    ...PILOT_PROFILE,
    host: { ...PILOT_PROFILE.host, kind: "shopify", shopDomain: shopKey },
    checkoutCro: {
      experiments: [],
      blocks: [
        ...PILOT_PROFILE.checkoutCro.blocks,
        {
          id: "static-quote",
          slot: "before_express_checkout",
          order: 3,
          enabled: true,
          block: { ...quoteCard, heading: quoteHeading },
        },
      ],
    },
  };
}

const MIGRATIONS_DIR = fileURLToPath(new URL("../../migrations/", import.meta.url));
const MIGRATION_0026 = "0026_product_rating_summary_and_single_rtt.sql";
const MIGRATION_0027 = "0027_moderation_alerts.sql";

/** One call of each one-statement function, for a tenant or, for the Shopify read, its shop. */
const TENANT_SCOPED_CALLS: readonly {
  readonly name: string;
  readonly by: "tenant" | "shop";
  readonly sql: string;
}[] = [
  {
    name: "fetch_product_page_bundle",
    by: "tenant",
    sql: "select * from public.fetch_product_page_bundle($1, 'scope-sku', null, null, 5)",
  },
  {
    name: "fetch_product_group_rollup",
    by: "tenant",
    sql: "select * from public.fetch_product_group_rollup($1, 'scope-sku')",
  },
  {
    name: "fetch_shared_product_reviews",
    by: "tenant",
    sql: "select * from public.fetch_shared_product_reviews($1, 'scope-sku', 5, 0)",
  },
  {
    name: "fetch_published_questions",
    by: "tenant",
    sql: "select * from public.fetch_published_questions($1, 'scope-sku', 5, 0)",
  },
  {
    name: "read_checkout_cro_bundle",
    by: "tenant",
    sql: "select * from public.read_checkout_cro_bundle($1, 'scope-cart', '{scope-sku}')",
  },
  {
    name: "assign_checkout_cro_variant with no candidate",
    by: "tenant",
    sql: `select * from public.assign_checkout_cro_variant(
            $1, 'scope-lock', 'scope-exp', 'scope-cart', null, '{}',
            'before_express_checkout', 'USD', 0, now(), 1)`,
  },
  {
    name: "assign_checkout_cro_variant with a candidate",
    by: "tenant",
    sql: `select * from public.assign_checkout_cro_variant(
            $1, 'scope-lock', 'scope-exp', 'scope-cart', 'v1', '{v1}',
            'before_express_checkout', 'USD', 0, now(), 1)`,
  },
  {
    name: "read_shopify_checkout_cro_bundle",
    by: "shop",
    sql: "select * from public.read_shopify_checkout_cro_bundle($1, 'scope-cart', '{scope-sku}')",
  },
];

function noop() {}

function deferred() {
  let resolve: () => void = noop;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const SHOP_SESSION: HostShopSession = {
  graphqlEndpoint: "https://drain-race.myshopify.com/admin/api/{version}/graphql.json",
  accessToken: "token",
};

interface HostMutation {
  readonly operation: "set" | "delete";
  readonly key: string;
  readonly value?: string;
}

/**
 * A host that answers every Admin GraphQL mutation with success and lists the metafields it was
 * sent. `onMutation` runs before the answer, so a test can hold a request in flight.
 */
function recordingHost(onMutation: (mutation: HostMutation) => void | Promise<void> = noop) {
  const sent: HostMutation[] = [];
  const fetchImpl: typeof fetch = async (_url, init) => {
    const { query, variables } = JSON.parse(String(init?.body)) as {
      query: string;
      variables: { metafields: { key: string; value?: string }[] };
    };
    const operation = query.includes("metafieldsDelete") ? "delete" : "set";
    for (const { key, value } of variables.metafields) {
      const mutation = { operation, key, ...(value === undefined ? {} : { value }) } as const;
      sent.push(mutation);
      await onMutation(mutation);
    }
    return Response.json({
      data:
        operation === "delete"
          ? { metafieldsDelete: { deletedMetafields: [], userErrors: [] } }
          : { metafieldsSet: { metafields: [], userErrors: [] } },
    });
  };
  return { sent, fetchImpl };
}

async function scopeOf(db: Pick<pg.PoolClient, "query">) {
  const { rows } = await db.query<{ tenant: string }>(
    "select coalesce(current_setting('app.tenant_id', true), '') as tenant",
  );
  return rows[0]?.tenant;
}

async function commitAfter(client: pg.PoolClient, work: Promise<unknown>) {
  try {
    await work;
    await client.query("commit");
  } catch (error) {
    await client.query("rollback").catch(() => {});
    throw error;
  }
}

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

  async function publishedThenEdited(tenantId: string, productId: string) {
    const reviewId = await published(tenantId, productId, 5);
    await core.submitRevision(tenantId, reviewId, { body: "Edited after a week.", rating: 4 });
    await w.decide(tenantId, reviewId, { action: "publish" }, lead, `edit-${productId}`);
  }

  async function openJobsOf(tenantId: string, kind: "sync_rating" | "rewrite_widget_metafield") {
    return (await core.outbox(tenantId, { open: true })).filter((job) => job.kind === kind);
  }

  /** The runtime's rating sync with Shopify configured. Mocks the global `fetch` with `fetchImpl`. */
  function runtimeRatingSync(
    pool: pg.Pool,
    fetchImpl: typeof fetch,
    resolveShopSession: (tenantId: string) => Promise<HostShopSession | null>,
  ) {
    vi.spyOn(globalThis, "fetch").mockImplementation(fetchImpl);
    const { ratingSync } = composeReviewsApp(
      pool,
      parseRuntimeConfig({
        DATABASE_URL: "postgresql://localhost/reviews",
        APP_BASE_URL: "https://reviews.example.org",
        KEYRING_JSON: JSON.stringify({ primary: Buffer.alloc(32, 7).toString("base64") }),
        KEYRING_PRIMARY_KEY_ID: "primary",
        CHECKOUT_SIGNING_SECRET: "test-checkout-signing-key-only-unused",
        SENDER_HMAC_SECRET: "test-sender-signing-key-only-unused",
        SHOPIFY_CLIENT_ID: "test-client-id",
        SHOPIFY_CLIENT_SECRET: "test-app-credential-for-mocked-host",
      }),
      w.clock,
      { resolveShopSession },
    );
    if (!ratingSync) throw new Error("The runtime composed no rating sync");
    return ratingSync;
  }

  async function uninstall(tenantId: string) {
    await w.pool.query(
      `update host_install set install_state = 'uninstalled', uninstalled_at = $2, updated_at = $2
       where tenant_id = $1`,
      [tenantId, w.clock.now()],
    );
    await w.pool.query("update tenant set uninstalled_at = $2 where id = $1", [
      tenantId,
      w.clock.now(),
    ]);
  }

  /** Replays the statements of a reinstall: the tenant's flags are cleared and its shop is installed. */
  async function reinstall(tenantId: string) {
    await w.pool.query(
      `update tenant set uninstalled_at = null, redact_requested_at = null, redacted_at = null
       where id = $1`,
      [tenantId],
    );
    await w.pool.query(
      `insert into host_install (tenant_id, host, shop_domain, installed_at, updated_at)
       select id, 'shopify', shop_key, $2, $2 from tenant where id = $1
       on conflict (tenant_id) do update set
         install_state = 'installed', uninstalled_at = null, updated_at = excluded.updated_at`,
      [tenantId, w.clock.now()],
    );
  }

  async function syncStateRows(tenantId: string) {
    const { rows } = await w.pool.query<{ syncedValue: string | null; synced: boolean }>(
      `select synced_value as "syncedValue", synced_at is not null as synced
       from product_rating_sync_state where tenant_id = $1`,
      [tenantId],
    );
    return rows;
  }

  async function exposureCount(tenantId: string) {
    const { rows } = await w.pool.query<{ exposures: number }>(
      "select count(*)::int as exposures from checkout_cro_exposure where tenant_id = $1",
      [tenantId],
    );
    return rows[0]?.exposures;
  }

  /** Runs `shop/redact` one review at a time, as a worker that is resumed after each batch. */
  async function redactInBatchesOfOne(tenantId: string) {
    for (let pass = 0; pass < 8; pass++) {
      const { completed } = await core.processTenantRedaction(tenantId, {
        batchSize: 1,
        maxBatches: 1,
        deleteHostGrant: () => Promise.resolve(true),
        drainCacheInvalidations: async () => {
          const open = await core.outbox(tenantId, { open: true });
          await core.markOutboxDone(
            tenantId,
            open.map((job) => job.id),
          );
        },
      });
      if (completed) return true;
    }
    return false;
  }

  async function redactedAt(tenantId: string) {
    const { rows } = await w.pool.query<{ redactedAt: Date | null }>(
      `select redacted_at as "redactedAt" from tenant where id = $1`,
      [tenantId],
    );
    return rows[0]?.redactedAt ?? null;
  }

  async function installShopify(tenantId: string, shopDomain: string) {
    await w.pool.query(
      `insert into host_install (tenant_id, host, shop_domain, installed_at, updated_at)
       values ($1, 'shopify', $2, now(), now())`,
      [tenantId, shopDomain],
    );
  }

  async function storeSummaryCount(tenantId: string) {
    const { rows } = await w.pool.query<{ summaries: number }>(
      "select count(*)::int as summaries from store_rating_summary where tenant_id = $1",
      [tenantId],
    );
    return rows[0]?.summaries;
  }

  async function receiptCounts(tenantId: string) {
    const { rows } = await w.pool.query<{ syncState: number; log: number }>(
      `select
         (select count(*)::int from product_rating_sync_state where tenant_id = $1) as "syncState",
         (select count(*)::int from rating_sync_log where tenant_id = $1) as log`,
      [tenantId],
    );
    return rows[0];
  }

  /**
   * Resolves once `backends` backends of this database wait on a lock of `kind` in a statement
   * like `query`. A wait for a row lock that another transaction holds is of kind `transactionid`.
   */
  async function lockWait(
    kind: "advisory" | "relation" | "transactionid",
    query: string,
    backends = 1,
  ) {
    await vi.waitFor(
      async () => {
        const waiting = await w.pool.query(
          `select 1 from pg_stat_activity
           where datname = current_database() and wait_event_type = 'Lock'
             and wait_event = $1 and query like $2`,
          [kind, query],
        );
        expect(waiting.rows).toHaveLength(backends);
      },
      { timeout: 15_000, interval: 20 },
    );
  }

  /**
   * An installed Shopify shop on the Scale plan whose checkout profile runs no experiment: the
   * pilot's rating banner and trust grid, and a quote card under `quoteHeading`. With
   * `quoteBody` it has one published verified review, and so a store summary.
   */
  async function staticCheckoutShop(
    shopKey: string,
    quoteBody: string | null,
    quoteHeading = "Verified Parent Review",
  ) {
    const tenantId = (await w.tenant(shopKey)).id;
    await installShopify(tenantId, shopKey);
    const profile = staticCheckoutProfile(shopKey, quoteHeading);
    await w.core.applyProfile(tenantId, profile, await w.core.planProfile(tenantId, profile), lead);
    const billing = createBillingService({ pool: app, clock: w.clock });
    await billing.recordSubscriptionUpdate(tenantId, { planTier: "scale", status: "active" });
    let reviewId: string | null = null;
    if (quoteBody !== null) {
      ({ reviewId } = await core.submitReview(
        tenantId,
        reviewInput({
          subject: { kind: "product", productId: "static-sku" },
          content: { title: "Great", body: quoteBody, rating: 5 },
          author: { customerId: `cust-${shopKey}`, displayName: "Riley" },
          verification: {
            status: "verified_buyer",
            method: "signed_link",
            verifiedAt: w.clock.now(),
          },
        }),
      ));
      await w.decide(tenantId, reviewId, { action: "publish" }, lead, `pub-${shopKey}`);
    }
    const request = {
      slot: "before_express_checkout",
      cartToken: `cart-${shopKey}`,
      cartLines: [{ productId: "static-sku", quantity: 1 }],
      subtotal: 4999,
      currencyCode: "USD",
    } as const;
    return { tenantId, reviewId, billing, request };
  }

  async function erasedBodies(reviewId: string | null) {
    const { rows } = await w.pool.query<{ body: string | null }>(
      "select body from review_revision where review_id = $1",
      [reviewId],
    );
    return rows;
  }

  /** Resolves once `work` has settled or the backend `pid` waits on a lock. */
  async function settledOrBlocked(work: Promise<unknown>, pid: number) {
    let settled = false;
    const mark = () => {
      settled = true;
    };
    work.then(mark, mark);
    await vi.waitFor(
      async () => {
        if (settled) return;
        const { rows } = await w.pool.query(
          "select 1 from pg_stat_activity where pid = $1 and wait_event_type = 'Lock'",
          [pid],
        );
        expect(rows).toHaveLength(1);
      },
      { timeout: 15_000, interval: 20 },
    );
    return settled ? "settled" : "blocked";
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

  it("detects an in-range published rating mismatch without exposing another store", async () => {
    const check = readFileSync(
      new URL("../../scripts/check-published-ratings.sql", import.meta.url),
      "utf8",
    );
    const tenantId = (await w.tenant()).id;
    const other = (await w.tenant()).id;
    const review = await published(tenantId, "drift", 5);
    const inspect = (id: string) =>
      withTenantTransaction(app, id, async (db) => (await db.query(check)).rows);
    expect((await app.query(check)).rows).toEqual([]);
    expect(await inspect(tenantId)).toEqual([{ published: "1", mismatches: "0" }]);
    // Model old data whose projection passes the range constraint, then roll back.
    const client = await app.connect();
    try {
      await client.query("begin");
      await client.query("select set_config('app.tenant_id',$1,true)", [tenantId]);
      await client.query("update review set published_rating=3 where tenant_id=$1 and id=$2", [
        tenantId,
        review,
      ]);
      expect((await client.query(check)).rows).toEqual([{ published: "1", mismatches: "1" }]);
      await client.query("select set_config('app.tenant_id',$1,true)", [other]);
      expect((await client.query(check)).rows).toEqual([{ published: "0", mismatches: "0" }]);
    } finally {
      await client.query("rollback");
      client.release();
    }
  });

  it("follows publish, edit, unpublish, revert, reject and erase exactly", async () => {
    const tenantId = (await w.tenant()).id;
    const product = "lifecycle";
    async function currentHistogram() {
      const histogram = await histogramOf(tenantId, product);
      const exported = await core.exportReviewRatings(tenantId, {
        state: "published",
        productId: product,
      });
      const stars = Object.values(histogram);
      expect(exported).toEqual(
        stars.some((n) => n > 0) ? [{ scope: "product", id: product, stars }] : [],
      );
      return histogram;
    }
    const five = await published(tenantId, product, 5);
    const two = await published(tenantId, product, 2);
    expect(await currentHistogram()).toEqual({
      "1": 0,
      "2": 1,
      "3": 0,
      "4": 0,
      "5": 1,
    });
    await expectNoDrift();

    const pending = await submit(tenantId, product, 1);
    expect(await currentHistogram()).toEqual({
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
    expect(await currentHistogram()).toEqual({
      "1": 0,
      "2": 1,
      "3": 0,
      "4": 0,
      "5": 1,
    });
    await expectNoDrift();

    await core.submitRevision(tenantId, two, { body: "Edited after a week of use.", rating: 4 });
    expect(await currentHistogram()).toEqual({
      "1": 0,
      "2": 1,
      "3": 0,
      "4": 0,
      "5": 1,
    });
    await w.decide(tenantId, two, { action: "publish" }, lead, "publish-edit");
    expect(await currentHistogram()).toEqual({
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
    expect(await currentHistogram()).toEqual({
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
    expect(await currentHistogram()).toEqual({
      "1": 0,
      "2": 0,
      "3": 0,
      "4": 1,
      "5": 1,
    });
    await expectNoDrift();

    await core.eraseReview(tenantId, five);
    expect(await currentHistogram()).toEqual({
      "1": 0,
      "2": 0,
      "3": 0,
      "4": 1,
      "5": 0,
    });
    await core.eraseReview(tenantId, two);
    expect(await currentHistogram()).toEqual({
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
    await uninstall(owner);
    expect(await visibleTo(stranger)).toEqual([]);
    expect(await groups.rollup(stranger, "stranger-sku")).toMatchObject({
      publishedCount: 0,
      includesCrossStoreShares: false,
    });

    expect(await core.requestTenantRedaction(owner)).toBe(true);
    expect(await redactInBatchesOfOne(owner)).toBe(true);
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
    const profile = { ...PILOT_PROFILE, host: { ...PILOT_PROFILE.host, shopDomain: shopKey } };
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

      // The first read of a tenant also loads its widget settings. A warm read is one round trip.
      await oneReads.productPage(tenant.id, "rtt-sku", {});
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

  it("refuses a blanket delete of live summary rows, so a redaction that a previous release began still completes", async () => {
    const tenantId = (await w.tenant()).id;
    await published(tenantId, "legacy-redact", 5);
    await published(tenantId, "legacy-redact", 3);
    await uninstall(tenantId);
    expect(await core.requestTenantRedaction(tenantId)).toBe(true);

    await expect(
      withTenantTransaction(app, tenantId, (db) =>
        db.query("delete from product_rating_summary where tenant_id = $1", [tenantId]),
      ),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "product_rating_summary_live_delete_blocked",
    });
    const live = await w.pool.query<{ publishedCount: number }>(
      `select published_count as "publishedCount" from product_rating_summary
       where tenant_id = $1 and product_id = 'legacy-redact'`,
      [tenantId],
    );
    expect(live.rows).toEqual([{ publishedCount: 2 }]);

    expect(await redactInBatchesOfOne(tenantId)).toBe(true);
    const left = await w.pool.query("select 1 from product_rating_summary where tenant_id = $1", [
      tenantId,
    ]);
    expect(left.rows).toEqual([]);
    expect(await redactedAt(tenantId)).toBeInstanceOf(Date);
    await expectNoDrift();
  });

  it("lets a deleted tenant cascade to a live summary row, and keeps a tenant that still has reviews", async () => {
    const guard = await w.pool.query<{ publicExecute: boolean }>(
      `select has_function_privilege(
         'public', 'public.reviews_product_rating_summary_prevent_live_delete()', 'execute'
       ) as "publicExecute"`,
    );
    expect(guard.rows).toEqual([{ publicExecute: false }]);

    const client = await w.pool.connect();
    try {
      await client.query("begin");
      const bare = await client.query<{ id: string }>(
        `insert into tenant (host, shop_key, public_key, created_at)
         values ('shopify', 'cascade-only.myshopify.com', 'pk_cascade_only', now())
         returning id`,
      );
      const bareId = bare.rows[0]?.id;
      await client.query(
        `insert into product_rating_summary
           (tenant_id, product_id, published_count, rating_sum, histogram)
         values ($1, 'live', 1, 5, '{0,0,0,0,1}')`,
        [bareId],
      );
      await client.query("savepoint direct_delete");
      await expect(
        client.query("delete from product_rating_summary where tenant_id = $1", [bareId]),
      ).rejects.toMatchObject({
        code: "23514",
        constraint: "product_rating_summary_live_delete_blocked",
      });
      await client.query("rollback to savepoint direct_delete");

      const removed = await client.query("delete from tenant where id = $1", [bareId]);
      expect(removed.rowCount).toBe(1);
      const orphans = await client.query(
        "select 1 from product_rating_summary where tenant_id = $1",
        [bareId],
      );
      expect(orphans.rows).toEqual([]);
    } finally {
      await client.query("rollback").catch(() => {});
      client.release();
    }

    const tenantId = (await w.tenant()).id;
    await published(tenantId, "kept", 4);
    await expect(
      w.pool.query("delete from tenant where id = $1", [tenantId]),
    ).rejects.toMatchObject({ code: "23503" });
    const kept = await w.pool.query<{ publishedCount: number }>(
      `select published_count as "publishedCount" from product_rating_summary where tenant_id = $1`,
      [tenantId],
    );
    expect(kept.rows).toEqual([{ publishedCount: 1 }]);
    await expectNoDrift();
  });

  it.each([
    ["redacted", false],
    ["redacted and then reinstalled", true],
  ] as const)(
    "writes no sync receipt when the tenant is %s while the host write is in flight",
    async (_lifecycle, reinstalled) => {
      const tenantId = (await w.tenant()).id;
      await published(tenantId, "late-sync", 5);
      const hostCalled = deferred();
      const hostAnswers = deferred();
      const sync = createRatingSyncService({
        pool: app,
        clock: w.clock,
        core,
        writeHostMetafields: async () => {
          hostCalled.resolve();
          await hostAnswers.promise;
        },
      });
      const receiptRows = async () => {
        const { rows } = await w.pool.query<{ summary: number; syncState: number; log: number }>(
          `select
           (select count(*)::int from product_rating_summary where tenant_id = $1) as summary,
           (select count(*)::int from product_rating_sync_state where tenant_id = $1) as "syncState",
           (select count(*)::int from rating_sync_log where tenant_id = $1) as log`,
          [tenantId],
        );
        return rows[0];
      };

      const syncing = sync.syncProductRating(tenantId, "late-sync");
      await hostCalled.promise;
      await uninstall(tenantId);
      expect(await core.requestTenantRedaction(tenantId)).toBe(true);
      expect(await redactInBatchesOfOne(tenantId)).toBe(true);
      const redacted = await redactedAt(tenantId);
      expect(redacted).toBeInstanceOf(Date);
      expect(await receiptRows()).toEqual({ summary: 0, syncState: 0, log: 0 });
      if (reinstalled) await reinstall(tenantId);

      hostAnswers.resolve();
      await expect(syncing).resolves.toMatchObject({ productId: "late-sync", ratingCount: 1 });
      expect(await receiptRows()).toEqual({ summary: 0, syncState: 0, log: 0 });
      expect(await redactedAt(tenantId)).toEqual(reinstalled ? null : redacted);
    },
  );

  it("raises lifecycle_generation once per uninstall, redaction request, redaction and reinstall, and for no other update", async () => {
    const tenantId = (await w.tenant()).id;
    const frozen = w.clock.now();
    const generationAfter = async (assignments: string, params: readonly unknown[] = []) => {
      const { rows } = await w.pool.query<{ generation: string }>(
        `update tenant set ${assignments} where id = $1
         returning lifecycle_generation as generation`,
        [tenantId, ...params],
      );
      return rows[0]?.generation;
    };
    const reinstalled = "uninstalled_at = null, redact_requested_at = null, redacted_at = null";

    expect(await generationAfter("shop_key = shop_key")).toBe("1");
    expect(await generationAfter("uninstalled_at = $2", [frozen])).toBe("2");
    expect(await generationAfter("uninstalled_at = $2", [frozen])).toBe("2");
    expect(await generationAfter("redact_requested_at = $2", [frozen])).toBe("3");
    expect(await generationAfter("redacted_at = $2", [frozen])).toBe("4");
    expect(await generationAfter(reinstalled)).toBe("5");
    expect(await generationAfter(reinstalled)).toBe("5");
    expect(await generationAfter("uninstalled_at = $2", [frozen])).toBe("6");

    const direct = await app.query<{ generation: string }>(
      `update tenant set lifecycle_generation = 1 where id = $1
       returning lifecycle_generation as generation`,
      [tenantId],
    );
    expect(direct.rows).toEqual([{ generation: "6" }]);
    expect(await generationAfter(`lifecycle_generation = 1, ${reinstalled}`)).toBe("7");
    expect(await generationAfter("lifecycle_generation = 99")).toBe("7");

    const functions = await w.pool.query<{ definer: boolean; publicExecute: boolean }>(
      `select p.prosecdef as definer,
         has_function_privilege('public', p.oid, 'execute') as "publicExecute"
       from pg_proc p
       where p.oid in (
         'public.reviews_tenant_bump_lifecycle_generation()'::regprocedure,
         'public.reviews_tenant_redacted_clear_sync_state()'::regprocedure
       )`,
    );
    expect(functions.rows).toEqual([
      { definer: false, publicExecute: false },
      { definer: false, publicExecute: false },
    ]);
  });

  it.each([
    "reviews_app in the tenant's transaction",
    "the owner with no tenant in scope",
  ] as const)(
    "clears the sync receipt when a previous-release worker completes the redaction as %s",
    async (actor) => {
      const tenantId = (await w.tenant()).id;
      const sync = createRatingSyncService({
        pool: app,
        clock: w.clock,
        core,
        writeHostMetafields: () => Promise.resolve(),
      });
      await sync.syncProductRating(tenantId, "never-reviewed");
      expect(await syncStateRows(tenantId)).toEqual([{ syncedValue: null, synced: true }]);
      await uninstall(tenantId);
      expect(await core.requestTenantRedaction(tenantId)).toBe(true);

      const previousReleaseFinalPass = async (db: Pick<pg.PoolClient, "query">) => {
        await db.query("delete from product_rating_summary where tenant_id = $1", [tenantId]);
        await db.query("delete from rating_sync_log where tenant_id = $1", [tenantId]);
        await db.query("update tenant set redacted_at = coalesce(redacted_at, $2) where id = $1", [
          tenantId,
          w.clock.now(),
        ]);
        return scopeOf(db);
      };
      if (actor === "reviews_app in the tenant's transaction") {
        expect(await withTenantTransaction(app, tenantId, previousReleaseFinalPass)).toBe(tenantId);
      } else {
        const owner = await w.pool.connect();
        try {
          await owner.query("begin");
          expect(await previousReleaseFinalPass(owner)).toBe("");
          await owner.query("commit");
        } finally {
          await owner.query("rollback").catch(() => {});
          owner.release();
        }
      }

      expect(await redactedAt(tenantId)).toBeInstanceOf(Date);
      expect(await syncStateRows(tenantId)).toEqual([]);
      expect(await core.processTenantRedaction(tenantId)).toMatchObject({ completed: true });
    },
  );

  it("passes the runbook's privilege check on a database with every migration", async () => {
    const { rows } = await w.pool.query({
      text: runbookSql("select rolsuper, rolbypassrls,"),
      rowMode: "array",
    });
    expect(rows).toEqual([[false, false, false, false, true, true, true, true, true, true]]);
  });

  it("catches histogram-only drift and a residual receipt with the runbook's overlap checks, and clears both with its repairs", async () => {
    const driftCheck = runbookSql("select count(*)\nfrom (");
    const receiptCheck = runbookSql("select count(*)\nfrom product_rating_sync_state");
    const receiptCleanup = runbookSql("delete from product_rating_sync_state");
    const rebuild = runbookSql("begin;\nlock table review");
    const found = async (sql: string) => {
      const { rows } = await w.pool.query<{ count: string }>(sql);
      return Number(rows[0]?.count);
    };
    const tenantId = (await w.tenant()).id;
    await published(tenantId, "runbook-drift", 5);
    const redactedId = (await w.tenant()).id;
    await uninstall(redactedId);
    expect(await core.requestTenantRedaction(redactedId)).toBe(true);
    expect(await redactInBatchesOfOne(redactedId)).toBe(true);
    expect(await found(driftCheck)).toBe(0);
    expect(await found(receiptCheck)).toBe(0);

    await w.pool.query(
      `update product_rating_summary set histogram = '{0,0,0,1,0}'
       where tenant_id = $1 and product_id = 'runbook-drift'`,
      [tenantId],
    );
    await w.pool.query(
      `insert into product_rating_sync_state (tenant_id, product_id, synced_at)
       values ($1, 'runbook-receipt', now())`,
      [redactedId],
    );
    const drifted = await w.pool.query<{ publishedCount: number }>(
      `select published_count as "publishedCount" from product_rating_summary
       where tenant_id = $1 and product_id = 'runbook-drift'`,
      [tenantId],
    );
    expect(drifted.rows).toEqual([{ publishedCount: 1 }]);
    expect(await found(driftCheck)).toBe(1);
    expect(await found(receiptCheck)).toBe(1);

    await w.pool.query(receiptCleanup);
    await w.pool.query(rebuild);
    expect(await found(driftCheck)).toBe(0);
    expect(await found(receiptCheck)).toBe(0);
    await expectNoDrift();
  });

  it.each([
    ["renderBlocks", "redacted"],
    ["renderBlocks", "redacted and then reinstalled"],
    ["renderShopifyBlocks", "redacted"],
    ["renderShopifyBlocks", "redacted and then reinstalled"],
  ] as const)(
    "%s shows no erased quote and writes no exposure when the shop is %s while a cold render waits for its cart",
    async (method, lifecycle) => {
      const shopKey = `cold-wait-${method.toLowerCase()}-${lifecycle.length}.myshopify.com`;
      const tenantSecret = "c".repeat(64);
      const quoteBody = "Erased while the render waited.";
      const tenantId = (await w.tenant(shopKey)).id;
      await installShopify(tenantId, shopKey);
      const profile = {
        ...PILOT_PROFILE,
        host: { ...PILOT_PROFILE.host, kind: "shopify", shopDomain: shopKey },
      };
      await w.core.applyProfile(
        tenantId,
        profile,
        await w.core.planProfile(tenantId, profile),
        lead,
      );
      const { reviewId } = await core.submitReview(
        tenantId,
        reviewInput({
          subject: { kind: "product", productId: "cold-wait-sku" },
          content: { title: "Great", body: quoteBody, rating: 5 },
          author: { customerId: "cust-cold-wait", displayName: "Riley" },
          verification: {
            status: "verified_buyer",
            method: "signed_link",
            verifiedAt: w.clock.now(),
          },
        }),
      );
      await w.decide(tenantId, reviewId, { action: "publish" }, lead, `pub-${shopKey}`);

      const experiment = profile.checkoutCro.experiments[0];
      if (!experiment) throw new Error("The pilot profile has no experiment.");
      const [warmUpCart, cartToken] = Array.from(
        { length: 256 },
        (_, i) => `cold-wait-${i}`,
      ).filter(
        (candidate) =>
          assignExperimentVariant(
            tenantSecret,
            tenantId,
            experiment.experimentId,
            candidate,
            experiment.variants,
          ) === "product_quote",
      );
      if (!warmUpCart || !cartToken) throw new Error("No two carts map to product_quote.");
      const events: unknown[] = [];
      const cro = createCheckoutCroService({
        pool: app,
        clock: w.clock,
        core,
        tenantSecret: () => tenantSecret,
        onEvent: (event) => {
          events.push(event);
        },
      });
      const request = {
        slot: "before_express_checkout",
        cartLines: [{ productId: "cold-wait-sku", quantity: 1 }],
        subtotal: 4999,
        currencyCode: "USD",
      } as const;
      const render = (cart: string) =>
        method === "renderBlocks"
          ? cro.renderBlocks(tenantId, { ...request, cartToken: cart })
          : cro.renderShopifyBlocks(shopKey, { ...request, cartToken: cart });
      expect(JSON.stringify(await render(warmUpCart))).toContain(quoteBody);
      expect(events).toHaveLength(1);
      events.length = 0;

      const holder = await w.pool.connect();
      try {
        await holder.query("begin");
        await holder.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [
          JSON.stringify([tenantId, experiment.experimentId, cartToken]),
        ]);
        const rendering = render(cartToken);
        await vi.waitFor(
          async () => {
            const waiting = await w.pool.query(
              `select 1 from pg_stat_activity
               where datname = current_database() and wait_event_type = 'Lock'
                 and wait_event = 'advisory' and query like '%assign_checkout_cro_variant%'`,
            );
            expect(waiting.rows).toHaveLength(1);
          },
          { timeout: 15_000, interval: 20 },
        );

        await uninstall(tenantId);
        expect(await core.requestTenantRedaction(tenantId)).toBe(true);
        expect(await redactInBatchesOfOne(tenantId)).toBe(true);
        expect(await redactedAt(tenantId)).toBeInstanceOf(Date);
        const revisions = await w.pool.query<{ body: string | null }>(
          "select body from review_revision where review_id = $1",
          [reviewId],
        );
        expect(revisions.rows).toEqual([{ body: null }]);
        expect(await exposureCount(tenantId)).toBe(0);
        if (lifecycle === "redacted and then reinstalled") await reinstall(tenantId);
        await holder.query("commit");

        const rendered = await rendering;
        if (method === "renderBlocks") {
          expect(rendered).toMatchObject({ blocks: [], meta: { slot: request.slot } });
          expect(rendered?.meta.experiment).toBeUndefined();
        } else {
          expect(rendered).toBeNull();
        }
        expect(JSON.stringify(rendered)).not.toContain(quoteBody);
      } finally {
        await holder.query("rollback").catch(() => {});
        holder.release();
      }
      expect(await exposureCount(tenantId)).toBe(0);
      expect(events).toEqual([]);
    },
  );

  it.each([
    ["renderBlocks", "erased"],
    ["renderShopifyBlocks", "erased"],
    ["renderShopifyBlocks", "unpublished"],
    ["renderBlocks", "edited"],
    ["renderShopifyBlocks", "edited"],
  ] as const)(
    "%s never shows a quote whose one review is %s while a cold render waits for its cart, and the tenant stays active",
    async (method, change) => {
      const shopKey = `cold-quote-${method.toLowerCase()}-${change}.myshopify.com`;
      const tenantSecret = "q".repeat(64);
      const quoteBody = "Withdrawn while the render waited.";
      const editedBody = "Edited to one star while the render waited.";
      const tenantId = (await w.tenant(shopKey)).id;
      await installShopify(tenantId, shopKey);
      const profile = {
        ...PILOT_PROFILE,
        host: { ...PILOT_PROFILE.host, kind: "shopify", shopDomain: shopKey },
      };
      await w.core.applyProfile(
        tenantId,
        profile,
        await w.core.planProfile(tenantId, profile),
        lead,
      );
      const { reviewId } = await core.submitReview(
        tenantId,
        reviewInput({
          subject: { kind: "product", productId: "cold-quote-sku" },
          content: { title: "Great", body: quoteBody, rating: 5 },
          author: { customerId: "cust-cold-quote", displayName: "Riley" },
          verification: {
            status: "verified_buyer",
            method: "signed_link",
            verifiedAt: w.clock.now(),
          },
        }),
      );
      await w.decide(tenantId, reviewId, { action: "publish" }, lead, `pub-${shopKey}`);

      const experiment = profile.checkoutCro.experiments[0];
      if (!experiment) throw new Error("The pilot profile has no experiment.");
      const [warmUpCart, cartToken] = Array.from(
        { length: 256 },
        (_, i) => `cold-quote-${i}`,
      ).filter(
        (candidate) =>
          assignExperimentVariant(
            tenantSecret,
            tenantId,
            experiment.experimentId,
            candidate,
            experiment.variants,
          ) === "product_quote",
      );
      if (!warmUpCart || !cartToken) throw new Error("No two carts map to product_quote.");
      const events: unknown[] = [];
      const cro = createCheckoutCroService({
        pool: app,
        clock: w.clock,
        core,
        tenantSecret: () => tenantSecret,
        onEvent: (event) => {
          events.push(event);
        },
      });
      const request = {
        slot: "before_express_checkout",
        cartLines: [{ productId: "cold-quote-sku", quantity: 1 }],
        subtotal: 4999,
        currencyCode: "USD",
      } as const;
      const render = (cart: string) =>
        method === "renderBlocks"
          ? cro.renderBlocks(tenantId, { ...request, cartToken: cart })
          : cro.renderShopifyBlocks(shopKey, { ...request, cartToken: cart });
      expect(JSON.stringify(await render(warmUpCart))).toContain(quoteBody);
      events.length = 0;

      const holder = await w.pool.connect();
      try {
        await holder.query("begin");
        await holder.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [
          JSON.stringify([tenantId, experiment.experimentId, cartToken]),
        ]);
        const rendering = render(cartToken);
        await lockWait("advisory", "%assign_checkout_cro_variant%");

        if (change === "erased") {
          await core.eraseReview(tenantId, reviewId);
          const open = await core.outbox(tenantId, { open: true });
          await core.markOutboxDone(
            tenantId,
            open.map((job) => job.id),
          );
          await core.finalizeErasure(tenantId, reviewId);
          expect(await erasedBodies(reviewId)).toEqual([{ body: null }]);
        } else if (change === "edited") {
          await core.submitRevision(tenantId, reviewId, { body: editedBody, rating: 1 });
          await w.decide(tenantId, reviewId, { action: "publish" }, lead, `edit-${shopKey}`);
          const review = await w.pool.query(
            `select state, published_revision as "publishedRevision",
               published_rating as "publishedRating"
             from review where id = $1`,
            [reviewId],
          );
          expect(review.rows).toEqual([
            { state: "published", publishedRevision: 2, publishedRating: 1 },
          ]);
        } else {
          await w.decide(
            tenantId,
            reviewId,
            {
              action: "unpublish",
              reason: "unrelated",
              evidence: { kind: "span", quote: "Withdrawn" },
            },
            lead,
            `unpub-${shopKey}`,
          );
        }
        const tenant = await w.pool.query(
          `select 1 from tenant
           where id = $1 and uninstalled_at is null and redact_requested_at is null
             and redacted_at is null`,
          [tenantId],
        );
        expect(tenant.rows).toHaveLength(1);
        await holder.query("commit");

        const rendered = await rendering;
        expect(JSON.stringify(rendered)).not.toContain(quoteBody);
        expect(JSON.stringify(rendered)).not.toContain(editedBody);
        expect(JSON.stringify(rendered)).not.toContain("publishedRevision");
        expect(rendered?.meta.experiment).toMatchObject({ variantKey: "product_quote" });
        expect(rendered?.blocks.some((block) => block.type === "quote_card")).toBe(false);
      } finally {
        await holder.query("rollback").catch(() => {});
        holder.release();
      }
      expect(await exposureCount(tenantId)).toBe(2);
      expect(events).toHaveLength(1);
      expect(JSON.stringify(await render(cartToken))).not.toContain(quoteBody);
      expect(JSON.stringify(await render(warmUpCart))).not.toContain(quoteBody);
    },
  );

  it.each(["drainOutbox", "syncProductRating"] as const)(
    "%s writes nothing to the host and records no receipt when the tenant is redacted and reinstalled while the sync waits for its product",
    async (caller) => {
      const tenantId = (await w.tenant()).id;
      const productId = `queued-sync-${caller.toLowerCase()}`;
      await published(tenantId, productId, 5);
      const openRatingJobs = async () =>
        (await core.outbox(tenantId, { open: true })).filter((job) => job.kind === "sync_rating")
          .length;
      expect(await openRatingJobs()).toBe(1);
      expect(
        (await core.outbox(tenantId, { open: true })).filter(
          (job) => job.kind === "rewrite_widget_metafield",
        ),
      ).toHaveLength(1);
      const hostWrites: unknown[] = [];
      const widgetWrites: unknown[] = [];
      const sync = createRatingSyncService({
        pool: app,
        clock: w.clock,
        core,
        writeHostMetafields: (payload) => {
          hostWrites.push(payload);
          return Promise.resolve();
        },
        writeWidgetMetafield: (input) => {
          widgetWrites.push(input);
          return Promise.resolve();
        },
        onProductSynced: (...synced) => {
          widgetWrites.push(synced);
          return Promise.resolve();
        },
      });

      const holder = await w.pool.connect();
      try {
        await holder.query("begin");
        await holder.query(
          "select pg_advisory_xact_lock(hashtextextended($1::text || ':rating_sync:' || $2, 0))",
          [tenantId, productId],
        );
        const syncing =
          caller === "drainOutbox"
            ? sync.drainOutbox(tenantId)
            : sync.syncProductRating(tenantId, productId);
        await lockWait("advisory", "%:rating_sync:%");

        await uninstall(tenantId);
        expect(await core.requestTenantRedaction(tenantId)).toBe(true);
        expect(await redactInBatchesOfOne(tenantId)).toBe(true);
        expect(await openRatingJobs()).toBe(0);
        expect(await receiptCounts(tenantId)).toEqual({ syncState: 0, log: 0 });
        await reinstall(tenantId);
        await holder.query("commit");
        await syncing;
      } finally {
        await holder.query("rollback").catch(() => {});
        holder.release();
      }
      expect(hostWrites).toEqual([]);
      expect(widgetWrites).toEqual([]);
      expect(await receiptCounts(tenantId)).toEqual({ syncState: 0, log: 0 });
    },
  );

  it("drainOutbox leaves a skipped rating job and widget job open when the tenant is uninstalled and reinstalled with no redaction, and the next drain syncs them", async () => {
    const tenantId = (await w.tenant()).id;
    const productId = "skipped-sync";
    await published(tenantId, productId, 5);
    const openJobs = async (kind: "sync_rating" | "rewrite_widget_metafield") =>
      (await core.outbox(tenantId, { open: true })).filter((job) => job.kind === kind).length;
    expect(await openJobs("sync_rating")).toBe(1);
    expect(await openJobs("rewrite_widget_metafield")).toBe(1);
    const hostWrites: unknown[] = [];
    const widgetWrites: unknown[] = [];
    const sync = createRatingSyncService({
      pool: app,
      clock: w.clock,
      core,
      writeHostMetafields: (payload) => {
        hostWrites.push(payload);
        return Promise.resolve();
      },
      writeWidgetMetafield: (input) => {
        widgetWrites.push(input);
        return Promise.resolve();
      },
    });

    const holder = await w.pool.connect();
    try {
      await holder.query("begin");
      await holder.query(
        "select pg_advisory_xact_lock(hashtextextended($1::text || ':rating_sync:' || $2, 0))",
        [tenantId, productId],
      );
      const draining = sync.drainOutbox(tenantId);
      await lockWait("advisory", "%:rating_sync:%");

      await uninstall(tenantId);
      await reinstall(tenantId);
      await holder.query("commit");
      await draining;
    } finally {
      await holder.query("rollback").catch(() => {});
      holder.release();
    }
    expect(hostWrites).toEqual([]);
    expect(widgetWrites).toEqual([]);
    expect(await openJobs("sync_rating")).toBe(1);
    expect(await openJobs("rewrite_widget_metafield")).toBe(1);
    expect(await receiptCounts(tenantId)).toEqual({ syncState: 0, log: 0 });

    await sync.drainOutbox(tenantId);
    expect(hostWrites).toMatchObject([{ tenantId, productId, ratingCount: 1 }]);
    expect(widgetWrites).toMatchObject([{ tenantId, productId }]);
    expect(await openJobs("sync_rating")).toBe(0);
    expect(await openJobs("rewrite_widget_metafield")).toBe(0);
    expect(await receiptCounts(tenantId)).toEqual({ syncState: 1, log: 1 });
  });

  it.each(["sync_rating", "rewrite_widget_metafield"] as const)(
    "drainOutbox writes nothing to the host for a %s job and keeps it open when the tenant is uninstalled and reinstalled while its check waits for the outbox table",
    async (kind) => {
      const tenantId = (await w.tenant()).id;
      const productId = `outbox-wait-${kind}`;
      await published(tenantId, productId, 5);
      const openJobs = async () =>
        (await core.outbox(tenantId, { open: true })).filter((job) => job.kind === kind).length;
      expect(await openJobs()).toBe(1);
      const hostWrites: unknown[] = [];
      const record = (write: unknown) => {
        hostWrites.push(write);
        return Promise.resolve();
      };
      const pageRead = deferred();
      const tableLocked = deferred();
      const sync = createRatingSyncService({
        pool: app,
        clock: w.clock,
        core: {
          outbox: async (...args) => {
            const jobs = await core.outbox(...args);
            pageRead.resolve();
            await tableLocked.promise;
            return jobs;
          },
          markOutboxDone: (...args) => core.markOutboxDone(...args),
        },
        ...(kind === "sync_rating"
          ? { writeHostMetafields: record }
          : { writeWidgetMetafield: record }),
      });

      const holder = await w.pool.connect();
      try {
        const draining = sync.drainOutbox(tenantId);
        await pageRead.promise;
        await holder.query("begin");
        await holder.query("lock table outbox in access exclusive mode");
        tableLocked.resolve();
        await lockWait("relation", "%from outbox%");

        await uninstall(tenantId);
        await reinstall(tenantId);
        await holder.query("commit");
        const completed = await draining;
        expect(hostWrites).toEqual([]);
        expect(completed).toBe(0);
      } finally {
        await holder.query("rollback").catch(() => {});
        holder.release();
      }
      expect(await openJobs()).toBe(1);
      expect(await receiptCounts(tenantId)).toEqual({ syncState: 0, log: 0 });

      expect(await sync.drainOutbox(tenantId)).toBe(1);
      expect(hostWrites).toHaveLength(1);
      expect(await openJobs()).toBe(0);
    },
  );

  it("drainOutbox records no receipt and keeps a rating job open when the tenant is uninstalled and reinstalled during the host write, and the next drain syncs it", async () => {
    const tenantId = (await w.tenant()).id;
    const productId = "reinstalled-in-flight";
    await published(tenantId, productId, 5);
    const openRatingJobs = async () =>
      (await core.outbox(tenantId, { open: true })).filter((job) => job.kind === "sync_rating")
        .length;
    const hostWrites: unknown[] = [];
    const writing = deferred();
    const answered = deferred();
    const sync = createRatingSyncService({
      pool: app,
      clock: w.clock,
      core,
      writeHostMetafields: async (payload) => {
        hostWrites.push(payload);
        writing.resolve();
        await answered.promise;
      },
    });

    const draining = sync.drainOutbox(tenantId);
    await writing.promise;
    await uninstall(tenantId);
    await reinstall(tenantId);
    answered.resolve();
    expect(await draining).toBe(0);
    expect(hostWrites).toHaveLength(1);
    expect(await openRatingJobs()).toBe(1);
    expect(await receiptCounts(tenantId)).toEqual({ syncState: 0, log: 0 });

    expect(await sync.drainOutbox(tenantId)).toBe(1);
    expect(hostWrites).toHaveLength(2);
    expect(await openRatingJobs()).toBe(0);
    expect(await receiptCounts(tenantId)).toEqual({ syncState: 1, log: 1 });
  });

  it.each([
    "the tenant is uninstalled and reinstalled",
    "the publish_revision job is closed and only an unrelated widget job stays open",
  ] as const)(
    "drainOutbox does not call onProductSynced when %s during the widget write",
    async (change) => {
      const tenantId = (await w.tenant()).id;
      const productId = `synced-guard-${change.length}`;
      const reviewId = await published(tenantId, productId, 5);
      await core.submitRevision(tenantId, reviewId, { body: "Edited after a week.", rating: 4 });
      await w.decide(tenantId, reviewId, { action: "publish" }, lead, `edit-${productId}`);
      const openWidgetJobs = async () =>
        (await core.outbox(tenantId, { open: true })).filter(
          (job) => job.kind === "rewrite_widget_metafield",
        );
      const before = await openWidgetJobs();
      expect(before.map((job) => job.cause)).toEqual(["publish", "publish_revision"]);
      const widgetWrites: unknown[] = [];
      const synced: unknown[] = [];
      const writing = deferred();
      const answered = deferred();
      const sync = createRatingSyncService({
        pool: app,
        clock: w.clock,
        core,
        writeWidgetMetafield: async (input) => {
          widgetWrites.push(input.productId);
          writing.resolve();
          await answered.promise;
        },
        onProductSynced: (syncedTenantId, syncedProductId) => {
          synced.push([syncedTenantId, syncedProductId]);
          return Promise.resolve();
        },
      });

      const draining = sync.drainOutbox(tenantId);
      await writing.promise;
      if (change === "the tenant is uninstalled and reinstalled") {
        await uninstall(tenantId);
        await reinstall(tenantId);
      } else {
        await core.markOutboxDone(
          tenantId,
          before.filter((job) => job.cause === "publish_revision").map((job) => job.id),
        );
      }
      const stillOpen = (await openWidgetJobs()).length;
      answered.resolve();
      const completed = await draining;
      expect(synced).toEqual([]);
      expect(completed).toBe(0);
      expect(widgetWrites).toEqual([productId]);
      expect(await openWidgetJobs()).toHaveLength(stillOpen);

      expect(await sync.drainOutbox(tenantId)).toBe(stillOpen);
      expect(widgetWrites).toEqual([productId, productId]);
      expect(synced).toEqual(stillOpen === 2 ? [[tenantId, productId]] : []);
      expect(await openWidgetJobs()).toEqual([]);
    },
  );

  it("drainOutbox sends no erased review text to the host when the tenant is redacted and reinstalled while the widget writer holds its loaded payload", async () => {
    const tenantId = (await w.tenant()).id;
    const productId = "730001";
    const { reviewId, tag } = await submit(tenantId, productId, 5);
    await w.decide(tenantId, reviewId, { action: "publish" }, lead, `pub-${tag}`);
    const reviewBody = `Review ${tag} of ${productId}.`;
    const requests: string[] = [];
    const loadedPages: string[] = [];
    const loaded = deferred();
    const resumed = deferred();
    const host = createHostGraphqlRatingAdapter({
      resolveShopSession: () =>
        Promise.resolve({
          graphqlEndpoint: "https://widget-race.myshopify.com/admin/api/{version}/graphql.json",
          accessToken: "token",
        }),
      fetchImpl: (_url, init) => {
        requests.push(String(init?.body));
        return Promise.resolve(
          Response.json({ data: { metafieldsSet: { metafields: [], userErrors: [] } } }),
        );
      },
      loadWidgetPayload: async (input) => {
        const page = await reads.productPage(input.tenantId, input.productId, {
          mediaUrlFor: (id) => `https://media.example/${id}`,
        });
        loadedPages.push(JSON.stringify(page));
        loaded.resolve();
        await resumed.promise;
        return page;
      },
    });
    const sync = createRatingSyncService({
      pool: app,
      clock: w.clock,
      core,
      writeWidgetMetafield: host.toRatingSyncDeps().writeWidgetMetafield,
    });

    const draining = sync.drainOutbox(tenantId);
    await loaded.promise;
    expect(loadedPages).toHaveLength(1);
    expect(loadedPages[0]).toContain(reviewBody);

    await uninstall(tenantId);
    expect(await core.requestTenantRedaction(tenantId)).toBe(true);
    expect(await redactInBatchesOfOne(tenantId)).toBe(true);
    expect(await erasedBodies(reviewId)).toEqual([{ body: null }]);
    expect(await core.outbox(tenantId, { open: true })).toEqual([]);
    await reinstall(tenantId);
    resumed.resolve();

    const completed = await draining;
    expect(requests).toEqual([]);
    expect(completed).toBe(0);
  });

  it("drainOutbox keeps a plain publish widget job open when the tenant is uninstalled and reinstalled during the widget write, and the next drain sends it", async () => {
    const tenantId = (await w.tenant()).id;
    const productId = "730002";
    await published(tenantId, productId, 5);
    const before = await openJobsOf(tenantId, "rewrite_widget_metafield");
    expect(before.map((job) => job.cause)).toEqual(["publish"]);
    const writing = deferred();
    const answered = deferred();
    const host = recordingHost(async () => {
      writing.resolve();
      await answered.promise;
    });
    const sync = createRatingSyncService({
      pool: app,
      clock: w.clock,
      core,
      writeWidgetMetafield: createHostGraphqlRatingAdapter({
        resolveShopSession: () => Promise.resolve(SHOP_SESSION),
        fetchImpl: host.fetchImpl,
        loadWidgetPayload: () => Promise.resolve({ productId }),
      }).toRatingSyncDeps().writeWidgetMetafield,
    });

    const draining = sync.drainOutbox(tenantId);
    await writing.promise;
    await uninstall(tenantId);
    await reinstall(tenantId);
    answered.resolve();
    expect(await draining).toBe(0);
    expect(host.sent.map((mutation) => mutation.key)).toEqual(["widget_data"]);
    expect(await openJobsOf(tenantId, "rewrite_widget_metafield")).toEqual(before);

    expect(await sync.drainOutbox(tenantId)).toBe(1);
    expect(host.sent.map((mutation) => mutation.key)).toEqual(["widget_data", "widget_data"]);
    expect(await openJobsOf(tenantId, "rewrite_widget_metafield")).toEqual([]);
  });

  it("the runtime's drain writes the widget and the Shop App copy and closes a publish_revision job on a pool of one connection", async () => {
    const tenantId = (await w.tenant()).id;
    const productId = "730003";
    await publishedThenEdited(tenantId, productId);
    const ratingJobs = await openJobsOf(tenantId, "sync_rating");
    const widgetJobs = await openJobsOf(tenantId, "rewrite_widget_metafield");
    expect(widgetJobs.map((job) => job.cause)).toEqual(["publish", "publish_revision"]);
    const single = new pg.Pool({
      connectionString: w.pool.options.connectionString,
      options: "-c role=reviews_app",
      max: 1,
      connectionTimeoutMillis: 1500,
    });
    const host = recordingHost();
    try {
      const ratingSync = runtimeRatingSync(single, host.fetchImpl, () =>
        Promise.resolve(SHOP_SESSION),
      );
      expect(await ratingSync.drainOutbox(tenantId)).toBe(ratingJobs.length + widgetJobs.length);
      expect(host.sent.map((mutation) => mutation.key)).toEqual([
        "rating",
        "rating_count",
        "widget_data",
        "shop_app_sync",
      ]);
      expect(await openJobsOf(tenantId, "sync_rating")).toEqual([]);
      expect(await openJobsOf(tenantId, "rewrite_widget_metafield")).toEqual([]);
    } finally {
      vi.restoreAllMocks();
      await single.end();
    }
  });

  it.each([
    { change: "uninstalled and reinstalled", lateSession: null },
    { change: "uninstalled", lateSession: SHOP_SESSION },
  ])(
    "the runtime's drain keeps a publish_revision job open when the tenant is $change while the Shop App rewrite looks up its session",
    async ({ lateSession }) => {
      const tenantId = (await w.tenant()).id;
      const productId = "730004";
      await publishedThenEdited(tenantId, productId);
      await core.markOutboxDone(
        tenantId,
        (await openJobsOf(tenantId, "sync_rating")).map((job) => job.id),
      );
      const before = await openJobsOf(tenantId, "rewrite_widget_metafield");
      expect(before.map((job) => job.cause)).toEqual(["publish", "publish_revision"]);
      let widgetSent = false;
      let held = false;
      const lookingUp = deferred();
      const resumed = deferred();
      const host = recordingHost((mutation) => {
        widgetSent ||= mutation.key === "widget_data";
      });
      try {
        const ratingSync = runtimeRatingSync(app, host.fetchImpl, async () => {
          if (!widgetSent || held) return SHOP_SESSION;
          held = true;
          lookingUp.resolve();
          await resumed.promise;
          return lateSession;
        });

        const draining = ratingSync.drainOutbox(tenantId);
        await lookingUp.promise;
        await uninstall(tenantId);
        if (!lateSession) await reinstall(tenantId);
        resumed.resolve();
        expect(await draining).toBe(0);
        expect(host.sent.map((mutation) => mutation.key)).toEqual(["widget_data"]);
        expect(await openJobsOf(tenantId, "rewrite_widget_metafield")).toEqual(before);

        if (lateSession) await reinstall(tenantId);
        expect(await ratingSync.drainOutbox(tenantId)).toBe(2);
        expect(host.sent.map((mutation) => mutation.key)).toEqual([
          "widget_data",
          "widget_data",
          "shop_app_sync",
        ]);
        expect(await openJobsOf(tenantId, "rewrite_widget_metafield")).toEqual([]);
      } finally {
        vi.restoreAllMocks();
      }
    },
  );

  it("drainOutbox sends no stale rating when the tenant is uninstalled and reinstalled and the review is edited while the rating writer looks up its session, and the next drain sends the new rating", async () => {
    const tenantId = (await w.tenant()).id;
    const productId = "730006";
    const reviewId = await published(tenantId, productId, 4);
    const lookingUp = deferred();
    const resumed = deferred();
    const host = recordingHost();
    const sync = createRatingSyncService({
      pool: app,
      clock: w.clock,
      core,
      writeHostMetafields: createHostGraphqlRatingAdapter({
        resolveShopSession: async () => {
          lookingUp.resolve();
          await resumed.promise;
          return SHOP_SESSION;
        },
        fetchImpl: host.fetchImpl,
      }).toRatingSyncDeps().writeHostMetafields,
    });

    const draining = sync.drainOutbox(tenantId);
    await lookingUp.promise;
    await uninstall(tenantId);
    await reinstall(tenantId);
    await core.submitRevision(tenantId, reviewId, { body: "Broke after a week.", rating: 1 });
    await w.decide(tenantId, reviewId, { action: "publish" }, lead, `edit-${productId}`);
    const open = await openJobsOf(tenantId, "sync_rating");
    resumed.resolve();
    expect(await draining).toBe(0);
    expect(host.sent).toEqual([]);
    expect(await openJobsOf(tenantId, "sync_rating")).toEqual(open);
    expect(await receiptCounts(tenantId)).toEqual({ syncState: 0, log: 0 });

    expect(await sync.drainOutbox(tenantId)).toBe(open.length);
    expect(host.sent).toEqual([
      {
        operation: "set",
        key: "rating",
        value: JSON.stringify({ value: "1.0", scale_min: "1.0", scale_max: "5.0" }),
      },
      { operation: "set", key: "rating_count", value: "1" },
    ]);
    expect(await openJobsOf(tenantId, "sync_rating")).toEqual([]);
  });

  it.each([
    { pause: "the rating writer looks up its session", sentBeforeResume: [] },
    { pause: "its metafieldsDelete is in flight", sentBeforeResume: ["delete rating"] },
  ])(
    "drainOutbox sends nothing more for a product with no published review when the tenant is uninstalled and reinstalled while $pause",
    async ({ sentBeforeResume }) => {
      const tenantId = (await w.tenant()).id;
      const productId = "730007";
      const reviewId = await published(tenantId, productId, 3);
      await w.decide(
        tenantId,
        reviewId,
        { action: "unpublish", reason: "unrelated", evidence: { kind: "span", quote: "Review" } },
        lead,
        `unpublish-${productId}`,
      );
      const open = await openJobsOf(tenantId, "sync_rating");
      expect(open.length).toBeGreaterThan(0);
      let held = false;
      const paused = deferred();
      const resumed = deferred();
      async function holdOnce() {
        if (held) return;
        held = true;
        paused.resolve();
        await resumed.promise;
      }
      const host = recordingHost(sentBeforeResume.length > 0 ? holdOnce : noop);
      const { writeHostMetafields } = createHostGraphqlRatingAdapter({
        resolveShopSession: async () => {
          if (sentBeforeResume.length === 0) await holdOnce();
          return SHOP_SESSION;
        },
        fetchImpl: host.fetchImpl,
      }).toRatingSyncDeps();
      const written: unknown[] = [];
      const sync = createRatingSyncService({
        pool: app,
        clock: w.clock,
        core,
        writeHostMetafields: async (payload, options) => {
          const result = await writeHostMetafields(payload, options);
          written.push(result);
          return result;
        },
      });
      const sent = () => host.sent.map((mutation) => `${mutation.operation} ${mutation.key}`);

      const draining = sync.drainOutbox(tenantId);
      await paused.promise;
      await uninstall(tenantId);
      await reinstall(tenantId);
      resumed.resolve();
      expect(await draining).toBe(0);
      expect(sent()).toEqual(sentBeforeResume);
      expect(written).toEqual([false]);
      expect(await openJobsOf(tenantId, "sync_rating")).toEqual(open);
      expect(await receiptCounts(tenantId)).toEqual({ syncState: 0, log: 0 });

      expect(await sync.drainOutbox(tenantId)).toBe(open.length);
      expect(sent()).toEqual([...sentBeforeResume, "delete rating", "set rating_count"]);
      expect(written).toEqual([false, true]);
      expect(await openJobsOf(tenantId, "sync_rating")).toEqual([]);
    },
  );

  it("returns no checkout bundle row for a tenant that is unknown, uninstalled, asked to redact or redacted", async () => {
    const shopKey = "inactive-bundle.myshopify.com";
    const { tenantId } = await staticCheckoutShop(shopKey, "Shown while the shop is installed.");
    const bundleRows = async (id: string) => {
      const { rows } = await app.query(
        "select * from public.read_checkout_cro_bundle($1, 'cart', '{}')",
        [id],
      );
      return rows.length;
    };
    const shopifyBundleRows = async () => {
      const { rows } = await app.query(
        "select * from public.read_shopify_checkout_cro_bundle($1, 'cart', '{}')",
        [shopKey],
      );
      return rows.length;
    };
    const setFlags = (assignments: string) =>
      w.pool.query(`update tenant set ${assignments} where id = $1`, [tenantId]);
    const active = "uninstalled_at = null, redact_requested_at = null, redacted_at = null";

    expect(await bundleRows(tenantId)).toBe(1);
    expect(await shopifyBundleRows()).toBe(1);
    expect(await bundleRows("00000000-0000-4000-8000-000000000000")).toBe(0);
    for (const flag of ["uninstalled_at", "redact_requested_at", "redacted_at"]) {
      await setFlags(`${flag} = now()`);
      expect(await bundleRows(tenantId)).toBe(0);
      expect(await shopifyBundleRows()).toBe(0);
      await setFlags(active);
      expect(await bundleRows(tenantId)).toBe(1);
    }

    await w.pool.query(
      "update host_install set install_state = 'uninstalled' where tenant_id = $1",
      [tenantId],
    );
    expect(await bundleRows(tenantId)).toBe(1);
    expect(await shopifyBundleRows()).toBe(0);
    expect(await scopeOf(app)).toBe("");
  });

  it.each([
    "renderShopifyBlocks with entitlementsForSubscription",
    "renderShopifyBlocks with getEntitlementsInTx",
    "renderBlocks",
  ] as const)(
    "%s never shows a profile that was added with the uninstall while its read waited for the profile table",
    async (path) => {
      const shopKey = `snapshot-${path.length}.myshopify.com`;
      const addedHeading = "Heading added with the uninstall";
      const { tenantId, billing, request } = await staticCheckoutShop(
        shopKey,
        "Shown while the shop is installed.",
      );
      const fresh = new pg.Pool({
        connectionString: w.pool.options.connectionString,
        options: "-c role=reviews_app",
        max: 2,
      });
      const events: unknown[] = [];
      const cro = createCheckoutCroService({
        pool: fresh,
        clock: w.clock,
        core,
        tenantSecret: () => "c".repeat(64),
        onEvent: (event) => {
          events.push(event);
        },
        ...(path === "renderShopifyBlocks with getEntitlementsInTx"
          ? { getEntitlementsInTx: billing.entitlementsReadOnlyInTx }
          : { entitlementsForSubscription: billing.entitlementsForSubscription }),
      });

      const uninstalling = await w.pool.connect();
      try {
        await uninstalling.query("begin");
        await uninstalling.query("lock table tenant_profile_revision in access exclusive mode");
        const rendering =
          path === "renderBlocks"
            ? cro.renderBlocks(tenantId, request)
            : cro.renderShopifyBlocks(shopKey, request);
        await lockWait("relation", "%checkout_cro_bundle%");

        await uninstalling.query(
          `insert into tenant_profile_revision
             (tenant_id, version, profile, profile_sha256, approved_by_id, approved_by_role,
              created_at)
           select tenant_id, version + 1, $2::jsonb, 'added-with-the-uninstall', approved_by_id,
             approved_by_role, created_at
           from tenant_profile_revision where tenant_id = $1
           order by version desc limit 1`,
          [tenantId, JSON.stringify(staticCheckoutProfile(shopKey, addedHeading))],
        );
        await uninstalling.query(
          `update host_install set install_state = 'uninstalled', uninstalled_at = $2,
             updated_at = $2
           where tenant_id = $1`,
          [tenantId, w.clock.now()],
        );
        await uninstalling.query("update tenant set uninstalled_at = $2 where id = $1", [
          tenantId,
          w.clock.now(),
        ]);
        await uninstalling.query("commit");

        const rendered = await rendering;
        expect(JSON.stringify(rendered)).not.toContain(addedHeading);
        if (path === "renderBlocks") {
          expect(rendered).toMatchObject({ blocks: [], meta: { slot: request.slot } });
        } else {
          expect(rendered).toBeNull();
        }
      } finally {
        await uninstalling.query("rollback").catch(() => {});
        uninstalling.release();
        await fresh.end();
      }
      expect(events).toEqual([]);
    },
  );

  it.each([
    ["redacted", false],
    ["redacted and then reinstalled", true],
  ] as const)(
    "renderShopifyBlocks shows no erased quote and writes no store summary when the shop is %s while its fallback waits for a pool client",
    async (lifecycle, reinstalled) => {
      const shopKey = `pool-wait-${lifecycle.length}.myshopify.com`;
      const quoteBody = "Erased while the render waited for a client.";
      const { tenantId, reviewId, billing, request } = await staticCheckoutShop(shopKey, quoteBody);
      await w.pool.query("delete from store_rating_summary where tenant_id = $1", [tenantId]);
      const oneClient = new pg.Pool({
        connectionString: w.pool.options.connectionString,
        options: "-c role=reviews_app",
        max: 1,
      });
      const events: unknown[] = [];
      const cro = createCheckoutCroService({
        pool: oneClient,
        clock: w.clock,
        core,
        tenantSecret: () => "c".repeat(64),
        entitlementsForSubscription: billing.entitlementsForSubscription,
        onEvent: (event) => {
          events.push(event);
        },
      });
      let takingTheClient: Promise<pg.PoolClient> | undefined;
      oneClient.once("release", () => {
        takingTheClient = oneClient.connect();
      });

      try {
        const rendering = cro.renderShopifyBlocks(shopKey, request);
        const client = await vi.waitFor(() => {
          if (!takingTheClient) throw new Error("The bundle read has not released its client.");
          return takingTheClient;
        });
        try {
          await uninstall(tenantId);
          expect(await core.requestTenantRedaction(tenantId)).toBe(true);
          expect(await redactInBatchesOfOne(tenantId)).toBe(true);
          expect(await erasedBodies(reviewId)).toEqual([{ body: null }]);
          expect(await storeSummaryCount(tenantId)).toBe(0);
          if (reinstalled) await reinstall(tenantId);
        } finally {
          client.release();
        }

        const rendered = await rendering;
        expect(JSON.stringify(rendered)).not.toContain(quoteBody);
        expect(rendered).toBeNull();
      } finally {
        await oneClient.end();
      }
      expect(await storeSummaryCount(tenantId)).toBe(0);
      expect(events).toEqual([]);
    },
  );

  it("renderShopifyBlocks renders nothing when the subscription is cancelled and the profile is changed while its fallback waits for a pool client", async () => {
    const shopKey = "plan-wait.myshopify.com";
    const addedHeading = "Heading added with the cancellation";
    const { tenantId, billing, request } = await staticCheckoutShop(
      shopKey,
      "Shown while the plan allows checkout blocks.",
    );
    await w.pool.query("delete from store_rating_summary where tenant_id = $1", [tenantId]);
    const oneClient = new pg.Pool({
      connectionString: w.pool.options.connectionString,
      options: "-c role=reviews_app",
      max: 1,
    });
    const events: unknown[] = [];
    const cro = createCheckoutCroService({
      pool: oneClient,
      clock: w.clock,
      core,
      tenantSecret: () => "c".repeat(64),
      entitlementsForSubscription: billing.entitlementsForSubscription,
      onEvent: (event) => {
        events.push(event);
      },
    });
    let takingTheClient: Promise<pg.PoolClient> | undefined;
    oneClient.once("release", () => {
      takingTheClient = oneClient.connect();
    });

    try {
      const rendering = cro.renderShopifyBlocks(shopKey, request);
      const client = await vi.waitFor(() => {
        if (!takingTheClient) throw new Error("The bundle read has not released its client.");
        return takingTheClient;
      });
      try {
        const changed = staticCheckoutProfile(shopKey, addedHeading);
        await w.core.applyProfile(
          tenantId,
          changed,
          await w.core.planProfile(tenantId, changed),
          lead,
        );
        await billing.recordSubscriptionUpdate(tenantId, {
          planTier: "scale",
          status: "cancelled",
        });
        const { entitlements } = await billing.getSubscription(tenantId);
        expect(entitlements.capabilities.checkoutCro).toBe(false);
      } finally {
        client.release();
      }

      const rendered = await rendering;
      expect(JSON.stringify(rendered)).not.toContain(addedHeading);
      expect(rendered).toEqual({ blocks: [], meta: { slot: request.slot, renderMs: 0 } });
    } finally {
      await oneClient.end();
    }
    expect(await storeSummaryCount(tenantId)).toBe(0);
    expect(events).toEqual([]);
  });

  it.each(["getEntitlements", "getEntitlementsInTx", "entitlementsForSubscription"] as const)(
    "renderBlocks renders the same blocks for a tenant id in upper case with %s",
    async (hook) => {
      const shopKey = `upper-${hook.toLowerCase()}.myshopify.com`;
      const quoteBody = "Rendered for either spelling of the tenant id.";
      const { tenantId, billing, request } = await staticCheckoutShop(shopKey, quoteBody);
      const events: { tenant_id: string }[] = [];
      const cro = createCheckoutCroService({
        pool: app,
        clock: w.clock,
        core,
        tenantSecret: () => "c".repeat(64),
        onEvent: (event) => {
          events.push(event);
        },
        ...(hook === "getEntitlements"
          ? {
              getEntitlements: async (id: string) =>
                (await billing.getSubscription(id)).entitlements,
            }
          : hook === "getEntitlementsInTx"
            ? { getEntitlementsInTx: billing.entitlementsReadOnlyInTx }
            : { entitlementsForSubscription: billing.entitlementsForSubscription }),
      });

      expect(tenantId.toUpperCase()).not.toBe(tenantId);
      const lower = await cro.renderBlocks(tenantId, request);
      const upper = await cro.renderBlocks(tenantId.toUpperCase(), request);
      expect(JSON.stringify(lower.blocks)).toContain(quoteBody);
      expect(upper.blocks).toEqual(lower.blocks);
      expect(events.map((event) => event.tenant_id)).toEqual([tenantId, tenantId]);
    },
  );

  it.each([
    ["renderBlocks", "redacted"],
    ["renderBlocks", "redacted and then reinstalled"],
    ["renderShopifyBlocks", "redacted"],
    ["renderShopifyBlocks", "redacted and then reinstalled"],
  ] as const)(
    "%s holds up an uninstall that starts while its fallback waits for the summary's lock, and no store summary is left once the shop is %s",
    async (method, lifecycle) => {
      const shopKey = `summary-wait-${method.toLowerCase()}-${lifecycle.length}.myshopify.com`;
      const { tenantId, billing, request } = await staticCheckoutShop(shopKey, null);
      expect(await storeSummaryCount(tenantId)).toBe(0);
      const events: unknown[] = [];
      const cro = createCheckoutCroService({
        pool: app,
        clock: w.clock,
        core,
        tenantSecret: () => "c".repeat(64),
        entitlementsForSubscription: billing.entitlementsForSubscription,
        onEvent: (event) => {
          events.push(event);
        },
      });

      const holder = await w.pool.connect();
      try {
        await holder.query("begin");
        await holder.query(
          "select pg_advisory_xact_lock(hashtextextended($1::text || ':store_rating_summary', 0))",
          [tenantId],
        );
        const rendering =
          method === "renderBlocks"
            ? cro.renderBlocks(tenantId, request)
            : cro.renderShopifyBlocks(shopKey, request);
        await lockWait("advisory", "%:store_rating_summary%");

        const redacting = (async () => {
          await uninstall(tenantId);
          expect(await core.requestTenantRedaction(tenantId)).toBe(true);
          expect(await redactInBatchesOfOne(tenantId)).toBe(true);
          if (lifecycle === "redacted and then reinstalled") await reinstall(tenantId);
        })();
        try {
          await lockWait("transactionid", "update host_install set install_state%");
          await holder.query("commit");

          const rendered = await rendering;
          expect(rendered?.blocks.length).toBeGreaterThan(0);
          expect(events).toHaveLength(1);
        } finally {
          await holder.query("rollback").catch(() => {});
          await redacting;
        }
        expect(await redactedAt(tenantId)).toEqual(
          lifecycle === "redacted" ? expect.any(Date) : null,
        );
      } finally {
        holder.release();
      }
      expect(await storeSummaryCount(tenantId)).toBe(0);
    },
  );

  it("completes a render, an import and an uninstall that meet on the tenant row and the summary's lock, with no deadlock", async () => {
    const shopKey = "lock-order.myshopify.com";
    const { tenantId, billing, request } = await staticCheckoutShop(shopKey, null);
    const cro = createCheckoutCroService({
      pool: app,
      clock: w.clock,
      core,
      tenantSecret: () => "c".repeat(64),
      entitlementsForSubscription: billing.entitlementsForSubscription,
    });
    const importer = createImportService({
      pool: app,
      clock: w.clock,
      keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
      core,
      resolveProductId: ({ productId }) => productId,
    });

    const holder = await w.pool.connect();
    try {
      await holder.query("begin");
      await holder.query(
        "select pg_advisory_xact_lock(hashtextextended($1::text || ':store_rating_summary', 0))",
        [tenantId],
      );
      const rendering = cro.renderShopifyBlocks(shopKey, request).then(() => "render");
      await lockWait("advisory", "%:store_rating_summary%");
      const importing = importer
        .importNormalizedRows(tenantId, {
          source: "import_judgeme",
          fileHash: "lock-order-import",
          rows: [
            {
              source: "import_judgeme",
              sourceId: "lock-order-1",
              subjectKind: "product",
              productId: "lock-order-sku",
              productHandle: null,
              sku: null,
              title: "Imported",
              body: "Imported review: sturdy, well packed and exactly as described.",
              rating: 5,
              submittedAt: new Date("2026-11-01T00:00:00.000Z"),
              authorName: "Importer",
              authorEmail: "importer-lock-order@example.com",
              sourceStatus: "published",
              replyBody: null,
              replyDate: null,
              replyIsPublic: true,
              imageUrls: [],
              vendorVerifiedClaim: false,
            },
          ],
        })
        .then(() => "import");
      await lockWait("advisory", "%:store_rating_summary%", 2);
      const uninstalling = w.pool
        .query("update tenant set uninstalled_at = $2 where id = $1", [tenantId, w.clock.now()])
        .then(() => "uninstalled");
      const all = Promise.all([rendering, importing, uninstalling]);
      all.catch(noop);
      await lockWait("transactionid", "update tenant set uninstalled_at%");
      await holder.query("commit");

      expect(await all).toEqual(["render", "import", "uninstalled"]);
    } finally {
      await holder.query("rollback").catch(() => {});
      holder.release();
    }
  });

  describe("tenant scope of the one-statement functions", () => {
    const shopA = "scope-a.myshopify.com";
    const shopB = "scope-b.myshopify.com";
    let a: string;
    let b: string;

    const targetOf = (call: (typeof TENANT_SCOPED_CALLS)[number], tenantId: string) =>
      call.by === "tenant" ? tenantId : tenantId === a ? shopA : shopB;

    beforeAll(async () => {
      a = (await w.tenant(shopA)).id;
      b = (await w.tenant(shopB)).id;
      await installShopify(a, shopA);
      await installShopify(b, shopB);
      await published(a, "scope-sku", 5);
      await published(b, "scope-sku", 1);
    });

    it("keeps the caller's tenant when called for that tenant inside its transaction", async () => {
      await withTenantTransaction(app, a, async (db) => {
        for (const call of TENANT_SCOPED_CALLS) {
          await db.query(call.sql, [targetOf(call, a)]);
          expect(await scopeOf(db), call.name).toBe(a);
        }
        const page = await db.query<{ reviews: unknown[] }>(
          "select reviews from public.fetch_product_page_bundle($1, 'scope-sku', null, null, 5)",
          [a],
        );
        expect(page.rows[0]?.reviews).toHaveLength(1);
        expect((await db.query("select 1 from review")).rowCount).toBe(1);
      });
    });

    it("refuses another tenant, a null tenant and another tenant's shop, and keeps the caller's tenant", async () => {
      await withTenantTransaction(app, a, async (db) => {
        for (const call of TENANT_SCOPED_CALLS) {
          const wrongTargets = call.by === "tenant" ? [b, null] : [shopB];
          for (const target of wrongTargets) {
            const label = `${call.name} for ${target ?? "null"}`;
            await db.query("savepoint wrong_tenant");
            await expect(db.query(call.sql, [target]), label).rejects.toMatchObject({
              code: "42501",
              message: "tenant_scope_mismatch",
            });
            await db.query("rollback to savepoint wrong_tenant");
            expect(await scopeOf(db), label).toBe(a);
          }
        }
        const mine = await db.query<{ tenantId: string }>(
          `select distinct tenant_id as "tenantId" from review`,
        );
        expect(mine.rows).toEqual([{ tenantId: a }]);
      });
      const written = await w.pool.query(
        "select 1 from checkout_cro_exposure where tenant_id = $1",
        [b],
      );
      expect(written.rows).toEqual([]);
    });

    it("leaves an unscoped transaction unscoped after every call", async () => {
      const client = await app.connect();
      try {
        await client.query("begin");
        for (const call of TENANT_SCOPED_CALLS) {
          await client.query(call.sql, [targetOf(call, a)]);
          expect(await scopeOf(client), call.name).toBe("");
          expect((await client.query("select 1 from review")).rows, call.name).toEqual([]);
        }
        const page = await client.query<{ reviews: unknown[] }>(
          "select reviews from public.fetch_product_page_bundle($1, 'scope-sku', null, null, 5)",
          [a],
        );
        expect(page.rows[0]?.reviews).toHaveLength(1);
        expect(await scopeOf(client)).toBe("");
        const notInstalled = await client.query(
          "select * from public.read_shopify_checkout_cro_bundle($1, 'scope-cart', '{}')",
          ["scope-not-installed.myshopify.com"],
        );
        expect(notInstalled.rows).toEqual([]);
        expect(await scopeOf(client)).toBe("");
        expect((await client.query("select 1 from review")).rows).toEqual([]);
        await client.query("commit");
      } finally {
        await client.query("rollback").catch(() => {});
        client.release();
      }
      const stored = await w.pool.query<{ tenantId: string; variantKey: string }>(
        `select tenant_id as "tenantId", variant_key as "variantKey" from checkout_cro_exposure
         where experiment_id = 'scope-exp'`,
      );
      expect(stored.rows).toEqual([{ tenantId: a, variantKey: "v1" }]);
    });

    it("retains no tenant on one reused autocommit connection across alternating tenants", async () => {
      const one = new pg.Pool({
        connectionString: w.pool.options.connectionString,
        options: "-c role=reviews_app",
        max: 1,
      });
      try {
        for (let round = 0; round < 4; round++) {
          const tenantId = round % 2 === 0 ? a : b;
          for (const call of TENANT_SCOPED_CALLS) {
            await one.query(call.sql, [targetOf(call, tenantId)]);
            expect(await scopeOf(one), call.name).toBe("");
            expect((await one.query("select 1 from review")).rows, call.name).toEqual([]);
          }
          const page = await one.query<{ reviews: { rating: number }[] }>(
            "select reviews from public.fetch_product_page_bundle($1, 'scope-sku', null, null, 5)",
            [tenantId],
          );
          expect(page.rows[0]?.reviews.map((review) => review.rating)).toEqual([
            tenantId === a ? 5 : 1,
          ]);
        }
      } finally {
        await one.end();
      }
    });
  });

  it("completes overlapping bulk publishes of existing and new products without a deadlock", async () => {
    const tenantId = (await w.tenant()).id;
    const template = await published(tenantId, "lock-b", 4);
    await published(tenantId, "lock-z", 4);
    const sessions = new pg.Pool({
      connectionString: w.pool.options.connectionString,
      options: "-c role=reviews_app",
      max: 4,
    });
    const open = async () => {
      const client = await sessions.connect();
      const { rows } = await client.query<{ pid: number }>("select pg_backend_pid() as pid");
      await client.query("begin");
      await client.query("select set_config('app.tenant_id', $1, true)", [tenantId]);
      return { client, pid: rows[0]?.pid ?? 0 };
    };
    const publishIn = (client: pg.PoolClient, productIds: readonly string[]) =>
      client.query(
        `insert into review
           (tenant_id, subject_kind, product_id, source, collection_method,
            app_verification_status, verification_method, state, current_revision,
            published_revision, published_rating, submitted_at, published_at, created_at,
            updated_at)
         select r.tenant_id, r.subject_kind, p.product_id, r.source, r.collection_method,
           r.app_verification_status, r.verification_method, 'published', 1, 1, 4,
           r.submitted_at, r.submitted_at, r.created_at, r.updated_at
         from review r
         cross join unnest($2::text[]) as p (product_id)
         where r.id = $1`,
        [template, productIds],
      );

    const holder = await open();
    const firstBulk = await open();
    const firstOfA = await open();
    const secondBulk = await open();
    try {
      await publishIn(holder.client, ["lock-z"]);

      const first = commitAfter(
        firstBulk.client,
        publishIn(firstBulk.client, ["lock-a", "lock-b", "lock-z"]),
      );
      expect(await settledOrBlocked(first, firstBulk.pid)).toBe("blocked");
      const single = commitAfter(firstOfA.client, publishIn(firstOfA.client, ["lock-a"]));
      await settledOrBlocked(single, firstOfA.pid);
      const second = commitAfter(
        secondBulk.client,
        publishIn(secondBulk.client, ["lock-a", "lock-b"]),
      );
      await settledOrBlocked(second, secondBulk.pid);
      await holder.client.query("commit");

      expect(await Promise.allSettled([first, single, second])).toEqual([
        { status: "fulfilled", value: undefined },
        { status: "fulfilled", value: undefined },
        { status: "fulfilled", value: undefined },
      ]);
    } finally {
      for (const session of [holder, firstBulk, firstOfA, secondBulk]) {
        await session.client.query("rollback").catch(() => {});
        session.client.release();
      }
      await sessions.end();
    }

    const counts = await w.pool.query<{ productId: string; publishedCount: number }>(
      `select product_id as "productId", published_count as "publishedCount"
       from product_rating_summary where tenant_id = $1 order by product_id`,
      [tenantId],
    );
    expect(counts.rows).toEqual([
      { productId: "lock-a", publishedCount: 3 },
      { productId: "lock-b", publishedCount: 3 },
      { productId: "lock-z", publishedCount: 3 },
    ]);
    await expectNoDrift();
  });

  it("takes no lock and writes nothing for an update that changes no count", async () => {
    const tenantId = (await w.tenant()).id;
    const reviewId = await published(tenantId, "untouched", 5);
    const client = await w.pool.connect();
    try {
      await client.query("begin");
      const before = await client.query<{ updatedAt: Date }>(
        `select updated_at as "updatedAt" from product_rating_summary where tenant_id = $1`,
        [tenantId],
      );
      await client.query("update review set language = 'en' where id = $1", [reviewId]);
      const locks = await client.query(
        "select 1 from pg_locks where pid = pg_backend_pid() and locktype = 'advisory'",
      );
      expect(locks.rows).toEqual([]);
      const after = await client.query<{ updatedAt: Date; xmax: string }>(
        `select updated_at as "updatedAt", xmax::text from product_rating_summary
         where tenant_id = $1`,
        [tenantId],
      );
      expect(after.rows).toEqual([{ updatedAt: before.rows[0]?.updatedAt, xmax: "0" }]);
    } finally {
      await client.query("rollback").catch(() => {});
      client.release();
    }
  });

  it("keeps the owner's sync receipt from a share target, and hides a product once its last review is unpublished", async () => {
    const policies = await w.pool.query<{ name: string; forced: boolean }>(
      `select p.polname as name, c.relforcerowsecurity as forced
       from pg_policy p join pg_class c on c.oid = p.polrelid
       where c.oid = 'public.product_rating_sync_state'::regclass`,
    );
    expect(policies.rows).toEqual([
      { name: "product_rating_sync_state_tenant_isolation", forced: true },
    ]);
    const receiptColumns = await w.pool.query(
      `select 1 from information_schema.columns
       where table_schema = 'public' and table_name = 'product_rating_summary'
         and column_name in ('synced_value', 'synced_at')`,
    );
    expect(receiptColumns.rows).toEqual([]);

    const owner = (await w.tenant()).id;
    const target = (await w.tenant()).id;
    const reviewId = await published(owner, "synced-sku", 5);
    await groups.upsertGroup(owner, { groupKey: "synced", scope: "sister_storefront", title: "S" });
    await groups.addMembers(owner, "synced", [{ productId: "synced-sku" }]);
    const share = await groups.grantShare(owner, {
      groupKey: "synced",
      targetTenantId: target,
      targetProductId: "target-synced-sku",
    });
    await groups.acceptShare(target, share.id);
    const sync = createRatingSyncService({
      pool: app,
      clock: w.clock,
      core,
      writeHostMetafields: () => Promise.resolve(),
    });
    await sync.syncProductRating(owner, "synced-sku");

    const receiptsSeenBy = (tenantId: string) =>
      withTenantTransaction(app, tenantId, async (db) => {
        const { rows } = await db.query<{ productId: string; syncedValue: string | null }>(
          `select product_id as "productId", synced_value as "syncedValue"
           from product_rating_sync_state`,
        );
        return rows;
      });
    const ownerCountsSeenBy = (tenantId: string) =>
      withTenantTransaction(app, tenantId, async (db) => {
        const { rows } = await db.query<{ productId: string; publishedCount: number }>(
          `select product_id as "productId", published_count as "publishedCount"
           from product_rating_summary where tenant_id = $1`,
          [owner],
        );
        return rows;
      });

    expect(await receiptsSeenBy(owner)).toEqual([
      { productId: "synced-sku", syncedValue: expect.stringContaining('"5.0"') },
    ]);
    expect(await receiptsSeenBy(target)).toEqual([]);
    expect(await ownerCountsSeenBy(target)).toEqual([
      { productId: "synced-sku", publishedCount: 1 },
    ]);

    await w.decide(
      owner,
      reviewId,
      { action: "unpublish", reason: "unrelated", evidence: { kind: "span", quote: "Review" } },
      lead,
      "unpublish-synced",
    );
    expect(await ownerCountsSeenBy(target)).toEqual([]);
    expect(await ownerCountsSeenBy(owner)).toEqual([
      { productId: "synced-sku", publishedCount: 0 },
    ]);
    expect(await receiptsSeenBy(target)).toEqual([]);
  });

  it("refuses a published review without a rating", async () => {
    const tenantId = (await w.tenant()).id;
    const template = await published(tenantId, "rated", 4);
    const { reviewId } = await submit(tenantId, "rated", 3);
    await expect(
      w.pool.query(
        `update review set state = 'published', published_revision = current_revision,
           published_at = now()
         where id = $1`,
        [reviewId],
      ),
    ).rejects.toMatchObject({ code: "23514", constraint: "review_published_rating_present" });
    await expect(
      w.pool.query(
        `insert into review
           (tenant_id, subject_kind, product_id, source, collection_method,
            app_verification_status, verification_method, state, current_revision,
            published_revision, published_rating, submitted_at, published_at, created_at,
            updated_at)
         select tenant_id, subject_kind, product_id, source, collection_method,
           app_verification_status, verification_method, 'published', 1, 1, null,
           submitted_at, submitted_at, created_at, updated_at
         from review where id = $1`,
        [template],
      ),
    ).rejects.toMatchObject({ code: "23514", constraint: "review_published_rating_present" });
    await expect(
      w.pool.query("update review set published_rating = null where id = $1", [template]),
    ).rejects.toMatchObject({ code: "23514", constraint: "review_published_rating_present" });
    await expectNoDrift();
  });

  it("repairs a published review without a rating on upgrade, moves sync receipts, and stops on a review it cannot repair", async () => {
    const adminUrl = inject("pgAdminUrl");
    const name = `prs_upgrade_${process.pid}_${Date.now()}`;
    const before0026 = mkdtempSync(join(tmpdir(), "migrations-before-0026-"));
    cpSync(MIGRATIONS_DIR, before0026, {
      recursive: true,
      filter: (source) => !source.endsWith(".sql") || basename(source) < MIGRATION_0026,
    });
    const admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`create database ${name}`);
    const url = new URL(adminUrl);
    url.pathname = `/${name}`;
    const upgrade = new pg.Pool({ connectionString: url.toString(), max: 1 });
    let dropping = false;
    upgrade.on("error", (err: Error & { code?: string }) => {
      // `drop database ... with (force)` can terminate closing idle clients with 57P01.
      if (dropping && err.code === "57P01") return;
      throw err;
    });
    try {
      await migrate(upgrade, before0026);
      const tenant = await upgrade.query<{ id: string }>(
        `insert into tenant (host, shop_key, public_key, created_at)
         values ('shopify', 'legacy.myshopify.com', 'pk_legacy', now())
         returning id`,
      );
      const tenantId = tenant.rows[0]?.id;
      const legacyReview = (productId: string) =>
        upgrade.query<{ id: string }>(
          `insert into review
             (tenant_id, subject_kind, product_id, source, collection_method,
              app_verification_status, verification_method, state, current_revision,
              published_revision, published_rating, submitted_at, published_at, created_at,
              updated_at)
           values ($1, 'product', $2, 'onsite', 'unsolicited', 'unverified', 'none', 'published',
             1, 1, null, now(), now(), now(), now())
           returning id`,
          [tenantId, productId],
        );
      const repairable = (await legacyReview("legacy-sku")).rows[0]?.id;
      await upgrade.query(
        `insert into review_revision
           (tenant_id, review_id, n, title, body, rating, body_hash, submitted_at)
         values ($1, $2, 1, 'Legacy', 'Written before published_rating existed.', 4, 'hash', now())`,
        [tenantId, repairable],
      );
      const unrepairable = (await legacyReview("legacy-sku")).rows[0]?.id;
      await upgrade.query(
        `insert into product_rating_summary
           (tenant_id, product_id, average, count, histogram, computed_at, synced_value, synced_at)
         values ($1, 'legacy-sku', 4.000, 1, '{0,0,0,1,0}', now(), 'legacy-receipt',
           '2026-11-30T00:00:00Z')`,
        [tenantId],
      );

      await expect(migrate(upgrade)).rejects.toThrow(
        /^1 published review rows have no published_rating between 1 and 5/,
      );
      const unchanged = await upgrade.query(
        "select to_regclass('public.product_rating_sync_state') as moved",
      );
      expect(unchanged.rows).toEqual([{ moved: null }]);

      await upgrade.query(
        "update review set state = 'unpublished', published_revision = null where id = $1",
        [unrepairable],
      );
      expect((await migrate(upgrade)).applied.slice(0, 2)).toEqual([
        MIGRATION_0026,
        MIGRATION_0027,
      ]);

      const repaired = await upgrade.query<{ publishedRating: number }>(
        `select published_rating as "publishedRating" from review where id = $1`,
        [repairable],
      );
      expect(repaired.rows).toEqual([{ publishedRating: 4 }]);
      const summary = await upgrade.query<{ publishedCount: number; histogram: number[] }>(
        `select published_count as "publishedCount", histogram from product_rating_summary
         where tenant_id = $1 and product_id = 'legacy-sku'`,
        [tenantId],
      );
      expect(summary.rows).toEqual([{ publishedCount: 1, histogram: [0, 0, 0, 1, 0] }]);
      const receipt = await upgrade.query<{ syncedValue: string; syncedAt: Date }>(
        `select synced_value as "syncedValue", synced_at as "syncedAt"
         from product_rating_sync_state where tenant_id = $1 and product_id = 'legacy-sku'`,
        [tenantId],
      );
      expect(receipt.rows).toEqual([
        { syncedValue: "legacy-receipt", syncedAt: new Date("2026-11-30T00:00:00Z") },
      ]);
    } finally {
      dropping = true;
      await upgrade.end();
      await admin.query(`drop database if exists ${name} with (force)`);
      await admin.end();
      rmSync(before0026, { recursive: true, force: true });
    }
  });
});
