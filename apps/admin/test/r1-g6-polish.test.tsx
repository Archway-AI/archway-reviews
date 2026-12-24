import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { CheckoutCroLiftDashboard } from "../src/index.tsx";
import type { AdminModerationAlert, AdminSetupStatus, ReviewsAdminClient } from "../src/client.ts";
import { StudioProvider, type StudioRuntime } from "../src/studio/runtime.tsx";
import { sampleStudioSession } from "../src/studio/session.ts";
import { setupProgress } from "../src/studio/setup.ts";
import { SetupChecklistCard } from "../src/studio/views/SetupChecklist.tsx";
import { CheckoutEditorGuide, ExperimentSwitcher } from "../src/studio/views/CroView.tsx";
import { describeActivityEntry, buildActivityEntries } from "../src/studio/views/ActivityView.tsx";
import { billingReturnUrl, PlanForm } from "../src/studio/views/settings/BillingPanel.tsx";
import { planFieldsFor } from "../src/studio/views/settings/ConfigPanel.tsx";

function runtime(session = sampleStudioSession()): StudioRuntime {
  return {
    client: {} as ReviewsAdminClient,
    session,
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
}

const render = (node: ReactNode, rt = runtime()) =>
  renderToStaticMarkup(
    <StudioProvider runtime={rt} preload={new Map()}>
      {node}
    </StudioProvider>,
  );

function status(kind: "shopify" | "commerce"): AdminSetupStatus {
  return {
    host: { kind, shopDomain: "shop.myshopify.com", connected: true },
    metafieldSync: { enabled: false, syncedProducts: 0, pendingProducts: 0, failedProducts: 0 },
    requests: { enabled: true, senderConfigured: true, delayDays: 7, delayBasis: "delivered" },
    counts: { decidedReviews: 1 },
    shopifyExtensions: { appEmbed: "a", starRatingBlock: "b", productReviewsBlock: "c" },
  } as unknown as AdminSetupStatus;
}

describe("A.4 dark-mode badge tones", () => {
  const css = readFileSync(new URL("../src/studio/styles.css", import.meta.url), "utf8");
  const dark = css.slice(css.indexOf('[data-ds-surface="app"][data-ds-mode="dark"]'));
  const darkBlock = dark.slice(0, dark.indexOf("}"));
  it.each([
    ["--ds-success", "#86efac"],
    ["--ds-success-soft", "rgb(134 239 172 / 14%)"],
    ["--ds-warning", "#fcd34d"],
    ["--ds-warning-soft", "rgb(252 211 77 / 14%)"],
    ["--ds-danger", "#fda4af"],
    ["--ds-danger-soft", "rgb(253 164 175 / 14%)"],
    ["--ds-accent", "#5eead4"],
    ["--ds-accent-soft", "rgb(94 234 212 / 14%)"],
  ])("dark mode sets %s to %s", (token, value) => {
    expect(darkBlock).toContain(`${token}: ${value};`);
  });
});

describe("A.5 spacing polish", () => {
  it("puts a gap between the Experiment label and select", () => {
    const html = renderToStaticMarkup(
      <ExperimentSwitcher experiments={[]} value="" onChange={() => {}} />,
    );
    expect(html).toMatch(/<div class="[^"]*\bgap-2\b[^"]*"><label[^>]*>Experiment<\/label><select/);
  });

  it("separates the CRO dashboard title dot from its neighbours", () => {
    const html = renderToStaticMarkup(
      <CheckoutCroLiftDashboard
        report={{ experimentId: "exp-trust-grid", controlVariantKey: null, variants: [] }}
      />,
    );
    expect(html).toMatch(/Checkout CRO Lift <span[^>]*mx-1[^>]*>·<\/span>/);
  });

  it("left-aligns the text action links in the setup checklist", () => {
    const html = render(
      <SetupChecklistCard
        progress={setupProgress(status("shopify"), new Set(), null, null)}
        onToggleManual={() => {}}
        onOpenRoute={() => {}}
      />,
    );
    expect(html).toMatch(/class="[^"]*\bpx-0\b[^"]*"[^>]*>Go to /);
  });
});

describe("P1 #5 checkout API base URL", () => {
  it("supplies only the base URL, since the extension appends the render path itself", () => {
    const html = render(
      <CheckoutEditorGuide
        publicApiUrl="https://reviews.example.com"
        allowedOrigins={["https://reviews.example.com"]}
      />,
    );
    expect(html).toContain("API base URL");
    expect(html).toContain("https://reviews.example.com");
    expect(html).not.toContain("/v1/checkout-blocks");
  });
});

describe("P2 #14 config plan hash", () => {
  const diff = { plan: { base_revision: "r1", plan_hash: "h1" }, text: "{A}" } as never;
  it("sends the plan hash only for the exact text that produced it", () => {
    expect(planFieldsFor(diff, "{A}")).toEqual({ expectedRevision: "r1", planHash: "h1" });
    expect(planFieldsFor(diff, "{B}")).toEqual({});
    expect(planFieldsFor(null, "{A}")).toEqual({});
  });
});

describe("P2 #15 setup steps by host kind", () => {
  it("keeps six steps on Shopify", () => {
    expect(setupProgress(status("shopify"), new Set(), null, null).total).toBe(6);
  });
  it("drops Shopify-only steps on commerce so setup can finish", () => {
    const progress = setupProgress(status("commerce"), new Set(["app_embed"]), null, null);
    expect(progress.steps.map((s) => s.id)).toEqual([
      "connect",
      "app_embed",
      "requests",
      "first_decision",
    ]);
    expect(progress.total).toBe(4);
    expect(progress.complete).toBe(true);
  });
});

describe("P2 #16 embedded billing return URL", () => {
  it("returns into the embedded Shopify admin app", () => {
    const session = sampleStudioSession({
      storeDomain: "shop.myshopify.com",
      shopifyEmbedded: true,
      shopifyApiKey: "key 1",
    });
    expect(billingReturnUrl(session, "https://studio.example.com")).toBe(
      "https://shop.myshopify.com/admin/apps/key%201/settings?tab=billing",
    );
  });
  it("uses the Studio URL when standalone", () => {
    expect(
      billingReturnUrl(
        sampleStudioSession({ shopifyEmbedded: false, shopifyApiKey: null }),
        "https://studio.example.com",
      ),
    ).toBe("https://studio.example.com/settings?tab=billing");
  });
});

describe("P2 #22 enterprise billing", () => {
  it("offers Contact sales instead of checkout", () => {
    const html = render(
      <PlanForm
        current={
          {
            planTier: "enterprise",
            billingInterval: "monthly",
            status: "active",
          } as never
        }
      />,
    );
    expect(html).toContain("Contact sales");
    expect(html).not.toContain('type="submit"');
  });
  it("keeps checkout for self-service tiers", () => {
    const html = render(
      <PlanForm
        current={{ planTier: "growth", billingInterval: "monthly", status: "active" } as never}
      />,
    );
    expect(html).toContain('type="submit"');
    expect(html).not.toContain("Contact sales");
  });
});

describe("P2 #21 historical alerts", () => {
  const alert = {
    id: "alert-1",
    kind: "decision_sla",
    reviewId: "r1",
    triggeredAt: new Date("2026-03-01T10:00:00Z"),
  } as unknown as AdminModerationAlert;
  it("labels decided alerts as Resolved", () => {
    const [entry] = buildActivityEntries([{ ...alert, active: false }], [], [], "ready");
    expect(describeActivityEntry(entry!).status).toBe("Resolved");
  });
  it("keeps active alerts as Needs a decision", () => {
    const [entry] = buildActivityEntries([{ ...alert, active: true }], [], [], "ready");
    expect(describeActivityEntry(entry!).status).toBe("Needs a decision");
  });
});

describe("consistent form field heights", () => {
  const css = readFileSync(new URL("../src/studio/styles.css", import.meta.url), "utf8");
  it("locks input and select controls to the same 2.25rem height and strips native select chrome", () => {
    expect(css).toContain("input.studio-field,\nselect.studio-field {\n  height: 2.25rem;");
    expect(css).toContain("select.studio-field {\n  appearance: none;");
    expect(css).toContain('input.studio-field[type="number"] {\n  appearance: textfield;');
  });
});
