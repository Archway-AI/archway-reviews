// @vitest-environment happy-dom
import { renderToStaticMarkup } from "react-dom/server";
import { act, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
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
import { byText, mount, selectValue, settle } from "./dom-harness.tsx";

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

describe("free plan tier in billing", () => {
  it("compares the five tiers with prices and order limits", () => {
    const html = render(<PlanComparison />);
    const order = ["free", "starter", "growth", "scale", "enterprise"].map((tier) =>
      html.indexOf(`data-billing-tier="${tier}"`),
    );
    expect(order.every((at) => at >= 0)).toBe(true);
    expect(order.toSorted((a, b) => a - b)).toEqual(order);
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
    expect(html).toContain('<option value="free">Free</option>');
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
      [...view.container.querySelectorAll("dt")].find((dt) => dt.textContent === "Plan")
        ?.nextElementSibling?.textContent;
    try {
      await settle();
      expect(shownPlan()).toBe("Growth");

      const planLabel = byText(view.container, "label", "Plan");
      const select = document.getElementById(planLabel.getAttribute("for") ?? "");
      if (!(select instanceof HTMLSelectElement)) throw new Error("no plan picker");
      selectValue(select, "free");
      const form = byText(view.container, "button", "Switch to Free").closest("form");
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
