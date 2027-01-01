// @vitest-environment happy-dom
import { renderToStaticMarkup } from "react-dom/server";
import { act, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { createReviewsAdminClient, ReviewsAdminApiError } from "../src/client.ts";
import {
  PLAN_TIERS,
  BILLING_INTERVALS,
  SUBSCRIPTION_STATUSES,
} from "../../../src/domain/billing.ts";
import type {
  AdminBillingSnapshot,
  AdminBillingSubscription,
  ReviewsAdminClient,
} from "../src/client.ts";
import { StudioProvider, type StudioRuntime } from "../src/studio/runtime.tsx";
import { sampleStudioSession } from "../src/studio/session.ts";
import {
  BillingPanel,
  isFreeTier,
  PlanComparison,
  PlanForm,
} from "../src/studio/views/settings/BillingPanel.tsx";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import { runtimeFor, byText, click, mount, chooseOption, settle } from "./dom-harness.tsx";

type Tier = AdminBillingSubscription["planTier"];

const runtime: StudioRuntime = {
  client: {} as ReviewsAdminClient,
  session: sampleStudioSession(),
  location: { route: "settings", tab: "billing", focus: false, embedded: false },
  navigate: vi.fn(),
  setTab: vi.fn(),
  setFocus: vi.fn(),
  notify: vi.fn(),
  confirmedSteps: new Set(),
  setStepConfirmed: vi.fn(),
  revision: 0,
  invalidate: vi.fn(),
};

const render = (node: ReactNode) =>
  renderToStaticMarkup(
    <StudioProvider runtime={runtime} preload={new Map()}>
      {node}
    </StudioProvider>,
  );

const cases = [...SUBSCRIPTION_STATUSES, "future_status"].flatMap((status) =>
  PLAN_TIERS.flatMap((planTier) =>
    BILLING_INTERVALS.flatMap((billingInterval) =>
      BILLING_INTERVALS.map((period) => ({ status, planTier, billingInterval, period })),
    ),
  ),
);

it.each(cases)(
  "offers the correct checkout for $status $planTier $billingInterval on $period",
  async ({ status, planTier, billingInterval, period }) => {
    const client = createSampleReviewsAdminClient();
    const snapshot = await client.getBillingSubscription();
    const paying = status === "active" || status === "past_due";
    const state = { status, planTier };
    client.getBillingSubscription = createReviewsAdminClient({
      baseUrl: "https://example.com",
      fetchImpl: async () =>
        Response.json({
          subscription: {
            ...snapshot.subscription,
            ...state,
            billingInterval,
            externalSubscriptionId: null,
          },
          entitlements: {
            ...snapshot.entitlements,
            ...state,
            active: paying || status === "trial",
            inGracePeriod: status === "past_due",
          },
        }),
    }).getBillingSubscription;
    const create = vi.spyOn(client, "createBillingSubscription");
    const embedded = runtimeFor(client);
    const view = mount(<BillingPanel />, {
      tenant: {
        state: "verified",
        store: { name: "Test", domain: "example.myshopify.com", timezone: "UTC" },
        tenantId: "test",
      },
      runtime: {
        ...embedded,
        session: {
          ...embedded.session,
          shopifyEmbedded: true,
          shopifyApiKey: "app",
          storeDomain: "example.myshopify.com",
        },
      },
    });
    try {
      await settle();
      expect(
        byText(
          view.container,
          "button",
          billingInterval === "monthly" ? "Monthly" : "Yearly",
        ).getAttribute("aria-pressed"),
      ).toBe("true");
      if (period !== billingInterval)
        click(byText(view.container, "button", period === "monthly" ? "Monthly" : "Yearly"));
      const current =
        paying && (planTier === "free" || planTier === "enterprise" || period === billingInterval);
      if (status === "future_status")
        expect(view.container.textContent).toContain("Unknown status");
      const row = view.container.querySelector(`[data-billing-tier="${planTier}"]`)!;
      const label = planTier[0]!.toUpperCase() + planTier.slice(1);
      if (current) {
        expect(row.textContent).toContain("Your plan");
        expect(row.querySelector("button")).toBeNull();
        const other = planTier === "starter" ? "growth" : "starter";
        click(view.container.querySelector<HTMLElement>(`[data-billing-tier="${other}"] button`)!);
        chooseOption(
          document.querySelector<HTMLButtonElement>('[role="dialog"] [role="combobox"]')!,
          label,
        );
      } else {
        expect(row.textContent).not.toContain("Your plan");
        click(
          byText(
            row,
            "button",
            planTier === "enterprise"
              ? "Contact sales"
              : planTier === "free"
                ? "Switch"
                : paying
                  ? "Change period"
                  : "Subscribe",
          ),
        );
      }
      const panel = document.querySelector('[role="dialog"]')!;
      expect(panel.querySelectorAll('[role="combobox"]')[1]?.textContent).toContain(
        period === "monthly" ? "Monthly" : "Annual",
      );
      if (planTier === "enterprise") {
        expect(panel.querySelector("[data-billing-contact-sales]")?.textContent).toContain(
          "custom contract",
        );
        expect(panel.querySelector("a")).toBeNull();
        expect(panel.querySelector('button[type="submit"]')).toBeNull();
      } else {
        const submit = byText(
          panel,
          "button",
          planTier === "free" ? "Switch to Free" : "Continue to Shopify",
        ) as HTMLButtonElement;
        expect(submit.disabled).toBe(current);
        if (current) expect(panel.textContent).toContain("You already have this plan");
      }
      if (current || planTier === "enterprise")
        act(() => panel.querySelector("form")!.requestSubmit());
      else click(panel.querySelector<HTMLButtonElement>('button[type="submit"]')!);
      await settle();
      if (current || planTier === "enterprise") expect(create).not.toHaveBeenCalled();
      else
        expect(create.mock.calls).toEqual([
          [
            {
              planTier,
              billingInterval: period,
              returnUrl: "https://example.myshopify.com/admin/apps/app/settings?tab=billing",
            },
          ],
        ]);
    } finally {
      view.unmount();
    }
  },
);

describe("free plan tier in billing", () => {
  it("shows a failed Shopify change above the submit button and clears it on retry", async () => {
    const client = createSampleReviewsAdminClient();
    vi.spyOn(client, "createBillingSubscription").mockRejectedValueOnce(
      new ReviewsAdminApiError(503, "unavailable", "Offline"),
    );
    const embedded = runtimeFor(client);
    const view = mount(<BillingPanel />, {
      tenant: {
        state: "verified",
        store: { name: "Test", domain: "example.myshopify.com", timezone: "UTC" },
        tenantId: "test",
      },
      runtime: { ...embedded, session: { ...embedded.session, shopifyEmbedded: true } },
    });
    try {
      await settle();
      click(view.container.querySelector<HTMLElement>('[data-billing-tier="free"] button')!);
      const form = byText(document.body, "button", "Switch to Free").closest("form")!;
      const submit = async () => {
        act(() => {
          form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
        });
        await settle();
      };
      await submit();
      expect(form.querySelector('[role="alert"]')?.textContent).toContain("Error 503");
      expect(form.textContent!.indexOf("Error 503")).toBeLessThan(
        form.textContent!.indexOf("Switch to Free"),
      );
      await submit();
      expect(document.querySelector('[role="dialog"]')?.textContent ?? "").not.toContain(
        "Error 503",
      );
    } finally {
      view.unmount();
    }
  });

  it.each(["annual", "monthly"] as const)(
    "keeps the %s period through Shopify submission",
    async (interval) => {
      const client = createSampleReviewsAdminClient();
      const snapshot = await client.getBillingSubscription();
      client.getBillingSubscription = async () => ({
        ...snapshot,
        subscription: { ...snapshot.subscription, billingInterval: interval },
      });
      const create = vi.spyOn(client, "createBillingSubscription");
      const embedded = runtimeFor(client);
      const view = mount(<BillingPanel />, {
        tenant: {
          state: "verified",
          store: { name: "Test", domain: "example.myshopify.com", timezone: "UTC" },
          tenantId: "test",
        },
        runtime: { ...embedded, session: { ...embedded.session, shopifyEmbedded: true } },
      });
      try {
        await settle();
        expect(
          byText(
            view.container,
            "button",
            interval === "annual" ? "Yearly" : "Monthly",
          ).getAttribute("aria-pressed"),
        ).toBe("true");
        expect(view.container.textContent).toContain(interval === "annual" ? "$125" : "$149");
        const current = view.container.querySelector('[data-billing-tier="growth"]')!;
        expect(current.textContent).toContain("Your plan");
        expect(current.querySelector("button")).toBeNull();
        expect(view.container.textContent).toContain("Renews");
        click(byText(view.container, "button", interval === "annual" ? "Monthly" : "Yearly"));
        click(byText(current, "button", "Change period"));
        expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
          interval === "annual" ? "Monthly" : "Annual",
        );
        click(byText(document.body, "button", "Cancel"));
        await settle();
        click(byText(view.container, "button", interval === "annual" ? "Yearly" : "Monthly"));
        click(view.container.querySelector<HTMLElement>('[data-billing-tier="scale"] button')!);
        expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
          interval === "annual" ? "Annual" : "Monthly",
        );
        const picker = document.querySelector<HTMLButtonElement>(
          '[role="dialog"] [role="combobox"]',
        )!;
        chooseOption(picker, "Growth");
        const submit = byText(document.body, "button", "Continue to Shopify") as HTMLButtonElement;
        expect(submit.disabled).toBe(true);
        submit.form!.requestSubmit();
        expect(create).not.toHaveBeenCalled();
        chooseOption(picker, "Scale");
        click(byText(document.body, "button", "Continue to Shopify"));
        await settle();
        expect(create).toHaveBeenCalledWith(
          expect.objectContaining({ planTier: "scale", billingInterval: interval }),
        );
      } finally {
        view.unmount();
      }
    },
  );

  it("marks the active plan and distinguishes switches, upgrades and sales", () => {
    const html = render(
      <PlanComparison
        current={{ planTier: "growth", billingInterval: "monthly", status: "active" }}
        choose={vi.fn()}
      />,
    );
    for (const label of ["Your plan", "Switch", "Upgrade", "Contact sales", "Thank-you codes"])
      expect(html).toContain(label);
  });

  it("shows approval and overdue alerts before the paid plan fields", () => {
    const html = render(
      <PlanForm
        current={{ planTier: "growth", billingInterval: "annual", status: "past_due" } as never}
      />,
    );
    for (const warning of [
      "Payment is past due",
      "Update your payment details during the grace period.",
      "Shopify approval is required",
    ]) {
      expect(html.indexOf(warning)).toBeGreaterThan(0);
      expect(html.indexOf(warning)).toBeLessThan(html.indexOf("<form"));
    }
    expect(html.match(/<svg[^>]*lucide-triangle-alert/g)).toHaveLength(2);
  });

  it("compares the five tiers with prices and order limits", () => {
    const html = render(<PlanComparison />);
    const order = ["free", "starter", "growth", "scale", "enterprise"].map((tier) =>
      html.indexOf(`data-billing-tier="${tier}"`),
    );
    expect(order.every((at) => at >= 0)).toBe(true);
    expect(order.toSorted((a, b) => a - b)).toEqual(order);
    expect(html).toContain("What you get");
    expect(html).toContain("Orders a month");
    const annual = render(<PlanComparison period="annual" />);
    expect(annual).toContain("$125");
    expect(annual).toContain("$399");
    expect(annual).not.toContain("$149");
    expect(html).toContain("$0");
    expect(html).toContain("$49");
    expect(html).toContain("$149");
    expect(html).toContain("$499");
    expect(html).toContain("Custom");
    expect(html).toContain("100");
    expect(html).toContain("2,500");
  });

  it("lists Free in the plan picker and treats only the $0 plan as free", () => {
    const html = render(
      <PlanForm
        current={{ planTier: "growth", billingInterval: "monthly", status: "active" } as never}
      />,
    );
    expect(html).toContain('role="combobox"');
    expect(isFreeTier("free")).toBe(true);
    expect(isFreeTier("starter")).toBe(false);
    expect(isFreeTier("enterprise")).toBe(false);
  });

  it("offers the switch without a trial field when Free is current", () => {
    const html = render(
      <PlanForm
        current={{ planTier: "free", billingInterval: "monthly", status: "active" } as never}
      />,
    );
    expect(html).toContain("Switch to Free");
    expect(html).not.toContain("Free trial days");
  });

  it("reloads the current plan after switching to Free", async () => {
    const snapshotFor = (planTier: Tier): AdminBillingSnapshot => ({
      subscription: {
        planTier,
        billingInterval: "monthly",
        status: "active",
        externalSubscriptionId: null,
        monthlyOrderLimit: planTier === "free" ? 100 : 2500,
        currentPeriodEnd: null,
        updatedAt: null,
      },
      entitlements: {
        planTier,
        status: "active",
        active: true,
        inGracePeriod: false,
        monthlyOrderLimit: planTier === "free" ? 100 : 2500,
        capabilities: {
          checkoutCro: false,
          productGroups: false,
          qaAndAi: false,
          outboundWebhooks: false,
          mcpAccess: false,
          videoReviews: false,
          incentiveCoupons: false,
          syndicationChannels: [],
        },
      },
    });
    let current = snapshotFor("growth");
    const getBillingSubscription = vi.fn(async () => current);
    const createBillingSubscription = vi.fn(
      async (input: Parameters<ReviewsAdminClient["createBillingSubscription"]>[0]) => {
        current = snapshotFor(input.planTier);
        return {
          confirmationUrl: "https://reviews.example.com/billing/free",
          subscription: current.subscription,
        };
      },
    );
    const view = mount(<BillingPanel />, {
      client: { getBillingSubscription, createBillingSubscription },
      tenant: {
        state: "verified",
        store: { name: "Test store", domain: "test.myshopify.com", timezone: "UTC" },
        tenantId: "t-1",
      },
    });
    const shownPlan = () =>
      [...view.container.querySelectorAll("dt")].find((dt) => dt.textContent === "Your plan")
        ?.nextElementSibling?.textContent;
    try {
      await settle();
      expect(shownPlan()).toBe("Growth");

      click(view.container.querySelector<HTMLElement>('[data-billing-tier="free"] button')!);
      const planLabel = byText(document.body, "label", "Plan");
      const select = document.getElementById(planLabel.getAttribute("for") ?? "");
      if (!(select instanceof HTMLButtonElement)) throw new Error("no plan picker");
      chooseOption(select, "Free");
      const form = byText(document.body, "button", "Switch to Free").closest("form");
      if (!form) throw new Error("no plan form");
      act(() => {
        form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      });
      for (let tick = 0; tick < 3; tick++) await settle();

      expect(createBillingSubscription).toHaveBeenCalledOnce();
      expect(createBillingSubscription.mock.calls[0]?.[0]).toMatchObject({ planTier: "free" });
      expect(getBillingSubscription).toHaveBeenCalledTimes(2);
      expect(shownPlan()).toBe("Free");
    } finally {
      view.unmount();
    }
  });
});
