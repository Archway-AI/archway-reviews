import {
  ABUSE_REASONS,
  type AbuseAlertRecord,
  type AbuseReason,
  type HelpfulVote,
} from "../domain/helpfulness.ts";
import type { Db } from "./db.ts";

export interface ReviewSubjectRef {
  readonly subjectKind: "product" | "store";
  readonly productId: string | null;
}

/**
 * The review's subject when it is published in `tenantId`, else undefined. The share lock holds
 * an erasure back until this transaction commits, so the erasure then deletes what it wrote.
 */
export async function publishedReviewSubject(
  db: Pick<Db, "query">,
  tenantId: string,
  reviewId: string,
): Promise<ReviewSubjectRef | undefined> {
  const { rows } = await db.query<ReviewSubjectRef>(
    `select subject_kind as "subjectKind", product_id as "productId" from review
     where tenant_id = $1 and id = $2 and state = 'published'
     for share`,
    [tenantId, reviewId],
  );
  return rows[0];
}

/**
 * Records the shopper's vote. The same vote again changes nothing. A changed vote is rewritten,
 * and the trigger on the table moves the review's counts by the difference.
 */
export async function recordHelpfulVote(
  db: Pick<Db, "query">,
  input: {
    readonly tenantId: string;
    readonly reviewId: string;
    readonly voterHmac: string;
    readonly vote: HelpfulVote;
    readonly now: Date;
  },
): Promise<void> {
  await db.query(
    `insert into review_helpfulness_vote (tenant_id, review_id, voter_hmac, vote, created_at, updated_at)
     values ($1, $2, $3, $4, $5, $5)
     on conflict (tenant_id, review_id, voter_hmac) do update
       set vote = excluded.vote, updated_at = excluded.updated_at
       where review_helpfulness_vote.vote <> excluded.vote`,
    [input.tenantId, input.reviewId, input.voterHmac, input.vote, input.now],
  );
}

export async function helpfulCounts(
  db: Pick<Db, "query">,
  tenantId: string,
  reviewId: string,
): Promise<{ readonly yes: number; readonly no: number }> {
  const { rows } = await db.query<{ yes: number; no: number }>(
    `select yes_count as yes, no_count as no from review_helpfulness_summary
     where tenant_id = $1 and review_id = $2`,
    [tenantId, reviewId],
  );
  return rows[0] ?? { yes: 0, no: 0 };
}

/**
 * Holds the review's reports still until commit, so two reports at once count each other and
 * exactly one of them sees the threshold reached.
 */
export async function lockAbuseReports(db: Pick<Db, "query">, tenantId: string, reviewId: string) {
  await db.query(
    "select pg_advisory_xact_lock(hashtextextended($1::text || ':abuse_report:' || $2::text, 0))",
    [tenantId, reviewId],
  );
}

/** True when this is the shopper's first report of the review. A repeat changes nothing. */
export async function recordAbuseReport(
  db: Pick<Db, "query">,
  input: {
    readonly tenantId: string;
    readonly reviewId: string;
    readonly reporterHmac: string;
    readonly reason: AbuseReason;
    readonly note: string | null;
    readonly now: Date;
  },
): Promise<boolean> {
  const { rowCount } = await db.query(
    `insert into review_abuse_report (tenant_id, review_id, reporter_hmac, reason, note, created_at)
     values ($1, $2, $3, $4, $5, $6)
     on conflict (tenant_id, review_id, reporter_hmac) do nothing`,
    [input.tenantId, input.reviewId, input.reporterHmac, input.reason, input.note, input.now],
  );
  return rowCount === 1;
}

/** Every reason at zero, then the review's report count for each. */
export async function abuseReasonCounts(
  db: Pick<Db, "query">,
  tenantId: string,
  reviewId: string,
): Promise<Record<AbuseReason, number>> {
  const { rows } = await db.query<{ reason: AbuseReason; count: number }>(
    `select reason, count(*)::int as count from review_abuse_report
     where tenant_id = $1 and review_id = $2 group by reason`,
    [tenantId, reviewId],
  );
  const counts = Object.fromEntries(ABUSE_REASONS.map((reason) => [reason, 0])) as Record<
    AbuseReason,
    number
  >;
  for (const row of rows) counts[row.reason] = row.count;
  return counts;
}

/** Records the review's alert, once. Undefined when it already has one. */
export async function recordAbuseAlert(
  db: Pick<Db, "query">,
  input: {
    readonly tenantId: string;
    readonly reviewId: string;
    readonly reportCount: number;
    readonly threshold: number;
    readonly now: Date;
  },
): Promise<{ readonly id: string; readonly triggeredAt: Date } | undefined> {
  const { rows } = await db.query<{ id: string; triggeredAt: Date }>(
    `insert into review_abuse_alert (tenant_id, review_id, report_count, threshold, triggered_at)
     values ($1, $2, $3, $4, $5)
     on conflict (tenant_id, review_id) do nothing
     returning id, triggered_at as "triggeredAt"`,
    [input.tenantId, input.reviewId, input.reportCount, input.threshold, input.now],
  );
  return rows[0];
}

export interface AbuseReportRow {
  readonly id: string;
  readonly reason: AbuseReason;
  readonly note: string | null;
  readonly createdAt: Date;
}

/** What a moderator sees: each report's reason and note, never the reporter's hash. */
export async function abuseReportsForReview(
  db: Pick<Db, "query">,
  tenantId: string,
  reviewId: string,
  limit: number,
): Promise<{
  readonly reports: AbuseReportRow[];
  readonly alert: Omit<
    AbuseAlertRecord,
    "reasons" | "subjectKind" | "productId" | "reviewId"
  > | null;
}> {
  const reports = await db.query<AbuseReportRow>(
    `select id, reason, note, created_at as "createdAt" from review_abuse_report
     where tenant_id = $1 and review_id = $2
     order by created_at desc, id desc limit $3`,
    [tenantId, reviewId, limit],
  );
  const alert = await db.query<{
    id: string;
    reportCount: number;
    threshold: number;
    triggeredAt: Date;
  }>(
    `select id, report_count as "reportCount", threshold, triggered_at as "triggeredAt"
     from review_abuse_alert where tenant_id = $1 and review_id = $2`,
    [tenantId, reviewId],
  );
  return { reports: reports.rows, alert: alert.rows[0] ?? null };
}

export async function reviewExists(
  db: Pick<Db, "query">,
  tenantId: string,
  reviewId: string,
): Promise<boolean> {
  const { rows } = await db.query("select 1 from review where tenant_id = $1 and id = $2", [
    tenantId,
    reviewId,
  ]);
  return rows.length > 0;
}
