import { describe, expect, it } from "vitest";
import { analyticsWindow } from "../../src/domain/analytics.ts";

describe("the range before", () => {
  it.each([
    ["30d", "2026-12-23T00:01:00Z"],
    ["90d", "2026-12-23T18:30:00Z"],
  ] as const)("is as long as the range itself (%s)", (range, at) => {
    const now = new Date(at);
    const { since, previousSince, previousUntil } = analyticsWindow(range, now)!;
    expect(previousUntil.getTime() - previousSince.getTime()).toBe(now.getTime() - since.getTime());
    expect(previousUntil < since).toBe(true);
  });

  it("ends on the same day a year earlier for 12 months", () => {
    expect(analyticsWindow("12m", new Date("2026-12-01T00:01:00Z"))).toEqual({
      since: new Date("2026-01-01T00:00:00Z"),
      previousSince: new Date("2025-01-01T00:00:00Z"),
      previousUntil: new Date("2025-12-01T00:01:00Z"),
    });
  });

  it("does not reach into the range itself on February 29", () => {
    const { since, previousUntil } = analyticsWindow("12m", new Date("2028-02-29T12:00:00Z"))!;
    expect(previousUntil).toEqual(since);
  });
});
