import type {
  AttributionMatchedBy,
  AttributionRollupRow,
  EngagementCount,
  EngagementKind,
  EngagementMatch,
} from "../domain/attribution.ts";
import { MAX_EVENT_COUNT } from "../domain/attribution.ts";
import type { Db } from "./db.ts";

type Query = Pick<Db, "query">;

/**
 * Adds one beacon batch to the tenant's engagement rows for `day`. A repeat raises `event_count`
 * up to the cap, moves `last_at` to `receivedAt`, and keeps a cart hash once one is known.
 */
export async function upsertEngagement(
  db: Query,
  input: {
    readonly tenantId: string;
    readonly day: string;
    readonly sessionHash: string;
    readonly cartHash: string | null;
    readonly counts: readonly EngagementCount[];
    readonly receivedAt: Date;
  },
): Promise<void> {
  await db.query(
    `insert into review_engagement_event
       (tenant_id, day, session_token_hash, product_id, kind, cart_token_hash, event_count,
        first_at, last_at, received_at)
     select $1, $2::date, $3, c.product_id, c.kind, $4, least($8::int, c.event_count), $5, $5, $5
     from unnest($6::text[], $7::text[], $9::int[]) as c(product_id, kind, event_count)
     order by c.product_id, c.kind
     on conflict (tenant_id, day, session_token_hash, product_id, kind) do update set
       event_count = least($8::int, review_engagement_event.event_count + excluded.event_count),
       last_at = excluded.last_at,
       received_at = excluded.received_at,
       cart_token_hash = coalesce(excluded.cart_token_hash, review_engagement_event.cart_token_hash)`,
    [
      input.tenantId,
      input.day,
      input.sessionHash,
      input.cartHash,
      input.receivedAt,
      input.counts.map((c) => c.productId),
      input.counts.map((c) => c.kind),
      MAX_EVENT_COUNT,
      input.counts.map((c) => c.count),
    ],
  );
}

/**
 * The (product, kind) pairs of `productIds` that the session or the cart engaged with, with
 * `last_at` in `from`..`to`. `bySession` is true when a session-hash row matched.
 */
export async function findEngagementMatches(
  db: Query,
  input: {
    readonly tenantId: string;
    readonly sessionHash: string | null;
    readonly cartHash: string | null;
    readonly productIds: readonly string[];
    readonly from: Date;
    readonly to: Date;
  },
): Promise<EngagementMatch[]> {
  const { rows } = await db.query<{
    product_id: string;
    kind: EngagementKind;
    by_session: boolean;
  }>(
    `select product_id, kind, coalesce(bool_or(session_token_hash = $2), false) as by_session
     from review_engagement_event
     where tenant_id = $1
       and (session_token_hash = $2 or cart_token_hash = $3)
       and product_id = any($4::text[])
       and last_at >= $5 and last_at <= $6
     group by product_id, kind`,
    [input.tenantId, input.sessionHash, input.cartHash, input.productIds, input.from, input.to],
  );
  return rows.map((row) => ({
    productId: row.product_id,
    kind: row.kind,
    bySession: row.by_session,
  }));
}

/**
 * Lock the order before testing its flags so a concurrent cancellation or erasure
 * takes effect even if the replay started with an older snapshot. Attribution also
 * works without collection, in which case there is no order context to exclude.
 */
export async function insertAttributedOrder(
  db: Query,
  input: {
    readonly tenantId: string;
    readonly orderId: string;
    readonly orderedAt: Date;
    readonly matchedBy: AttributionMatchedBy;
    readonly influenced: boolean;
    readonly influencedRevenueCents: number;
    readonly currencyCode: string;
    readonly productIds: readonly string[];
    readonly attributedAt: Date;
  },
): Promise<boolean> {
  const { rowCount } = await db.query(
    `with context as (
       select cancelled_at, revoked_at, is_test_order from review_request_order
       where tenant_id = $1 and order_id = $2
       for share
     )
     insert into review_attributed_order
       (tenant_id, order_id, ordered_at, matched_by, influenced, influenced_revenue_cents,
        currency_code, product_ids, attributed_at)
     select $1, $2, $3, $4, $5, $6, $7, $8, $9
     where not exists (
       select 1 from context
       where cancelled_at is not null or revoked_at is not null or is_test_order
     )
     on conflict (tenant_id, order_id) do nothing`,
    [
      input.tenantId,
      input.orderId,
      input.orderedAt,
      input.matchedBy,
      input.influenced,
      input.influencedRevenueCents,
      input.currencyCode,
      input.productIds,
      input.attributedAt,
    ],
  );
  return (rowCount ?? 0) > 0;
}

/**
 * Deletes the attributed rows of `orderIds` and returns the UTC day each was placed on, one entry
 * per deleted row, so the caller can recount those rollup days.
 */
export async function deleteAttributedOrders(
  db: Query,
  tenantId: string,
  orderIds: readonly string[],
): Promise<string[]> {
  const { rows } = await db.query<{ day: string }>(
    `with gone as (
       delete from review_attributed_order
       where tenant_id = $1 and order_id = any($2::text[])
       returning ordered_at
     )
     select (ordered_at at time zone 'UTC')::date::text as day from gone`,
    [tenantId, [...orderIds]],
  );
  return rows.map((row) => row.day);
}

/**
 * Deletes the attributed rows of `orderIds`, then recounts the rollup days they were on, in the
 * caller's transaction. The deleted rows can no longer mark their days as touched, so the days
 * are recounted here, not left to the next refresh. Returns the number of rows deleted. The
 * caller holds the tenant row lock (`lockTenantLifecycle`) first.
 */
export async function removeAttributedOrders(
  db: Query,
  input: {
    readonly tenantId: string;
    readonly orderIds: readonly string[];
    readonly refreshedAt: Date;
    readonly maxOrderAgeMs: number;
    readonly skewMs: number;
    readonly skipEmptyDays?: boolean;
  },
): Promise<number> {
  if (input.orderIds.length === 0) return 0;
  await lockAttributionRollups(db, input.tenantId);
  const deletedDays = await deleteAttributedOrders(db, input.tenantId, input.orderIds);
  await recomputeRollupDays(db, {
    tenantId: input.tenantId,
    days: [...new Set(deletedDays)],
    refreshedAt: input.refreshedAt,
    maxOrderAgeMs: input.maxOrderAgeMs,
    skewMs: input.skewMs,
    skipEmptyDays: input.skipEmptyDays === true,
  });
  return deletedDays.length;
}

/** Makes the caller's transaction the only rollup writer for the tenant. */
export async function lockAttributionRollups(db: Query, tenantId: string): Promise<void> {
  await db.query(
    "select pg_advisory_xact_lock(hashtextextended($1::text || ':review_attribution_rollup', 0))",
    [tenantId],
  );
}

/** The tenant's rollup watermark, or null before its first complete refresh. */
export async function readRollupWatermark(db: Query, tenantId: string): Promise<Date | null> {
  const { rows } = await db.query<{ watermark: Date }>(
    "select watermark_at as watermark from attribution_rollup_state where tenant_id = $1",
    [tenantId],
  );
  return rows[0]?.watermark ?? null;
}

/** Moves the watermark forward only, so a pass that read its clock earlier never moves it back. */
export async function saveRollupWatermark(
  db: Query,
  tenantId: string,
  watermarkAt: Date,
): Promise<void> {
  await db.query(
    `insert into attribution_rollup_state (tenant_id, watermark_at) values ($1, $2)
     on conflict (tenant_id) do update
       set watermark_at = greatest(attribution_rollup_state.watermark_at, excluded.watermark_at),
         updated_at = now()`,
    [tenantId, watermarkAt],
  );
}

/**
 * The UTC days to recount, newest first, at most `limit`. Only rows received or attributed after
 * `since` are read. A day is touched when it has no rollup row, when a row was stamped after the
 * day's `refreshed_at`, or once more for late commits: a row stamped in the `overlapMs` before
 * `refreshed_at` may have committed after that recount, so the day is recounted on the first
 * pass at least `overlapMs` later. Each day keeps its own `refreshed_at`: a targeted recount of
 * one day (`removeAttributedOrders`), or a call that stops at `limit`, never marks another day as
 * rolled up.
 */
export async function readTouchedRollupDays(
  db: Query,
  input: {
    readonly tenantId: string;
    readonly since: Date;
    readonly now: Date;
    readonly overlapMs: number;
    readonly limit: number;
  },
): Promise<string[]> {
  const { rows } = await db.query<{ day: string }>(
    `with changed as (
       select e.day, max(e.received_at) as changed_at
       from review_engagement_event e
       where e.tenant_id = $1 and e.received_at > $2
       group by e.day
       union all
       select (o.ordered_at at time zone 'UTC')::date, max(o.attributed_at)
       from review_attributed_order o
       where o.tenant_id = $1 and o.attributed_at > $2
       group by 1
     )
     select c.day::text as day
     from changed c
     left join review_attribution_daily_rollup r on r.tenant_id = $1 and r.day = c.day
     group by c.day, r.refreshed_at
     having r.refreshed_at is null
       or max(c.changed_at) > r.refreshed_at
       or (max(c.changed_at) > r.refreshed_at - make_interval(secs => $3::float8 / 1000)
         and $5::timestamptz >= r.refreshed_at + make_interval(secs => $3::float8 / 1000))
     order by c.day desc
     limit $4`,
    [input.tenantId, input.since, input.overlapMs, input.limit, input.now],
  );
  return rows.map((row) => row.day);
}

/**
 * Recomputes each of `days` from the raw tables and overwrites its rollup row. A day with no raw
 * rows left gets zeros. `maxOrderAgeMs` and `skewMs` bound the order scan to the `attributed_at`
 * index: an order is attributed at most that long after, or that long before, it was placed.
 * With `skipEmptyDays` (a tenant being redacted), a day with no raw rows left loses its rollup row
 * instead of getting a row of zeros.
 */
export async function recomputeRollupDays(
  db: Query,
  input: {
    readonly tenantId: string;
    readonly days: readonly string[];
    readonly refreshedAt: Date;
    readonly maxOrderAgeMs: number;
    readonly skewMs: number;
    readonly skipEmptyDays?: boolean;
  },
): Promise<number> {
  if (input.days.length === 0) return 0;
  const skipEmptyDays = input.skipEmptyDays === true;
  if (skipEmptyDays) {
    await db.query(
      "delete from review_attribution_daily_rollup where tenant_id = $1 and day = any($2::date[])",
      [input.tenantId, input.days],
    );
  }
  const { rowCount } = await db.query(
    `with days as (
       select unnest($2::date[]) as day
     ),
     bounds as (
       select min(day)::timestamp at time zone 'UTC' - make_interval(secs => $5::float8 / 1000)
                as lo,
              (max(day) + 1)::timestamp at time zone 'UTC' + make_interval(secs => $4::float8 / 1000)
                as hi
       from days
     ),
     ev as (
       select e.day,
         coalesce(sum(e.event_count) filter (where e.kind = 'widget_viewed'), 0)::int as widget_views,
         (count(distinct e.session_token_hash) filter (where e.kind = 'widget_viewed'))::int
           as viewing_sessions,
         (count(distinct e.session_token_hash) filter (where e.kind <> 'widget_viewed'))::int
           as interacting_sessions,
         coalesce(sum(e.event_count) filter (where e.kind = 'filter_used'), 0)::int as filter_uses,
         coalesce(sum(e.event_count) filter (where e.kind = 'media_opened'), 0)::int as media_opens,
         coalesce(sum(e.event_count) filter (where e.kind = 'qa_viewed'), 0)::int as qa_views,
         coalesce(sum(e.event_count) filter (where e.kind = 'review_clicked'), 0)::int
           as review_clicks
       from review_engagement_event e
       where e.tenant_id = $1 and e.day = any($2::date[])
       group by e.day
     ),
     orders as (
       select (o.ordered_at at time zone 'UTC')::date as day, o.influenced, o.currency_code,
              o.influenced_revenue_cents
       from review_attributed_order o, bounds
       where o.tenant_id = $1
         and o.attributed_at >= bounds.lo and o.attributed_at < bounds.hi
         and (o.ordered_at at time zone 'UTC')::date = any($2::date[])
     ),
     ord as (
       select day,
         (count(*) filter (where influenced))::int as influenced_orders,
         (count(*) filter (where not influenced))::int as view_only_orders
       from orders
       group by day
     ),
     rev as (
       select day, jsonb_object_agg(currency_code, cents) as influenced_revenue
       from (
         select day, currency_code, sum(influenced_revenue_cents)::bigint as cents
         from orders
         where influenced
         group by day, currency_code
       ) by_currency
       group by day
     )
     insert into review_attribution_daily_rollup
       (tenant_id, day, widget_views, viewing_sessions, interacting_sessions, filter_uses,
        media_opens, qa_views, review_clicks, influenced_orders, view_only_orders,
        influenced_revenue, refreshed_at)
     select $1, d.day,
       coalesce(ev.widget_views, 0), coalesce(ev.viewing_sessions, 0),
       coalesce(ev.interacting_sessions, 0), coalesce(ev.filter_uses, 0),
       coalesce(ev.media_opens, 0), coalesce(ev.qa_views, 0), coalesce(ev.review_clicks, 0),
       coalesce(ord.influenced_orders, 0), coalesce(ord.view_only_orders, 0),
       coalesce(rev.influenced_revenue, '{}'::jsonb), $3
     from days d
     left join ev on ev.day = d.day
     left join ord on ord.day = d.day
     left join rev on rev.day = d.day
     where not $6::boolean or ev.day is not null or ord.day is not null
     order by d.day
     on conflict (tenant_id, day) do update set
       widget_views = excluded.widget_views,
       viewing_sessions = excluded.viewing_sessions,
       interacting_sessions = excluded.interacting_sessions,
       filter_uses = excluded.filter_uses,
       media_opens = excluded.media_opens,
       qa_views = excluded.qa_views,
       review_clicks = excluded.review_clicks,
       influenced_orders = excluded.influenced_orders,
       view_only_orders = excluded.view_only_orders,
       influenced_revenue = excluded.influenced_revenue,
       refreshed_at = excluded.refreshed_at`,
    [
      input.tenantId,
      input.days,
      input.refreshedAt,
      input.maxOrderAgeMs,
      input.skewMs,
      skipEmptyDays,
    ],
  );
  return rowCount ?? 0;
}

export async function readRollups(
  db: Query,
  tenantId: string,
  from: string,
  to: string,
): Promise<AttributionRollupRow[]> {
  const { rows } = await db.query<{
    day: string;
    widget_views: number;
    viewing_sessions: number;
    interacting_sessions: number;
    filter_uses: number;
    media_opens: number;
    qa_views: number;
    review_clicks: number;
    influenced_orders: number;
    view_only_orders: number;
    influenced_revenue: Record<string, number>;
  }>(
    `select day::text as day, widget_views, viewing_sessions, interacting_sessions, filter_uses,
            media_opens, qa_views, review_clicks, influenced_orders, view_only_orders,
            influenced_revenue
     from review_attribution_daily_rollup
     where tenant_id = $1 and day between $2::date and $3::date
     order by day`,
    [tenantId, from, to],
  );
  return rows.map((row) => ({
    day: row.day,
    widgetViews: row.widget_views,
    viewingSessions: row.viewing_sessions,
    interactingSessions: row.interacting_sessions,
    filterUses: row.filter_uses,
    mediaOpens: row.media_opens,
    qaViews: row.qa_views,
    reviewClicks: row.review_clicks,
    influencedOrders: row.influenced_orders,
    viewOnlyOrders: row.view_only_orders,
    influencedRevenue: Object.fromEntries(
      Object.entries(row.influenced_revenue).map(([code, cents]) => [code, Number(cents)]),
    ),
  }));
}

/** Deletes up to `limit` engagement rows from days before `beforeDay`. Returns the count. */
export async function deleteExpiredEngagement(
  db: Query,
  tenantId: string,
  beforeDay: string,
  limit: number,
): Promise<number> {
  const { rowCount } = await db.query(
    `delete from review_engagement_event
     where ctid in (
       select ctid from review_engagement_event
       where tenant_id = $1 and day < $2::date
       limit $3
     )`,
    [tenantId, beforeDay, limit],
  );
  return rowCount ?? 0;
}

/** Deletes up to `limit` attributed orders attributed before `before`. Returns the count. */
export async function deleteExpiredAttributedOrders(
  db: Query,
  tenantId: string,
  before: Date,
  limit: number,
): Promise<number> {
  const { rowCount } = await db.query(
    `delete from review_attributed_order
     where ctid in (
       select ctid from review_attributed_order
       where tenant_id = $1 and attributed_at < $2
       limit $3
     )`,
    [tenantId, before, limit],
  );
  return rowCount ?? 0;
}
