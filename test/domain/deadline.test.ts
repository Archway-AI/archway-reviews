// The pure half of the D8 deadline rule. The sweep itself is in test/service/deadline.test.ts.
import { describe, expect, it } from "vitest";
import { deadlineAt, isOverdue } from "../../src/domain/deadline.ts";

const submitted = new Date("2026-12-01T09:30:00.000Z");
const at = (ms: number): Date => new Date(submitted.getTime() + ms);
const MIN = 60_000;
const DAY = 24 * 60 * MIN;

describe("decision deadline (D8)", () => {
  it("falls 14 days after submission, to the millisecond", () => {
    expect(deadlineAt(submitted, 14).toISOString()).toBe("2026-12-15T09:30:00.000Z");
  });

  it("is not overdue at 13 days 23 hours 59 minutes, and is overdue at 14 days", () => {
    expect(isOverdue(submitted, at(14 * DAY - MIN), 14)).toBe(false);
    expect(isOverdue(submitted, at(14 * DAY - 1), 14)).toBe(false);
    expect(isOverdue(submitted, at(14 * DAY), 14)).toBe(true);
    expect(isOverdue(submitted, at(20 * DAY), 14)).toBe(true);
  });

  it("follows the policy's shorter deadline", () => {
    expect(isOverdue(submitted, at(7 * DAY), 7)).toBe(true);
    expect(isOverdue(submitted, at(7 * DAY - 1), 7)).toBe(false);
  });
});
