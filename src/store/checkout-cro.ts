import type { QuoteCandidate, StoreSummarySnapshot } from "../domain/checkout-cro.ts";
import type { VariantAggregateInput } from "../domain/cro-stats.ts";
import type { Db } from "./db.ts";

/**
 * Recomputes `store_rating_summary` in Postgres using a single SQL set aggregation over
 * published reviews (`published_revision` only).
 */
export async function refreshStoreRatingSummary(
  db: Pick<Db, "query">,
  tenantId: string,
  now: Date,
): Promise<StoreSummarySnapshot> {
  // A separate statement gives the aggregate a fresh snapshot after waiting.
  await db.query(
    "select pg_advisory_xact_lock(hashtextextended($1::text || ':store_rating_summary', 0))",
    [tenantId],
  );
  const { rows } = await db.query<{
    publishedCount: number;
    verifiedCount: number;
    ratingSum: number;
    verifiedRatingSum: number;
  }>(
    `with agg as (
       select
         count(*)::int as published_count,
         count(*) filter (where r.app_verification_status = 'verified_buyer')::int as verified_count,
         coalesce(sum(v.rating), 0)::int as rating_sum,
         coalesce(sum(v.rating) filter (where r.app_verification_status = 'verified_buyer'), 0)::int as verified_rating_sum,
         array[
           count(*) filter (where v.rating = 1)::int,
           count(*) filter (where v.rating = 2)::int,
           count(*) filter (where v.rating = 3)::int,
           count(*) filter (where v.rating = 4)::int,
           count(*) filter (where v.rating = 5)::int
         ] as histogram
       from review r
       join review_revision v on v.review_id = r.id and v.n = r.published_revision
       where r.tenant_id = $1 and r.state = 'published'
     )
     insert into store_rating_summary
       (tenant_id, published_count, verified_count, rating_sum, verified_rating_sum, histogram, updated_at)
     select $1, published_count, verified_count, rating_sum, verified_rating_sum, histogram, $2
     from agg
     on conflict (tenant_id) do update set
       published_count = excluded.published_count,
       verified_count = excluded.verified_count,
       rating_sum = excluded.rating_sum,
       verified_rating_sum = excluded.verified_rating_sum,
       histogram = excluded.histogram,
       updated_at = excluded.updated_at
     returning
       published_count as "publishedCount",
       verified_count as "verifiedCount",
       rating_sum as "ratingSum",
       verified_rating_sum as "verifiedRatingSum"`,
    [tenantId, now],
  );
  const row = rows[0];
  if (!row) {
    return {
      publishedCount: 0,
      verifiedCount: 0,
      averageRating: null,
      verifiedAverageRating: null,
    };
  }
  return {
    publishedCount: row.publishedCount,
    verifiedCount: row.verifiedCount,
    averageRating: row.publishedCount > 0 ? row.ratingSum / row.publishedCount : null,
    verifiedAverageRating: row.verifiedCount > 0 ? row.verifiedRatingSum / row.verifiedCount : null,
  };
}

/** Single indexed point lookup on `store_rating_summary`; initializes lazily if absent. */
export async function readStoreRatingSummary(
  db: Pick<Db, "query">,
  tenantId: string,
  now: Date,
): Promise<StoreSummarySnapshot> {
  const { rows } = await db.query<{
    publishedCount: number;
    verifiedCount: number;
    ratingSum: number;
    verifiedRatingSum: number;
  }>(
    `select
       published_count as "publishedCount",
       verified_count as "verifiedCount",
       rating_sum as "ratingSum",
       verified_rating_sum as "verifiedRatingSum"
     from store_rating_summary
     where tenant_id = $1`,
    [tenantId],
  );
  const row = rows[0];
  if (!row) return refreshStoreRatingSummary(db, tenantId, now);
  return {
    publishedCount: row.publishedCount,
    verifiedCount: row.verifiedCount,
    averageRating: row.publishedCount > 0 ? row.ratingSum / row.publishedCount : null,
    verifiedAverageRating: row.verifiedCount > 0 ? row.verifiedRatingSum / row.verifiedCount : null,
  };
}

/**
 * Finds the top published quote for `quote_card`.
 * Strictly joins `state = 'published'` and `published_revision` so pending/rejected edits never leak.
 * Prefers exact cart `productIds` first when `matchMode === 'cart_product_first'`, falling back to
 * store-wide top verified review.
 */
export async function findTopPublishedQuote(
  db: Pick<Db, "query">,
  params: {
    readonly tenantId: string;
    readonly cartProductIds: readonly string[];
    readonly matchMode: "cart_product_first" | "store_top";
    readonly verifiedOnly: boolean;
    readonly minRating: 4 | 5;
  },
): Promise<QuoteCandidate | null> {
  const { rows } = await db.query<QuoteCandidate>(
    `select
       r.id as "reviewId",
       r.product_id as "productId",
       v.rating,
       v.body,
       r.author_display_name as "authorName",
       (r.app_verification_status = 'verified_buyer') as "verifiedBuyer",
       coalesce((r.incentive->>'disclosed')::boolean,false) as "incentiveDisclosed",
       r.affiliation
     from review r
     join review_revision v on v.review_id = r.id and v.n = r.published_revision
     where r.tenant_id = $1
       and r.state = 'published'
       and v.rating >= $2
       and ($3::boolean = false or r.app_verification_status = 'verified_buyer')
     order by
       case
         when $4::text = 'cart_product_first' and r.product_id = any($5::text[]) then 0
         else 1
       end asc,
       v.rating desc,
       r.submitted_at desc,
       r.id desc
     limit 1`,
    [
      params.tenantId,
      params.minRating,
      params.verifiedOnly,
      params.matchMode,
      params.cartProductIds,
    ],
  );
  return rows[0] ?? null;
}

/** The exposure primary key is the durable cart assignment. */
export async function readCheckoutAssignment(
  db: Db,
  tenantId: string,
  experimentId: string,
  cartToken: string,
): Promise<string | null> {
  const { rows } = await db.query<{ variant_key: string }>(
    "select variant_key from checkout_cro_exposure where tenant_id=$1 and experiment_id=$2 and cart_token=$3",
    [tenantId, experimentId, cartToken],
  );
  return rows[0]?.variant_key ?? null;
}

export async function lockCheckoutAssignment(
  db: Db,
  tenantId: string,
  experimentId: string,
  cartToken: string,
) {
  // Serialize first renders even when the exposure row does not yet exist.
  await db.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [
    JSON.stringify([tenantId, experimentId, cartToken]),
  ]);
}

export async function recordCheckoutExposure(
  db: Pick<Db, "query">,
  input: {
    readonly tenantId: string;
    readonly experimentId: string;
    readonly cartToken: string;
    readonly variantKey: string;
    readonly slot: string;
    readonly currencyCode: string;
    readonly subtotalCents: number;
    readonly exposedAt: Date;
  },
): Promise<boolean> {
  const { rowCount } = await db.query(
    `insert into checkout_cro_exposure
       (tenant_id, experiment_id, cart_token, variant_key, slot, currency_code, subtotal_cents, exposed_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8)
     on conflict (tenant_id, experiment_id, cart_token) do update
       set variant_key = excluded.variant_key, exposed_at = excluded.exposed_at,
           slot = excluded.slot, currency_code = excluded.currency_code,
           subtotal_cents = excluded.subtotal_cents
       where checkout_cro_exposure.variant_key <> excluded.variant_key`,
    [
      input.tenantId,
      input.experimentId,
      input.cartToken,
      input.variantKey,
      input.slot,
      input.currencyCode,
      Math.max(0, Math.round(input.subtotalCents)),
      input.exposedAt,
    ],
  );
  return (rowCount ?? 0) > 0;
}

export async function recordCheckoutOrderAttribution(
  db: Pick<Db, "query">,
  input: {
    readonly tenantId: string;
    readonly experimentId: string;
    readonly orderId: string;
    readonly variantKey: string;
    readonly cartToken: string | null;
    readonly currencyCode: string;
    readonly orderTotalCents: number;
    readonly attributedAt: Date;
  },
): Promise<boolean> {
  const { rowCount } = await db.query(
    `insert into checkout_cro_order_attribution
       (tenant_id, experiment_id, order_id, variant_key, cart_token, currency_code, order_total_cents, attributed_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8)
     on conflict (tenant_id, experiment_id, order_id) do nothing`,
    [
      input.tenantId,
      input.experimentId,
      input.orderId,
      input.variantKey,
      input.cartToken,
      input.currencyCode,
      Math.max(0, Math.round(input.orderTotalCents)),
      input.attributedAt,
    ],
  );
  return (rowCount ?? 0) > 0;
}

/** SQL set-operation refresh of daily experiment lift rollups in Postgres. */
export async function refreshDailyRollupsSql(
  db: Pick<Db, "query">,
  tenantId: string,
  now: Date,
): Promise<number> {
  const { rowCount } = await db.query(
    `with exp_days as (
       select
         experiment_id,
         variant_key,
         (exposed_at at time zone 'UTC')::date as day_utc,
         max(currency_code) as currency_code,
         count(*)::int as sessions
       from checkout_cro_exposure
       where tenant_id = $1
       group by experiment_id, variant_key, (exposed_at at time zone 'UTC')::date
     ),
     ord_days as (
       select
         experiment_id,
         variant_key,
         (attributed_at at time zone 'UTC')::date as day_utc,
         max(currency_code) as currency_code,
         count(*)::int as orders,
         coalesce(sum(order_total_cents), 0)::bigint as revenue_cents,
         coalesce(sum(order_total_cents::numeric * order_total_cents::numeric), 0) as revenue_sq_sum
       from checkout_cro_order_attribution
       where tenant_id = $1
       group by experiment_id, variant_key, (attributed_at at time zone 'UTC')::date
     ),
     merged as (
       select
         coalesce(e.experiment_id, o.experiment_id) as experiment_id,
         coalesce(e.variant_key, o.variant_key) as variant_key,
         coalesce(e.day_utc, o.day_utc) as day_utc,
         coalesce(e.currency_code, o.currency_code, 'USD') as currency_code,
         coalesce(e.sessions, 0) as sessions,
         coalesce(o.orders, 0) as orders,
         coalesce(o.revenue_cents, 0) as revenue_cents,
         coalesce(o.revenue_sq_sum, 0) as revenue_sq_sum
       from exp_days e
       full outer join ord_days o
         on e.experiment_id = o.experiment_id
        and e.variant_key = o.variant_key
        and e.day_utc = o.day_utc
     )
     insert into checkout_cro_daily_rollup
       (tenant_id, experiment_id, variant_key, day_utc, currency_code, sessions, orders, revenue_cents, revenue_sq_sum, updated_at)
     select $1, experiment_id, variant_key, day_utc, currency_code, sessions, orders, revenue_cents, revenue_sq_sum, $2
     from merged
     on conflict (tenant_id, experiment_id, variant_key, day_utc) do update set
       currency_code = excluded.currency_code,
       sessions = excluded.sessions,
       orders = excluded.orders,
       revenue_cents = excluded.revenue_cents,
       revenue_sq_sum = excluded.revenue_sq_sum,
       updated_at = excluded.updated_at`,
    [tenantId, now],
  );
  return rowCount ?? 0;
}

export async function readExperimentAggregates(
  db: Pick<Db, "query">,
  tenantId: string,
  experimentId: string,
): Promise<VariantAggregateInput[]> {
  const { rows } = await db.query<{
    variantKey: string;
    sessions: string;
    orders: string;
    convertedSessions: string;
    revenueCents: string;
    revenueSqSumCents: string;
  }>(
    `with exp_agg as (
       select variant_key, count(*)::bigint as sessions
       from checkout_cro_exposure
       where tenant_id = $1 and experiment_id = $2
       group by variant_key
     ),
     ord_agg as (
       select
         variant_key,
         count(*)::bigint as orders,
         count(distinct cart_token) as converted_sessions,
         coalesce(sum(order_total_cents), 0)::bigint as revenue_cents,
         coalesce(sum(order_total_cents::numeric * order_total_cents::numeric), 0) as revenue_sq_sum
       from checkout_cro_order_attribution
       where tenant_id = $1 and experiment_id = $2
       group by variant_key
     )
     select
       coalesce(e.variant_key, o.variant_key) as "variantKey",
       coalesce(e.sessions, 0) as sessions,
       coalesce(o.orders, 0) as orders,
       coalesce(o.converted_sessions,0) as "convertedSessions",
       coalesce(o.revenue_cents, 0) as "revenueCents",
       coalesce(o.revenue_sq_sum, 0) as "revenueSqSumCents"
     from exp_agg e
     full outer join ord_agg o on e.variant_key = o.variant_key
     order by "variantKey"`,
    [tenantId, experimentId],
  );
  return rows.map((r) => ({
    variantKey: r.variantKey,
    sessions: Number(r.sessions),
    orders: Number(r.orders),
    convertedSessions: Number(r.convertedSessions),
    revenueCents: Number(r.revenueCents),
    revenueSqSumCents: Number(r.revenueSqSumCents),
  }));
}
