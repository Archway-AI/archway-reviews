// Done-when: "the integrity check computes on fixtures" (§5.4, RV2 §5): published share,
// auto-publish share and decision time, each compared between 1 to 3 stars and 4 to 5 stars.
// Expected values below are worked out by hand from the fixture rows.
import { describe, expect, it } from "vitest";
import { computeIntegrity, type IntegrityRow } from "../../src/domain/integrity.ts";

const HOUR = 3_600_000;
const t0 = new Date("2026-12-01T00:00:00.000Z");
const hours = (n: number): Date => new Date(t0.getTime() + n * HOUR);

let n = 0;
function row(
  rating: number,
  first: { action: "publish" | "reject"; by: "person" | "rule"; afterHours: number } | null,
  extra: Partial<IntegrityRow> = {},
): IntegrityRow {
  n += 1;
  return {
    reviewId: `r${n}`,
    rating,
    submittedAt: t0,
    erased: false,
    firstDecisionAt: first && hours(first.afterHours),
    publishedBy: first?.action === "publish" ? first.by : null,
    ...extra,
  };
}

// Low (1 to 3 stars): 4 decided. 2 published (one by rule), 2 rejected. Decision times 10, 20, 30, 40 h.
// High (4 to 5 stars): 5 decided. 5 published (3 by rule). Decision times 2, 4, 6, 8, 10 h.
const fixture: IntegrityRow[] = [
  row(1, { action: "reject", by: "person", afterHours: 10 }),
  row(2, { action: "publish", by: "person", afterHours: 20 }),
  row(3, { action: "publish", by: "rule", afterHours: 30 }),
  row(1, { action: "reject", by: "person", afterHours: 40 }),
  row(3, null), // pending: left out until decided
  row(4, { action: "publish", by: "rule", afterHours: 2 }),
  row(5, { action: "publish", by: "rule", afterHours: 4 }),
  row(5, { action: "publish", by: "rule", afterHours: 6 }),
  row(4, { action: "publish", by: "person", afterHours: 8 }),
  row(5, { action: "publish", by: "person", afterHours: 10 }),
  row(1, { action: "reject", by: "person", afterHours: 1 }, { erased: true }), // left out
];

describe("integrity check", () => {
  const report = computeIntegrity(fixture, { minSample: 4 });

  it("leaves erased and undecided reviews out and splits at 3 and 4 stars", () => {
    expect(report.low.total).toBe(4);
    expect(report.high.total).toBe(5);
  });

  it("computes the net published share among decided reviews", () => {
    expect(report.low.decided).toBe(4);
    expect(report.low.publishedShare).toBeCloseTo(2 / 4);
    expect(report.high.decided).toBe(5);
    expect(report.high.publishedShare).toBeCloseTo(5 / 5);
  });

  it("keeps the original timing when a rule publication is withdrawn", () => {
    const hidden = row(1, { action: "publish", by: "rule", afterHours: 5 }, { publishedBy: null });
    const visible = row(5, { action: "publish", by: "rule", afterHours: 5 });
    const result = computeIntegrity([hidden, visible], { minSample: 1 });
    expect(result.low).toMatchObject({
      decided: 1,
      publishedShare: 0,
      autoPublishShare: null,
      medianDecisionMs: 5 * HOUR,
    });
    expect(result.reasons).toEqual(["published_share_gap"]);
  });

  it("computes the share of publishes that a rule made", () => {
    expect(report.low.autoPublishShare).toBeCloseTo(1 / 2);
    expect(report.high.autoPublishShare).toBeCloseTo(3 / 5);
  });

  it("computes the median decision time", () => {
    // low: 10, 20, 30, 40 -> (20 + 30) / 2 = 25 h. high: 2, 4, 6, 8, 10 -> 6 h.
    expect(report.low.medianDecisionMs).toBe(25 * HOUR);
    expect(report.high.medianDecisionMs).toBe(6 * HOUR);
  });

  it("reports the gaps between the groups, high minus low", () => {
    expect(report.gaps.publishedShare).toBeCloseTo(0.5);
    expect(report.gaps.autoPublishShare).toBeCloseTo(0.1);
    expect(report.gaps.medianDecisionMs).toBe(-19 * HOUR);
  });

  it("recommends a sample, not a finding, when the groups differ past the threshold", () => {
    expect(report.sampleRecommended).toBe(true);
    expect(report.reasons).toContain("published_share_gap");
    expect(report.reasons).toContain("decision_time_gap");
  });

  it("stays quiet on equal groups, and when a group is too small to say anything", () => {
    const even = [
      ...[1, 2, 3, 3].map((r) => row(r, { action: "publish", by: "person", afterHours: 5 })),
      ...[4, 5, 5, 4].map((r) => row(r, { action: "publish", by: "person", afterHours: 5 })),
    ];
    expect(computeIntegrity(even, { minSample: 4 }).sampleRecommended).toBe(false);
    expect(computeIntegrity(fixture, { minSample: 20 }).sampleRecommended).toBe(false);
  });

  it("gives null, not zero, for a measure with nothing behind it", () => {
    const empty = computeIntegrity([row(1, null)], { minSample: 1 });
    expect(empty.low.publishedShare).toBeNull();
    expect(empty.low.autoPublishShare).toBeNull();
    expect(empty.low.medianDecisionMs).toBeNull();
    expect(empty.high.total).toBe(0);
    expect(empty.gaps.publishedShare).toBeNull();
  });
});
