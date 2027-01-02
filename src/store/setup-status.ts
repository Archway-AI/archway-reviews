import { ReviewError } from "../domain/errors.ts";
import { requiredRow, type Db } from "./db.ts";
import { ALERT_ACTIVE, AWAITING } from "./reads.ts";

export interface TenantInstallRow {
  readonly publicKey: string;
  readonly host: "shopify" | "commerce";
  readonly shopDomain: string | null;
  readonly deployment: string | null;
  /** The install row says installed and the tenant is active. It says nothing about the token. */
  readonly connected: boolean;
  /** When the host token exchange last succeeded; `null` means not authorized. */
  readonly authorizedAt: Date | null;
  /** The last token exchange failure, cleared by the next success. */
  readonly tokenExchangeError: string | null;
  readonly scopes: readonly string[];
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
         as connected,
       i.authorized_at as "authorizedAt", i.token_exchange_error as "tokenExchangeError",
       coalesce(i.scopes, '{}') as scopes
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
  readonly openRemoderationItems: number;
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
         where tenant_id = $1 and enabled) as "retailTargets",
       (select count(*)::int from remoderation_item ri
         join review r on r.tenant_id = ri.tenant_id and r.id = ri.review_id
         where ri.tenant_id = $1 and ri.resolved_at is null and ri.superseded_at is null
           and r.state <> 'erased' and r.scrubbed_at is null) as "openRemoderationItems"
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

/**
 * Adds then removes Shopify lead user ids on the tenant's Shopify install, in one statement.
 * Returns the new list, `undefined` when the tenant has no Shopify install, and throws
 * `ReviewError("invalid_command", { reason: "last_lead" })` rather than leave it with none.
 */
export async function updateShopifyLeadUserIds(
  db: Pick<Db, "query">,
  tenantId: string,
  change: { readonly add: readonly string[]; readonly remove: readonly string[] },
): Promise<readonly string[] | undefined> {
  const { rows } = await db.query<{ leadUserIds: string[] }>(
    `select lead_user_ids as "leadUserIds" from host_install
     where tenant_id = $1 and host = 'shopify' for update`,
    [tenantId],
  );
  const current = rows[0]?.leadUserIds;
  if (current === undefined) return undefined;
  const removed = new Set(change.remove);
  const next = [...new Set([...current, ...change.add])].filter((id) => !removed.has(id));
  if (next.length === 0) throw new ReviewError("invalid_command", { reason: "last_lead" });
  await db.query(
    `update host_install set lead_user_ids = $2 where tenant_id = $1 and host = 'shopify'`,
    [tenantId, next],
  );
  return next;
}
