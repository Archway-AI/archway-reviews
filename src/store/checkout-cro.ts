import type { QuoteCandidate, StoreSummarySnapshot } from "../domain/checkout-cro.ts";
import type { VariantAggregateInput } from "../domain/cro-stats.ts";
import type { ReviewsProfileV1 } from "../domain/reviews-profile.ts";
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

/**
 * Applies an O(1) incremental delta to `store_rating_summary` when one or more reviews enter,
 * exit, or update their published rating. Serializes with `refreshStoreRatingSummary` via the same
 * transaction-scoped advisory lock so concurrent refreshes cannot overwrite committed deltas.
 * Returns `true` if the summary row was updated in-place, or `false` if the row does not exist yet
 * (or would underflow, signaling a full `refreshStoreRatingSummary`).
 */
export async function applyStoreRatingSummaryDelta(
  db: Pick<Db, "query">,
  input: {
    readonly tenantId: string;
    readonly countDelta: number;
    readonly verifiedDelta: number;
    readonly ratingDelta: number;
    readonly verifiedRatingDelta: number;
    readonly histDelta: readonly [number, number, number, number, number];
    readonly now: Date;
  },
): Promise<boolean> {
  // Separate lock statement guarantees a fresh MVCC snapshot if a concurrent refresh just inserted/updated the row.
  await db.query(
    "select pg_advisory_xact_lock(hashtextextended($1::text || ':store_rating_summary', 0))",
    [input.tenantId],
  );
  const { rowCount } = await db.query(
    `update store_rating_summary
     set published_count = published_count + $2,
         verified_count = verified_count + $3,
         rating_sum = rating_sum + $4,
         verified_rating_sum = verified_rating_sum + $5,
         histogram = array[
           histogram[1] + $6,
           histogram[2] + $7,
           histogram[3] + $8,
           histogram[4] + $9,
           histogram[5] + $10
         ],
         updated_at = $11
     where tenant_id = $1
       and published_count + $2 >= 0
       and verified_count + $3 >= 0
       and rating_sum + $4 >= 0
       and verified_rating_sum + $5 >= 0
       and histogram[1] + $6 >= 0
       and histogram[2] + $7 >= 0
       and histogram[3] + $8 >= 0
       and histogram[4] + $9 >= 0
       and histogram[5] + $10 >= 0`,
    [
      input.tenantId,
      input.countDelta,
      input.verifiedDelta,
      input.ratingDelta,
      input.verifiedRatingDelta,
      input.histDelta[0],
      input.histDelta[1],
      input.histDelta[2],
      input.histDelta[3],
      input.histDelta[4],
      input.now,
    ],
  );
  return (rowCount ?? 0) === 1;
}

/**
 * Fetches the active tenant profile revision, precomputed store rating summary, and any existing
 * sticky experiment assignments for `cartToken` in ONE read-only SQL round-trip.
 */
export async function readRenderContext(
  db: Pick<Db, "query">,
  tenantId: string,
  cartToken: string,
): Promise<{
  readonly profile: ReviewsProfileV1;
  readonly summary: StoreSummarySnapshot | null;
  readonly assignments: Readonly<Record<string, string>>;
} | null> {
  const { rows } = await db.query<{
    profile: ReviewsProfileV1;
    publishedCount: number | null;
    verifiedCount: number | null;
    ratingSum: number | null;
    verifiedRatingSum: number | null;
    assignments: Record<string, string>;
  }>(
    `with rev as (
       select profile
       from tenant_profile_revision
       where tenant_id = $1
       order by version desc
       limit 1
     )
     select
       rev.profile,
       s.published_count as "publishedCount",
       s.verified_count as "verifiedCount",
       s.rating_sum as "ratingSum",
       s.verified_rating_sum as "verifiedRatingSum",
       coalesce(
         (select jsonb_object_agg(e.experiment_id, e.variant_key)
          from checkout_cro_exposure e
          where e.tenant_id = $1 and e.cart_token = $2),
         '{}'::jsonb
       ) as assignments
     from rev
     left join store_rating_summary s on s.tenant_id = $1`,
    [tenantId, cartToken],
  );
  const row = rows[0];
  if (!row) return null;
  const summary: StoreSummarySnapshot | null =
    row.publishedCount === null
      ? null
      : {
          publishedCount: row.publishedCount,
          verifiedCount: row.verifiedCount ?? 0,
          averageRating: row.publishedCount > 0 ? (row.ratingSum ?? 0) / row.publishedCount : null,
          verifiedAverageRating:
            (row.verifiedCount ?? 0) > 0
              ? (row.verifiedRatingSum ?? 0) / (row.verifiedCount ?? 1)
              : null,
        };
  return { profile: row.profile, summary, assignments: row.assignments ?? {} };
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
 * Strictly filters `state = 'published'` and reads `published_rating` (populated only from
 * `published_revision` on publish) so pending/rejected edits never leak.
 * Uses O(log N) B-tree index seeks ordered by `(published_rating desc, submitted_at desc, id desc)`
 * (per cart product via LATERAL, then store fallback) and joins `review_revision` only ONCE after
 * `LIMIT 1`, avoiding full-store scans even when a product has zero 5-star reviews.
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
  const verifiedClause = params.verifiedOnly
    ? "and r.app_verification_status = 'verified_buyer'"
    : "";
  const hasCart = params.matchMode === "cart_product_first" && params.cartProductIds.length > 0;
  const ratingCond = params.minRating === 5 ? "r.published_rating = 5" : "r.published_rating >= 4";

  const storeBranch = `(
    select
      r.id,
      r.product_id,
      r.published_revision,
      r.published_rating,
      r.author_display_name,
      r.app_verification_status,
      r.incentive,
      r.affiliation
    from review r
    where r.tenant_id = $1
      and r.state = 'published'
      and ${ratingCond}
      ${verifiedClause}
    order by r.published_rating desc, r.submitted_at desc, r.id desc
    limit 1
  )`;

  const winnerCte = hasCart
    ? `(
        select
          q.id,
          q.product_id,
          q.published_revision,
          q.published_rating,
          q.author_display_name,
          q.app_verification_status,
          q.incentive,
          q.affiliation
        from unnest($2::text[]) as p(product_id)
        cross join lateral (
          select
            r.id,
            r.product_id,
            r.published_revision,
            r.published_rating,
            r.submitted_at,
            r.author_display_name,
            r.app_verification_status,
            r.incentive,
            r.affiliation
          from review r
          where r.tenant_id = $1
            and r.state = 'published'
            and r.subject_kind = 'product'
            and r.product_id = p.product_id
            and ${ratingCond}
            ${verifiedClause}
          order by r.published_rating desc, r.submitted_at desc, r.id desc
          limit 1
        ) q
        order by q.published_rating desc, q.submitted_at desc, q.id desc
        limit 1
      )
      union all
      ${storeBranch}
      limit 1`
    : storeBranch;

  const queryParams: unknown[] = hasCart
    ? [params.tenantId, params.cartProductIds]
    : [params.tenantId];

  const { rows } = await db.query<QuoteCandidate>(
    `with winner as (
       ${winnerCte}
     )
     select
       w.id as "reviewId",
       w.product_id as "productId",
       w.published_rating as rating,
       v.body,
       w.author_display_name as "authorName",
       (w.app_verification_status = 'verified_buyer') as "verifiedBuyer",
       coalesce((w.incentive->>'disclosed')::boolean, false) as "incentiveDisclosed",
       w.affiliation
     from winner w
     join review_revision v on v.review_id = w.id and v.n = w.published_revision`,
    queryParams,
  );
  return rows[0] ?? null;
}

/**
 * Atomically resolves or inserts the durable sticky variant assignment for `(tenant, experiment, cart)`
 * in one SQL statement without an advisory lock. If an existing exposure holds a variant key no
 * longer present in `validVariantKeys`, it is atomically reassigned to `candidateVariantKey`.
 */
export async function upsertCheckoutAssignment(
  db: Db,
  input: {
    readonly tenantId: string;
    readonly experimentId: string;
    readonly cartToken: string;
    readonly candidateVariantKey: string;
    readonly validVariantKeys: readonly string[];
    readonly slot: string;
    readonly currencyCode: string;
    readonly subtotalCents: number;
    readonly exposedAt: Date;
  },
): Promise<{ readonly variantKey: string; readonly newlyExposed: boolean }> {
  const { rows } = await db.query<{ variantKey: string; newlyExposed: boolean }>(
    `with ins as (
       insert into checkout_cro_exposure
         (tenant_id, experiment_id, cart_token, variant_key, slot, currency_code, subtotal_cents, exposed_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8)
       on conflict (tenant_id, experiment_id, cart_token) do update set
         variant_key = excluded.variant_key,
         exposed_at = excluded.exposed_at,
         slot = excluded.slot,
         currency_code = excluded.currency_code,
         subtotal_cents = excluded.subtotal_cents
       where not (checkout_cro_exposure.variant_key = any($9::text[]))
       returning variant_key, true as newly_exposed
     )
     select variant_key as "variantKey", newly_exposed as "newlyExposed" from ins
     union all
     select variant_key as "variantKey", false as "newlyExposed"
     from checkout_cro_exposure
     where tenant_id = $1 and experiment_id = $2 and cart_token = $3
       and not exists (select 1 from ins)
     limit 1`,
    [
      input.tenantId,
      input.experimentId,
      input.cartToken,
      input.candidateVariantKey,
      input.slot,
      input.currencyCode,
      Math.max(0, Math.round(input.subtotalCents)),
      input.exposedAt,
      input.validVariantKeys,
    ],
  );
  if (rows[0]) return rows[0];
  // Rare MVCC first-insert race: another transaction inserted and committed while we waited on the
  // unique key conflict, so the CTE's snapshot missed it. A fresh read observes the committed row.
  const committed = await readCheckoutAssignment(
    db,
    input.tenantId,
    input.experimentId,
    input.cartToken,
  );
  return { variantKey: committed ?? input.candidateVariantKey, newlyExposed: false };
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
  { fullBackfill = false }: { fullBackfill?: boolean } = {},
): Promise<number> {
  const since = new Date(now.getTime() - 14 * 86_400_000);
  since.setUTCHours(0, 0, 0, 0);
  const { rowCount } = await db.query(
    `with exp_days as (
       select
         experiment_id,
         variant_key,
         (exposed_at at time zone 'UTC')::date as day_utc,
         max(currency_code) as currency_code,
         count(*)::int as sessions
       from checkout_cro_exposure
       where tenant_id = $1 and exposed_at >= $3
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
       where tenant_id = $1 and attributed_at >= $3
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
    [tenantId, now, fullBackfill ? "-infinity" : since],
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
