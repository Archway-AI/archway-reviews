/**
 * The daily integrity check (§5.4, RV2 §5): published share, auto-publish share and decision time,
 * compared between 1 to 3 stars and 4 to 5 stars. This is the one place a rating meets a decision,
 * and only after the decision. An incident prompts a sample, not a finding.
 */
export interface IntegrityRow {
  readonly reviewId: string;
  readonly rating: number;
  readonly submittedAt: Date;
  readonly erased: boolean;
  /** The first moderation decision. Imports are not moderation and never appear here. */
  readonly firstDecision: {
    readonly action: "publish" | "reject";
    readonly by: "person" | "rule";
    readonly at: Date;
  } | null;
}

export interface GroupStats {
  readonly total: number;
  readonly decided: number;
  /** Share of decided reviews whose first decision was a publish. */
  readonly publishedShare: number | null;
  /** Share of those publishes that a rule made. */
  readonly autoPublishShare: number | null;
  readonly medianDecisionMs: number | null;
}

export interface IntegrityOptions {
  /** Each group needs this many decided reviews before the check says anything. */
  readonly minSample?: number;
  /** A gap in a share beyond this (0 to 1) asks for a sample. */
  readonly shareGap?: number;
  /** A median decision time this many times the other group's asks for a sample. */
  readonly timeRatio?: number;
}

export type IntegrityReason =
  "published_share_gap" | "auto_publish_share_gap" | "decision_time_gap";

export interface IntegrityReport {
  readonly low: GroupStats;
  readonly high: GroupStats;
  /** High minus low. Null when either side has nothing behind it. */
  readonly gaps: {
    readonly publishedShare: number | null;
    readonly autoPublishShare: number | null;
    readonly medianDecisionMs: number | null;
  };
  readonly sampleRecommended: boolean;
  readonly reasons: readonly IntegrityReason[];
}

const DEFAULTS = { minSample: 20, shareGap: 0.15, timeRatio: 2 } as const;

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = values.toSorted((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? (sorted[mid] as number)
    : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
}

function stats(rows: readonly IntegrityRow[]): GroupStats {
  const decided = rows.filter((row) => row.firstDecision !== null);
  const published = decided.filter((row) => row.firstDecision?.action === "publish");
  const byRule = published.filter((row) => row.firstDecision?.by === "rule");
  return {
    total: rows.length,
    decided: decided.length,
    publishedShare: decided.length === 0 ? null : published.length / decided.length,
    autoPublishShare: published.length === 0 ? null : byRule.length / published.length,
    medianDecisionMs: median(
      decided.map(
        (row) => (row.firstDecision as { at: Date }).at.getTime() - row.submittedAt.getTime(),
      ),
    ),
  };
}

function gap(high: number | null, low: number | null): number | null {
  return high === null || low === null ? null : high - low;
}

export function computeIntegrity(
  rows: readonly IntegrityRow[],
  options: IntegrityOptions = {},
): IntegrityReport {
  const { minSample, shareGap, timeRatio } = { ...DEFAULTS, ...options };
  const live = rows.filter((row) => !row.erased);
  const low = stats(live.filter((row) => row.rating <= 3));
  const high = stats(live.filter((row) => row.rating >= 4));
  const gaps = {
    publishedShare: gap(high.publishedShare, low.publishedShare),
    autoPublishShare: gap(high.autoPublishShare, low.autoPublishShare),
    medianDecisionMs: gap(high.medianDecisionMs, low.medianDecisionMs),
  };

  const enough = low.decided >= minSample && high.decided >= minSample;
  const reasons: IntegrityReason[] = [];
  if (enough) {
    if (gaps.publishedShare !== null && Math.abs(gaps.publishedShare) > shareGap) {
      reasons.push("published_share_gap");
    }
    if (gaps.autoPublishShare !== null && Math.abs(gaps.autoPublishShare) > shareGap) {
      reasons.push("auto_publish_share_gap");
    }
    const [a, b] = [low.medianDecisionMs, high.medianDecisionMs];
    if (
      a !== null &&
      b !== null &&
      Math.min(a, b) > 0 &&
      Math.max(a, b) / Math.min(a, b) > timeRatio
    ) {
      reasons.push("decision_time_gap");
    }
  }
  return { low, high, gaps, sampleRecommended: reasons.length > 0, reasons };
}
