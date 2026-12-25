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

/**
 * `$2` to `$5` are the start of the range, the start and end of the range before it, and now. An
 * import can hold a review dated after now, which belongs to no range.
 */
const inRange = (column: string) =>
  `(${column} <= $5 and ($2::timestamptz is null or ${column} >= $2))`;
const inPrevious = (column: string) =>
  `(${column} >= $3::timestamptz and ${column} < $4::timestamptz)`;

interface RatingRow {
  readonly source: string;
  readonly rating: 1 | 2 | 3 | 4 | 5;
  readonly period: "now" | "before" | "other";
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
  const times = [since, window?.previousSince ?? null, window?.previousUntil ?? null, now];

  // The published rating is kept on the review itself, only while it is published.
  const { rows: ratings } = await db.query<RatingRow>(
    `select source::text as source, published_rating as rating,
       case when ${inRange("submitted_at")} then 'now'
         when ${inPrevious("submitted_at")} then 'before' else 'other' end as period,
       app_verification_status = 'verified_buyer' as verified, count(*)::int as n
     from review where tenant_id = $1 and state = 'published' and published_rating is not null
     group by 1, 2, 3, 4`,
    [tenantId, ...times],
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
    `select count(*) filter (where ${inRange("submitted_at")})::int as count,
       count(*) filter (where ${inPrevious("submitted_at")})::int as previous,
       count(*) filter (where $2 is null and not ${DATED})::int as undated,
       min(submitted_at) filter (where ${DATED} and submitted_at <= $5) as first
     from review
     where tenant_id = $1 and state <> 'erased' and ($3 is null or submitted_at >= $3)`,
    [tenantId, ...times],
  );
  const received = receivedRows[0]!;

  const from = since ?? received.first ?? now;
  const months =
    (now.getUTCFullYear() - from.getUTCFullYear()) * 12 + now.getUTCMonth() - from.getUTCMonth();
  const unit: AnalyticsUnit =
    range === "30d" ? "day" : range === "90d" ? "week" : months < MAX_MONTHS ? "month" : "year";
  // The first week of 90 days can start before the range, so its slot starts with the range.
  const { rows: timeline } = await db.query<ReviewAnalytics["timeline"][number]>(
    `select case when $2 = 'week' then greatest(slot at time zone 'UTC', $3)
         else slot at time zone 'UTC' end as "startAt", coalesce(n, 0)::int as count
     from generate_series(date_trunc($2, $3::timestamptz at time zone 'UTC'),
       $4::timestamptz at time zone 'UTC', ('1 ' || $2)::interval) as slot
     left join (
       select date_trunc($2, submitted_at at time zone 'UTC') as start, count(*) as n
       from review
       where tenant_id = $1 and state <> 'erased' and submitted_at between $3 and $4 and ${DATED}
       group by 1
     ) counted on counted.start = slot
     order by slot`,
    [tenantId, unit, from, now],
  );

  const { rows: requestRows } = await db.query<ReviewAnalytics["requests"]>(
    `select count(*) filter (where ${inRange("sent_at")})::int as sent,
       count(*) filter (where ${inRange("sent_at")} and exists (
         select 1 from request answered
         where answered.tenant_id = q.tenant_id and answered.order_id = q.order_id
           and answered.submitted_at is not null))::int as reviewed,
       count(*) filter (where ${inPrevious("sent_at")})::int as "previousSent"
     from request q
     where tenant_id = $1 and step = 'first' and sent_at is not null
       and ($3 is null or sent_at >= $3)`,
    [tenantId, ...times],
  );
  const requests = requestRows[0]!;

  const { rows: topProducts } = await db.query<ReviewAnalytics["topProducts"][number]>(
    // Older Okendo reviews hold `shopify-<digits>`. The name is kept under the digits alone.
    `select plain_id as "productId",
       (select name from product_name n
        where n.tenant_id = $1 and n.product_id = plain_id) as "productName",
       count(*)::int as count, avg(published_rating)::float8 as average
     from review r
     cross join lateral (
       select regexp_replace(r.product_id, '^shopify-(?=[0-9]{1,20}$)', '') as plain_id
     ) plain
     where tenant_id = $1 and state = 'published' and published_rating is not null
       and product_id is not null and submitted_at <= $3
       and ($2::timestamptz is null or submitted_at >= $2)
     group by plain_id order by count desc, plain_id limit ${TOP_PRODUCTS}`,
    [tenantId, since, now],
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
