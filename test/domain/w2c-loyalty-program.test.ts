import { describe, expect, it } from "vitest";
import { ReviewError } from "../../src/domain/errors.ts";
import {
  MAX_LOYALTY_POINTS,
  rewardSummary,
  validateIncentiveProgramInput,
} from "../../src/domain/incentive-program.ts";

const points = {
  enabled: true,
  rewardType: "loyalty_points",
  rewardValue: 500,
  codePrefix: "THANKS",
  expiresInDays: 365,
  requireMedia: false,
  disclosureText:
    "Reviewer received loyalty points after submitting an honest review (equal reward for all ratings).",
};

const invalidField = (field: string) => new ReviewError("invalid_command", { field });
const ratingGated = new ReviewError("invalid_command", {
  reason: "rating_gated_incentive_forbidden",
});

describe("loyalty points incentive programs", () => {
  it("accepts 1 to MAX_LOYALTY_POINTS points with no currency and no order minimum", () => {
    for (const rewardValue of [1, 500, MAX_LOYALTY_POINTS]) {
      expect(validateIncentiveProgramInput({ ...points, rewardValue })).toEqual({
        ...points,
        rewardValue,
        currencyCode: null,
        minOrderCents: null,
      });
    }
    expect(MAX_LOYALTY_POINTS).toBe(1_000_000);
  });

  it.each([
    [{ rewardValue: 0 }, "rewardValue"],
    [{ rewardValue: MAX_LOYALTY_POINTS + 1 }, "rewardValue"],
    [{ rewardValue: 2.5 }, "rewardValue"],
    [{ rewardValue: "500" }, "rewardValue"],
    [{ currencyCode: "USD" }, "currencyCode"],
    [{ minOrderCents: 0 }, "minOrderCents"],
    [{ minOrderCents: 5000 }, "minOrderCents"],
    [{ codePrefix: "x" }, "codePrefix"],
  ])("refuses %j", (input, field) => {
    expect(() => validateIncentiveProgramInput({ ...points, ...input })).toThrowError(
      invalidField(field),
    );
  });

  it("refuses rating gates on a points program, as on a coupon program", () => {
    for (const payload of [
      { ...points, minRating: 4 },
      { ...points, rules: [{ positiveOnly: true }] },
      { ...points, disclosureText: "Points are awarded for 5-star reviews only." },
    ]) {
      expect(() => validateIncentiveProgramInput(payload)).toThrowError(ratingGated);
    }
  });

  it("summarizes points with a thousands separator", () => {
    expect(rewardSummary("loyalty_points", 1, null)).toBe("1 point");
    expect(rewardSummary("loyalty_points", 500, null)).toBe("500 points");
    expect(rewardSummary("loyalty_points", 1_000_000, null)).toBe("1,000,000 points");
  });
});
