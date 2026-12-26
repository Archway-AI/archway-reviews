import type pg from "pg";
import type { Actor } from "../domain/actor.ts";
import type { Clock } from "../domain/deadline.ts";
import { ReviewError } from "../domain/errors.ts";
import {
  DEFAULT_ABUSE_REPORT_THRESHOLD,
  shopperHmac,
  type AbuseAlertRecord,
  type AbuseReason,
  type AbuseReportInput,
  type HelpfulVote,
  type ShopperFingerprint,
} from "../domain/helpfulness.ts";
import type { Keyring } from "../domain/keyring.ts";
import { isUuid } from "../domain/uuid.ts";
import { withTenantTransaction, type Db } from "../store/db.ts";
import { lockTenantLifecycle } from "../store/tenants.ts";
import {
  abuseReasonCounts,
  abuseReportsForReview,
  helpfulCounts,
  lockAbuseReports,
  publishedReviewSubject,
  recordAbuseAlert,
  recordAbuseReport,
  recordHelpfulVote,
  reviewExists,
  type AbuseReportRow,
} from "../store/helpfulness.ts";

export interface VoteResult {
  readonly reviewId: string;
  readonly helpfulYesCount: number;
  readonly helpfulNoCount: number;
  readonly yourVote: HelpfulVote;
}

export interface ReviewAbuseReports {
  readonly reviewId: string;
  readonly threshold: number;
  readonly reportCount: number;
  readonly reasons: Readonly<Record<AbuseReason, number>>;
  /** Set once the reports reached the threshold and the moderation alert was raised. */
  readonly alertedAt: Date | null;
  /** Newest first. */
  readonly reports: readonly AbuseReportRow[];
}

export interface HelpfulnessService {
  /** Throws `not_found` unless the review is published in `tenantId` and the tenant is active. */
  vote(
    tenantId: string,
    reviewId: string,
    shopper: ShopperFingerprint,
    vote: HelpfulVote,
  ): Promise<VoteResult>;
  /**
   * Throws `not_found` unless the review is published in `tenantId` and the tenant is active. A
   * repeated report from the same shopper changes nothing. The review stays published whatever
   * the count.
   */
  report(
    tenantId: string,
    reviewId: string,
    shopper: ShopperFingerprint,
    report: AbuseReportInput,
  ): Promise<void>;
  /** A person only. Throws `not_found` for a review the tenant does not have. */
  listReports(tenantId: string, reviewId: string, actor: Actor): Promise<ReviewAbuseReports>;
}

export interface HelpfulnessDeps {
  readonly pool: pg.Pool;
  readonly clock: Clock;
  readonly keyring: Keyring;
  /** Distinct reporters that raise the alert. Default 3. */
  readonly abuseReportThreshold?: number;
  /** Runs in the report's transaction when the alert is first recorded, e.g. to queue a webhook. */
  readonly onAbuseAlertInTx?: (db: Db, tenantId: string, alert: AbuseAlertRecord) => Promise<void>;
}

const MAX_LISTED_REPORTS = 200;

export function createHelpfulness(deps: HelpfulnessDeps): HelpfulnessService {
  const threshold = deps.abuseReportThreshold ?? DEFAULT_ABUSE_REPORT_THRESHOLD;
  if (!Number.isSafeInteger(threshold) || threshold < 1) {
    throw new Error("abuseReportThreshold must be a whole number of at least 1");
  }

  return {
    async vote(tenantId, reviewId, shopper, vote) {
      if (!isUuid(reviewId)) throw new ReviewError("not_found");
      const voterHmac = shopperHmac(deps.keyring, tenantId, shopper);
      const counts = await withTenantTransaction(deps.pool, tenantId, async (db) => {
        if ((await lockTenantLifecycle(db, tenantId)) !== "active")
          throw new ReviewError("not_found");
        if (!(await publishedReviewSubject(db, tenantId, reviewId))) {
          throw new ReviewError("not_found");
        }
        await recordHelpfulVote(db, { tenantId, reviewId, voterHmac, vote, now: deps.clock.now() });
        return helpfulCounts(db, tenantId, reviewId);
      });
      return {
        reviewId,
        helpfulYesCount: counts.yes,
        helpfulNoCount: counts.no,
        yourVote: vote,
      };
    },

    async report(tenantId, reviewId, shopper, report) {
      if (!isUuid(reviewId)) throw new ReviewError("not_found");
      const reporterHmac = shopperHmac(deps.keyring, tenantId, shopper);
      await withTenantTransaction(deps.pool, tenantId, async (db) => {
        if ((await lockTenantLifecycle(db, tenantId)) !== "active")
          throw new ReviewError("not_found");
        const subject = await publishedReviewSubject(db, tenantId, reviewId);
        if (!subject) throw new ReviewError("not_found");
        await lockAbuseReports(db, tenantId, reviewId);
        const now = deps.clock.now();
        const added = await recordAbuseReport(db, {
          tenantId,
          reviewId,
          reporterHmac,
          reason: report.reason,
          note: report.note,
          now,
        });
        if (!added) return;
        const reasons = await abuseReasonCounts(db, tenantId, reviewId);
        const reportCount = Object.values(reasons).reduce((sum, n) => sum + n, 0);
        if (reportCount < threshold) return;
        const alert = await recordAbuseAlert(db, {
          tenantId,
          reviewId,
          reportCount,
          threshold,
          now,
        });
        if (alert) {
          await deps.onAbuseAlertInTx?.(db, tenantId, {
            id: alert.id,
            reviewId,
            ...subject,
            reportCount,
            threshold,
            reasons,
            triggeredAt: alert.triggeredAt,
          });
        }
      });
    },

    async listReports(tenantId, reviewId, actor) {
      if (actor.kind !== "person") throw new ReviewError("actor_not_allowed");
      if (!isUuid(reviewId)) throw new ReviewError("not_found");
      return withTenantTransaction(deps.pool, tenantId, async (db) => {
        if (!(await reviewExists(db, tenantId, reviewId))) throw new ReviewError("not_found");
        const reasons = await abuseReasonCounts(db, tenantId, reviewId);
        const { reports, alert } = await abuseReportsForReview(
          db,
          tenantId,
          reviewId,
          MAX_LISTED_REPORTS,
        );
        return {
          reviewId,
          threshold,
          reportCount: Object.values(reasons).reduce((sum, n) => sum + n, 0),
          reasons,
          alertedAt: alert?.triggeredAt ?? null,
          reports,
        };
      });
    },
  };
}
