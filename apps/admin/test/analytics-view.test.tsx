import { percent } from "../src/studio/views/analytics/words.ts";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ReviewAnalytics } from "../../../src/domain/analytics.ts";
import { createReviewsAdminClient } from "../src/client.ts";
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
  beforeEach(() => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.UTC(2026, 11, 26));
    return () => clock.mockRestore();
  });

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
    expect(html).toContain("1\u00a0Dec");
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

  it("exports only the displayed counts and interval with one denominator", () => {
    const html = render({
      sinceAt: new Date("2026-11-25T00:00:00Z"),
      requests: { sent: 10, reviewed: 3, previousSent: null },
      requestCohort: {
        delivered: 9,
        opened: 0,
        clicked: 5,
        bounced: 2,
        published: 1,
        measuredAt: new Date("2026-12-24T00:00:00Z"),
      },
    });
    expect(html).toContain("Request outcomes");
    expect(html).not.toContain("Download request products");
    expect(html).toContain(">Orders<");
    expect(html).toContain("30%");
    expect(decodeURIComponent(html.match(/data:text\/csv;charset=utf-8,([^"]+)/)![1]!)).toContain(
      "period,first_send_from_utc,through_utc,sent,delivered,opened,clicked,submitted,published,bounced\r\n30d,2026-11-25T00:00:00.000Z,2026-12-24T00:00:00.000Z,10,9,0,5,3,1,2\r\n",
    );
    expect(render()).not.toContain("Download request outcomes");
  });

  it("shows overlapping orders per product and exports the same counts as text-safe keys", () => {
    const key = "-" + "7".repeat(127);
    const numeric = "0001234567890123456789";
    const html = render({
      sinceAt: new Date("2026-11-25T00:00:00Z"),
      requests: { sent: 10, reviewed: 3, previousSent: null },
      requestCohort: {
        measuredAt: new Date("2026-12-24T00:00:00Z"),
        delivered: 8,
        opened: 6,
        clicked: 4,
        bounced: 0,
        published: 2,
        products: [
          { productId: key, submitted: 3, published: 2 },
          { productId: numeric, submitted: 2, published: 0 },
        ],
      },
    });
    expect(html).toContain("Top 5 products");
    expect(html).toContain("Each order counts once per product");
    const table = html.match(
      /<table aria-label="Products reviewed after a request"[^>]*>(.*?)<\/table>/,
    )![1]!;
    const rows = [...table.matchAll(/<tr[^>]*>(.*?)<\/tr>/g)].map(([, row]) =>
      [...row!.matchAll(/<t[hd][^>]*>(.*?)<\/t[hd]>/g)].map(([, cell]) =>
        cell!.replace(/<[^>]*>/g, ""),
      ),
    );
    expect(rows).toEqual([
      ["Product", "Submitted", "Published"],
      [key, "Submitted3", "Published2 (67%)"],
      [numeric, "Submitted2", "Published0 (0%)"],
    ]);
    const link = html.match(/<a [^>]*download="request-products-30d\.csv"[^>]*>/)![0];
    const csv = decodeURIComponent(link.match(/data:text\/csv;charset=utf-8,([^"]+)/)![1]!);
    const interval = "30d,2026-11-25T00:00:00.000Z,2026-12-24T00:00:00.000Z";
    expect(csv).toBe(
      "period,first_send_from_utc,through_utc,product_key,submitted,published\r\n" +
        `${interval},product:${key},3,2\r\n` +
        `${interval},product:${numeric},2,0\r\n`,
    );
  });

  it("keeps request outcomes available when no product breakdown is available", async () => {
    const sample = await createSampleReviewsAdminClient().getAnalytics("30d");
    const html = render({ ...sample, requestCohort: { ...sample.requestCohort!, products: [] } });
    expect(html).toContain("Download request outcomes");
    expect(html).not.toContain("Products reviewed after a request");
    expect(html).not.toContain("Download request products");
  });

  it("accepts a legacy response and rejects impossible or wrong-period downloads", async () => {
    let response = data;
    const client = createReviewsAdminClient({
      baseUrl: "https://admin.example.com",
      fetchImpl: async () => Response.json(response),
    });
    expect(await client.getAnalytics("30d")).toEqual(data);
    const sample = await createSampleReviewsAdminClient().getAnalytics("30d");
    response = sample;
    expect(await client.getAnalytics("30d")).toEqual(sample);
    response = { ...sample, sinceAt: new Date(sample.sinceAt!.getTime() - 86400000) };
    await expect(client.getAnalytics("30d")).rejects.toThrow();
    response = sample;
    await expect(client.getAnalytics("90d")).rejects.toThrow();
    const schedule = sample.requestCohort!.schedule!;
    for (const change of [{ sent: 500 }, { late: schedule.sent + 1 }, { failed: -1 }]) {
      response = {
        ...sample,
        requestCohort: { ...sample.requestCohort!, schedule: { ...schedule, ...change } },
      };
      await expect(client.getAnalytics("30d")).rejects.toThrow();
    }
    const unsent = render({
      requestCohort: {
        ...sample.requestCohort!,
        schedule: { due: 1, sent: 0, late: 0, skipped: 1, failed: 0, unconfirmed: 0 },
      },
    });
    expect(unsent).toContain("Download request schedule");
    expect(unsent).not.toContain("Download request outcomes");
    expect(unsent).not.toContain("Download request products");
    for (const change of [
      { clicked: -1 },
      { opened: 79 },
      { published: 18 },
      { measuredAt: new Date(0) },
    ]) {
      response = { ...sample, requestCohort: { ...sample.requestCohort!, ...change } };
      await expect(client.getAnalytics("30d")).rejects.toThrow();
    }
  });

  it("distinguishes recorded requests from delivery in shadow mode", () => {
    const requests = { sent: 4, reviewed: 1, previousSent: 2 };
    const html = render({ requests }, true);
    expect(html).toContain("Requests marked sent");
    expect(html).toContain("This count does not confirm delivery.");
    expect(render({ requests })).not.toContain("This count does not confirm delivery.");
    expect(render({ requests: { sent: 0, reviewed: 0, previousSent: 0 } }, true)).toContain(
      "No requests marked sent",
    );
  });

  it("names weeks and months in UTC", () => {
    const at = { startAt: new Date("2026-12-01T00:00:00Z"), count: 1 };
    const labels = (unit: ReviewAnalytics["unit"]) =>
      timelineColumns({ ...data, unit, timeline: [at] })[0]?.label;
    expect(weekLabels(4, 7)).toEqual(["4\u00a0Dec to 6\u00a0Dec", "Week of 7\u00a0Dec"]);
    expect(weekLabels(6, 7)[0]).toBe("6\u00a0Dec");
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
      const products = sample.requestCohort!.products!;
      expect(products.some((row) => row.productId.length === 128)).toBe(true);
      expect(products.reduce((sum, row) => sum + row.submitted, 0)).toBeGreaterThan(
        sample.requests.reviewed,
      );
      for (const row of products) {
        expect(row.submitted).toBeLessThanOrEqual(sample.requests.reviewed);
        expect(row.published).toBeLessThanOrEqual(row.submitted);
        expect(row.published).toBeLessThanOrEqual(sample.requestCohort!.published);
      }
    }
  });
});

it("distinguishes small nonzero shares from zero", () => {
  expect(percent(0, 1204)).toBe("0%");
  expect(percent(1, 1204)).toBe("<1%");
  expect(percent(11, 1204)).toBe("<1%");
});
