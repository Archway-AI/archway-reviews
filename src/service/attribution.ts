import type pg from "pg";
import {
  addUtcDays,
  ATTRIBUTED_ORDER_RETENTION_DAYS,
  ATTRIBUTION_WINDOW_MS,
  attributionTokenHash,
  buildReviewEngagementEvent,
  CLOCK_SKEW_MS,
  countEngagement,
  decideOrderAttribution,
  effectiveOrderedAt,
  ENGAGEMENT_RETENTION_DAYS,
  MAX_ORDER_AGE_MS,
  parseSummaryDays,
  summarizeAttribution,
  utcDay,
  type ArchwayCanonicalEvent,
  type AttributionSummary,
  type ReviewAttributionOrderInput,
  type TelemetryBatch,
} from "../domain/attribution.ts";
import type { Clock } from "../domain/deadline.ts";
import { ReviewError } from "../domain/errors.ts";
import { isUuid } from "../domain/uuid.ts";
import {
  deleteExpiredAttributedOrders,
  deleteExpiredEngagement,
  findEngagementMatches,
  insertAttributedOrder,
  lockAttributionRollups,
  readRollups,
  readRollupWatermark,
  readTouchedRollupDays,
  removeAttributedOrders,
  recomputeRollupDays,
  saveRollupWatermark,
  upsertEngagement,
} from "../store/attribution.ts";
import { withTenantTransaction, type Db } from "../store/db.ts";
import { assertTenantActive, lockTenantLifecycle } from "../store/tenants.ts";

const DAY_MS = 86_400_000;
/** Covers transactions that committed rows stamped just before the last refresh. */
const ROLLUP_OVERLAP_MS = 5 * 60_000;
const MAX_ROLLUP_DAYS_PER_CALL = 45;
const PURGE_BATCH_ROWS = 5000;
const PURGE_MAX_BATCHES = 20;
const MAX_ORDER_ID_LENGTH = 255;

export interface AttributionServiceDeps {
  readonly pool: pg.Pool;
  readonly clock: Clock;
  /** HMAC key for session and cart hashes, 32 bytes or more. Rotating it orphans open sessions. */
  readonly sessionHashKey: string;
  /**
   * Called once per accepted beacon event, after the batch is stored. Never awaited: a slow or
   * failing sink cannot delay or fail the beacon.
   */
  readonly onEvent?: (event: ArchwayCanonicalEvent) => void | Promise<void>;
}

export interface AttributionService {
  /** Stores one beacon batch under the UTC day of `receivedAt`, the server's clock. */
  recordEngagement(tenantId: string, batch: TelemetryBatch, receivedAt: Date): Promise<void>;
  /** Attributes an order to the engagement of its session or cart. Counts each order id once. */
  recordOrder(
    tenantId: string,
    input: ReviewAttributionOrderInput,
  ): Promise<{ readonly recorded: boolean }>;
  /**
   * Deletes the attributed rows of `orderIds` (a cancelled or redacted order keeps no revenue) and
   * recounts the rollup days they were on. Safe to repeat. `removed` is the number of rows deleted.
   */
  removeOrders(
    tenantId: string,
    orderIds: readonly string[],
  ): Promise<{ readonly removed: number }>;
  /** Recomputes the rollup days whose raw rows changed since the last refresh. Safe to repeat. */
  refreshDailyRollups(tenantId: string): Promise<{ readonly refreshedDays: number }>;
  /** Deletes engagement past 40 days and attributed orders past 90 days, in bounded batches. */
  purgeExpired(
    tenantId: string,
  ): Promise<{ readonly engagementRows: number; readonly attributedOrders: number }>;
  /** Refreshes, then sums the last `days` UTC days (1 to 90) ending today. */
  summary(tenantId: string, days: number): Promise<AttributionSummary>;
}

function fireAndForget(
  onEvent: NonNullable<AttributionServiceDeps["onEvent"]>,
  event: ArchwayCanonicalEvent,
): void {
  try {
    Promise.resolve(onEvent(event)).catch(() => {});
  } catch {
    // The sink is best effort. The batch is already stored.
  }
}

export function createAttributionService(deps: AttributionServiceDeps): AttributionService {
  const { pool, clock, sessionHashKey, onEvent } = deps;
  if (Buffer.byteLength(sessionHashKey, "utf8") < 32) {
    throw new Error("attribution_session_hash_key_too_short");
  }
  const hash = (tenantId: string, kind: "session" | "cart", token: string) =>
    attributionTokenHash(sessionHashKey, tenantId, kind, token);

  /**
   * Runs `write` in a tenant transaction that first locks the tenant row (FOR SHARE), the
   * canonical lock order. An uninstalled, redacting or missing tenant gets `inactive` and no write.
   */
  function whileActive<T>(
    tenantId: string,
    inactive: T,
    write: (db: Db) => Promise<T>,
  ): Promise<T> {
    return withTenantTransaction(pool, tenantId, async (db) =>
      (await lockTenantLifecycle(db, tenantId)) === "active" ? write(db) : inactive,
    );
  }

  async function purgeInBatches(
    tenantId: string,
    deleteBatch: (db: Db) => Promise<number>,
  ): Promise<number> {
    let total = 0;
    for (let batch = 0; batch < PURGE_MAX_BATCHES; batch++) {
      const deleted = await whileActive(tenantId, 0, deleteBatch);
      total += deleted;
      if (deleted < PURGE_BATCH_ROWS) break;
    }
    return total;
  }

  const service: AttributionService = {
    async recordEngagement(tenantId, batch, receivedAt) {
      const sessionHash = hash(tenantId, "session", batch.sessionToken);
      const stored = await whileActive<boolean>(tenantId, false, async (db) => {
        await upsertEngagement(db, {
          tenantId,
          day: utcDay(receivedAt),
          sessionHash,
          cartHash: batch.cartToken === null ? null : hash(tenantId, "cart", batch.cartToken),
          counts: countEngagement(batch.events),
          receivedAt,
        });
        return true;
      });
      if (!stored || !onEvent) return;
      for (const event of batch.events) {
        fireAndForget(
          onEvent,
          buildReviewEngagementEvent({ tenantId, sessionHash, event, receivedAt }),
        );
      }
    },

    async recordOrder(tenantId, input) {
      if (input.isTestOrder) return { recorded: false };
      if (input.sessionToken === null && input.cartToken === null) return { recorded: false };
      if (input.orderId.length === 0 || input.orderId.length > MAX_ORDER_ID_LENGTH) {
        return { recorded: false };
      }
      const productIds = [...new Set(input.lines.map((line) => line.productId))];
      if (productIds.length === 0) return { recorded: false };
      const now = clock.now();
      const orderedAt = effectiveOrderedAt(input.orderedAt, now);
      if (orderedAt === null) return { recorded: false };
      const sessionHash =
        input.sessionToken === null ? null : hash(tenantId, "session", input.sessionToken);
      const cartHash = input.cartToken === null ? null : hash(tenantId, "cart", input.cartToken);
      const recorded = await whileActive<boolean>(tenantId, false, async (db) => {
        const matches = await findEngagementMatches(db, {
          tenantId,
          sessionHash,
          cartHash,
          productIds,
          from: new Date(orderedAt.getTime() - ATTRIBUTION_WINDOW_MS),
          to: new Date(orderedAt.getTime() + CLOCK_SKEW_MS),
        });
        const decision = decideOrderAttribution(input.lines, matches);
        if (!decision) return false;
        return insertAttributedOrder(db, {
          tenantId,
          orderId: input.orderId,
          orderedAt,
          currencyCode: input.currencyCode,
          attributedAt: now,
          ...decision,
        });
      });
      return { recorded };
    },

    async removeOrders(tenantId, orderIds) {
      const now = clock.now();
      const removed = await whileActive(tenantId, 0, (db) =>
        removeAttributedOrders(db, {
          tenantId,
          orderIds,
          refreshedAt: now,
          maxOrderAgeMs: MAX_ORDER_AGE_MS,
          skewMs: CLOCK_SKEW_MS,
        }),
      );
      return { removed };
    },

    async refreshDailyRollups(tenantId) {
      const now = clock.now();
      const retention = now.getTime() - ENGAGEMENT_RETENTION_DAYS * DAY_MS;
      const refreshedDays = await whileActive(tenantId, 0, async (db) => {
        await lockAttributionRollups(db, tenantId);
        const watermark = await readRollupWatermark(db, tenantId);
        const days = await readTouchedRollupDays(db, {
          tenantId,
          since: new Date(Math.max(retention, watermark?.getTime() ?? retention)),
          now,
          overlapMs: ROLLUP_OVERLAP_MS,
          limit: MAX_ROLLUP_DAYS_PER_CALL,
        });
        const refreshed = await recomputeRollupDays(db, {
          tenantId,
          days,
          refreshedAt: now,
          maxOrderAgeMs: MAX_ORDER_AGE_MS,
          skewMs: CLOCK_SKEW_MS,
        });
        // A capped pass left days behind, so the next pass must read from the same point. After
        // a full pass, every row that is uncounted or waits for its late-commit reread was
        // stamped after `now` less two overlaps.
        if (days.length < MAX_ROLLUP_DAYS_PER_CALL) {
          await saveRollupWatermark(db, tenantId, new Date(now.getTime() - 2 * ROLLUP_OVERLAP_MS));
        }
        return refreshed;
      });
      return { refreshedDays };
    },

    async purgeExpired(tenantId) {
      const now = clock.now();
      const beforeDay = addUtcDays(utcDay(now), -ENGAGEMENT_RETENTION_DAYS);
      const ordersBefore = new Date(now.getTime() - ATTRIBUTED_ORDER_RETENTION_DAYS * DAY_MS);
      const engagementRows = await purgeInBatches(tenantId, (db) =>
        deleteExpiredEngagement(db, tenantId, beforeDay, PURGE_BATCH_ROWS),
      );
      const attributedOrders = await purgeInBatches(tenantId, (db) =>
        deleteExpiredAttributedOrders(db, tenantId, ordersBefore, PURGE_BATCH_ROWS),
      );
      return { engagementRows, attributedOrders };
    },

    async summary(tenantId, rawDays) {
      const days = parseSummaryDays(rawDays);
      if (!isUuid(tenantId)) throw new ReviewError("not_found");
      await service.refreshDailyRollups(tenantId);
      const to = utcDay(clock.now());
      const from = addUtcDays(to, -(days - 1));
      const rows = await withTenantTransaction(pool, tenantId, async (db) => {
        await assertTenantActive(db, tenantId);
        return readRollups(db, tenantId, from, to);
      });
      return summarizeAttribution(rows, { days, from, to });
    },
  };
  return service;
}
