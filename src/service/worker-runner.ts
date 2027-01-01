import { createHash, randomUUID } from "node:crypto";
import type pg from "pg";
import type { Clock } from "../domain/deadline.ts";
import type { Keyring } from "../domain/keyring.ts";
import { withTenantTransaction } from "../store/db.ts";
import type { PgReplayNonceStore } from "../store/replay-nonces.ts";
import { clearExpiredRecipientEmails } from "../store/requests.ts";
import type { CheckoutCroService } from "./checkout-cro.ts";
import type { IncentiveAutomation, IncentiveService } from "./incentives.ts";
import type { IntegrationDeliveryService } from "./integration-delivery.ts";
import type { RatingSyncService } from "./rating-sync.ts";
import type { RequestService } from "./requests.ts";
import type { QaAndAiService } from "./qa-and-ai.ts";
import type { RetailSyndicationDeliveryService } from "./retail-syndication-delivery.ts";
import type { ReviewCore } from "./review-core.ts";
import type { SamplingService } from "./sampling.ts";
import type { ShopifyFlowDispatcher } from "./shopify-flow.ts";
import type { VideoProcessingService } from "./video-processing.ts";
import type { OutboundWebhookService } from "./webhooks-and-billing.ts";

export interface WorkerTickSummary {
  tenantsProcessed: number;
  deadlinesPublished: number;
  moderationAlertsTriggered?: number;
  requestsProcessed: number;
  incentivesProcessed?: number;
  croRollupRows: number;
  outboundWebhooksAttempted?: number;
  integrationDeliveriesClaimed?: number;
  retailSyndicationClaimed?: number;
  videoCleanupsProcessed?: number;
  recipientEmailsCleared?: number;
  replayNoncesPruned?: number;
  dataRequestExportsPruned?: number;
  aiInsightsRefreshed?: number;
  aiModelCalls?: number;
  samplingInvitesSent?: number;
  /** Products a widget refresh job covered this tick. */
  widgetRefreshProducts?: number;
  /** Shopify Flow deliveries sent or retried this tick. */
  shopifyFlowDeliveriesAttempted?: number;
  /** Buffered out-of-order order webhooks applied this tick. */
  pendingOrderEventsReplayed?: number;
  /** Buffered order webhooks out of background retries; only their `orders/create` replays them. */
  pendingOrderEventsExhausted?: number;
  errors: number;
  /** Set when the tick did no work: another process holds the leader lock, or the lock check failed. */
  skipped?: "not_leader" | "lock_error";
}

type Stage =
  | "leaderLock"
  | "replayNonces"
  | "tenants"
  | "install"
  | "deadlines"
  | "moderationAlerts"
  | "requests"
  | "incentiveIssuance"
  | "cro"
  | "widgetRefresh"
  | "ratingSync"
  | "storefrontConfig"
  | "pendingOrderEvents"
  | "erasure"
  | "mediaDeletion"
  | "tenantRedaction"
  | "dataRequestExports"
  | "onsiteVerifications"
  | "outboundWebhooks"
  | "shopifyFlowDeliveries"
  | "integrationDeliveries"
  | "retailSyndication"
  | "videoCleanup"
  | "videoReconcile"
  | "incentiveRevocations"
  | "requestRetention"
  | "aiInsights"
  | "attributionRollup"
  | "attributionRetention"
  | "samplingInvites"
  | "samplingRetention"
  | "qaRetention";

export interface ReviewsWorkerDeps {
  readonly pool: pg.Pool;
  readonly clock: Clock;
  /** Optional keyring so request-email retention preserves rotated-key HMAC linkage before scrubbing. */
  readonly keyring?: Keyring;
  readonly core: Pick<ReviewCore, "sweepDeadlines"> &
    Partial<
      Pick<
        ReviewCore,
        | "sweepModerationAlerts"
        | "finalizePendingErasures"
        | "drainPendingMediaDeletions"
        | "processTenantRedaction"
        | "pruneExpiredOnsiteVerifications"
      >
    >;
  readonly cro: Pick<CheckoutCroService, "refreshDailyRollups">;
  readonly requests: Pick<RequestService, "processDueJobs"> | null;
  /** Issues incentive coupons. Drained every tick, so coupons issue even with no mail provider. */
  readonly incentiveAutomation?: Pick<IncentiveAutomation, "processDueJobs">;
  readonly ratingSync?: Pick<RatingSyncService, "drainOutbox">;
  /**
   * Advances the tenant's pending widget refresh job (`drainWidgetRefreshJobs`), which queues the
   * metafield rewrites `ratingSync` then drains.
   */
  readonly widgetRefresh?: {
    drain(
      tenantId: string,
      options: { readonly maxBatches: number; readonly shouldStop: () => boolean },
    ): Promise<number>;
  };
  /** Retries due Shopify Flow trigger deliveries, for active tenants. */
  readonly shopifyFlowDeliveries?: Pick<ShopifyFlowDispatcher, "drainDue">;
  /**
   * Records orders whose webhooks came before `orders/create`, read from the host, and applies
   * what those webhooks buffered (`createPendingOrderEventReconciler`).
   */
  readonly reconcilePendingOrderEvents?: (
    tenantId: string,
  ) => Promise<{ readonly eventsReplayed: number; readonly eventsExhausted?: number }>;
  /** Rewrites an installed Shopify shop's storefront config metafield when its digest is stale. */
  readonly syncStorefrontConfig?: (tenantId: string) => Promise<void>;
  /**
   * Deletes the host grant of a tenant waiting for `shop/redact`. True once no pre-redaction
   * grant remains. The redaction is not marked complete until it returns true.
   */
  readonly deleteHostGrant?: (tenantId: string) => Promise<boolean>;
  /** Shared replay nonces. Expired ones are pruned once per tick, for every tenant at once. */
  readonly replayNonces?: Pick<PgReplayNonceStore, "prune">;
  /** Deletes the tenant's expired `customers/data_request` exports, for every tenant. */
  readonly dataRequestExports?: { pruneExpired(tenantId: string): Promise<number> };
  readonly outboundWebhooks?: Pick<OutboundWebhookService, "dispatchDueDeliveries">;
  /** Klaviyo, helpdesk and loyalty deliveries, sent for active tenants only. */
  readonly integrationDeliveries?: Pick<IntegrationDeliveryService, "dispatchDue">;
  readonly incentives?: Pick<IncentiveService, "retryPendingRevocations"> &
    Partial<Pick<IncentiveService, "eraseForReview">>;
  /** Sends due sampling invites, for active tenants. Needs a mail provider. */
  readonly sampling?: Pick<SamplingService, "dispatchDueInvites">;
  /**
   * Scrubs sampling addresses after 90 days and deletes roster rows after 365 days, for every
   * tenant. It needs no mail provider, so it runs even when invites are off.
   */
  readonly samplingRetention?: Pick<SamplingService, "scrubExpiredRecipients">;
  /** Drops sealed Q&A asker addresses past their 30 days, for every tenant. */
  readonly qaRetention?: Pick<QaAndAiService, "purgeExpiredAskerEmails">;
  readonly retailSyndicationDelivery?: Pick<
    RetailSyndicationDeliveryService,
    "dispatchDueDeliveries"
  >;
  readonly videoProcessing?: Pick<
    VideoProcessingService,
    "eraseVideoAssetsForReview" | "drainPendingVideoCleanups"
  > &
    Partial<Pick<VideoProcessingService, "reconcileQueuedUploads">>;
  /**
   * Refreshes AI topics and summaries of products whose reviews changed. It checks the plan and
   * the AI budget itself. `maxModelCalls` is what is left of the tick's model call budget.
   */
  readonly aiInsights?: {
    refreshDue(
      tenantId: string,
      options: { readonly maxModelCalls: number },
    ): Promise<{ readonly refreshed: number; readonly modelCalls: number }>;
  };
  /** Model calls across all tenants in one tick. Default 4. */
  readonly aiModelCallsPerTick?: number;
  readonly attribution?: {
    refreshDailyRollups(tenantId: string): Promise<unknown>;
    purgeExpired(tenantId: string): Promise<unknown>;
  };
  readonly onError?: (event: { stage: Stage; at: Date }) => void;
  /** Wall-clock budget per tick in milliseconds. Remaining tenants resume on the next tick. Default 45000. */
  readonly tickBudgetMs?: number;
  /** Wall-clock source for `tickBudgetMs` checks. Defaults to `Date.now`. */
  readonly wallNowMs?: () => number;
  /**
   * Run a tick only on the process that wins a Postgres session advisory lock, so several API
   * containers on one database never tick at once. Default false. A crashed process frees the
   * lock when its connection drops.
   */
  readonly leaderLock?: boolean;
}

/** Advisory lock key for the worker tick: the first 8 bytes of sha256 of a fixed name. */
const WORKER_TICK_LOCK_KEY = createHash("sha256")
  .update("archway-reviews:worker-tick")
  .digest()
  .readBigInt64BE(0)
  .toString();

function emptySummary(): WorkerTickSummary {
  return {
    tenantsProcessed: 0,
    deadlinesPublished: 0,
    requestsProcessed: 0,
    croRollupRows: 0,
    errors: 0,
  };
}

const TENANTS_PER_TICK = 100;
const REQUESTS_PER_TICK = 50;
/** Widget refresh batches per tenant per tick, of 200 products each. */
const WIDGET_REFRESH_BATCHES_PER_TICK = 10;
const EMAILS_CLEARED_PER_TICK = 1000;
const DEFAULT_TICK_BUDGET_MS = 45_000;

export function createReviewsWorkerRunner(deps: ReviewsWorkerDeps) {
  const workerId = randomUUID();
  const tickBudgetMs = deps.tickBudgetMs ?? DEFAULT_TICK_BUDGET_MS;
  const wallNowMs = deps.wallNowMs ?? Date.now;
  let cursor: string | null = null;
  /** The UTC day each tenant's expired buyer addresses were last fully cleared. */
  const emailsClearedOn = new Map<string, string>();
  /** The UTC day each tenant's expired engagement rows were last purged. */
  const attributionPurgedOn = new Map<string, string>();
  let timer: NodeJS.Timeout | undefined;
  let pending: Promise<WorkerTickSummary> | undefined;

  async function runStages(): Promise<WorkerTickSummary> {
    const tickStartMs = wallNowMs();
    const budgetExceeded = () => tickBudgetMs > 0 && wallNowMs() - tickStartMs >= tickBudgetMs;
    // The maps are only compared with today's date, so older entries are dead weight.
    const currentDay = deps.clock.now().toISOString().slice(0, 10);
    for (const map of [emailsClearedOn, attributionPurgedOn]) {
      for (const [tenantId, day] of map) if (day !== currentDay) map.delete(tenantId);
    }
    const summary = emptySummary();

    async function attempt<T>(stage: Stage, work: () => Promise<T>): Promise<T | undefined> {
      try {
        return await work();
      } catch {
        summary.errors++;
        try {
          deps.onError?.({ stage, at: deps.clock.now() });
        } catch {}
        return undefined;
      }
    }

    async function dispatchSyndication(tenantId: string): Promise<void> {
      const res = await attempt("retailSyndication", async () =>
        deps.retailSyndicationDelivery?.dispatchDueDeliveries(tenantId),
      );
      if (res && res.claimed > 0) {
        summary.retailSyndicationClaimed = (summary.retailSyndicationClaimed ?? 0) + res.claimed;
      }
    }

    function hasPendingCleanup(tenantId: string): Promise<boolean> {
      return withTenantTransaction(deps.pool, tenantId, async (db) => {
        const { rows } = await db.query<{ pending: boolean }>(
          `select (
             exists (select 1 from review where tenant_id = $1
                     and (state <> 'erased' or scrubbed_at is null))
             or exists (select 1 from outbox where tenant_id = $1 and done_at is null)
             or exists (select 1 from customer_data_request_export where tenant_id = $1)
             or exists (select 1 from pending_host_order_event where tenant_id = $1)
             or exists (select 1 from media_deletion_outbox
                        where tenant_id = $1 and done_at is null)
             or exists (select 1 from media_upload_intent
                        where tenant_id = $1)
             or exists (select 1 from review_media_video_cleanup
                        where tenant_id = $1 and completed_at is null)
             or exists (select 1 from review_media_video_asset
                        where tenant_id = $1 and status <> 'deleted')
             or exists (select 1 from retail_syndication_delivery
                        where tenant_id = $1 and status in ('pending', 'failed'))
             or exists (select 1 from incentive_issuance
                        where tenant_id = $1 and revocation_pending = true)
             or exists (select 1 from incentive_additional_receipt a
                        join incentive_issuance i using (tenant_id, review_id)
                        where a.tenant_id = $1 and a.revocation_pending and i.state = 'erased')
           ) as pending`,
          [tenantId],
        );
        return rows[0]?.pending ?? true;
      });
    }

    const { replayNonces } = deps;
    if (replayNonces) {
      const pruned = await attempt("replayNonces", () => replayNonces.prune());
      if (pruned) summary.replayNoncesPruned = pruned;
    }

    const { requests } = deps;
    if (requests)
      summary.requestsProcessed =
        (await attempt("requests", () => requests.processDueJobs(workerId, REQUESTS_PER_TICK))) ??
        0;
    if (requests && budgetExceeded()) return summary;
    const { incentiveAutomation } = deps;
    if (incentiveAutomation) {
      const issued = await attempt("incentiveIssuance", () =>
        incentiveAutomation.processDueJobs(workerId, REQUESTS_PER_TICK),
      );
      if (issued) summary.incentivesProcessed = issued;
    }

    if (incentiveAutomation && budgetExceeded()) return summary;

    const page = await attempt("tenants", () =>
      deps.pool.query<{
        id: string;
        tenantUninstalled: boolean;
        redactPending: boolean;
        redacted: boolean;
      }>(
        `select
           id,
           uninstalled_at is not null as "tenantUninstalled",
           (redact_requested_at is not null and redacted_at is null) as "redactPending",
           redacted_at is not null as "redacted"
         from tenant
         where ($1::uuid is null or id > $1)
         order by id limit $2`,
        [cursor, TENANTS_PER_TICK + 1],
      ),
    );
    if (!page) return summary;
    const tenants = page.rows.slice(0, TENANTS_PER_TICK);
    const hasMorePages = page.rows.length > TENANTS_PER_TICK;
    let lastVisitedId: string | null = cursor;
    let exitedEarly = false;
    let modelCallsLeft = deps.aiModelCallsPerTick ?? 4;

    for (const { id, tenantUninstalled, redactPending, redacted } of tenants) {
      if (budgetExceeded()) {
        exitedEarly = true;
        break;
      }
      // A clean redaction or failed install check can use the whole budget.
      // Resume after that store, and revisit it on the next pass.
      lastVisitedId = id;
      if (redacted && !((await attempt("tenants", () => hasPendingCleanup(id))) ?? true)) continue;
      const hostActive = await attempt("install", () =>
        withTenantTransaction(deps.pool, id, async (db) => {
          const result = await db.query(
            "select 1 from host_install where tenant_id = $1 and uninstalled_at is not null",
            [id],
          );
          return result.rows.length === 0;
        }),
      );
      if (hostActive === undefined) continue;
      const active = !tenantUninstalled && hostActive;
      const {
        ratingSync,
        outboundWebhooks,
        integrationDeliveries,
        incentives,
        sampling,
        retailSyndicationDelivery,
        videoProcessing,
        deleteHostGrant,
      } = deps;

      if (active) {
        summary.tenantsProcessed++;
        const decisions = await attempt("deadlines", () => deps.core.sweepDeadlines(id));
        summary.deadlinesPublished += decisions?.length ?? 0;
        const { sweepModerationAlerts } = deps.core;
        if (sweepModerationAlerts) {
          const alerts = await attempt("moderationAlerts", () => sweepModerationAlerts(id));
          if (alerts && alerts.length > 0) {
            summary.moderationAlertsTriggered =
              (summary.moderationAlertsTriggered ?? 0) + alerts.length;
          }
        }
        const rollup = await attempt("cro", () => deps.cro.refreshDailyRollups(id));
        summary.croRollupRows += rollup?.upsertedRows ?? 0;
        const { widgetRefresh, shopifyFlowDeliveries } = deps;
        if (widgetRefresh) {
          const products = await attempt("widgetRefresh", () =>
            widgetRefresh.drain(id, {
              maxBatches: WIDGET_REFRESH_BATCHES_PER_TICK,
              shouldStop: budgetExceeded,
            }),
          );
          if (products) {
            summary.widgetRefreshProducts = (summary.widgetRefreshProducts ?? 0) + products;
          }
        }
        if (ratingSync) {
          await attempt("ratingSync", () => ratingSync.drainOutbox(id));
        }
        const { reconcilePendingOrderEvents } = deps;
        if (reconcilePendingOrderEvents) {
          const res = await attempt("pendingOrderEvents", () => reconcilePendingOrderEvents(id));
          if (res && res.eventsReplayed > 0) {
            summary.pendingOrderEventsReplayed =
              (summary.pendingOrderEventsReplayed ?? 0) + res.eventsReplayed;
          }
          if (res && (res.eventsExhausted ?? 0) > 0) {
            summary.pendingOrderEventsExhausted =
              (summary.pendingOrderEventsExhausted ?? 0) + (res.eventsExhausted ?? 0);
          }
        }
        const { syncStorefrontConfig } = deps;
        if (syncStorefrontConfig) {
          await attempt("storefrontConfig", () => syncStorefrontConfig(id));
        }
        if (outboundWebhooks) {
          const res = await attempt("outboundWebhooks", () =>
            outboundWebhooks.dispatchDueDeliveries(id),
          );
          if (res && res.claimed > 0) {
            summary.outboundWebhooksAttempted =
              (summary.outboundWebhooksAttempted ?? 0) + res.claimed;
          }
        }
        if (shopifyFlowDeliveries) {
          const res = await attempt("shopifyFlowDeliveries", () =>
            shopifyFlowDeliveries.drainDue(id),
          );
          if (res && res.claimed > 0) {
            summary.shopifyFlowDeliveriesAttempted =
              (summary.shopifyFlowDeliveriesAttempted ?? 0) + res.claimed;
          }
        }
        if (integrationDeliveries) {
          const res = await attempt("integrationDeliveries", () =>
            integrationDeliveries.dispatchDue(id),
          );
          if (res && res.claimed > 0) {
            summary.integrationDeliveriesClaimed =
              (summary.integrationDeliveriesClaimed ?? 0) + res.claimed;
          }
        }
        if (videoProcessing?.reconcileQueuedUploads) {
          await attempt("videoReconcile", () => videoProcessing.reconcileQueuedUploads!(id));
        }
        const { aiInsights, attribution } = deps;
        if (aiInsights) {
          const res = await attempt("aiInsights", () =>
            aiInsights.refreshDue(id, { maxModelCalls: modelCallsLeft }),
          );
          if (res) {
            modelCallsLeft = Math.max(0, modelCallsLeft - res.modelCalls);
            if (res.refreshed > 0) {
              summary.aiInsightsRefreshed = (summary.aiInsightsRefreshed ?? 0) + res.refreshed;
            }
            if (res.modelCalls > 0) {
              summary.aiModelCalls = (summary.aiModelCalls ?? 0) + res.modelCalls;
            }
          }
        }
        if (attribution) {
          await attempt("attributionRollup", () => attribution.refreshDailyRollups(id));
          const day = deps.clock.now().toISOString().slice(0, 10);
          if (attributionPurgedOn.get(id) !== day) {
            const purged = await attempt("attributionRetention", async () => {
              await attribution.purgeExpired(id);
              return true;
            });
            if (purged) attributionPurgedOn.set(id, day);
          }
        }
        if (sampling) {
          const sent = await attempt("samplingInvites", () => sampling.dispatchDueInvites(id));
          if (sent && sent.invited > 0) {
            summary.samplingInvitesSent = (summary.samplingInvitesSent ?? 0) + sent.invited;
          }
        }
      } else {
        if (redactPending && deps.core.processTenantRedaction) {
          await attempt("tenantRedaction", () =>
            deps.core.processTenantRedaction!(id, {
              maxBatches: 10,
              ...(deleteHostGrant ? { deleteHostGrant: () => deleteHostGrant(id) } : {}),
              ...(incentives?.eraseForReview || videoProcessing
                ? {
                    onReviewErased: async (reviewId) => {
                      await incentives?.eraseForReview?.(id, reviewId);
                      await videoProcessing?.eraseVideoAssetsForReview(id, reviewId);
                    },
                  }
                : {}),
              ...(videoProcessing
                ? { drainVideoCleanups: () => videoProcessing.drainPendingVideoCleanups(id) }
                : {}),
              ...(retailSyndicationDelivery
                ? {
                    dispatchSyndicationRemovals: () => dispatchSyndication(id),
                  }
                : {}),
              ...(ratingSync
                ? {
                    drainCacheInvalidations: async () => {
                      await ratingSync.drainOutbox(id, { onlyCacheInvalidations: true });
                    },
                  }
                : {}),
            }),
          );
        } else {
          await attempt("ratingSync", async () => {
            const stillInactive = await withTenantTransaction(deps.pool, id, async (db) => {
              const tenantRow = await db.query<{ tenantInactive: boolean }>(
                `select (uninstalled_at is not null
                         or redact_requested_at is not null
                         or redacted_at is not null) as "tenantInactive"
                 from tenant where id = $1 for share`,
                [id],
              );
              const tenant = tenantRow.rows[0];
              if (tenant === undefined) return false;
              // A separate statement takes a fresh snapshot once the lock is held. A subquery in
              // the locking statement would keep the snapshot from before a lock wait.
              if (!tenant.tenantInactive) {
                const hostRow = await db.query(
                  `select 1 from host_install where tenant_id = $1
                     and (install_state <> 'installed' or uninstalled_at is not null)
                   limit 1`,
                  [id],
                );
                if (hostRow.rows.length === 0) return false;
              }
              await db.query(
                `update outbox set done_at = coalesce(done_at, $2)
                 where tenant_id = $1 and done_at is null
                   and kind in ('sync_rating', 'rewrite_widget_metafield')`,
                [id, deps.clock.now()],
              );
              return true;
            });
            if (stillInactive && ratingSync) {
              await ratingSync.drainOutbox(id, { onlyCacheInvalidations: true });
            }
          });
        }
      }

      if (deps.core.finalizePendingErasures) {
        await attempt("erasure", () => deps.core.finalizePendingErasures!(id));
      }
      if (retailSyndicationDelivery) {
        await dispatchSyndication(id);
      }
      if (deps.core.drainPendingMediaDeletions) {
        await attempt("mediaDeletion", () => deps.core.drainPendingMediaDeletions!(id));
      }
      if (videoProcessing) {
        const claimed = await attempt("videoCleanup", () =>
          videoProcessing.drainPendingVideoCleanups(id),
        );
        if (claimed) {
          summary.videoCleanupsProcessed = (summary.videoCleanupsProcessed ?? 0) + claimed;
        }
      }
      if (incentives) {
        await attempt("incentiveRevocations", () => incentives.retryPendingRevocations(id));
      }
      const { dataRequestExports } = deps;
      if (dataRequestExports) {
        const pruned = await attempt("dataRequestExports", () =>
          dataRequestExports.pruneExpired(id),
        );
        if (pruned) {
          summary.dataRequestExportsPruned = (summary.dataRequestExportsPruned ?? 0) + pruned;
        }
      }
      if (deps.core.pruneExpiredOnsiteVerifications) {
        await attempt("onsiteVerifications", () => deps.core.pruneExpiredOnsiteVerifications!(id));
      }
      // Retention runs for every tenant, like request emails: an uninstalled tenant waiting for
      // shop/redact must not keep sampling addresses past 90 days.
      const { samplingRetention } = deps;
      if (samplingRetention) {
        await attempt("samplingRetention", () => samplingRetention.scrubExpiredRecipients(id));
      }
      const { qaRetention } = deps;
      if (qaRetention) {
        await attempt("qaRetention", () => qaRetention.purgeExpiredAskerEmails(id));
      }
      const now = deps.clock.now();
      const today = now.toISOString().slice(0, 10);
      if (emailsClearedOn.get(id) !== today) {
        const cleared = await attempt("requestRetention", () =>
          withTenantTransaction(deps.pool, id, (db) =>
            clearExpiredRecipientEmails(db, id, now, EMAILS_CLEARED_PER_TICK, deps.keyring),
          ),
        );
        if (cleared) {
          summary.recipientEmailsCleared = (summary.recipientEmailsCleared ?? 0) + cleared;
        }
        if (cleared !== undefined && cleared < EMAILS_CLEARED_PER_TICK) {
          emailsClearedOn.set(id, today);
        }
      }
    }
    cursor = exitedEarly || hasMorePages ? lastVisitedId : null;
    return summary;
  }

  async function tick(): Promise<WorkerTickSummary> {
    if (!deps.leaderLock) return runStages();
    let client: pg.PoolClient;
    let isLeader: boolean;
    try {
      client = await deps.pool.connect();
    } catch {
      return failedLockSummary();
    }
    let releaseError: Error | undefined;
    try {
      const res = await client.query<{ locked: boolean }>(
        "select pg_try_advisory_lock($1::bigint) as locked",
        [WORKER_TICK_LOCK_KEY],
      );
      isLeader = res.rows[0]?.locked === true;
    } catch (error) {
      client.release(error instanceof Error ? error : new Error("leader lock failed"));
      return failedLockSummary();
    }
    if (!isLeader) {
      client.release();
      return { ...emptySummary(), skipped: "not_leader" };
    }
    try {
      return await runStages();
    } finally {
      try {
        const res = await client.query<{ unlocked: boolean }>(
          "select pg_advisory_unlock($1::bigint) as unlocked",
          [WORKER_TICK_LOCK_KEY],
        );
        if (res.rows[0]?.unlocked !== true) releaseError = new Error("leader lock not held");
      } catch (error) {
        releaseError = error instanceof Error ? error : new Error("leader unlock failed");
      }
      // Releasing with an error destroys the connection, which frees the session lock.
      client.release(releaseError);
    }
  }

  function failedLockSummary(): WorkerTickSummary {
    try {
      deps.onError?.({ stage: "leaderLock", at: deps.clock.now() });
    } catch {}
    return { ...emptySummary(), errors: 1, skipped: "lock_error" };
  }

  function runTick(): Promise<WorkerTickSummary> {
    pending ??= tick().finally(() => {
      pending = undefined;
    });
    return pending;
  }

  return {
    runTick,
    start(intervalMs: number) {
      if (timer) return;
      if (!Number.isInteger(intervalMs) || intervalMs < 1 || intervalMs > 2_147_483_647) {
        throw new RangeError("Invalid worker interval");
      }
      timer = setInterval(runTick, intervalMs);
      void runTick();
    },
    async stop() {
      clearInterval(timer);
      timer = undefined;
      await pending;
    },
  };
}
