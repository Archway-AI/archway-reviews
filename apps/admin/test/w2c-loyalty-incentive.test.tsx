// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AdminIncentiveProgramInput } from "../src/client.ts";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import {
  IncentiveForm,
  incentiveSubmission,
  rewardLabel,
  validateIncentive,
} from "../src/studio/views/CollectView.tsx";
import { mount, selectValue, settle } from "./dom-harness.tsx";

const mounted: { unmount: () => void }[] = [];
afterEach(() => {
  for (const view of mounted.splice(0)) view.unmount();
});

const PERCENT: AdminIncentiveProgramInput = {
  enabled: true,
  rewardType: "percentage_off",
  rewardValue: 10,
  currencyCode: null,
  minOrderCents: 5000,
  codePrefix: "THANKS",
  expiresInDays: 30,
  requireMedia: false,
  disclosureText: "Reviewer received a thank-you reward after submitting an honest review.",
};
const POINTS: AdminIncentiveProgramInput = {
  ...PERCENT,
  rewardType: "loyalty_points",
  rewardValue: 250,
  minOrderCents: null,
};

function labels(root: HTMLElement): string[] {
  return [...root.querySelectorAll("label")].map((label) => label.textContent?.trim() ?? "");
}

describe("W2-C loyalty points reward in the incentive editor", () => {
  it("offers Loyalty points and, once chosen, asks for points instead of a currency or minimum", async () => {
    const onChange = vi.fn();
    const view = mount(<IncentiveForm draft={PERCENT} onChange={onChange} errors={{}} />);
    mounted.push(view);
    await settle();
    const reward = view.container.querySelector("select") as HTMLSelectElement;
    expect([...reward.options].map((option) => option.textContent)).toContain("Loyalty points");
    expect(labels(view.container)).toContain("Minimum order");

    selectValue(reward, "loyalty_points");
    expect(onChange).toHaveBeenCalledWith({
      ...PERCENT,
      rewardType: "loyalty_points",
      rewardValue: 100,
      currencyCode: null,
      minOrderCents: null,
    });

    view.rerender(<IncentiveForm draft={POINTS} onChange={onChange} errors={{}} />);
    const shown = labels(view.container);
    expect(shown).toContain("Points");
    expect(shown).not.toContain("Minimum order");
    expect(shown).not.toContain("Currency");
    expect(shown).not.toContain("Percent off");
    expect(view.container.textContent).toContain("Every reviewer gets the same points");
    const points = view.container.querySelector<HTMLInputElement>('input[type="number"]');
    expect(points?.value).toBe("250");
  });

  it("accepts whole points from 1 to 1,000,000 and refuses the rest", () => {
    for (const value of [1, 250, 1_000_000]) {
      expect(validateIncentive({ ...POINTS, rewardValue: value }).rewardValue, String(value)).toBe(
        undefined,
      );
    }
    for (const value of [0, -5, 1.5, 1_000_001, Number.NaN]) {
      expect(
        validateIncentive({ ...POINTS, rewardValue: value }).rewardValue,
        String(value),
      ).toMatch(/whole number of points from 1 to 1,000,000/);
    }
  });

  it("summarises the reward as N points", () => {
    const row = { currencyCode: null, rewardType: "loyalty_points" as const };
    expect(rewardLabel({ ...row, rewardValue: 250 })).toBe("250 points");
    expect(rewardLabel({ ...row, rewardValue: 1 })).toBe("1 point");
    expect(rewardLabel({ ...row, rewardValue: 1_000_000 })).toBe("1,000,000 points");
  });

  it("sends the points program as saved, with no currency and no minimum", () => {
    const { blocking, payload } = incentiveSubmission(POINTS, POINTS);
    expect(blocking).toEqual({});
    expect(payload).toMatchObject({
      rewardType: "loyalty_points",
      rewardValue: 250,
      currencyCode: null,
      minOrderCents: null,
    });
  });

  it("is accepted by the sample client", async () => {
    const client = createSampleReviewsAdminClient({ now: () => new Date("2026-03-04T12:00:00Z") });
    const saved = await client.updateIncentiveProgram(POINTS);
    expect(saved).toMatchObject({ rewardType: "loyalty_points", rewardValue: 250 });
    expect((await client.getIncentiveProgram()).rewardType).toBe("loyalty_points");
  });
});
