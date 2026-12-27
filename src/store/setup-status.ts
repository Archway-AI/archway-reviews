import { requiredRow, type Db } from "./db.ts";
import { ALERT_ACTIVE, AWAITING } from "./reads.ts";

export interface TenantInstallRow {
  readonly publicKey: string;
  readonly host: "shopify" | "commerce";
  readonly shopDomain: string | null;
  readonly deployment: string | null;
  readonly connected: boolean;
}

/** The install row only. Token custody lives under its own GUC and is never read here. */
export async function tenantInstall(
  db: Pick<Db, "query">,
  tenantId: string,
): Promise<TenantInstallRow | undefined> {
  const { rows } = await db.query<TenantInstallRow>(
    `select t.public_key as "publicKey", t.host::text as host,
       i.shop_domain as "shopDomain", i.deployment,
       coalesce(i.install_state = 'installed' and i.uninstalled_at is null, false)
         and t.uninstalled_at is null and t.redact_requested_at is null and t.redacted_at is null
         as connected
     from tenant t
     left join host_install i on i.tenant_id = t.id and i.host = t.host
       and (t.host <> 'shopify' or lower(t.shop_key) = lower(i.shop_domain))
     where t.id = $1`,
    [tenantId],
  );
  return rows[0];
}

export interface MetafieldSyncCounts {
  readonly syncedProducts: number;
  readonly pendingProducts: number;
  readonly failedProducts: number;
  readonly lastSyncedAt: Date | null;
}

/**
 * One current status per distinct product, by priority: failed (an open rating job attempted at
 * least once) over pending (an open rating job never attempted) over synced (a receipt and no
 * open job). The three counts never overlap.
 */
export async function metafieldSyncCounts(
  db: Pick<Db, "query">,
  tenantId: string,
): Promise<MetafieldSyncCounts> {
  const { rows } = await db.query<MetafieldSyncCounts>(
    `with open_jobs as (
       select product_id, bool_or(attempts > 0) as failed
       from outbox
       where tenant_id = $1 and done_at is null and product_id is not null
         and kind in ('sync_rating', 'rewrite_widget_metafield')
       group by product_id
     )
     select
       (select count(*)::int from product_rating_sync_state s
         where s.tenant_id = $1 and s.synced_at is not null
           and not exists (select 1 from open_jobs o where o.product_id = s.product_id)) as "syncedProducts",
       (select count(*)::int from open_jobs where not failed) as "pendingProducts",
       (select count(*)::int from open_jobs where failed) as "failedProducts",
       (select max(synced_at) from product_rating_sync_state where tenant_id = $1) as "lastSyncedAt"`,
    [tenantId],
  );
  return requiredRow(rows);
}

export interface SetupCountsRow {
  readonly pendingModeration: number;
  /** Waiting reviews past the decision target. A review can hold other alerts beside that one. */
  readonly activeAlerts: number;
  readonly publishedReviews: number;
  readonly decidedReviews: number;
  readonly pendingQuestions: number;
  readonly rejectedReviews?: number;
  readonly hiddenReviews?: number;
  readonly publishedQuestions?: number;
  readonly hiddenQuestions?: number;
  readonly productGroups: number;
  readonly outboundWebhooks: number;
  readonly retailTargets: number;
}

export async function setupCounts(
  db: Pick<Db, "query">,
  tenantId: string,
): Promise<SetupCountsRow> {
  const { rows } = await db.query<SetupCountsRow>(
    `select
       (select count(*)::int from review r where r.tenant_id = $1 and ${AWAITING}) as "pendingModeration",
       (select count(*)::int from moderation_alert a
         join review r on r.tenant_id = a.tenant_id and r.id = a.review_id
         where a.tenant_id = $1 and a.kind = 'decision_sla' and ${ALERT_ACTIVE}) as "activeAlerts",
       decisions.*, questions.*,
       (select count(*)::int from product_review_group where tenant_id = $1) as "productGroups",
       (select count(*)::int from outbound_webhook_endpoint
         where tenant_id = $1 and enabled) as "outboundWebhooks",
       (select count(*)::int from retail_syndication_target
         where tenant_id = $1 and enabled) as "retailTargets"
     from (
       select count(*)::int as "decidedReviews",
              (count(*) filter (where state = 'published'))::int as "publishedReviews",
              (count(*) filter (where state = 'rejected'))::int as "rejectedReviews",
              (count(*) filter (where state = 'unpublished'))::int as "hiddenReviews"
       from review where tenant_id = $1 and state in ('published','rejected','unpublished')
     ) decisions cross join (
       select (count(*) filter (where state = 'pending'))::int as "pendingQuestions",
              (count(*) filter (where state = 'published'))::int as "publishedQuestions",
              (count(*) filter (where state = 'hidden'))::int as "hiddenQuestions"
       from product_question where tenant_id = $1
     ) questions`,
    [tenantId],
  );
  return requiredRow(rows);
}
