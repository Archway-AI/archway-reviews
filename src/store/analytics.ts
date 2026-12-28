import {
  analyticsWindow,
  type AnalyticsRange,
  type AnalyticsUnit,
  type RatingCount,
  type RequestRouteCounts,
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

// A scheduled request can already have a sent_at as a deduplication claim.
const accepted = "('sent', 'submitted', 'bounced', 'complained')";
const observed = (event: "delivered" | "opened" | "clicked" | "submitted" | "bounced") =>
  `bool_or(r.${event}_at between r.sent_at and $5)`;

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

  // A reminder is an observation on the original order. Fold all sent steps
  // before counting orders, even if several messages recorded the same event.
  // The signed-link unique index gives one live review per order and product.
  // Several products can contribute to one published order. Never add the rows.
  // The hosted form can offer more products than the email. Match the accepted
  // first dispatch by its receipt and reject a malformed selection as a whole.
  // Never reconstruct the selection from the current order or scheduled lines.
  type Outcomes = NonNullable<ReviewAnalytics["requestCohort"]>;
  type Requests = ReviewAnalytics["requests"] &
    Omit<Outcomes, "measuredAt" | "routes"> & {
      knownRoutes: Partial<Record<"email" | "klaviyoEvent", RequestRouteCounts>> | null;
    };
  const { rows: requestRows } = await db.query<Requests>(
    `with scheduled as (
       select state, exit_reason, scheduled_at, sent_at,
         state in ${accepted} and sent_at <= $5 as confirmed
       from request where tenant_id = $1 and step = 'first' and ${inRange("scheduled_at")}
     ), orders as (
       select q.tenant_id, q.order_id, q.id as request_id, q.provider_message_id,
         q.email_hmac is not null as identified, q.sent_at, ${inRange("q.sent_at")} as selected,
         ${observed("submitted")} as reviewed, ${observed("delivered")} as delivered,
         ${observed("opened")} as opened, ${observed("clicked")} as clicked,
         ${observed("bounced")} as bounced
       from request q join request r
         on r.tenant_id = q.tenant_id and r.order_id = q.order_id
           and r.state in ${accepted} and r.sent_at between q.sent_at and $5
       where q.tenant_id = $1 and q.step = 'first' and q.state in ${accepted} and q.sent_at <= $5
         and ($3::timestamptz is null or q.sent_at >= $3)
       group by q.id
     ), reviewed_products as (
       select v.order_id, v.product_id collate "C" as product_id, v.state = 'published' as published
       from orders o join review v on v.tenant_id = o.tenant_id and v.order_id = o.order_id
       where o.selected and o.reviewed and v.state <> 'erased'
         and v.verification_method = 'signed_link' and v.source = 'request_email'
         and v.product_id is not null and v.submitted_at between o.sent_at and $5
     ), published_orders as (
       select distinct order_id from reviewed_products where published
     ), leading_products as (
       select product_id as "productId", count(*) as submitted,
         count(*) filter (where published) as published
       from reviewed_products
       where product_id ~ '^[A-Za-z0-9_:./-]{1,128}$'
       group by product_id order by submitted desc, product_id limit ${TOP_PRODUCTS}
     ), receipts as materialized (
       -- Join on the tenant and unique dispatch key before expanding products.
       -- Keep JSON selectivity estimates out of the join plan.
       select o.order_id, o.reviewed, receipt->'invitationProductIds' as ids, case
         when s.record @> '{"state":"completed","result":{"ok":true}}'
         and s.record->>'workspaceId' = o.tenant_id::text
         and receipt->>'status' in ('sent','queued')
         and s.record->>'provider' = receipt->>'provider'
         and jsonb_typeof(receipt->'deliveryId') = 'string' and receipt->>'deliveryId' <> ''
         and s.record->'deliveryId' = receipt->'deliveryId'
         and coalesce(receipt->'providerMessageId', receipt->'deliveryId') = to_jsonb(o.provider_message_id)
         then case
           when (receipt->>'provider', receipt->>'invitationAdapter') in
             (('resend','resend'), ('resend','campaigns'), ('ses_tenant','ses_tenant')) then 'email'
           when receipt->>'provider' = 'resend' and receipt->>'invitationAdapter' = 'klaviyo_event'
             then 'klaviyoEvent'
         end
       end as route
       from orders o join mail_send_idempotency s
         on s.tenant_id = o.tenant_id
           and s.scoped_key = o.tenant_id::text || ':reviews:' || o.request_id::text || ':first'
       cross join lateral (select s.record->'result' as receipt) r
       where s.tenant_id = $1 and o.selected and o.identified and o.provider_message_id <> ''
     ), selections as (
       -- A missing selection can predate product capture. An explicit null,
       -- malformed selection or product list on an event invalidates the route.
       select order_id, reviewed, route, valid.products
       from receipts
       left join lateral (
         select array_agg(product_id) as products
         from jsonb_array_elements(
           case when route = 'email' and jsonb_typeof(ids) = 'array' then
             case when jsonb_array_length(ids) between 1 and 7 then ids end
           end
         ) as items(item)
         cross join lateral (select (item #>> '{}') collate "C" as product_id) p
         having count(distinct product_id) = count(*)
           and bool_and(jsonb_typeof(item) = 'string'
             and octet_length(product_id) between 1 and 128 and product_id !~ '[^A-Za-z0-9_:./-]')
       ) valid on true
       where route is not null and (ids is null or valid.products is not null)
     ), route_counts as (
       -- Test membership in the same published set once per order. Avoid
       -- a nested loop over a CTE estimated at just one published row.
       select route, json_build_object(
         'sent', count(*), 'reviewed', count(*) filter (where reviewed),
         'published', count(*) filter (where order_id in (select order_id from published_orders))
       ) as counts
       from selections
       group by route
     ), leading_invitations as (
       select p.product_id collate "C" as "productId", count(*) as invited,
         count(v.order_id) as submitted, count(*) filter (where v.published) as published
       from selections s cross join lateral unnest(s.products) as p(product_id)
       left join reviewed_products v on v.order_id = s.order_id and v.product_id = p.product_id
       group by 1 order by invited desc, 1 limit ${TOP_PRODUCTS}
     )
     select count(*) filter (where selected)::int as sent,
       count(*) filter (where ${inPrevious("sent_at")})::int as "previousSent",
       count(*) filter (where selected and reviewed)::int as reviewed,
       count(*) filter (where selected and delivered)::int as delivered,
       count(*) filter (where selected and opened)::int as opened,
       count(*) filter (where selected and clicked)::int as clicked,
       count(*) filter (where selected and bounced)::int as bounced,
       (select count(*)::int from published_orders) as published,
       (select json_object_agg(route, counts) from route_counts) as "knownRoutes",
       (select coalesce(json_agg(p order by submitted desc, "productId"), '[]')
        from leading_products p) as products,
       json_build_object(
         'coveredOrders', (select count(products) from selections),
         'products', (select coalesce(json_agg(p order by invited desc, "productId"), '[]')
                      from leading_invitations p)
       ) as invitations,
       (select json_build_object(
         'due', count(*),
         'sent', count(*) filter (where confirmed),
         'late', count(*) filter (where confirmed and sent_at > scheduled_at),
         'skipped', count(*) filter (where state = 'not_requested' and exit_reason <> 'send_failed'),
         'failed', count(*) filter (where exit_reason = 'send_failed'),
         'unconfirmed', count(*) filter (where state <> 'not_requested' and confirmed is not true)
       ) from scheduled) as schedule
     from orders`,
    [tenantId, ...times],
  );
  const { sent, reviewed, previousSent, knownRoutes, ...outcomes } = requestRows[0]!;
  const email = knownRoutes?.email ?? { sent: 0, reviewed: 0, published: 0 };
  const klaviyoEvent = knownRoutes?.klaviyoEvent ?? { sent: 0, reviewed: 0, published: 0 };
  // Unknown and erased receipts remain in the denominator without rejoining every order.
  const unclassified = {
    sent: sent - email.sent - klaviyoEvent.sent,
    reviewed: reviewed - email.reviewed - klaviyoEvent.reviewed,
    published: outcomes.published - email.published - klaviyoEvent.published,
  };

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
    requests: { sent, reviewed, previousSent: window ? previousSent : null },
    requestCohort: { measuredAt: now, ...outcomes, routes: { email, klaviyoEvent, unclassified } },
    timeline,
    undated: received.undated,
    sources: [...new Set(current.map((row) => row.source))]
      .map((source) => ({ source, ...ratingOf(current.filter((row) => row.source === source)) }))
      .toSorted((a, b) => b.count - a.count || a.source.localeCompare(b.source)),
    topProducts,
  };
}
