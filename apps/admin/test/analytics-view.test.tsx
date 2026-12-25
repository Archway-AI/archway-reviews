import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ReviewAnalytics } from "../../../src/domain/analytics.ts";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import { AnalyticsCards } from "../src/studio/views/AnalyticsView.tsx";
import { axisMax } from "../src/studio/views/analytics/charts.tsx";
import { changeText, timelineColumns } from "../src/studio/views/analytics/words.ts";

const data: ReviewAnalytics = {
  range: "30d",
  sinceAt: new Date("2026-11-24T00:00:00Z"),
  unit: "day",
  received: { count: 2_460, previous: 1_230 },
  published: {
    count: 2_454,
    average: 4.78,
    previousAverage: null,
    verified: 0,
    stars: [20, 30, 60, 244, 2_100],
  },
  overall: { count: 2_454, average: 4.78 },
  requests: { sent: 0, reviewed: 0, previousSent: 0 },
  timeline: [
    { startAt: new Date("2026-12-01T00:00:00Z"), count: 2_000 },
    { startAt: new Date("2026-12-02T00:00:00Z"), count: 460 },
  ],
  undated: 0,
  sources: [{ source: "import_judgeme", count: 2_454, average: 4.78 }],
  topProducts: [
    { productId: "p-1", productName: "Linen apron", count: 950, average: 4.9 },
    { productId: "gid://shopify/Product/81234", productName: null, count: 900, average: 4.9 },
  ],
};
const render = (overrides: Partial<ReviewAnalytics> = {}, shadowMode = false) =>
  renderToStaticMarkup(<AnalyticsCards data={{ ...data, ...overrides }} shadowMode={shadowMode} />);

const weekLabels = (...days: number[]) =>
  timelineColumns({
    ...data,
    unit: "week",
    timeline: days.map((day) => ({ startAt: new Date(Date.UTC(2026, 11, day)), count: 1 })),
  }).map(({ label }) => label);

describe("Analytics", () => {
  it("shows the numbers of a store that only imported its reviews", () => {
    const html = render();
    expect(html).toContain("2,460");
    expect(html).toContain("Up 100% from 1,230 in the 30 days before");
    expect(html).toContain("4.8");
    expect(html).toContain("No requests sent in this period");
    expect(html).not.toMatch(/NaN|Infinity/);
    expect(html).toContain("Imported from Judge.me");
    expect(html).toContain(">Linen apron<");
    expect(html).toContain(">Product 81234<");
    expect(html).toContain("December 1, 2026");
  });

  it("says so when there is nothing to show", () => {
    const html = render({
      range: "all",
      received: { count: 0, previous: null },
      published: { ...data.published, count: 0, average: null, stars: [0, 0, 0, 0, 0] },
      overall: { count: 0, average: null },
      sources: [],
      topProducts: [],
    });
    expect(html).toContain("No reviews");
    expect(html).toContain("No requests sent yet");
    expect(html).not.toContain("data-column-chart");
    expect(html).not.toMatch(/NaN|Infinity/);
  });

  it("mentions reviews that have no date", () => {
    expect(render({ undated: 1 })).toContain("1 review has no date and is not in this chart.");
  });

  it.each([
    [40, 40, "40 in the 30 days before"],
    [20, 40, "Down 50% from 40 in the 30 days before"],
    [14, 2, "2 in the 30 days before"],
    [5, 0, "None in the 30 days before"],
    [5, null, "All time"],
  ])("compares %s with %s", (now, before, text) => {
    expect(changeText("30d", now, before)).toBe(text);
  });

  it.each([
    [0, 2],
    [3, 4],
    [5, 10],
    [11, 20],
    [2_000, 2_000],
    [2_001, 4_000],
  ])("ends the axis for %s at %s", (largest, max) => {
    expect(axisMax(largest)).toBe(max);
  });

  it("says in shadow mode that requests are held back", () => {
    const requests = { sent: 4, reviewed: 1, previousSent: 2 };
    expect(render({ requests }, true)).toContain("Shadow mode holds requests back");
    expect(render({ requests })).not.toContain("Shadow mode");
  });

  it("names weeks and months in UTC", () => {
    const at = { startAt: new Date("2026-12-01T00:00:00Z"), count: 1 };
    const labels = (unit: ReviewAnalytics["unit"]) =>
      timelineColumns({ ...data, unit, timeline: [at] })[0]?.label;
    expect(weekLabels(4, 7)).toEqual([
      "December 4, 2026 to December 6, 2026",
      "Week of December 7, 2026",
    ]);
    expect(weekLabels(6, 7)[0]).toBe("December 6, 2026");
    expect(labels("month")).toBe("December 2026");
    expect(labels("year")).toBe("2026");
  });

  it("has sample numbers that agree with each other", async () => {
    const client = createSampleReviewsAdminClient();
    for (const range of ["30d", "90d", "12m", "all"] as const) {
      const sample = await client.getAnalytics(range);
      expect(sample.timeline.reduce((sum, slot) => sum + slot.count, 0)).toBe(
        sample.received.count,
      );
      expect(sample.published.stars.reduce((sum, count) => sum + count, 0)).toBe(
        sample.published.count,
      );
    }
  });
});
