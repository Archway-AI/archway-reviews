import type { QuoteCandidate, StoreSummarySnapshot } from "../domain/checkout-cro.ts";
import type { VariantAggregateInput } from "../domain/cro-stats.ts";
import type { PlanTier, SubscriptionStatus } from "../domain/billing.ts";
import type { ReviewsProfileV1 } from "../domain/reviews-profile.ts";
import { requiredRow, type Db } from "./db.ts";

/**
 * Makes the caller's transaction the only writer of the tenant's `store_rating_summary` row. Its
 * own statement, so the next statement takes its snapshot after the wait.
 */
export async function lockStoreRatingSummary(
  db: Pick<Db, "query">,
  tenantId: string,
): Promise<void> {
  await db.query(
    "select pg_advisory_xact_lock(hashtextextended($1::text || ':store_rating_summary', 0))",
    [tenantId],
  );
}

/**
 * Recomputes `store_rating_summary` in Postgres using a single SQL set aggregation over
 * published reviews (`published_revision` only).
 */
export async function refreshStoreRatingSummary(
  db: Pick<Db, "query">,
  tenantId: string,
  now: Date,
): Promise<StoreSummarySnapshot> {
  await lockStoreRatingSummary(db, tenantId);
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
  await lockStoreRatingSummary(db, input.tenantId);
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

export interface QuoteSelector {
  readonly matchMode: "cart_product_first" | "store_top";
  readonly verifiedOnly: boolean;
  readonly minRating: 4 | 5;
}

/** Names the quote a `quote_card` shows. Two cards with the same key show the same quote. */
export function quoteKey(selector: QuoteSelector): string {
  return `${selector.matchMode}|${selector.verifiedOnly}|${selector.minRating === 5 ? 5 : 4}`;
}

export interface CheckoutCroBundle {
  readonly tenantId: string;
  /** The tenant's `lifecycle_generation` at this read, as PostgreSQL's bigint text. */
  readonly lifecycleGeneration: string;
  /** The tenant's subscription row, or null for a tenant on the default plan. */
  readonly subscription: {
    readonly planTier: PlanTier;
    readonly status: SubscriptionStatus;
  } | null;
  /** Null for a tenant with no profile revision. */
  readonly profile: ReviewsProfileV1 | null;
  /** Null until the store summary is first computed. */
  readonly summary: StoreSummarySnapshot | null;
  readonly assignments: Readonly<Record<string, string>>;
  /** The top quote for each distinct `quote_card` in the profile, by `quoteKey`. */
  readonly quotes: ReadonlyMap<string, QuoteCandidate | null>;
}

interface CheckoutCroBundleRow {
  readonly tenantId: string;
  readonly lifecycleGeneration: string;
  readonly planTier: PlanTier | null;
  readonly subscriptionStatus: SubscriptionStatus | null;
  readonly profile: ReviewsProfileV1 | null;
  readonly publishedCount: number | null;
  readonly verifiedCount: number | null;
  readonly ratingSum: number | null;
  readonly verifiedRatingSum: number | null;
  readonly assignments: Record<string, string>;
  readonly quotes: readonly (QuoteSelector & { readonly quote: QuoteCandidate | null })[];
}

function bundleFromRow(row: CheckoutCroBundleRow): CheckoutCroBundle {
  const verifiedCount = row.verifiedCount ?? 0;
  return {
    tenantId: row.tenantId,
    lifecycleGeneration: row.lifecycleGeneration,
    subscription:
      row.planTier === null || row.subscriptionStatus === null
        ? null
        : { planTier: row.planTier, status: row.subscriptionStatus },
    profile: row.profile,
    summary:
      row.publishedCount === null
        ? null
        : {
            publishedCount: row.publishedCount,
            verifiedCount,
            averageRating:
              row.publishedCount > 0 ? (row.ratingSum ?? 0) / row.publishedCount : null,
            verifiedAverageRating:
              verifiedCount > 0 ? (row.verifiedRatingSum ?? 0) / verifiedCount : null,
          },
    assignments: row.assignments,
    quotes: new Map(row.quotes.map((entry) => [quoteKey(entry), entry.quote])),
  };
}

/**
 * Everything a warm checkout render reads, in one statement that takes no row lock: the plan, the
 * active profile, the store summary, the cart's sticky variants and the top quotes. Null when the
 * tenant does not exist, is uninstalled, asked for redaction or is redacted. That check and the
 * values share one snapshot.
 * `public.read_checkout_cro_bundle` sets `app.tenant_id` for itself, so this runs on a pool
 * without a transaction, or inside a transaction already scoped to `tenantId`.
 */
export async function readCheckoutCroBundle(
  db: Pick<Db, "query">,
  tenantId: string,
  cartToken: string,
  cartProductIds: readonly string[],
): Promise<CheckoutCroBundle | null> {
  const { rows } = await db.query<CheckoutCroBundleRow>(
    "select * from public.read_checkout_cro_bundle($1, $2, $3)",
    [tenantId, cartToken, cartProductIds],
  );
  return rows[0] ? bundleFromRow(rows[0]) : null;
}

/**
 * The same read for a Shopify shop domain, with the installed-tenant lookup in the same snapshot.
 * Null when the shop is not installed.
 */
export async function readShopifyCheckoutCroBundle(
  db: Pick<Db, "query">,
  shopDomain: string,
  cartToken: string,
  cartProductIds: readonly string[],
): Promise<CheckoutCroBundle | null> {
  const { rows } = await db.query<CheckoutCroBundleRow>(
    "select * from public.read_shopify_checkout_cro_bundle($1, $2, $3)",
    [shopDomain, cartToken, cartProductIds],
  );
  return rows[0] ? bundleFromRow(rows[0]) : null;
}

/** The tenant of an installed Shopify shop domain, or null when the shop is not installed. */
export async function resolveInstalledShopifyTenant(
  db: Pick<Db, "query">,
  shopDomain: string,
): Promise<string | null> {
  const { rows } = await db.query<{ tenantId: string | null }>(
    `select public.resolve_installed_shopify_tenant($1) as "tenantId"`,
    [shopDomain],
  );
  return rows[0]?.tenantId ?? null;
}

/**
 * The tenant of an installed Shopify shop domain with its `lifecycle_generation`, as PostgreSQL's
 * bigint text, or null when the shop is not installed. One statement that takes no lock.
 */
export async function resolveInstalledShopifyTenantWithGeneration(
  db: Pick<Db, "query">,
  shopDomain: string,
): Promise<{ readonly tenantId: string; readonly lifecycleGeneration: string } | null> {
  const { rows } = await db.query<{ tenantId: string; lifecycleGeneration: string }>(
    `select t.id as "tenantId", t.lifecycle_generation::text as "lifecycleGeneration"
     from public.tenant t
     where t.id = public.resolve_installed_shopify_tenant($1)
       and t.uninstalled_at is null
       and t.redact_requested_at is null
       and t.redacted_at is null`,
    [shopDomain],
  );
  return rows[0] ?? null;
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
 * Finds the top published quote for `quote_card` under the caller's `app.tenant_id`. Reads
 * `published_rating`, which is set only from `published_revision`, so a pending or rejected edit
 * never shows. The cart's products are tried first and the store is the fallback.
 */
export async function findTopPublishedQuote(
  db: Pick<Db, "query">,
  params: QuoteSelector & {
    readonly tenantId: string;
    readonly cartProductIds: readonly string[];
  },
): Promise<QuoteCandidate | null> {
  const { rows } = await db.query<{ quote: QuoteCandidate | null }>(
    "select public.checkout_cro_top_quote($1, $2, $3, $4) as quote",
    [
      params.tenantId,
      params.matchMode === "cart_product_first" ? params.cartProductIds : [],
      params.verifiedOnly,
      params.minRating,
    ],
  );
  return rows[0]?.quote ?? null;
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

export interface CheckoutAssignmentRow {
  readonly experimentId: string;
  readonly cartToken: string;
  readonly variantKey: string;
}

/** Batch lookup of durable cart assignments across experiments and candidate cart tokens. */
export async function readCheckoutAssignments(
  db: Pick<Db, "query">,
  tenantId: string,
  experimentIds: readonly string[],
  cartTokens: readonly string[],
): Promise<CheckoutAssignmentRow[]> {
  if (experimentIds.length === 0 || cartTokens.length === 0) return [];
  const { rows } = await db.query<CheckoutAssignmentRow>(
    `select experiment_id as "experimentId", cart_token as "cartToken", variant_key as "variantKey"
     from checkout_cro_exposure
     where tenant_id = $1
       and experiment_id = any($2::text[])
       and cart_token = any($3::text[])`,
    [tenantId, experimentIds, cartTokens],
  );
  return rows;
}

/**
 * A cold cart's first render, in one statement: waits its turn for `(tenant, experiment, cart)`,
 * keeps a stored variant that is still valid, and otherwise stores `candidateVariantKey`.
 * `variantKey` is null when there is no valid stored variant and no candidate.
 *
 * After the wait it requires an active tenant still at `expectedLifecycleGeneration` and, with
 * `shopDomain`, a shop still installed for the tenant. Otherwise it writes nothing and
 * `installationActive` is false: the tenant was uninstalled, redacted or reinstalled since the
 * caller's read, and the caller must discard that read.
 *
 * `quoteReviewIds` are the reviews whose text the caller read before the wait, and
 * `quoteRevisions` the published revision it read of each, in the same order. `quotesCurrent` is
 * false when one of them is no longer published at that revision after it, and the caller must
 * read its quotes again. A null revision only requires a published review. `quotesCurrent` is
 * also false when `installationActive` is.
 *
 * `public.assign_checkout_cro_variant` sets `app.tenant_id` for itself, so this runs on a pool
 * without a transaction, or inside a transaction already scoped to `tenantId`.
 */
export async function assignCheckoutVariant(
  db: Pick<Db, "query">,
  input: {
    readonly tenantId: string;
    readonly experimentId: string;
    readonly cartToken: string;
    readonly candidateVariantKey: string | null;
    readonly validVariantKeys: readonly string[];
    readonly slot: string;
    readonly currencyCode: string;
    readonly subtotalCents: number;
    readonly exposedAt: Date;
    readonly expectedLifecycleGeneration: string;
    readonly shopDomain: string | null;
    readonly quoteReviewIds: readonly string[];
    readonly quoteRevisions: readonly (number | null)[];
  },
): Promise<{
  readonly variantKey: string | null;
  readonly newlyExposed: boolean;
  readonly installationActive: boolean;
  readonly quotesCurrent: boolean;
}> {
  const { rows } = await db.query<{
    variantKey: string | null;
    newlyExposed: boolean;
    installationActive: boolean;
    quotesCurrent: boolean;
  }>(
    "select * from public.assign_checkout_cro_variant($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)",
    [
      input.tenantId,
      JSON.stringify([input.tenantId, input.experimentId, input.cartToken]),
      input.experimentId,
      input.cartToken,
      input.candidateVariantKey,
      input.validVariantKeys,
      input.slot,
      input.currencyCode,
      Math.max(0, Math.round(input.subtotalCents)),
      input.exposedAt,
      input.expectedLifecycleGeneration,
      input.shopDomain,
      input.quoteReviewIds,
      input.quoteRevisions,
    ],
  );
  return requiredRow(rows);
}

function checkCheckoutAmount(input: { currencyCode: string; orderTotalCents: number }) {
  if (
    !/^[A-Z]{3}$/.test(input.currencyCode) ||
    !Number.isSafeInteger(input.orderTotalCents) ||
    input.orderTotalCents < 0
  )
    throw new TypeError("Expected a currency and integer minor units");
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
  checkCheckoutAmount(input);
  const { rowCount } = await db.query(
    `insert into checkout_cro_order_attribution
       (tenant_id, experiment_id, order_id, variant_key, cart_token, currency_code, order_total_cents, attributed_at, amount_in_minor_units)
     values ($1, $2, $3, $4, $5, $6, $7, $8, true)
     on conflict (tenant_id, experiment_id, order_id) do nothing`,
    [
      input.tenantId,
      input.experimentId,
      input.orderId,
      input.variantKey,
      input.cartToken,
      input.currencyCode,
      input.orderTotalCents,
      input.attributedAt,
    ],
  );
  return (rowCount ?? 0) > 0;
}

export interface RecordedOrderAttribution {
  readonly experimentId: string;
  readonly variantKey: string;
  readonly cartToken: string;
}

/** Batch insert of order attributions in caller order, returning only newly inserted rows. */
export async function recordCheckoutOrderAttributions(
  db: Pick<Db, "query">,
  input: {
    readonly tenantId: string;
    readonly orderId: string;
    readonly currencyCode: string;
    readonly orderTotalCents: number;
    readonly attributedAt: Date;
    readonly attributions: readonly {
      readonly experimentId: string;
      readonly variantKey: string;
      readonly cartToken: string;
    }[];
  },
): Promise<RecordedOrderAttribution[]> {
  if (input.attributions.length === 0) return [];
  checkCheckoutAmount(input);
  const { rows } = await db.query<RecordedOrderAttribution>(
    `insert into checkout_cro_order_attribution
       (tenant_id, experiment_id, order_id, variant_key, cart_token, currency_code, order_total_cents, attributed_at, amount_in_minor_units)
     select $1::uuid, u.experiment_id, $2::text, u.variant_key, u.cart_token, $3::text, $4::bigint, $5::timestamptz, true
     from unnest($6::text[], $7::text[], $8::text[])
       with ordinality as u(experiment_id, variant_key, cart_token, ord)
     where not exists (
       select 1 from review_request_order
       where tenant_id = $1 and order_id = $2
         and (cancelled_at is not null or is_test_order)
     )
     order by u.ord
     on conflict (tenant_id, experiment_id, order_id) do nothing
     returning experiment_id as "experimentId", variant_key as "variantKey", cart_token as "cartToken"`,
    [
      input.tenantId,
      input.orderId,
      input.currencyCode,
      input.orderTotalCents,
      input.attributedAt,
      input.attributions.map((a) => a.experimentId),
      input.attributions.map((a) => a.variantKey),
      input.attributions.map((a) => a.cartToken),
    ],
  );
  return rows;
}

const checkoutLock = "hashtextextended('reviews.checkout_orders:' || $1::uuid::text, 0)";

// Lock the lifecycle first. A shared checkout lock allows ordinary orders and
// refreshes in parallel. Start the actual read in the *next* statement so it
// sees any cancellation or erasure that committed during the wait.
export async function beginCheckoutWrite(db: Db, tenantId: string) {
  const { rowCount } = await db.query(
    `with live as materialized (
       select id from tenant
       where id = $1 and uninstalled_at is null and redact_requested_at is null and redacted_at is null
       for share
     )
     select pg_advisory_xact_lock_shared(${checkoutLock}) from live`,
    [tenantId],
  );
  return rowCount === 1;
}

/** Called with the tenant lifecycle locked, before rebuilding affected days. */
export async function removeCheckoutOrders(
  db: Pick<Db, "query">,
  tenantId: string,
  orderIds: readonly string[],
  reason: "cancelled" | "erased",
  now: Date,
) {
  if (!orderIds.length) return;
  await db.query(`select pg_advisory_xact_lock(${checkoutLock})`, [tenantId]);
  // Cancellation must retain the order-to-cart link for later customer erasure.
  const { rows } =
    reason === "cancelled"
      ? await db.query<{ day: string }>(
          `
      update checkout_cro_order_attribution set cancelled_at=$3
      where tenant_id=$1 and order_id=any($2::text[]) and cancelled_at is null
      returning (attributed_at at time zone 'UTC')::date::text as day
    `,
          [tenantId, orderIds, now],
        )
      : await db.query<{ day: string }>(
          `
      with removed as (
        delete from checkout_cro_order_attribution
        where tenant_id = $1 and order_id = any($2::text[])
        returning cart_token, attributed_at
      ), exposures as (
        delete from checkout_cro_exposure
        where tenant_id = $1 and cart_token in (select cart_token from removed)
        returning exposed_at
      )
      select (attributed_at at time zone 'UTC')::date::text as day from removed
      union
      select (exposed_at at time zone 'UTC')::date::text from exposures
    `,
          [tenantId, orderIds],
        );
  if (!rows.length) return;
  const days = [...new Set(rows.map((r) => r.day))].toSorted();
  // A day can now be empty. Clear its derived records in this transaction
  // before recomputing the remaining variants, even outside the rolling window.
  await db.query(
    "delete from checkout_cro_daily_rollup where tenant_id=$1 and day_utc=any($2::date[])",
    [tenantId, days],
  );
  await refreshDailyRollupsSql(db, tenantId, now, { days });
}

/** SQL set-operation refresh of daily experiment lift rollups in Postgres. */
export async function refreshDailyRollupsSql(
  db: Pick<Db, "query">,
  tenantId: string,
  now: Date,
  { fullBackfill = false, days }: { fullBackfill?: boolean; days?: readonly string[] } = {},
): Promise<number> {
  const since = new Date(now.getTime() - 14 * 86_400_000);
  since.setUTCHours(0, 0, 0, 0);
  const range = (column: "exposed_at" | "attributed_at") =>
    days
      ? `${column} >= ($3::date::timestamp at time zone 'UTC')
     and ${column} < (($4::date + 1)::timestamp at time zone 'UTC')
     and (${column} at time zone 'UTC')::date = any($5::date[])`
      : `${column} >= $3`;
  const { rowCount } = await db.query(
    `with exp_days as (
       select
         experiment_id,
         variant_key,
         (exposed_at at time zone 'UTC')::date as day_utc,
         count(*)::int as sessions
       from checkout_cro_exposure
       where tenant_id = $1 and ${range("exposed_at")}
       group by experiment_id, variant_key, (exposed_at at time zone 'UTC')::date
     ),
     cart_days as (
       select experiment_id, variant_key, (attributed_at at time zone 'UTC')::date as day_utc,
              cart_token, count(*) as orders,
              bool_and(amount_in_minor_units) as verified,
              min(currency_code) as first_code, max(currency_code) as last_code,
              sum(order_total_cents) as total
       from checkout_cro_order_attribution
       where tenant_id = $1 and cancelled_at is null and ${range("attributed_at")}
       group by experiment_id, variant_key, (attributed_at at time zone 'UTC')::date, cart_token
     ),
     ord_days as (
       select experiment_id, variant_key, day_utc, sum(orders)::int as orders,
              case when bool_and(verified) and min(first_code) = max(last_code)
                        and sum(total) <= 9007199254740991 then min(first_code) end as currency_code,
              sum(total) as revenue_cents, sum(total * total) as revenue_sq_sum
       from cart_days
       group by experiment_id, variant_key, day_utc
     ),
     merged as (
       select
         coalesce(e.experiment_id, o.experiment_id) as experiment_id,
         coalesce(e.variant_key, o.variant_key) as variant_key,
         coalesce(e.day_utc, o.day_utc) as day_utc,
         o.currency_code,
         coalesce(e.sessions, 0) as sessions,
         coalesce(o.orders, 0) as orders,
         case when o.currency_code is not null then o.revenue_cents end as revenue_cents,
         case when o.currency_code is not null then o.revenue_sq_sum end as revenue_sq_sum
       from exp_days e
       full outer join ord_days o
         on e.experiment_id = o.experiment_id
        and e.variant_key = o.variant_key
        and e.day_utc = o.day_utc
     )
     insert into checkout_cro_daily_rollup
       (tenant_id, experiment_id, variant_key, day_utc, currency_code, sessions, orders, revenue_cents, revenue_sq_sum, updated_at, amount_in_minor_units)
     select $1, experiment_id, variant_key, day_utc, currency_code, sessions, orders, revenue_cents, revenue_sq_sum, $2, currency_code is not null
     from merged
     on conflict (tenant_id, experiment_id, variant_key, day_utc) do update set
       currency_code = excluded.currency_code,
       amount_in_minor_units = excluded.amount_in_minor_units,
       sessions = excluded.sessions,
       orders = excluded.orders,
       revenue_cents = excluded.revenue_cents,
       revenue_sq_sum = excluded.revenue_sq_sum,
       updated_at = excluded.updated_at`,
    days
      ? [tenantId, now, days[0], days.at(-1), days]
      : [tenantId, now, fullBackfill ? "-infinity" : since],
  );
  return rowCount ?? 0;
}

export async function readExperimentAggregates(
  db: Pick<Db, "query">,
  tenantId: string,
  experimentId: string,
) {
  const { rows } = await db.query<{
    variantKey: string;
    sessions: string;
    orders: string;
    convertedSessions: string;
    revenueCents: string;
    revenueSqSumCents: string;
    verified: boolean | null;
    firstCode: string | null;
    lastCode: string | null;
  }>(
    `with exp_agg as (
       select variant_key, count(*)::bigint as sessions
       from checkout_cro_exposure
       where tenant_id = $1 and experiment_id = $2
       group by variant_key
     ),
     carts as (
       select variant_key, cart_token, count(*) as orders, bool_and(amount_in_minor_units) as verified,
              min(currency_code) as first_code, max(currency_code) as last_code,
              sum(order_total_cents) as total
       from checkout_cro_order_attribution
       where tenant_id = $1 and experiment_id = $2 and cancelled_at is null
       group by variant_key, cart_token
     ),
     ord_agg as (
       select variant_key, sum(orders) as orders,
              count(cart_token) as converted_sessions, bool_and(verified) as verified,
              min(first_code) as first_code, max(last_code) as last_code,
              sum(total) as revenue_cents, sum(total * total) as revenue_sq_sum
       from carts
       group by variant_key
     )
     select
       coalesce(e.variant_key, o.variant_key) as "variantKey",
       coalesce(e.sessions, 0) as sessions,
       coalesce(o.orders, 0) as orders,
       o.verified, o.first_code as "firstCode",
       o.last_code as "lastCode",
       coalesce(o.converted_sessions,0) as "convertedSessions",
       coalesce(o.revenue_cents, 0) as "revenueCents",
       coalesce(o.revenue_sq_sum, 0) as "revenueSqSumCents"
     from exp_agg e
     full outer join ord_agg o on e.variant_key = o.variant_key
     order by "variantKey"`,
    [tenantId, experimentId],
  );
  // Never pass money in different denominations to a lift kernel. Preserve the
  // original order and session counts for the completion-rate comparison.
  const codes = new Set(
    rows.flatMap((row) => (row.firstCode === null ? [] : [row.firstCode, row.lastCode])),
  );
  const [code] = codes;
  const currencyCode =
    codes.size === 0
      ? undefined
      : codes.size === 1 &&
          code &&
          /^[A-Z]{3}$/.test(code) &&
          rows.every(
            (row) => row.verified !== false && Number.isSafeInteger(Number(row.revenueCents)),
          )
        ? code
        : null;
  const aggregates: VariantAggregateInput[] = rows.map((r) => ({
    variantKey: r.variantKey,
    sessions: Number(r.sessions),
    orders: Number(r.orders),
    convertedSessions: Number(r.convertedSessions),
    revenueCents: currencyCode ? Number(r.revenueCents) : 0,
    revenueSqSumCents: currencyCode ? Number(r.revenueSqSumCents) : 0,
  }));
  return { currencyCode, aggregates };
}
