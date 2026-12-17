import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { Clock } from "../domain/deadline.ts";
import { withTenantTransaction } from "../store/db.ts";
import type { CheckoutCroService } from "./checkout-cro.ts";
import type { IncentiveService } from "./incentives.ts";
import type { RatingSyncService } from "./rating-sync.ts";
import type { RequestService } from "./requests.ts";
import type { ReviewCore } from "./review-core.ts";
import type { OutboundWebhookService } from "./webhooks-and-billing.ts";

export interface WorkerTickSummary {
  tenantsProcessed: number;
  deadlinesPublished: number;
  requestsProcessed: number;
  croRollupRows: number;
  outboundWebhooksAttempted?: number;
  errors: number;
}

type Stage =
  | "tenants"
  | "install"
  | "deadlines"
  | "requests"
  | "cro"
  | "ratingSync"
  | "erasure"
  | "outboundWebhooks"
  | "incentiveRevocations";

export interface ReviewsWorkerDeps {
  readonly pool: pg.Pool;
  readonly clock: Clock;
  readonly core: Pick<ReviewCore, "sweepDeadlines"> &
    Partial<Pick<ReviewCore, "finalizePendingErasures">>;
  readonly cro: Pick<CheckoutCroService, "refreshDailyRollups">;
  readonly requests: Pick<RequestService, "processDueJobs"> | null;
  readonly ratingSync?: Pick<RatingSyncService, "drainOutbox">;
  readonly outboundWebhooks?: Pick<OutboundWebhookService, "dispatchDueDeliveries">;
  readonly incentives?: Pick<IncentiveService, "retryPendingRevocations">;
  readonly onError?: (event: { stage: Stage; at: Date }) => void;
}

const TENANTS_PER_TICK = 100;
const REQUESTS_PER_TICK = 50;

export function createReviewsWorkerRunner(deps: ReviewsWorkerDeps) {
  const workerId = randomUUID();
  let cursor: string | null = null;
  let timer: NodeJS.Timeout | undefined;
  let pending: Promise<WorkerTickSummary> | undefined;

  async function tick(): Promise<WorkerTickSummary> {
    const summary: WorkerTickSummary = {
      tenantsProcessed: 0,
      deadlinesPublished: 0,
      requestsProcessed: 0,
      croRollupRows: 0,
      errors: 0,
    };

    async function attempt<T>(stage: Stage, work: () => Promise<T>): Promise<T | undefined> {
      try {
        return await work();
      } catch {
        summary.errors++;
        try {
          deps.onError?.({ stage, at: deps.clock.now() });
        } catch {
          // A broken observer must not interrupt other tenants' work.
        }
        return undefined;
      }
    }

    // Workflow claims are global. Multiplying this budget by the tenant count
    // would let a backlog of reminders starve the deadline sweep.
    const { requests } = deps;
    if (requests)
      summary.requestsProcessed =
        (await attempt("requests", () => requests.processDueJobs(workerId, REQUESTS_PER_TICK))) ??
        0;

    const page = await attempt("tenants", () =>
      deps.pool.query<{ id: string }>(
        "select id from tenant where ($1::uuid is null or id > $1) order by id limit $2",
        [cursor, TENANTS_PER_TICK + 1],
      ),
    );
    if (!page) return summary;
    const tenants = page.rows.slice(0, TENANTS_PER_TICK);
    cursor = page.rows.length > TENANTS_PER_TICK ? (tenants.at(-1)?.id ?? null) : null;

    for (const { id } of tenants) {
      // Only host_install has uninstalled_at. Read under its tenant RLS policy
      // and include tenants provisioned without a host install.
      const active = await attempt("install", () =>
        withTenantTransaction(deps.pool, id, async (db) => {
          const result = await db.query(
            "select 1 from host_install where tenant_id = $1 and uninstalled_at is not null",
            [id],
          );
          return result.rows.length === 0;
        }),
      );
      if (!active) continue;
      summary.tenantsProcessed++;
      const decisions = await attempt("deadlines", () => deps.core.sweepDeadlines(id));
      summary.deadlinesPublished += decisions?.length ?? 0;
      const rollup = await attempt("cro", () => deps.cro.refreshDailyRollups(id));
      summary.croRollupRows += rollup?.upsertedRows ?? 0;
      const { ratingSync, outboundWebhooks, incentives } = deps;
      if (ratingSync) await attempt("ratingSync", () => ratingSync.drainOutbox(id));
      if (deps.core.finalizePendingErasures) {
        await attempt("erasure", () => deps.core.finalizePendingErasures!(id));
      }
      if (incentives) {
        await attempt("incentiveRevocations", () => incentives.retryPendingRevocations(id));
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
    }
    return summary;
  }

  function runTick() {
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
