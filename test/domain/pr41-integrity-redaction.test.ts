import { describe, expect, it } from "vitest";
import { computeIntegrityFromGroups, groupStats } from "../../src/domain/integrity.ts";

const group = (decided: number, published: number) =>
  groupStats({ total: decided, decided, published, byRule: 0, medianDecisionMs: 1000 });

describe("integrity sub-threshold redaction", () => {
  it("redacts both groups and the gaps when either group is below the minimum sample", () => {
    const report = computeIntegrityFromGroups(group(3, 0), group(40, 40), { minSample: 20 });
    expect(report).toEqual({
      low: {
        total: 0,
        decided: 0,
        publishedShare: null,
        autoPublishShare: null,
        medianDecisionMs: null,
      },
      high: {
        total: 0,
        decided: 0,
        publishedShare: null,
        autoPublishShare: null,
        medianDecisionMs: null,
      },
      gaps: { publishedShare: null, autoPublishShare: null, medianDecisionMs: null },
      sampleRecommended: false,
      reasons: [],
      countsRedacted: true,
    });
  });

  it("reports the groups once both reach the minimum sample", () => {
    const report = computeIntegrityFromGroups(group(20, 10), group(20, 20), { minSample: 20 });
    expect(report.countsRedacted).toBe(false);
    expect(report.low).toMatchObject({ decided: 20, publishedShare: 0.5 });
    expect(report.reasons).toEqual(["published_share_gap"]);
  });
});
