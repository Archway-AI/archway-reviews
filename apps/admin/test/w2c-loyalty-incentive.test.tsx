// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_INCENTIVE_DISCLOSURE_TEXT } from "../../../src/domain/incentive-program.ts";
import { safeIncentiveDisclosureForReward } from "../../../src/domain/incentive-disclosure.ts";
import type { AdminIncentiveProgramInput } from "../src/client.ts";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import {
  CollectView,
  IncentiveForm,
  incentiveSubmission,
  rewardLabel,
  validateIncentive,
} from "../src/studio/views/CollectView.tsx";
import {
  byText,
  runtimeFor,
  settle,
  click,
  mount,
  chooseOption,
  optionLabels,
} from "./dom-harness.tsx";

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
  disclosureText: DEFAULT_INCENTIVE_DISCLOSURE_TEXT,
};
const POINTS: AdminIncentiveProgramInput = {
  ...PERCENT,
  rewardType: "loyalty_points",
  rewardValue: 250,
  minOrderCents: null,
  disclosureText: safeIncentiveDisclosureForReward("loyalty_points"),
};

function labels(root: HTMLElement): string[] {
  return [...root.querySelectorAll("label")].map((label) => label.textContent?.trim() ?? "");
}

describe("W2-C loyalty points reward in the incentive editor", () => {
  it("offers Loyalty points and, once chosen, asks for points instead of a currency or minimum", () => {
    const onChange = vi.fn();
    const view = mount(<IncentiveForm draft={PERCENT} onChange={onChange} errors={{}} />);
    mounted.push(view);
    const reward = view.container.querySelector<HTMLButtonElement>(
      '[role="combobox"]',
    ) as HTMLButtonElement;
    expect(optionLabels(reward)).toContain("Loyalty points");
    expect(labels(view.container)).toContain("Minimum order");
    for (const label of ["Percent", "Code starts with", "Days until it ends"])
      expect(labels(view.container)).toContain(label);
    expect(view.container.querySelector('[aria-label="Disclosure style"]')).toBeTruthy();
    const media = view.container.querySelector<HTMLElement>('[role="checkbox"]')!;
    expect(view.container.textContent).toContain("Ask for a photo or video first");
    click(media);
    expect(onChange).toHaveBeenLastCalledWith({
      ...PERCENT,
      requireMedia: true,
      disclosureText:
        "Reviewer received a thank-you coupon for 10% off after submitting an honest review with a photo or video (equal reward for all ratings).",
    });

    chooseOption(reward, "Loyalty points");
    expect(onChange).toHaveBeenCalledWith({
      ...PERCENT,
      rewardType: "loyalty_points",
      rewardValue: 100,
      currencyCode: null,
      minOrderCents: null,
      disclosureText: safeIncentiveDisclosureForReward("loyalty_points"),
    });

    view.rerender(<IncentiveForm draft={POINTS} onChange={onChange} errors={{}} />);
    const shown = labels(view.container);
    expect(shown).toContain("Points");
    expect(shown).not.toContain("Minimum order");
    expect(shown).not.toContain("Currency");
    expect(shown).not.toContain("Percent off");
    expect(shown).not.toContain("Percent");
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

it.each([true, false])(
  "describes saving disabled rewards when previously enabled is %s",
  async (enabled) => {
    const client = createSampleReviewsAdminClient();
    const runtime = runtimeFor(client);
    const program = await client.getIncentiveProgram();
    client.getIncentiveProgram = async () => ({ ...program, enabled });
    const save = vi.spyOn(client, "updateIncentiveProgram");
    const view = mount(<CollectView />, {
      runtime: {
        ...runtime,
        location: { ...runtime.location, route: "collect", tab: "incentives" },
      },
      tenant: {
        state: "verified",
        store: { name: "Shop", domain: "shop.example", timezone: "UTC" },
        tenantId: "shop",
      },
    });
    mounted.push(view);
    await settle();
    const root = view.container;
    click(
      root.querySelector<HTMLElement>(
        enabled ? '[aria-label="Enable the reward"]' : '[role="checkbox"]',
      )!,
    );
    click(byText(root, "button", "Save"));
    await settle();
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.textContent).toContain(enabled ? "Turn off rewards" : "Rewards will stay off");
    expect(dialog.textContent).not.toContain("New reviews follow it right away");
    if (!enabled) {
      expect(dialog.textContent).not.toContain("Turn off rewards");
      expect(dialog.textContent).toContain("Photo or video required");
    }
    click(byText(dialog, "button", "Approve and apply"));
    await settle();
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({ enabled: false, requireMedia: !enabled }),
    );
  },
);

it("shows the saved reward and asks for approval before changing eligibility", async () => {
  const client = createSampleReviewsAdminClient();
  const runtime = runtimeFor(client);
  const save = vi.spyOn(client, "updateIncentiveProgram");
  const view = mount(<CollectView />, {
    runtime: { ...runtime, location: { ...runtime.location, route: "collect", tab: "incentives" } },
    tenant: {
      state: "verified",
      store: { name: "Shop", domain: "shop.example", timezone: "UTC" },
      tenantId: "shop",
    },
  });
  mounted.push(view);
  await settle();
  const root = view.container;
  expect(root.textContent).toContain("The reward");
  expect(root.querySelector("fieldset [data-equal-reward]")?.textContent).toContain("FTC rules");
  const media = root.querySelector<HTMLElement>('[role="checkbox"]')!;
  const saved = await client.getIncentiveProgram();
  expect(media.getAttribute("aria-checked")).toBe(String(saved.requireMedia));
  click(media);
  click(byText(root, "button", "Save"));
  await settle();
  expect(save).not.toHaveBeenCalled();
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(dialog.textContent).toContain("New reviews follow it right away");
  expect(dialog.textContent).toContain("10% off");
  expect(dialog.textContent).toContain("Photo or video required");
  click(byText(dialog, "button", "Approve and apply"));
  await settle();
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ requireMedia: !saved.requireMedia }));
});
it("shows the next codes without dropping the first five or guessing a total", async () => {
  const client = createSampleReviewsAdminClient();
  const runtime = runtimeFor(client);
  const [first] = await client.listIncentiveIssuances();
  const rows = Array.from({ length: 7 }, (_, i) => ({
    ...first!,
    id: String(i),
    couponCode: "THANKS-" + i,
  }));
  client.listIncentiveIssuances = async ({ offset = 0, limit = 50 } = {}) =>
    rows.slice(offset, offset + limit);
  const view = mount(<CollectView />, {
    runtime: { ...runtime, location: { ...runtime.location, route: "collect", tab: "incentives" } },
  });
  mounted.push(view);
  await settle();
  expect(view.container.textContent).toContain("THANKS-4");
  expect(view.container.textContent).not.toContain("THANKS-5");
  click(byText(view.container, "button", "Show more"));
  await settle();
  expect(view.container.textContent).toContain("THANKS-0");
  expect(view.container.textContent).toContain("THANKS-6");
  expect(view.container.textContent).not.toContain("Show more");
});
it("keeps the plan restriction and Billing action above the read-only reward", async () => {
  const client = createSampleReviewsAdminClient();
  const runtime = runtimeFor(client);
  const snapshot = await client.getBillingSubscription();
  client.getBillingSubscription = async () => ({
    ...snapshot,
    entitlements: {
      ...snapshot.entitlements,
      capabilities: { ...snapshot.entitlements.capabilities, incentiveCoupons: false },
    },
  });
  const view = mount(<CollectView />, {
    runtime: { ...runtime, location: { ...runtime.location, route: "collect", tab: "incentives" } },
  });
  mounted.push(view);
  await settle();
  const alert = view.container.querySelector<HTMLElement>('[role="alert"]')!;
  expect(alert.textContent).toContain("Your plan does not include thank-you rewards");
  expect(alert.querySelector("svg")).toBeTruthy();
  expect(view.container.querySelector("fieldset")?.disabled).toBe(true);
  expect(view.container.querySelector("[data-issuances]")).toBeTruthy();
  click(byText(alert, "button", "Open Billing"));
  expect(runtime.navigate).toHaveBeenCalledWith("settings", { tab: "billing" });
});

it.each([
  ["JPY", "¥12.34 off"],
  ["USD", "$12.34 off"],
  ["KWD", "KWD 12.340 off"],
])("shows the fixed hundredths sent to the discount provider for %s", (currencyCode, label) => {
  expect(
    rewardLabel({ rewardType: "fixed_amount_off", rewardValue: 1234, currencyCode: currencyCode! }),
  ).toBe(label);
});
