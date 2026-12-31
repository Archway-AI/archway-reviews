// Migration 0038: the filtered public reads run on indexes under FORCE row level security. Each
// case captures the exact statement the store layer sends, then runs EXPLAIN ANALYZE on it as the
// RLS-bound `reviews_app` role in a tenant-scoped transaction.
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  NO_FILTERS,
  searchTerms,
  type ReviewFilters,
  type ReviewSort,
} from "../../src/domain/review-query.ts";
import type { Db } from "../../src/store/db.ts";
import {
  countPublishedReviews,
  productRatings,
  queryPublishedReviews,
  type ReviewSubject,
} from "../../src/store/public.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createWorld, type World } from "../support/world.ts";

const BULK_REVIEWS = 30_000;

interface PlanNode {
  readonly "Node Type": string;
  readonly "Index Name"?: string;
  readonly "Relation Name"?: string;
  readonly "Actual Loops": number;
  readonly Plans?: readonly PlanNode[];
}

function executedNodes(node: PlanNode | undefined): PlanNode[] {
  if (!node || node["Actual Loops"] === 0) return [];
  return [node, ...(node.Plans ?? []).flatMap(executedNodes)];
}

const seqScans = (nodes: PlanNode[]) =>
  nodes
    .filter((node) => node["Node Type"] === "Seq Scan")
    .map((node) => node["Relation Name"])
    .filter((name) => name === "review" || name === "review_revision");
const indexes = (nodes: PlanNode[]) =>
  nodes.flatMap((node) => (node["Index Name"] ? [node["Index Name"]] : []));

type Capture = { text: string; values: unknown[] };

/** Records the statements `run` sends and answers each with no rows. */
async function capture(run: (db: Pick<Db, "query">) => Promise<unknown>): Promise<Capture[]> {
  const seen: Capture[] = [];
  const db = {
    query: async (text: string, values?: unknown[]) => {
      seen.push({ text, values: values ?? [] });
      return { rows: [], rowCount: 0 };
    },
  } as unknown as Pick<Db, "query">;
  await run(db);
  return seen;
}

describe("W1-B filtered read indexes over PostgreSQL (migration 0038)", () => {
  let w: World;
  let app: pg.Pool;
  let tenantId: string;

  async function plan(statement: Capture): Promise<PlanNode[]> {
    const client = await app.connect();
    try {
      await client.query("begin");
      await client.query("select set_config('app.workspace_id', $1, true)", [tenantId]);
      const { rows } = await client.query<{ "QUERY PLAN": { Plan: PlanNode }[] }>(
        `explain (analyze, format json) ${statement.text}`,
        statement.values,
      );
      return executedNodes(rows[0]?.["QUERY PLAN"][0]?.Plan);
    } finally {
      await client.query("rollback");
      client.release();
    }
  }

  async function pageStatement(
    subject: ReviewSubject,
    sort: ReviewSort,
    filters: ReviewFilters,
  ): Promise<Capture> {
    const [statement] = await capture((db) =>
      queryPublishedReviews(db, tenantId, subject, { sort, filters, limit: 11 }),
    );
    return statement!;
  }

  beforeAll(async () => {
    w = await createWorld();
    tenantId = (await w.tenant("w1b-indexes.myshopify.com")).id;
    const otherTenantId = (await w.tenant("w1b-indexes-other.myshopify.com")).id;
    for (const [id, count] of [
      [tenantId, BULK_REVIEWS],
      [otherTenantId, BULK_REVIEWS / 3],
    ] as const) {
      await w.pool.query(
        `with src as materialized (
           select gen_random_uuid() as id, g, (g % 5) + 1 as rating,
             $2::timestamptz - make_interval(mins => g) as at
           from generate_series(1, $3::int) as g
         ), ins_review as (
           insert into review (
             id, tenant_id, subject_kind, product_id, source, collection_method,
             app_verification_status, verification_method, state, current_revision,
             published_revision, submitted_at, published_at, created_at, updated_at,
             published_rating)
           select id, $1, 'product', 'bulk-' || (g % 50), 'api', 'unsolicited',
             case when g % 4 = 0 then 'verified_buyer' else 'unverified' end::verification_status,
             'none', 'published', 1, 1, at, at, at, at, rating
           from src
         )
         insert into review_revision (tenant_id, review_id, n, title, body, rating, body_hash, submitted_at)
         select $1, id, 1, 'Review ' || g,
           'Bulk review number ' || g || case when g % 5000 = 0 then ' zanzibarite' else '' end,
           rating, md5(g::text), at
         from src`,
        [id, w.clock.now(), count],
      );
    }
    await w.pool.query(
      "analyze review, review_revision, review_media, review_attribute, product_rating_summary",
    );
    app = await reviewsAppPool(w.pool);
  });
  afterAll(async () => {
    await app?.end();
    await w.close();
  });

  it("creates the three read indexes", async () => {
    const { rows } = await w.pool.query<{ indexdef: string }>(
      `select indexdef from pg_indexes
       where indexname in ('review_revision_search', 'review_published_feed', 'review_published_product_rating')
       order by indexname`,
    );
    expect(rows.map((row) => row.indexdef)).toEqual([
      "CREATE INDEX review_published_feed ON public.review USING btree (tenant_id, submitted_at DESC, id DESC) WHERE (state = 'published'::publication_state)",
      "CREATE INDEX review_published_product_rating ON public.review USING btree (tenant_id, product_id, published_rating, submitted_at DESC, id DESC) WHERE ((state = 'published'::publication_state) AND (subject_kind = 'product'::subject_kind))",
      "CREATE INDEX review_revision_search ON public.review_revision USING gin (to_tsvector('simple'::regconfig, ((COALESCE(title, ''::text) || ' '::text) || COALESCE(body, ''::text))))",
    ]);
  });

  it("reads the newest page of the all-reviews feed on review_published_feed", async () => {
    const nodes = await plan(
      await pageStatement({ kind: "feed", scope: "all" }, "most_recent", NO_FILTERS),
    );
    expect(seqScans(nodes)).toEqual([]);
    expect(indexes(nodes)).toContain("review_published_feed");
  });

  it("reads a product's 1-star and lowest-rated pages on review_published_product_rating", async () => {
    const product = { kind: "product", productId: "bulk-7" } as const;
    for (const statement of [
      await pageStatement(product, "most_recent", { ...NO_FILTERS, rating: 1 }),
      await pageStatement(product, "lowest_rating", NO_FILTERS),
    ]) {
      const nodes = await plan(statement);
      expect(seqScans(nodes)).toEqual([]);
      expect(indexes(nodes)).toContain("review_published_product_rating");
    }
  });

  // `review_revision_search` serves this when the planner finds it cheaper: on 30,000 reviews in
  // one shop it did (5 ms for a rare word, 16 ms for one in every review). On this data it walks
  // the product's own index instead. Either way the read is bounded by the product's reviews.
  it("searches a product's reviews by index, for a rare word and a common one", async () => {
    const product = { kind: "product", productId: "bulk-0" } as const;
    for (const word of ["zanzibar", "bulk"]) {
      const filters = { ...NO_FILTERS, searchTerms: searchTerms(word) };
      const statements = [
        await pageStatement(product, "most_recent", filters),
        ...(await capture((db) => countPublishedReviews(db, tenantId, product, filters))),
      ];
      for (const statement of statements) {
        expect(seqScans(await plan(statement)), word).toEqual([]);
      }
    }
  });

  it("reads every other product sort and filter, and the filtered count, without a sequential scan", async () => {
    const product = { kind: "product", productId: "bulk-7" } as const;
    const statements = [
      await pageStatement(product, "most_helpful", NO_FILTERS),
      await pageStatement(product, "highest_rating", NO_FILTERS),
      await pageStatement(product, "with_media", { ...NO_FILTERS, withMedia: true }),
      await pageStatement(product, "most_recent", { ...NO_FILTERS, verifiedOnly: true }),
      await pageStatement(product, "most_recent", {
        ...NO_FILTERS,
        attribute: { key: "fit", value: "Large" },
      }),
      ...(await capture((db) =>
        countPublishedReviews(db, tenantId, product, { ...NO_FILTERS, rating: 2 }),
      )),
    ];
    for (const statement of statements) {
      const nodes = await plan(statement);
      expect(seqScans(nodes), statement.text.slice(0, 120)).toEqual([]);
    }
  });

  it("reads batch ratings by the summary's primary key in one statement", async () => {
    const statements = await capture((db) =>
      productRatings(
        db,
        tenantId,
        Array.from({ length: 100 }, (_, i) => `bulk-${i}`),
      ),
    );
    expect(statements).toHaveLength(1);
    const nodes = await plan(statements[0]!);
    expect(nodes.filter((node) => node["Node Type"] === "Seq Scan")).toEqual([]);
    expect(indexes(nodes)).toContain("product_rating_summary_pkey");
  });
});
