import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DecisionAction } from "../../src/domain/decision.ts";
import type { DecidedState } from "../../src/domain/publication.ts";
import type { RejectionReason } from "../../src/domain/reasons.ts";
import { withRepeatableReadTenantTransaction } from "../../src/store/db.ts";
import type { FlagView } from "../../src/domain/views.ts";
import {
  decidedReviewPage,
  decidedReviewExport,
  type DecidedReviewAttribute,
  type DecidedReviewFilter,
  type DecidedReviewListItem,
  type DecidedReviewPage,
} from "../../src/store/decided-reviews.ts";
import { seedDecidedReviews, seedTable } from "../support/decided-reviews-fixture.ts";
import { reviewsAppPool, withRolledBackTransaction } from "../support/db.ts";
import { createWorld, lead, type World } from "../support/world.ts";

const REVIEWS = 10_000;

interface PlanNode {
  readonly "Node Type": string;
  readonly "Relation Name"?: string;
  readonly "Shared Hit Blocks": number;
  readonly "Shared Read Blocks": number;
  readonly "Actual Rows": number;
  readonly "Actual Loops": number;
  readonly Plans?: readonly PlanNode[];
}

interface Explained {
  readonly executionMs: number;
  readonly plan: PlanNode;
}

function executedNodes(node: PlanNode): PlanNode[] {
  if (node["Actual Loops"] === 0) return [];
  return [node, ...(node.Plans ?? []).flatMap(executedNodes)];
}

/**
 * The decided list computed in memory from the raw tables: the effective decision is the latest
 * review-scope decision that is not a revert and that no revert names; the listed revision is the
 * published one for published and unpublished reviews and the decided one for rejected reviews.
 */
async function expectedPage(
  pool: pg.Pool,
  tenantId: string,
  filter: DecidedReviewFilter,
): Promise<DecidedReviewPage> {
  const q = async <T extends pg.QueryResultRow>(sql: string) =>
    (await pool.query<T>(sql, [tenantId])).rows;
  const reviews = await q<{
    id: string;
    subjectKind: "product" | "store";
    productId: string | null;
    authorDisplayName: string | null;
    state: DecidedState;
    source: string;
    verifiedBuyer: boolean;
    affiliation: "none" | "employee" | "affiliated";
    incentiveDisclosed: boolean;
    submittedAt: Date;
    publishedRevision: number | null;
  }>(
    `select id, subject_kind as "subjectKind", product_id as "productId",
       author_display_name as "authorDisplayName", state::text as state,
       source::text as source,
       app_verification_status = 'verified_buyer' as "verifiedBuyer",
       affiliation::text as affiliation,
       (coalesce(incentive ->> 'kind' = 'free_product', false)
         or coalesce((incentive ->> 'disclosed')::boolean, false)) as "incentiveDisclosed",
       submitted_at as "submittedAt", published_revision as "publishedRevision"
     from review where tenant_id = $1 and state in ('published', 'rejected', 'unpublished')`,
  );
  const decisions = await q<{
    id: string;
    reviewId: string;
    seq: string;
    scope: string;
    kind: DecisionAction;
    reason: RejectionReason | null;
    at: Date;
    actorRole: string | null;
    revisionN: number;
    reverts: string | null;
  }>(
    `select id, review_id as "reviewId", seq, scope::text as scope, action::text as kind,
       reason_code::text as reason, at, actor_role as "actorRole", revision_n as "revisionN",
       reverts_decision_id as reverts
     from decision where tenant_id = $1`,
  );
  const revisions = await q<{
    reviewId: string;
    n: number;
    rating: number;
    title: string | null;
    body: string;
  }>(
    `select review_id as "reviewId", n, rating, title, body
     from review_revision where tenant_id = $1`,
  );
  const counts = await q<{ reviewId: string; replies: number; media: number }>(
    `select r.id as "reviewId",
       (select count(*)::int from reply p where p.review_id = r.id) as replies,
       (select count(*)::int from review_media m where m.review_id = r.id) as media
     from review r where r.tenant_id = $1`,
  );
  const team = await q<{
    review_id: string;
    tags: string[];
    owner_id: string | null;
    escalated: boolean;
  }>("select review_id, tags, owner_id, escalated from review_follow_up where tenant_id=$1");
  const followUps = new Map(
    team.map((t) => [
      t.review_id,
      { tags: t.tags, assigned: t.owner_id !== null, escalated: t.escalated },
    ]),
  );
  const latestReplies = await q<{
    reviewId: string;
    body: string;
    shownOnSite: boolean;
    createdAt: Date;
  }>(
    `select distinct on (review_id) review_id as "reviewId", left(body, 2000) as body,
       shown_on_site as "shownOnSite", posted_at as "createdAt"
     from reply where tenant_id = $1
     order by review_id, posted_at desc, id desc`,
  );
  const productNames = await q<{ productId: string; name: string }>(
    `select product_id as "productId", name from product_name where tenant_id = $1`,
  );
  const flags = await q<FlagView & { reviewId: string; revisionN: number }>(
    `select review_id as "reviewId", revision_n as "revisionN", id, check_kind as "check", span,
       status
     from screening_flag where tenant_id = $1 order by created_at, id`,
  );
  const attributes = await q<DecidedReviewAttribute & { reviewId: string }>(
    `select review_id as "reviewId", attribute_key as "attributeKey",
       attribute_label as "attributeLabel", value_text as "valueText",
       numeric_scale as "numericScale"
     from review_attribute where tenant_id = $1 order by attribute_key`,
  );

  const reverted = new Set(
    decisions.flatMap((d) => (d.reverts ? [`${d.reviewId}:${d.reverts}`] : [])),
  );
  const effective = new Map<string, (typeof decisions)[number]>();
  for (const d of decisions) {
    if (d.scope !== "review" || d.kind === "revert" || reverted.has(`${d.reviewId}:${d.id}`))
      continue;
    const best = effective.get(d.reviewId);
    if (!best || BigInt(d.seq) > BigInt(best.seq)) effective.set(d.reviewId, d);
  }
  const revision = new Map(revisions.map((v) => [`${v.reviewId}:${v.n}`, v]));
  const countOf = new Map(counts.map((c) => [c.reviewId, c]));
  const replyOf = new Map(latestReplies.map(({ reviewId, ...r }) => [reviewId, r]));
  const productNameOf = new Map(productNames.map((p) => [p.productId, p.name]));
  const needle = filter.search?.toLowerCase();
  const matched = reviews.flatMap((r) => {
    const eff = effective.get(r.id);
    if (!eff) return [];
    const n = r.state === "rejected" ? eff.revisionN : (r.publishedRevision ?? eff.revisionN);
    const v = revision.get(`${r.id}:${n}`);
    if (!v) return [];
    const followUp = followUps.get(r.id) ?? null;
    if (filter.tag && !followUp?.tags.includes(filter.tag)) return [];
    if (filter.assignment === "assigned" && !followUp?.assigned) return [];
    if (filter.assignment === "unassigned" && followUp?.assigned) return [];
    if (filter.escalation && !!followUp?.escalated !== (filter.escalation === "open")) return [];
    if (filter.state !== undefined && r.state !== filter.state) return [];
    if (filter.productId !== undefined && r.productId !== filter.productId) return [];
    if (filter.rating !== undefined && v.rating !== filter.rating) return [];
    if (filter.subject !== undefined && r.subjectKind !== filter.subject) return [];
    if (filter.replied !== undefined && (countOf.get(r.id)?.replies ?? 0) > 0 !== filter.replied)
      return [];
    if (
      needle !== undefined &&
      ![v.title, v.body, r.authorDisplayName].some((s) => s?.toLowerCase().includes(needle))
    )
      return [];
    const { publishedRevision: _, ...review } = r;
    const item: DecidedReviewListItem = {
      ...review,
      followUp,
      productName: r.productId !== null ? (productNameOf.get(r.productId) ?? null) : null,
      revisionN: v.n,
      rating: v.rating,
      title: v.title,
      body: v.body,
      decision: {
        id: eff.id,
        kind: eff.kind,
        reason: eff.reason,
        at: eff.at,
        actorRole: eff.actorRole,
      },
      replyCount: countOf.get(r.id)?.replies ?? 0,
      latestReply: replyOf.get(r.id) ?? null,
      mediaCount: countOf.get(r.id)?.media ?? 0,
      attributes: attributes.filter((a) => a.reviewId === r.id).map(({ reviewId: _r, ...a }) => a),
      flags: flags
        .filter((f) => f.reviewId === r.id && f.revisionN === v.n)
        .map(({ reviewId: _r, revisionN: _n, ...f }) => f),
    };
    return [item];
  });
  matched.sort(
    (a, b) =>
      b.submittedAt.getTime() - a.submittedAt.getTime() || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
  );
  return {
    items: matched.slice(filter.offset, filter.offset + filter.limit),
    total: matched.length,
    limit: filter.limit,
    offset: filter.offset,
  };
}

function revisionVisits({ plan }: Explained): number {
  return executedNodes(plan)
    .filter((node) => node["Relation Name"] === "review_revision")
    .reduce((sum, node) => sum + node["Actual Rows"] * node["Actual Loops"], 0);
}

it("stops after the exact count for empty unfiltered deep pages", async () => {
  const w = await createWorld();
  const app = await reviewsAppPool(w.pool, 1);
  try {
    const { id } = await w.tenant();
    const other = await w.tenant();
    await seedDecidedReviews(w.pool, id, w.clock.now(), 1_200);
    await seedDecidedReviews(w.pool, other.id, w.clock.now(), 20);
    const all = await expectedPage(w.pool, id, { offset: 0, limit: 1_200 });
    expect(all.total).toBe(1_020);
    expect(all.items[999]!.submittedAt).toEqual(all.items[1_000]!.submittedAt);

    await withRepeatableReadTenantTransaction(app, id, async (db) => {
      const read = async (filter: DecidedReviewFilter, tenant = id) => {
        let statements = 0;
        const page = await decidedReviewPage(
          {
            query(sql: string, params?: unknown[]) {
              statements++;
              return db.query(sql, params);
            },
          } as Parameters<typeof decidedReviewPage>[0],
          tenant,
          filter,
        );
        return { page, statements };
      };
      const limit = 25;
      for (const offset of [999, 1_000, all.total - 1, all.total, 10_000]) {
        const { page, statements } = await read({ limit, offset });
        expect(page).toEqual({
          limit,
          offset,
          total: all.total,
          items: all.items.slice(offset, offset + limit),
        });
        if (offset >= all.total) expect(statements).toBe(1);
      }
      const filtered = { limit, offset: 1_000, state: "published" } as const;
      expect(await read(filtered)).toEqual({
        page: await expectedPage(w.pool, id, filtered),
        statements: 2,
      });
      expect(await read({ limit, offset: 999 }, other.id)).toEqual({
        page: { limit, offset: 999, total: 0, items: [] },
        statements: 2,
      });
      expect(await read({ limit, offset: 1_000 }, other.id)).toEqual({
        page: { limit, offset: 1_000, total: 0, items: [] },
        statements: 1,
      });
    });
  } finally {
    await app.end();
    await w.close();
  }
});

describe(`decided review list over ${REVIEWS} reviews`, () => {
  let w: World;
  let tenantId: string;
  let otherTenantId: string;
  /** The production role: `reviews_app`, NOBYPASSRLS, so every plan below runs under FORCE RLS. */
  let appPool: pg.Pool;

  beforeAll(async () => {
    w = await createWorld();
    tenantId = (await w.tenant("decided-perf.myshopify.com")).id;
    otherTenantId = (await w.tenant("decided-perf-other.myshopify.com")).id;
    await seedDecidedReviews(w.pool, tenantId, w.clock.now(), REVIEWS);
    await seedDecidedReviews(w.pool, otherTenantId, w.clock.now(), REVIEWS * 4);
    for (const id of [tenantId, otherTenantId])
      await w.pool.query(
        `insert into review_follow_up (tenant_id,review_id,version,owner_id,tags,escalated,note,history)
         select $1,id,1,case when g%3=0 then 'team-member' end,array[$2::text],g%4=0,'private','[]'
         from ${seedTable(id)} where g%2=0`,
        [id, id === tenantId ? "fit" : "different-store"],
      );
    await w.pool.query("analyze");
    appPool = await reviewsAppPool(w.pool);
  }, 300_000);
  afterAll(async () => {
    await appPool.end();
    await w.close();
  });

  async function explainPage(filter: DecidedReviewFilter, store = tenantId): Promise<Explained[]> {
    return withRolledBackTransaction(appPool, async (client) => {
      const explained: Explained[] = [];
      await client.query("set local statement_timeout = '600s'");
      await client.query("select set_config('app.workspace_id', $1, true)", [store]);
      const listed = await decidedReviewPage(
        {
          async query(text: string, values?: unknown[]) {
            const { rows } = await client.query<{
              "QUERY PLAN": [{ Plan: PlanNode; "Execution Time": number }];
            }>(`explain (analyze, buffers, format json) ${text}`, values);
            const [top] = rows[0]!["QUERY PLAN"];
            explained.push({ executionMs: top["Execution Time"], plan: top.Plan });
            return (await client.query(text, values)) as never;
          },
        } as Parameters<typeof decidedReviewPage>[0],
        store,
        filter,
      );
      // Under FORCE RLS a missing tenant setting would read nothing and still plan cleanly.
      expect(listed.total).toBe((await decidedReviewPage(w.pool, store, filter)).total);
      return explained;
    });
  }

  const page = { limit: 25, offset: 0 } as const;
  const filters: readonly DecidedReviewFilter[] = [
    page,
    { ...page, tag: "fit", assignment: "assigned", escalation: "open" },
    { ...page, assignment: "unassigned", escalation: "none" },
    { ...page, tag: "different-store" },
    { ...page, offset: 25 },
    { ...page, offset: 4_000 },
    { ...page, state: "published" },
    { ...page, state: "rejected" },
    { ...page, state: "unpublished" },
    { ...page, state: "published", rating: 2 },
    { ...page, state: "rejected", rating: 3 },
    { ...page, state: "unpublished", rating: 2, offset: 10 },
    { ...page, rating: 5 },
    { ...page, productId: "p-7" },
    { ...page, productId: "p-7", state: "published", rating: 3 },
    { ...page, search: "mug" },
    { ...page, search: "author 42", state: "rejected" },
    { ...page, search: "555-" },
  ];

  it.each(filters)("lists exactly what the decided-list rule selects for %j", async (filter) => {
    const [actual, expected] = await Promise.all([
      decidedReviewPage(w.pool, tenantId, filter),
      expectedPage(w.pool, tenantId, filter),
    ]);
    expect(actual.total).toBe(expected.total);
    expect(actual.items).toEqual(expected.items);
    expect(actual.items.length).toBe(
      Math.max(0, Math.min(filter.limit, expected.total - filter.offset)),
    );
  });

  it("never matches or shows a pending edit's rating, body or flags", async () => {
    const { rows } = await w.pool.query<{ id: string; rating1: number; rating2: number }>(
      `select id, rating1, rating2 from ${seedTable(tenantId)}
       where kind = 'published_edit' order by g limit 1`,
    );
    const edited = rows[0]!;
    const byEditRating = await decidedReviewPage(w.pool, tenantId, {
      state: "published",
      rating: edited.rating2 as 1 | 2 | 3 | 4 | 5,
      limit: 100,
      offset: 0,
    });
    const all = await expectedPage(w.pool, tenantId, { limit: REVIEWS, offset: 0 });
    expect(all.items.find((item) => item.id === edited.id)).toMatchObject({
      revisionN: 1,
      rating: edited.rating1,
    });
    for (const state of ["published", "unpublished"] as const) {
      const search = await decidedReviewPage(w.pool, tenantId, { ...page, state, search: "555-" });
      expect(search.total).toBe(0);
    }
    const totalWithEditRating = all.items.filter(
      (item) => item.state === "published" && item.rating === edited.rating2,
    ).length;
    expect(byEditRating.total).toBe(totalWithEditRating);
    expect(byEditRating.items.some((item) => item.id === edited.id)).toBe(false);
  });

  it("hides decided reviews that have no effective decision, as before", async () => {
    const { rows } = await w.pool.query<{ n: number }>(
      `select count(*)::int as n from review
       where tenant_id = $1 and state in ('published', 'rejected', 'unpublished')`,
      [tenantId],
    );
    const listed = await decidedReviewPage(w.pool, tenantId, page);
    expect(listed.total).toBe(rows[0]!.n - REVIEWS / 20);
  });

  it.each(filters)("reads %j without a sequential scan of decision", async (filter) => {
    const explained = await explainPage(filter);
    const decisionSeqScans = explained.flatMap((e) =>
      executedNodes(e.plan).filter(
        (n) => n["Node Type"] === "Seq Scan" && n["Relation Name"] === "decision",
      ),
    );
    expect(decisionSeqScans).toEqual([]);
  });

  it("refuses a partial review index and keeps filtered exports tenant scoped", async () => {
    await withRepeatableReadTenantTransaction(appPool, tenantId, async (db) => {
      expect(await decidedReviewExport(db, tenantId, page)).toBeNull();
      const filter = { ...page, tag: "fit" };
      const result = await decidedReviewExport(db, tenantId, filter);
      const expected = await decidedReviewPage(db, tenantId, filter);
      expect(expected.total).toBeGreaterThan(page.limit);
      expect(result).toHaveLength(expected.total);
      expect(result?.slice(0, page.limit).map((row) => row.id)).toEqual(
        expected.items.map((row) => row.id),
      );
      expect(await decidedReviewExport(db, tenantId, { ...page, tag: "different-store" })).toEqual(
        [],
      );
    });
  });

  it.each([REVIEWS, REVIEWS * 4])(
    "avoids per-review probes on ordinary histories in the %i-review count",
    async (size) => {
      const [count] = await explainPage(page, size === REVIEWS ? tenantId : otherTenantId);
      const decisions = executedNodes(count!.plan).filter(
        (node) => node["Relation Name"] === "decision",
      );
      const visits = decisions.reduce((n, node) => n + node["Actual Loops"], 0);
      // Two set reads per store. Leave room for other index plans without
      // permitting one lookup per review.
      expect(visits).toBeLessThan(10);
      expect(decisions.filter((node) => node["Node Type"] === "Seq Scan")).toEqual([]);
    },
  );

  it("keeps only effective decisions for a small store alongside reversal-heavy neighbors", async () => {
    const { id } = await w.tenant();
    await seedDecidedReviews(w.pool, id, w.clock.now(), 20);
    const table = seedTable(id);
    // Simulate historical state with a decision that was fully reverted.
    await w.pool.query(
      `update review set state='rejected' where tenant_id=$1 and id=(select id from ${table} where g=18)`,
      [id],
    );
    const { rows } = await w.pool.query<{ id: string }>(`select id from ${table} where g=10`);
    const target = rows[0]!.id;
    const unpublish = await w.decide(
      id,
      target,
      { action: "unpublish", reason: "unrelated", evidence: { kind: "span", quote: "Body" } },
      lead,
      "repeat-unpublish",
    );
    await w.decide(
      id,
      target,
      { action: "revert", decisionId: unpublish.id },
      lead,
      "repeat-revert",
    );
    const expected = await expectedPage(w.pool, id, page);
    expect(expected.total).toBe(17);
    expect(expected.items.filter((r) => r.id === target)).toHaveLength(1);
    await withRepeatableReadTenantTransaction(appPool, id, async (db) => {
      expect(await decidedReviewPage(db, id, page)).toEqual(expected);
    });
    const [count] = await explainPage(page, id);
    const blocks = count!.plan["Shared Hit Blocks"] + count!.plan["Shared Read Blocks"];
    if (process.env.REVIEWS_INBOX_MIXED_BASELINE)
      console.info(
        JSON.stringify({ smallStore: 20, neighbors: REVIEWS * 5, blocks, ms: count!.executionMs }),
      );
    expect(blocks).toBeLessThan(REVIEWS / 10);
  });

  it("pairs historical reversals with the decision on the same review only", async () => {
    const { id } = await w.tenant();
    const read = () =>
      withRepeatableReadTenantTransaction(appPool, id, (db) => decidedReviewPage(db, id, page));
    expect(await read()).toEqual({ ...page, total: 0, items: [] });
    await seedDecidedReviews(w.pool, id, w.clock.now(), 20);
    const table = seedTable(id);
    // A historical import could name a valid decision on the wrong review.
    await w.pool.query(
      `insert into decision (
         tenant_id, review_id, revision_n, scope, action, actor_kind, state_before, state_after,
         reverts_decision_id, command_id, at)
       select $1, a.id, 1, 'review', 'revert', 'import', 'published', 'pending',
         b.d1, 'wrong-review', a.at
       from ${table} a cross join ${table} b where a.g=1 and b.g=2`,
      [id],
    );
    const expected = await expectedPage(w.pool, id, page);
    expect(expected.total).toBe(17);
    expect(await read()).toEqual(expected);
  });

  it("reads revisions only of the listed reviews for the default first page", async () => {
    const [count, ...rest] = await explainPage(page);
    expect(rest).toHaveLength(2);
    expect(revisionVisits(count!)).toBe(0);
    // Each seeded review has at most two revisions.
    expect(rest.reduce((sum, entry) => sum + revisionVisits(entry), 0)).toBeLessThanOrEqual(
      2 * page.limit,
    );
  });

  it.each([{ search: "mug" }, { rating: 5 } as const])(
    "reads matched revisions once before loading a filtered page for %j",
    async (criteria) => {
      const filter = { ...page, ...criteria, offset: 125 };
      const plans = await explainPage(filter);
      const work = plans.map(revisionVisits);
      if (process.env.REVIEWS_INBOX_MIXED_BASELINE)
        console.info(JSON.stringify({ criteria, work, ms: plans.map((p) => p.executionMs) }));
      // 17 out of every 20 fixture rows have a decided revision.
      expect(work[0]).toBe((REVIEWS / 20) * 17);
      expect(work.slice(1).reduce((total, n) => total + n, 0)).toBeLessThanOrEqual(page.limit * 2);
      const result = await decidedReviewPage(w.pool, tenantId, filter);
      const expected = await expectedPage(w.pool, tenantId, filter);
      expect(result.total).toBe(expected.total);
      expect(result.items).toEqual(expected.items);
      const beyond = await decidedReviewPage(w.pool, tenantId, { ...filter, offset: REVIEWS });
      expect(beyond.items).toEqual([]);
      expect(beyond.total).toBe(expected.total);
    },
  );

  it.each([1, 5] as const)(
    "filters published rating %i before walking unrelated decision histories",
    async (rating) => {
      const filter = { ...page, offset: 125, state: "published", rating } as const;
      const [matches, ...hydration] = await explainPage(filter);
      const decisions = executedNodes(matches!.plan).filter(
        (node) => node["Relation Name"] === "decision",
      );
      const visits = decisions.reduce(
        (sum, node) => sum + Math.max(1, node["Actual Rows"]) * node["Actual Loops"],
        0,
      );
      // Include unsuccessful revert probes. In each group of 20, two
      // five-star matches need two probes each. The three one-star matches
      // include an undone removal, so allow two extra decision probes.
      const perGroup = rating === 1 ? 3 : 2;
      const total = (REVIEWS / 20) * perGroup;
      expect(visits).toBeLessThanOrEqual(2 * total + (rating === 1 ? REVIEWS / 10 : 0));
      expect(hydration).toHaveLength(2);
      const listed = await withRepeatableReadTenantTransaction(appPool, tenantId, (db) =>
        decidedReviewPage(db, tenantId, filter),
      );
      expect(listed).toEqual(await expectedPage(w.pool, tenantId, filter));
      expect(listed.total).toBe(total);
    },
  );

  it("serves the default first page in under 250 ms of database time", async () => {
    await explainPage(page);
    const ms: number[] = [];
    for (let run = 0; run < 5; run += 1) {
      ms.push((await explainPage(page)).reduce((sum, e) => sum + e.executionMs, 0));
    }
    ms.sort((a, b) => a - b);
    // Wall-clock medians vary on shared CI runners. 250 ms is still more than 30 times under the
    // 8 s request timeout; the plan and revision-row assertions above stay strict.
    expect(ms[2]).toBeLessThan(250);
  });

  it("keeps an empty inbox bounded after a pending-only import", async () => {
    const { id } = await w.tenant();
    const pending = 2_000;
    await w.pool.query(
      `with imported as (
         insert into review (
           tenant_id, subject_kind, source, collection_method, app_verification_status,
           verification_method, state, current_revision, submitted_at, created_at, updated_at)
         select $1, 'store', 'api', 'unsolicited', 'unverified', 'none', 'pending', 1, $2, $2, $2
         from generate_series(1, $3::int) returning id
       )
       insert into review_revision (tenant_id, review_id, n, rating, body, body_hash, submitted_at)
       select $1, id, 1, 3, 'Pending', md5(id::text), $2 from imported`,
      [id, w.clock.now(), pending],
    );
    await w.pool.query("analyze review");
    const result = await withRepeatableReadTenantTransaction(appPool, id, (db) =>
      decidedReviewPage(db, id, page),
    );
    expect(result).toEqual({ ...page, total: 0, items: [] });
    const [count] = await explainPage(page, id);
    expect(count!.plan["Shared Hit Blocks"] + count!.plan["Shared Read Blocks"]).toBeLessThan(
      pending / 2,
    );
  });
});
