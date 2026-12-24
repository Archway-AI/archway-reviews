import { renderToStaticMarkup } from "react-dom/server";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import type { ReviewsAdminClient } from "../src/client.ts";
import { StudioProvider, type StudioRuntime } from "../src/studio/runtime.tsx";
import { sampleStudioSession } from "../src/studio/session.ts";
import {
  isFreeTier,
  PlanComparison,
  PlanForm,
} from "../src/studio/views/settings/BillingPanel.tsx";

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
});
