// @vitest-environment happy-dom
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_INCENTIVE_DISCLOSURE_TEXT,
  couponEmail,
  validateIncentiveProgramInput,
} from "../../../src/domain/incentive-program.ts";
import {
  renderStructuredIncentiveDisclosure,
  safeIncentiveDisclosureForReward,
} from "../../../src/domain/incentive-disclosure.ts";
import {
  createSessionShopifyCouponProvider,
  createShopifyDiscountCouponProvider,
} from "../../../src/service/incentives.ts";
import type { AdminIncentiveProgram, AdminIncentiveProgramInput } from "../src/client.ts";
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
  setValue,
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

const FIXED_USD: AdminIncentiveProgramInput = {
  ...PERCENT,
  enabled: true,
  rewardType: "fixed_amount_off",
  rewardValue: 500,
  currencyCode: "USD",
  minOrderCents: null,
  disclosureText: renderStructuredIncentiveDisclosure({
    rewardType: "fixed_amount_off",
    rewardValue: 500,
    currencyCode: "USD",
    presetId: "standard",
  }),
};

/** The incentive form with its draft held the way the editor holds it. */
function StatefulForm(props: {
  readonly initial: AdminIncentiveProgramInput;
  readonly onDraft: (draft: AdminIncentiveProgramInput) => void;
}) {
  const [draft, setDraft] = useState(props.initial);
  props.onDraft(draft);
  return <IncentiveForm draft={draft} onChange={setDraft} errors={validateIncentive(draft)} />;
}

function inputByLabel(root: HTMLElement, label: string): HTMLInputElement {
  const found = [...root.querySelectorAll("label")].find(
    (node) => node.textContent?.trim() === label,
  );
  return root.querySelector<HTMLInputElement>(`#${CSS.escape(found!.htmlFor)}`)!;
}

/** Both Shopify providers, each answering the shop currency and recording the discount input. */
function shopifyProviders(currencyCode: string) {
  const discounts: Record<string, unknown>[] = [];
  const fetchImpl: typeof fetch = async (_, init) => {
    const body = JSON.parse(String(init?.body)) as {
      query: string;
      variables: { input?: Record<string, unknown> };
    };
    if (body.query.includes("ShopCurrency"))
      return Response.json({ data: { shop: { currencyCode } } });
    discounts.push(body.variables.input!);
    return Response.json({
      data: { discountCodeBasicCreate: { codeDiscountNode: { id: "gid://d/1" }, userErrors: [] } },
    });
  };
  return {
    discounts,
    providers: [
      createShopifyDiscountCouponProvider({
        shopDomain: "shop.myshopify.com",
        accessToken: "fixture",
        fetchImpl,
      }),
      createSessionShopifyCouponProvider({
        fetchImpl,
        resolveShopSession: async () => ({
          graphqlEndpoint: "https://shop.example.org/graphql",
          accessToken: "fixture",
        }),
      }),
    ],
  };
}

describe("an amount off in the currency's own minor units, from Studio to Shopify", () => {
  it.each([
    // currency, typed amount, stored, label, typed minimum, stored minimum, emailed minimum, Shopify amount, Shopify minimum
    ["JPY", "100", 100, "¥100 off", "1000", 1000, "¥1,000", "100", "1000"],
    ["KRW", "100", 100, "₩100 off", "5000", 5000, "₩5,000", "100", "5000"],
    ["USD", "5.00", 500, "$5.00 off", "25.00", 2500, "$25.00", "5.00", "25.00"],
    [
      "KWD",
      "100",
      100_000,
      "KWD\u00a0100.000 off",
      "10.500",
      10_500,
      "KWD\u00a010.500",
      "100.000",
      "10.500",
    ],
    [
      "BHD",
      "100",
      100_000,
      "BHD\u00a0100.000 off",
      "20",
      20_000,
      "BHD\u00a020.000",
      "100.000",
      "20.000",
    ],
  ] as const)(
    "%s: typing %s stores %s and every surface states the same amount",
    async (currencyCode, typed, stored, label, typedMin, storedMin, emailMin, amount, minimum) => {
      let draft = FIXED_USD;
      const view = mount(<StatefulForm initial={FIXED_USD} onDraft={(next) => (draft = next)} />);
      mounted.push(view);
      const root = view.container;
      setValue(inputByLabel(root, "Currency"), currencyCode);
      setValue(inputByLabel(root, "Amount off"), typed);
      setValue(inputByLabel(root, "Minimum order"), typedMin);
      expect(inputByLabel(root, "Amount off").value).toBe(typed);
      expect(inputByLabel(root, "Minimum order").value).toBe(typedMin);
      expect(draft).toMatchObject({ currencyCode, rewardValue: stored, minOrderCents: storedMin });
      expect(validateIncentive(draft)).toEqual({});

      // The API accepts what Studio sends, unchanged.
      const { blocking, payload } = incentiveSubmission(draft, FIXED_USD);
      expect(blocking).toEqual({});
      expect(validateIncentiveProgramInput(payload)).toMatchObject({
        rewardValue: stored,
        minOrderCents: storedMin,
        currencyCode,
      });
      expect(rewardLabel(payload)).toBe(label);
      expect(payload.disclosureText).toBe(
        `Reviewer received a thank-you coupon for ${label} after submitting an honest review (equal reward for all ratings).`,
      );
      const email = couponEmail({
        storeName: "Shop",
        couponCode: "THANKS-ABC",
        rewardType: payload.rewardType,
        rewardValue: payload.rewardValue,
        currencyCode: payload.currencyCode,
        minOrderCents: payload.minOrderCents,
        expiresAt: new Date("2026-04-01T00:00:00Z"),
      });
      expect(email.text).toContain(`Reward: ${label}`);
      expect(email.text).toContain(`Minimum order: ${emailMin}`);

      const { discounts, providers } = shopifyProviders(currencyCode);
      for (const provider of providers) {
        await provider.createSingleUseCoupon({
          tenantId: "shop",
          code: "THANKS-ABC",
          rewardType: payload.rewardType,
          rewardValue: payload.rewardValue,
          currencyCode: payload.currencyCode,
          minOrderCents: payload.minOrderCents,
          startsAt: new Date(),
          expiresAt: new Date(Date.now() + 86_400_000),
        });
      }
      expect(discounts).toHaveLength(2);
      for (const discount of discounts) {
        expect(discount).toMatchObject({
          customerGets: { value: { discountAmount: { amount } } },
          minimumRequirement: { subtotal: { greaterThanOrEqualToSubtotal: minimum } },
        });
      }
    },
  );

  it("reads the typed amount again when the currency changes, so the input shows what is saved", () => {
    let draft = FIXED_USD;
    const view = mount(<StatefulForm initial={FIXED_USD} onDraft={(next) => (draft = next)} />);
    mounted.push(view);
    const root = view.container;
    setValue(inputByLabel(root, "Amount off"), "100");
    setValue(inputByLabel(root, "Minimum order"), "50");
    expect(draft).toMatchObject({ rewardValue: 10_000, minOrderCents: 5000 });
    setValue(inputByLabel(root, "Currency"), "JPY");
    expect(inputByLabel(root, "Amount off").value).toBe("100");
    expect(draft).toMatchObject({ currencyCode: "JPY", rewardValue: 100, minOrderCents: 50 });
    setValue(inputByLabel(root, "Currency"), "KWD");
    expect(inputByLabel(root, "Amount off").value).toBe("100");
    expect(draft).toMatchObject({
      currencyCode: "KWD",
      rewardValue: 100_000,
      minOrderCents: 50_000,
    });
    expect(draft.disclosureText).toContain("KWD\u00a0100.000 off");
  });

  it("refuses more decimals than the currency has, in the amount and the minimum", () => {
    let draft = FIXED_USD;
    const view = mount(<StatefulForm initial={FIXED_USD} onDraft={(next) => (draft = next)} />);
    mounted.push(view);
    const root = view.container;
    setValue(inputByLabel(root, "Currency"), "JPY");
    setValue(inputByLabel(root, "Amount off"), "100.5");
    setValue(inputByLabel(root, "Minimum order"), "10.5");
    expect(inputByLabel(root, "Amount off").value).toBe("100.5");
    expect(validateIncentive(draft)).toMatchObject({
      rewardValue: "Enter a whole amount from 1 to 100,000.",
      minOrderCents: expect.stringMatching(/Enter 0 or more/),
    });
    expect(root.textContent).toContain("Enter a whole amount from 1 to 100,000.");
    setValue(inputByLabel(root, "Currency"), "KWD");
    setValue(inputByLabel(root, "Amount off"), "10.5001");
    expect(validateIncentive(draft).rewardValue).toBe(
      "Enter an amount with up to 3 decimals from 0.001 to 100.000.",
    );
    setValue(inputByLabel(root, "Amount off"), "10.500");
    expect(draft.rewardValue).toBe(10_500);
    expect(validateIncentive({ ...FIXED_USD, rewardValue: 100_001 }).rewardValue).toBe(
      "Enter an amount with up to 2 decimals from 0.01 to 1,000.00.",
    );
  });

  it("switches to an amount off at 5 of the currency's major unit", () => {
    const onChange = vi.fn();
    for (const [currencyCode, value] of [
      [null, 500],
      ["JPY", 5],
      ["KWD", 5000],
    ] as const) {
      const view = mount(
        <IncentiveForm draft={{ ...PERCENT, currencyCode }} onChange={onChange} errors={{}} />,
      );
      mounted.push(view);
      chooseOption(view.container.querySelector<HTMLElement>('[role="combobox"]')!, "Amount off");
      expect(onChange).toHaveBeenLastCalledWith(
        expect.objectContaining({ rewardType: "fixed_amount_off", rewardValue: value }),
      );
    }
  });
});

async function mountEditor(program: AdminIncentiveProgram) {
  const client = createSampleReviewsAdminClient();
  const runtime = runtimeFor(client);
  client.getIncentiveProgram = async () => program;
  const save = vi.spyOn(client, "updateIncentiveProgram").mockResolvedValue(program);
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
  return { root: view.container, save };
}
const legacy = (currencyCode: string): AdminIncentiveProgram => ({
  ...FIXED_USD,
  tenantId: "shop",
  updatedAt: new Date("2026-01-01T00:00:00Z"),
  currencyCode,
  rewardValue: 10_000,
  minOrderCents: 500_000,
  disclosureText: DEFAULT_INCENTIVE_DISCLOSURE_TEXT,
  amountUnitScale: "legacy_hundredths",
});

describe("a program saved before amounts used the currency's own decimals", () => {
  it.each([
    ["JPY", "¥100.00", "100", 100, "5000", 5000],
    ["KWD", "KWD\u00a0100.00", "100.000", 100_000, "5000.000", 5_000_000],
  ] as const)(
    "%s: warns, shows the amount as Studio showed it then, and saves it in minor units",
    async (currencyCode, shownThen, amountText, stored, minText, minStored) => {
      const { root, save } = await mountEditor(legacy(currencyCode));
      const banner = root.querySelector<HTMLElement>("[data-legacy-amount]")!;
      expect(banner.textContent).toContain(`Confirm the amount in ${currencyCode}.`);
      expect(banner.textContent).toContain(`when it showed as ${shownThen} off`);
      expect(banner.textContent).toContain("No new codes are issued until you do.");
      expect(inputByLabel(root, "Amount off").value).toBe(amountText);
      expect(inputByLabel(root, "Minimum order").value).toBe(minText);
      click(byText(root, "button", "Save"));
      await settle();
      click(
        byText(
          document.querySelector<HTMLElement>('[role="dialog"]')!,
          "button",
          "Approve and apply",
        ),
      );
      await settle();
      expect(save).toHaveBeenCalledWith(
        expect.objectContaining({ currencyCode, rewardValue: stored, minOrderCents: minStored }),
      );
      expect(validateIncentiveProgramInput(save.mock.calls[0]![0])).toMatchObject({
        rewardValue: stored,
      });
    },
  );

  it("shows no warning for a 2-decimal currency or a program saved in minor units", async () => {
    for (const program of [
      legacy("USD"),
      { ...legacy("JPY"), amountUnitScale: "iso4217_minor" as const },
    ]) {
      const { root } = await mountEditor(program);
      expect(root.querySelector("[data-legacy-amount]")).toBeNull();
      expect(inputByLabel(root, "Amount off").value).toBe(
        program.currencyCode === "USD" ? "100.00" : "10000",
      );
    }
  });
});
