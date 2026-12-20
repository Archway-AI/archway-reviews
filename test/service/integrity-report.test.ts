import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { computeIntegrity } from "../../src/domain/integrity.ts";
import { integrityGroupStats, integrityRows } from "../../src/store/reads.ts";
import { createWorld, type World } from "../support/world.ts";

const MINUTE = 60_000;
const REVIEWS = 24_000;
const GUARDED_RELATIONS = ["review", "review_revision", "decision"];

interface PlanNode {
  readonly "Node Type": string;
  readonly "Index Name"?: string;
  readonly "Relation Name"?: string;
  readonly "Actual Rows": number;
  readonly "Actual Loops": number;
  readonly Plans?: readonly PlanNode[];
}

function executedNodes(node: PlanNode | undefined): PlanNode[] {
  if (!node || node["Actual Loops"] === 0) return [];
  return [node, ...(node.Plans ?? []).flatMap(executedNodes)];
}

describe("integrity report aggregated in PostgreSQL", () => {
  let w: World;
  let tenantId: string;
  let now: number;

  beforeAll(async () => {
    w = await createWorld();
    tenantId = (await w.tenant("integrity-aggregate.myshopify.com")).id;
    now = w.clock.now().getTime();
    await w.pool.query(
      `insert into publish_policy (tenant_id, version, config, approved_by_id, approved_by_role, created_at)
       select $1, 1, '{}', 'aggregate-lead', 'lead', $2
       where not exists (select 1 from publish_policy where tenant_id = $1)`,
      [tenantId, w.clock.now()],
    );
    await w.pool.query(
      `create temp table seeded as
       select gen_random_uuid() as id, g, g % 8 as kind, (1 + g % 5)::smallint as rating,
         $1::timestamptz - make_interval(mins => g)
           + ((g::bigint * 7919) % 1000000) * interval '1 microsecond' as submitted,
         ((g::bigint * 104729) % 86400000000) * interval '1 microsecond' as wait
       from generate_series(1, $2::int) as g`,
      [w.clock.now(), REVIEWS],
    );
    await w.pool.query(
      `insert into review (
         id, tenant_id, subject_kind, product_id, source, collection_method,
         app_verification_status, verification_method, state, current_revision,
         published_revision, submitted_at, erased_at, created_at, updated_at, published_rating)
       select id, $1, 'product', 'aggregate-' || (g % 20), 'api', 'unsolicited', 'unverified', 'none',
         (array['published', 'published', 'rejected', 'pending', 'unpublished', 'published',
           'erased', 'received'])[kind + 1]::publication_state,
         1, case when kind in (0, 1, 4, 5) then 1 end, submitted,
         case when kind = 6 then submitted + wait end, submitted, submitted,
         case when kind in (0, 1, 5) then rating end
       from seeded`,
      [tenantId],
    );
    await w.pool.query(
      `insert into review_revision (tenant_id, review_id, n, body, rating, body_hash, submitted_at, erased_at)
       select $1, id, 1,
         case when kind <> 6 then 'Aggregate review ' || g end,
         case when kind <> 6 then rating end,
         case when kind <> 6 then md5(g::text) end,
         submitted, case when kind = 6 then submitted + wait end
       from seeded`,
      [tenantId],
    );
    const decide = (
      kinds: readonly number[],
      action: string,
      before: string,
      after: string,
      hoursLater: number,
    ) =>
      w.pool.query(
        `insert into decision (
           tenant_id, review_id, revision_n, scope, action, reason_code, evidence, actor_kind,
           actor_id, actor_role, rule, policy_version, state_before, state_after,
           reverts_decision_id, command_id, at)
         select $1, s.id, 1, 'review', $3::decision_action,
           case when $3 in ('reject', 'unpublish') then 'unrelated'::rejection_reason end,
           case when $3 in ('reject', 'unpublish') then '{"kind": "span", "quote": "Aggregate"}'::jsonb end,
           case when s.kind = 1 then 'rule' else 'person' end::decision_actor_kind,
           case when s.kind <> 1 then 'aggregate-lead' end,
           case when s.kind <> 1 then 'lead' end,
           case when s.kind = 1 then 'deadline'::rule_name end,
           case when s.kind = 1 then (select max(version) from publish_policy where tenant_id = $1) end,
           $4::publication_state, $5::publication_state,
           case when $3 = 'revert' then (
             select d.id from decision d where d.review_id = s.id and d.action = 'unpublish'
           ) end,
           $3 || ':' || s.id, s.submitted + s.wait + make_interval(hours => $6::int)
         from seeded s where s.kind = any($2::int[])
         order by s.g`,
        [tenantId, kinds, action, before, after, hoursLater],
      );
    await decide([0, 1, 4, 5, 6], "publish", "pending", "published", 0);
    await decide([2], "reject", "pending", "rejected", 0);
    await decide([4, 5], "unpublish", "published", "unpublished", 1);
    await decide([5], "revert", "unpublished", "published", 2);
    await w.pool.query("analyze review, review_revision, decision");
  });
  afterAll(() => w.close());

  it("seeds timestamps finer than a millisecond", async () => {
    const { rows } = await w.pool.query<{ revisions: number; decisions: number }>(
      `select
         (select count(*)::int from review_revision
          where tenant_id = $1 and submitted_at <> date_trunc('milliseconds', submitted_at)) as revisions,
         (select count(*)::int from decision
          where tenant_id = $1 and at <> date_trunc('milliseconds', at)) as decisions`,
      [tenantId],
    );
    expect(rows[0]?.revisions).toBeGreaterThan(REVIEWS / 2);
    expect(rows[0]?.decisions).toBeGreaterThan(REVIEWS / 2);
  });

  it("equals computeIntegrity over integrityRows for every window", async () => {
    const none = { from: new Date(now), to: new Date(now + 1) };
    const everything = { from: new Date(now - (REVIEWS + 1) * MINUTE), to: new Date(now + 1) };
    const windows = [
      none,
      { from: new Date(now - 9 * MINUTE), to: new Date(now + 1) },
      { from: new Date(now - 17 * MINUTE), to: new Date(now + 1) },
      { from: new Date(now - 18 * MINUTE), to: new Date(now + 1) },
      { from: new Date(now - 41 * MINUTE), to: new Date(now + 1) },
      { from: new Date(now - 42 * MINUTE), to: new Date(now + 1) },
      { from: new Date(now - 500 * MINUTE), to: new Date(now + 1) },
      { from: new Date(now - 3_000 * MINUTE), to: new Date(now - 1_000 * MINUTE) },
      everything,
    ];
    const decidedParities = new Set<number>();
    const medians: number[] = [];
    for (const window of windows) {
      for (const options of [undefined, { minSample: 1, shareGap: 0.01, timeRatio: 1.01 }]) {
        const rows = await integrityRows(w.pool, tenantId, window);
        const expected = computeIntegrity(rows, options);
        expect(await w.core.integrityReport(tenantId, window, options)).toEqual(expected);
        for (const group of [expected.low, expected.high]) {
          if (group.decided > 0) decidedParities.add(group.decided % 2);
          if (group.medianDecisionMs !== null) medians.push(group.medianDecisionMs);
        }
      }
    }
    expect([...decidedParities].toSorted()).toEqual([0, 1]);
    expect(medians.some((value) => !Number.isInteger(value))).toBe(true);
    expect(medians.every((value) => Number.isInteger(value * 2))).toBe(true);

    const empty = await w.core.integrityReport(tenantId, none);
    expect(empty.low).toEqual({
      total: 0,
      decided: 0,
      publishedShare: null,
      autoPublishShare: null,
      medianDecisionMs: null,
    });
    expect(empty.high).toEqual(empty.low);

    const all = computeIntegrity(await integrityRows(w.pool, tenantId, everything));
    // Erased, never-screened and still-pending reviews stay out: 5 of the 8 seeded kinds count.
    expect(all.low.total + all.high.total).toBe((REVIEWS / 8) * 5);
    expect(all.low.autoPublishShare).toBeGreaterThan(0);
    expect(all.low.publishedShare).toBeLessThan(1);
  });

  it("returns at most two rows through review_revision_tenant_submitted with no executed Seq Scan", async () => {
    let root: PlanNode | undefined;
    await integrityGroupStats(
      {
        async query(text: string, values?: unknown[]) {
          const explained = await w.pool.query<{ "QUERY PLAN": [{ Plan: PlanNode }] }>(
            `explain (analyze, format json) ${text}`,
            values,
          );
          root = explained.rows[0]?.["QUERY PLAN"][0].Plan;
          return { rows: [] };
        },
      } as unknown as Parameters<typeof integrityGroupStats>[0],
      tenantId,
      { from: new Date(now - 30 * MINUTE), to: new Date(now + 1) },
    );
    const executed = executedNodes(root);
    expect(executed.map((node) => node["Index Name"])).toContain(
      "review_revision_tenant_submitted",
    );
    expect(
      executed
        .filter((node) => node["Node Type"] === "Seq Scan")
        .map((node) => node["Relation Name"])
        .filter((relation) => relation !== undefined && GUARDED_RELATIONS.includes(relation)),
    ).toEqual([]);
    expect(root?.["Actual Rows"]).toBe(2);
    expect(root?.["Actual Loops"]).toBe(1);
  });
});
