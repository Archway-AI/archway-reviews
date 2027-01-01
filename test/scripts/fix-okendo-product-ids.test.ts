import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { NormalizedImportRow } from "../../src/domain/import-key.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createImportService } from "../../src/service/importers.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createWorld, type World } from "../support/world.ts";

const SCRIPT = readFileSync(
  new URL("../../scripts/fix-okendo-product-ids.sql", import.meta.url),
  "utf8",
);

/** Rows the way an import before the fix left them: the importer stores the ID it is given. */
function row(productId: string, extra: Partial<NormalizedImportRow> = {}): NormalizedImportRow {
  return {
    source: "import_okendo",
    sourceId: null,
    subjectKind: "product",
    productId,
    productHandle: null,
    sku: null,
    title: null,
    body: `A made-up review of ${productId} with rating ${extra.rating ?? 5}.`,
    rating: 5,
    submittedAt: new Date("2026-09-01T12:00:00Z"),
    authorName: "Rae",
    authorEmail: null,
    sourceStatus: "published",
    replyBody: null,
    replyDate: null,
    replyIsPublic: true,
    imageUrls: [],
    vendorVerifiedClaim: false,
    ...extra,
  };
}

async function run(pool: pg.Pool, tenantId: string | null, apply: boolean) {
  const client = await pool.connect();
  try {
    if (tenantId !== null)
      await client.query("select set_config('app.workspace_id', $1, false)", [tenantId]);
    if (apply) await client.query("set reviews.apply = 'on'");
    const results = (await client.query(SCRIPT)) as unknown as pg.QueryResult<{
      table: string;
      rows: string;
    }>[];
    const counts = results.find((result) => result.fields[0]?.name === "table")!.rows;
    return Object.fromEntries(counts.map((count) => [count.table, Number(count.rows)]));
  } finally {
    client.release(true);
  }
}

describe("scripts/fix-okendo-product-ids.sql", () => {
  let w: World;
  let appPool: pg.Pool;
  let tenantId: string;
  let otherTenantId: string;

  beforeAll(async () => {
    w = await createWorld();
    appPool = await reviewsAppPool(w.pool);
    tenantId = (await w.liveTenant()).id;
    otherTenantId = (await w.liveTenant()).id;
    const importer = createImportService({
      pool: w.pool,
      clock: w.clock,
      keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
      core: w.core,
      resolveProductId: ({ productId }) => productId,
    });
    await importer.importNormalizedRows(tenantId, {
      source: "import_okendo",
      fileHash: "mine",
      rows: [
        // Product 500 is stored under both forms, product 600 only under the prefixed one.
        row("shopify-500", { rating: 5 }),
        row("shopify-500", { rating: 3 }),
        row("500", { rating: 4 }),
        row("shopify-600", { rating: 2 }),
        row("shopify-700", { sourceStatus: "pending" }),
        row("shopify-800", { sourceStatus: "pending" }),
      ],
    });
    await importer.importNormalizedRows(tenantId, {
      source: "import_judgeme",
      fileHash: "mine-judgeme",
      rows: [
        row("shopify-500", { source: "import_judgeme", rating: 1 }),
        row("shopify-800", { source: "import_judgeme", sourceStatus: "pending", rating: 2 }),
      ],
    });
    await importer.importNormalizedRows(otherTenantId, {
      source: "import_okendo",
      fileHash: "theirs",
      rows: [row("shopify-500"), row("shopify-600")],
    });

    // The other store holds the same products, so a statement without its store filter shows.
    for (const tenant of [tenantId, otherTenantId]) {
      const group = await w.pool.query<{ id: string }>(
        `insert into product_review_group (tenant_id, group_key, scope, title, created_at, updated_at)
         values ($1, 'family', 'sku_family', 'Family', now(), now()) returning id`,
        [tenant],
      );
      await w.pool.query(
        `insert into product_review_group_member (tenant_id, group_id, product_id, created_at)
         select $1, $2, unnest(array['shopify-500', '500', 'shopify-600']), now()`,
        [tenant, group.rows[0]!.id],
      );
      await w.pool.query(
        `insert into product_question (tenant_id, product_id, body, state, submitted_at)
         values ($1, 'shopify-600', 'Does it stack?', 'pending', now())`,
        [tenant],
      );
      await w.pool.query(
        `insert into product_ai_summary (tenant_id, product_id, source_review_count, min_rating_seen,
           max_rating_seen, positive_themes, critical_themes, summary_text, model_id, input_hash,
           generated_at)
         select $1, product_id, 3, 2, 5, '["sturdy"]', '["small"]', text, 'model', 'hash', now()
         from (values ('shopify-500', 'old'), ('500', 'plain'), ('shopify-600', 'moves'),
           ('shopify-800', 'mixed')) as s(product_id, text)`,
        [tenant],
      );
    }
  });

  afterAll(async () => {
    await appPool.end();
    await w.close();
  });

  async function stored(tenant: string) {
    const rows = async (sql: string) => (await w.pool.query(sql, [tenant])).rows;
    return {
      reviews: await rows(
        `select product_id, source, state, updated_at from review where tenant_id = $1
         order by product_id, source, published_rating`,
      ),
      summaries: await rows(
        `select product_id, published_count, rating_sum, histogram from product_rating_summary
         where tenant_id = $1 order by product_id`,
      ),
      waitingJobs: await rows(
        `select distinct product_id, payload ->> 'productId' as payload_id,
           (select string_agg(k, ',') from jsonb_array_elements_text(payload -> 'surrogateKeys') k
            where k like 'product:%') as purged
         from outbox where tenant_id = $1 and done_at is null order by 1, 2, 3`,
      ),
      members: await rows(
        "select product_id from product_review_group_member where tenant_id = $1 order by 1",
      ),
      questions: await rows("select product_id from product_question where tenant_id = $1"),
      aiSummaries: await rows(
        "select product_id, summary_text from product_ai_summary where tenant_id = $1 order by 1",
      ),
    };
  }

  const prefixedReviews = {
    review: 5,
    product_rating_summary: 2,
    "outbox (waiting jobs)": 12,
    "outbox (of these, jobs that write to the shop)": 6,
    "products these jobs write": 2,
    product_question: 1,
    product_ai_summary: 3,
    product_review_group_member: 2,
    "product_review_group_share (not changed)": 0,
  };

  it("only counts in a dry run", async () => {
    const before = await stored(tenantId);

    expect(await run(w.pool, tenantId, false)).toEqual(prefixedReviews);
    expect(await stored(tenantId)).toEqual(before);
  });

  it("stores the plain number, adds up both forms and leaves other rows alone", async () => {
    const before = await stored(tenantId);
    const others = await stored(otherTenantId);

    expect(await run(w.pool, tenantId, true)).toEqual(prefixedReviews);

    const after = await stored(tenantId);
    expect(after.reviews.map((r) => [r.product_id, r.source])).toEqual([
      ["500", "import_okendo"],
      ["500", "import_okendo"],
      ["500", "import_okendo"],
      ["600", "import_okendo"],
      ["700", "import_okendo"],
      ["800", "import_okendo"],
      ["shopify-500", "import_judgeme"],
      ["shopify-800", "import_judgeme"],
    ]);
    expect(after.reviews.map((r) => r.updated_at)).toEqual(
      expect.arrayContaining(before.reviews.map((r) => r.updated_at)),
    );
    expect(after.summaries).toEqual([
      { product_id: "500", published_count: 3, rating_sum: 12, histogram: [0, 0, 1, 1, 1] },
      { product_id: "600", published_count: 1, rating_sum: 2, histogram: [0, 1, 0, 0, 0] },
      // Still counts the Judge.me review, which keeps its ID.
      { product_id: "shopify-500", published_count: 1, rating_sum: 1, histogram: [1, 0, 0, 0, 0] },
    ]);
    expect(after.waitingJobs.filter((job) => job.purged !== null)).toEqual([
      { product_id: "500", payload_id: "500", purged: "product:500" },
      { product_id: "600", payload_id: "600", purged: "product:600" },
      { product_id: "shopify-500", payload_id: "shopify-500", purged: "product:shopify-500" },
    ]);
    expect(after.waitingJobs.every((job) => job.product_id === job.payload_id)).toBe(true);
    expect(after.members).toEqual([{ product_id: "500" }, { product_id: "600" }]);
    expect(after.questions).toEqual([{ product_id: "600" }]);
    // One text per product, and none that erasing one of its reviews would leave behind.
    expect(after.aiSummaries).toEqual([
      { product_id: "500", summary_text: "plain" },
      { product_id: "600", summary_text: "moves" },
    ]);
    expect(await stored(otherTenantId)).toEqual(others);
  });

  it("finds nothing the second time", async () => {
    const before = await stored(tenantId);

    const counts = await run(w.pool, tenantId, true);

    expect(Object.values(counts).every((count) => count === 0)).toBe(true);
    expect(await stored(tenantId)).toEqual(before);
  });

  it("waits for a running import, also when the store ID is typed in capitals", async () => {
    const importing = await w.pool.connect();
    try {
      await importing.query("begin");
      await importing.query(
        "select pg_advisory_xact_lock(hashtextextended($1::text || ':import', 0))",
        [tenantId],
      );
      let finished = false;
      const running = run(w.pool, tenantId.toUpperCase(), false).then(() => {
        finished = true;
      });
      await vi.waitFor(async () => {
        const { rows } = await w.pool.query(
          `select 1 from pg_locks l join pg_database d on d.oid = l.database
           where l.locktype = 'advisory' and not l.granted and d.datname = current_database()`,
        );
        expect(rows).toHaveLength(1);
      });
      expect(finished).toBe(false);
      await importing.query("commit");
      await running;
    } finally {
      importing.release(true);
    }
  });

  it("works under row level security, as the application role", async () => {
    expect(await run(appPool, otherTenantId, true)).toMatchObject({ review: 2 });

    const after = await stored(otherTenantId);
    expect(after.reviews.map((r) => r.product_id)).toEqual(["500", "600"]);
    expect(after.summaries.map((s) => s.product_id)).toEqual(["500", "600"]);
    expect(after.members).toEqual([{ product_id: "500" }, { product_id: "600" }]);
  });

  it("refuses to run without a store, or for a store that does not exist", async () => {
    await expect(run(w.pool, null, false)).rejects.toThrow(/app\.workspace_id|uuid/);
    await expect(run(w.pool, randomUUID(), false)).rejects.toThrow("No store has the ID");
  });
});
