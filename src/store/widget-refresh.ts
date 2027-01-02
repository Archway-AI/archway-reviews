import { normalizeStoredProfile } from "../domain/reviews-profile.ts";
import { requiredRow, type Db } from "./db.ts";
import { lockTenantLifecycle } from "./tenants.ts";

/** Mirrors the `widget_refresh_job.status` CHECK. */
export type WidgetRefreshJobStatus = "pending" | "completed" | "superseded";

export const DEFAULT_WIDGET_REFRESH_BATCH_SIZE = 200;

export interface WidgetRefreshBatch {
  readonly jobId: string;
  /** Products in this batch. Each has an open `rewrite_widget_metafield` job afterwards. */
  readonly products: number;
  readonly status: Exclude<WidgetRefreshJobStatus, "superseded">;
}

export interface WidgetRefreshProgress {
  readonly pendingJobs: number;
  /** Of the newest job. */
  readonly processedProducts: number;
  /** Of the newest job. */
  readonly failedProducts: number;
  readonly latestStatus: WidgetRefreshJobStatus | null;
}

/**
 * Queues a `rewrite_widget_metafield` job for each named product, one statement. The outbox row
 * needs a review, so the job hangs on the product's most recently published review, with cause
 * `publish`: a drain then runs only `writeWidgetMetafield`, not the Shop App rewrite. With no
 * published review it hangs on an unpublished or erased one, so erasing or hiding Q&A on such a
 * product still scrubs the metafield. A product with no such review gets no job, and neither does
 * one that already has an open `rewrite_widget_metafield` job: that job reads the current
 * settings when it drains. Two concurrent calls can both pass that check; the drain handles the
 * pair as one group.
 *
 * The caller holds the tenant row and has checked the tenant is active. Returns the jobs queued
 * and the named products that already had an open job.
 */
export async function insertWidgetRewriteJobs(
  db: Pick<Db, "query">,
  tenantId: string,
  productIds: readonly string[],
  now: Date,
  reason: string,
): Promise<{ readonly queued: number; readonly alreadyOpen: number }> {
  if (productIds.length === 0) return { queued: 0, alreadyOpen: 0 };
  const { rows } = await db.query<{ queued: number; alreadyOpen: number }>(
    `with latest as (
       select distinct on (r.product_id) r.product_id, r.id as review_id, r.published_at
       from review r
       where r.tenant_id = $1::uuid and r.subject_kind = 'product'
         and r.product_id = any($2::text[])
         and r.state in ('published', 'unpublished', 'erased')
       order by r.product_id, (r.state = 'published') desc, r.published_at desc nulls last,
         r.id desc
     ), open_jobs as (
       select distinct o.product_id from outbox o
       where o.tenant_id = $1::uuid and o.kind = 'rewrite_widget_metafield'
         and o.product_id = any($2::text[]) and o.done_at is null
     ), inserted as (
       insert into outbox (tenant_id, review_id, kind, product_id, cause, payload, created_at)
       select $1::uuid, l.review_id, 'rewrite_widget_metafield', l.product_id, 'publish',
         jsonb_build_object('reviewId', l.review_id, 'productId', l.product_id, 'cause', 'publish',
           'decisionId', null, 'refresh', $3::text),
         $4::timestamptz
       from latest l
       where l.product_id not in (select product_id from open_jobs)
       order by l.published_at desc nulls last, l.product_id
       returning 1
     )
     select (select count(*) from inserted)::int as queued,
       (select count(*) from open_jobs)::int as "alreadyOpen"`,
    [tenantId, productIds, reason, now],
  );
  return requiredRow(rows);
}

/**
 * How far back `reconcileWidgetRefreshJob` looks for a widget settings change with no job. A
 * change older than this was either refreshed or predates refresh jobs, and is left alone.
 */
export const WIDGET_REFRESH_RECONCILE_WINDOW_MS = 24 * 3_600_000;

/**
 * Makes sure the tenant's newest widget settings change has a refresh job, reading the stored
 * profile revisions rather than trusting a caller to say what changed. A change is a revision
 * whose widget settings differ from the revision before it. The job targets the active revision
 * and supersedes an older pending one, which restarts from the first product. A job for that
 * revision or a later one already covers the change, because a job reads the settings when it
 * drains, so a repeat call or a repeat apply queues nothing.
 *
 * Inside the transaction that writes a profile revision it commits the job with the revision.
 * After that commit, or from the worker, it queues a job that a crash between the two skipped.
 * A per-tenant transaction lock serializes concurrent calls. Returns the new job's id, or null
 * when nothing needed a job or the tenant is inactive.
 */
export async function reconcileWidgetRefreshJob(
  db: Db,
  tenantId: string,
  reason: string,
  now: Date,
): Promise<string | null> {
  const newest = (
    await db.query<{ version: number | null; covered: number | null }>(
      `select (select max(version) from tenant_profile_revision where tenant_id = $1) as version,
         (select max(profile_version) from widget_refresh_job where tenant_id = $1) as covered`,
      [tenantId],
    )
  ).rows[0];
  if (!newest?.version || (newest.covered ?? 0) >= newest.version) return null;
  if ((await lockTenantLifecycle(db, tenantId)) !== "active") return null;
  await db.query(
    "select pg_advisory_xact_lock(hashtextextended('reviews.widget_refresh_job:' || $1::text, 0))",
    [tenantId],
  );
  // The revisions inside the window, plus the one before the oldest of them to compare it with.
  const { rows: revisions } = await db.query<{ version: number; profile: unknown }>(
    `select version, profile from tenant_profile_revision
     where tenant_id = $1 and version >= coalesce(
       (select max(version) from tenant_profile_revision
        where tenant_id = $1 and created_at <= $2::timestamptz - $3 * interval '1 millisecond'),
       1)
     order by version desc`,
    [tenantId, now, WIDGET_REFRESH_RECONCILE_WINDOW_MS],
  );
  const widgets = revisions.map((row) =>
    JSON.stringify(normalizeStoredProfile(row.profile).widgets),
  );
  const changed = revisions.findIndex(
    (_, i) => i + 1 < revisions.length && widgets[i] !== widgets[i + 1],
  );
  if (changed === -1) return null;
  const active = revisions[0]!.version;
  const { rows: covering } = await db.query(
    `select 1 from widget_refresh_job where tenant_id = $1 and profile_version >= $2 limit 1`,
    [tenantId, revisions[changed]!.version],
  );
  if (covering.length > 0) return null;
  await db.query(
    `update widget_refresh_job set status = 'superseded', updated_at = $2
     where tenant_id = $1 and status = 'pending'`,
    [tenantId, now],
  );
  const { rows } = await db.query<{ id: string }>(
    `insert into widget_refresh_job (tenant_id, profile_version, reason, created_at, updated_at)
     values ($1, $2, $3, $4, $4)
     returning id`,
    [tenantId, active, reason, now],
  );
  return requiredRow(rows).id;
}

/**
 * Advances the tenant's pending job by up to `batchSize` products that have a published review
 * (the products a widget shows), in product id order after its cursor. Each gets an open
 * `rewrite_widget_metafield` job; one that already had an open job counts as processed, since that
 * job writes the current settings, and one that got no job counts as failed. The job completes on
 * a batch shorter than `batchSize`. Skips a
 * job another transaction holds. Returns null when no pending job is free or the tenant is
 * inactive, which leaves the job where it is.
 */
export async function claimNextWidgetRefreshBatch(
  db: Db,
  tenantId: string,
  now: Date,
  batchSize: number = DEFAULT_WIDGET_REFRESH_BATCH_SIZE,
): Promise<WidgetRefreshBatch | null> {
  if ((await lockTenantLifecycle(db, tenantId)) !== "active") return null;
  const job = (
    await db.query<{ id: string; afterProductId: string; reason: string }>(
      `select id, after_product_id as "afterProductId", reason from widget_refresh_job
       where tenant_id = $1 and status = 'pending'
       order by created_at, id
       limit 1
       for update skip locked`,
      [tenantId],
    )
  ).rows[0];
  if (!job) return null;
  const { rows } = await db.query<{ productId: string }>(
    `select distinct product_id as "productId" from review
     where tenant_id = $1 and subject_kind = 'product' and product_id is not null
       and state = 'published' and product_id > $2
     order by product_id
     limit $3`,
    [tenantId, job.afterProductId, batchSize],
  );
  const productIds = rows.map((row) => row.productId);
  const { queued, alreadyOpen } = await insertWidgetRewriteJobs(
    db,
    tenantId,
    productIds,
    now,
    job.reason,
  );
  const processed = queued + alreadyOpen;
  const status = productIds.length < batchSize ? "completed" : "pending";
  await db.query(
    `update widget_refresh_job set
       after_product_id = coalesce($3::text, after_product_id),
       processed_count = processed_count + $4::int,
       failed_count = failed_count + $5::int,
       status = $6::text,
       updated_at = $7::timestamptz,
       completed_at = case when $6::text = 'completed' then $7::timestamptz end
     where tenant_id = $1 and id = $2`,
    [
      tenantId,
      job.id,
      productIds.at(-1) ?? null,
      processed,
      productIds.length - processed,
      status,
      now,
    ],
  );
  return { jobId: job.id, products: productIds.length, status };
}

/** The tenant's pending job count and the newest job's counts and status. */
export async function getWidgetRefreshProgress(
  db: Pick<Db, "query">,
  tenantId: string,
): Promise<WidgetRefreshProgress> {
  const { rows } = await db.query<WidgetRefreshProgress>(
    `select
       (select count(*)::int from widget_refresh_job
         where tenant_id = $1 and status = 'pending') as "pendingJobs",
       coalesce(latest.processed_count, 0) as "processedProducts",
       coalesce(latest.failed_count, 0) as "failedProducts",
       latest.status as "latestStatus"
     from (select 1) one
     left join lateral (
       select processed_count, failed_count, status from widget_refresh_job
       where tenant_id = $1
       order by created_at desc, case status when 'pending' then 0 when 'completed' then 1 else 2 end,
         id desc
       limit 1
     ) latest on true`,
    [tenantId],
  );
  return requiredRow(rows);
}
