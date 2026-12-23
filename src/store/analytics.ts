import {
  analyticsWindow,
  type AnalyticsRange,
  type AnalyticsUnit,
  type RatingCount,
  type ReviewAnalytics,
} from "../domain/analytics.ts";
import type { Db } from "./db.ts";

const TOP_PRODUCTS = 5;
const MAX_MONTHS = 36;
/** An import writes 1970-01-01 for a review whose file has no date. */
const DATED = "submitted_at >= '1970-01-02T00:00:00Z'";

const PUBLISHED_FROM = `
  from review r
  join review_revision v
    on v.tenant_id = r.tenant_id and v.review_id = r.id and v.n = r.published_revision
  where r.tenant_id = $1 and r.state = 'published'`;

interface RatingRow {
  readonly source: string;
  readonly rating: 1 | 2 | 3 | 4 | 5;
  readonly period: "now" | "before" | "older";
  readonly verified: boolean;
  readonly n: number;
}

function ratingOf(rows: readonly RatingRow[]): RatingCount {
  const count = rows.reduce((sum, row) => sum + row.n, 0);
  const total = rows.reduce((sum, row) => sum + row.n * row.rating, 0);
  return { count, average: count === 0 ? null : total / count };
}

const countOf = (rows: readonly RatingRow[]): number => ratingOf(rows).count;

export async function readAnalytics(
  db: Pick<Db, "query">,
  tenantId: string,
  range: AnalyticsRange,
  now: Date,
): Promise<ReviewAnalytics> {
  const window = analyticsWindow(range, now);
  const since = window?.since ?? null;
  const previousSince = window?.previousSince ?? null;

  const { rows: ratings } = await db.query<RatingRow>(
    `select r.source::text as source, v.rating,
       case when $2::timestamptz is null or r.submitted_at >= $2 then 'now'
         when r.submitted_at >= $3::timestamptz then 'before' else 'older' end as period,
       r.app_verification_status = 'verified_buyer' as verified, count(*)::int as n
     ${PUBLISHED_FROM}
     group by 1, 2, 3, 4`,
    [tenantId, since, previousSince],
  );
  const current = ratings.filter((row) => row.period === "now");
  const before = ratings.filter((row) => row.period === "before");
  const starCount = (stars: number) => countOf(current.filter((row) => row.rating === stars));

  const { rows: receivedRows } = await db.query<{
    readonly count: number;
    readonly previous: number;
    readonly undated: number;
    readonly first: Date | null;
  }>(
    `select count(*) filter (where $2::timestamptz is null or submitted_at >= $2)::int as count,
       count(*) filter (where submitted_at >= $3::timestamptz and submitted_at < $2)::int as previous,
       count(*) filter (where $2 is null and not ${DATED})::int as undated,
       min(submitted_at) filter (where ${DATED}) as first
     from review where tenant_id = $1 and state <> 'erased'`,
    [tenantId, since, previousSince],
  );
  const received = receivedRows[0]!;

  const from = since ?? received.first ?? now;
  const months =
    (now.getUTCFullYear() - from.getUTCFullYear()) * 12 + now.getUTCMonth() - from.getUTCMonth();
  const unit: AnalyticsUnit =
    range === "30d" ? "day" : range === "90d" ? "week" : months < MAX_MONTHS ? "month" : "year";
  const { rows: timeline } = await db.query<ReviewAnalytics["timeline"][number]>(
    `select slot at time zone 'UTC' as "startAt", coalesce(n, 0)::int as count
     from generate_series(date_trunc($2, $3::timestamptz at time zone 'UTC'),
       $4::timestamptz at time zone 'UTC', ('1 ' || $2)::interval) as slot
     left join (
       select date_trunc($2, submitted_at at time zone 'UTC') as start, count(*) as n
       from review
       where tenant_id = $1 and state <> 'erased' and submitted_at >= $3 and ${DATED}
       group by 1
     ) counted on counted.start = slot
     order by slot`,
    [tenantId, unit, from, now],
  );

  const { rows: requestRows } = await db.query<ReviewAnalytics["requests"]>(
    `select count(*) filter (where $2::timestamptz is null or sent_at >= $2)::int as sent,
       count(*) filter (where ($2 is null or sent_at >= $2) and exists (
         select 1 from request answered
         where answered.tenant_id = q.tenant_id and answered.order_id = q.order_id
           and answered.submitted_at is not null))::int as reviewed,
       count(*) filter (where sent_at >= $3::timestamptz and sent_at < $2)::int as "previousSent"
     from request q where tenant_id = $1 and step = 'first' and sent_at is not null`,
    [tenantId, since, previousSince],
  );
  const requests = requestRows[0]!;

  const { rows: topProducts } = await db.query<ReviewAnalytics["topProducts"][number]>(
    `select r.product_id as "productId", count(*)::int as count, avg(v.rating)::float8 as average
     ${PUBLISHED_FROM} and r.product_id is not null
       and ($2::timestamptz is null or r.submitted_at >= $2)
     group by r.product_id order by count desc, r.product_id limit ${TOP_PRODUCTS}`,
    [tenantId, since],
  );

  return {
    range,
    sinceAt: since,
    unit,
    received: { count: received.count, previous: window ? received.previous : null },
    published: {
      ...ratingOf(current),
      previousAverage: ratingOf(before).average,
      verified: countOf(current.filter((row) => row.verified)),
      stars: [starCount(1), starCount(2), starCount(3), starCount(4), starCount(5)],
    },
    overall: ratingOf(ratings),
    requests: { ...requests, previousSent: window ? requests.previousSent : null },
    timeline,
    undated: received.undated,
    sources: [...new Set(current.map((row) => row.source))]
      .map((source) => ({ source, ...ratingOf(current.filter((row) => row.source === source)) }))
      .toSorted((a, b) => b.count - a.count || a.source.localeCompare(b.source)),
    topProducts,
  };
}
