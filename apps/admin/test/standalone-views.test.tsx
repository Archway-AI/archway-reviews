// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AdminIntegrationConnector, ReviewsAdminClient } from "../src/client.ts";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import { type StudioRuntime } from "../src/studio/runtime.tsx";
import type { StudioSession } from "../src/studio/session.ts";
import { ExperimentSwitcher } from "../src/studio/views/CroView.tsx";
import { BillingPanel } from "../src/studio/views/settings/BillingPanel.tsx";
import { IntegrationsPanel } from "../src/studio/views/settings/IntegrationsPanel.tsx";
import { SetupPanel } from "../src/studio/views/settings/SetupPanel.tsx";
import { byText, click, mount, optionLabels, runtimeFor, settle } from "./dom-harness.tsx";

const mounted: { unmount: () => void }[] = [];
afterEach(() => {
  for (const view of mounted.splice(0)) view.unmount();
  vi.restoreAllMocks();
});

function runtimeWith(
  client: Partial<ReviewsAdminClient>,
  session: Partial<StudioSession>,
): StudioRuntime {
  const base = runtimeFor(client);
  return { ...base, session: { ...base.session, ...session } };
}

const SAMPLE_TENANT = {
  state: "sample",
  store: { name: "Fieldwork Goods", domain: "fieldworkgoods.example.com", timezone: "UTC" },
} as const;

function show(
  node: React.ReactNode,
  client: Partial<ReviewsAdminClient>,
  session: Partial<StudioSession>,
) {
  const view = mount(node, { runtime: runtimeWith(client, session), tenant: SAMPLE_TENANT });
  mounted.push(view);
  return view;
}

describe("Billing panel without billing", () => {
  it("shows a self-hosted status with no plans, no upgrade and no sales address", async () => {
    const client = createSampleReviewsAdminClient();
    const read = vi.spyOn(client, "getBillingSubscription");
    const view = show(<BillingPanel />, client, { billingEnabled: false, supportUrl: null });
    await settle();
    const text = view.container.textContent ?? "";
    expect(text).toContain("Self-hosted mode — all features unlocked");
    expect(text).toContain("Unlimited");
    expect(view.container.querySelector("[data-billing-tier]")).toBeNull();
    expect(view.container.querySelector("[data-billing-comparison]")).toBeNull();
    expect(view.container.querySelector("a")).toBeNull();
    expect(text).not.toMatch(/upgrade|subscribe|contact sales/i);
    expect(view.container.innerHTML).not.toContain("mailto:");
    expect(view.container.innerHTML).not.toContain("archwayai.com");
    expect(read).not.toHaveBeenCalled();
  });

  it("names the configured brand and links to the configured support page", async () => {
    const view = show(<BillingPanel />, createSampleReviewsAdminClient(), {
      billingEnabled: false,
      brandName: "Hearth Reviews",
      supportUrl: "https://help.example.com/reviews",
    });
    await settle();
    expect(view.container.textContent).toContain("Hearth Reviews runs on your own server");
    const link = byText<HTMLAnchorElement>(view.container, "a", "Contact support");
    expect(link.href).toBe("https://help.example.com/reviews");
  });
});

describe("Billing panel with billing", () => {
  it("shows no placeholder dash for orders and keeps the plan limit", async () => {
    const view = show(<BillingPanel />, createSampleReviewsAdminClient(), { billingEnabled: true });
    await settle();
    const cell = byText(view.container, "dt", "Orders a month").parentElement!;
    expect(cell.textContent).not.toContain("—");
    expect(cell.querySelector("dd")?.textContent).toMatch(/^(No limit|[\d,]+)$/);
    expect(view.container.textContent).not.toContain("Orders this month");
    expect([...view.container.querySelectorAll("dd")].map((dd) => dd.textContent)).not.toContain(
      "—",
    );
  });

  it("sends Enterprise contact to the configured support URL, and links nowhere without one", async () => {
    for (const supportUrl of ["https://help.example.com/sales", null] as const) {
      const view = show(<BillingPanel />, createSampleReviewsAdminClient(), {
        billingEnabled: true,
        supportUrl,
      });
      await settle();
      click(view.container.querySelector<HTMLElement>('[data-billing-tier="enterprise"] button')!);
      const panel = document.querySelector<HTMLElement>("[data-billing-contact-sales]")!;
      const link = panel.querySelector("a");
      if (supportUrl) expect(link?.getAttribute("href")).toBe(supportUrl);
      else {
        expect(link).toBeNull();
        expect(panel.textContent).toContain("Ask the team that runs your Studio about it.");
      }
      expect(document.body.innerHTML).not.toContain("mailto:sales@");
      view.unmount();
      mounted.splice(mounted.indexOf(view), 1);
    }
  });

  it("shows the self-hosted status when the API runs with BILLING_MODE=disabled", async () => {
    const sample = createSampleReviewsAdminClient();
    const snapshot = await sample.getBillingSubscription();
    const client = {
      ...sample,
      getBillingSubscription: async () => ({ ...snapshot, billingMode: "disabled" as const }),
    };
    const view = show(<BillingPanel />, client, { billingEnabled: true, supportUrl: null });
    await settle();
    const text = view.container.textContent ?? "";
    expect(text).toContain("Self-hosted mode — all features unlocked");
    expect(view.container.querySelector("[data-billing-self-hosted]")).not.toBeNull();
    expect(view.container.querySelector("[data-billing-comparison]")).toBeNull();
    expect(text).not.toMatch(/upgrade|subscribe|contact sales/i);
  });

  it("keeps the plans when the API bills through Shopify", async () => {
    const sample = createSampleReviewsAdminClient();
    const snapshot = await sample.getBillingSubscription();
    const client = {
      ...sample,
      getBillingSubscription: async () => ({ ...snapshot, billingMode: "shopify" as const }),
    };
    const view = show(<BillingPanel />, client, { billingEnabled: true });
    await settle();
    expect(view.container.querySelector("[data-billing-comparison]")).not.toBeNull();
    expect(view.container.querySelector("[data-billing-self-hosted]")).toBeNull();
  });
});

describe("Studio views without the Archway suite", () => {
  const archwayHelpdesk: AdminIntegrationConnector = {
    id: "conn-ah",
    kind: "archway_helpdesk",
    enabled: true,
    credentialSet: true,
    settings: { triggerOn: "all_published", endpointUrl: "https://help.example.com/t" },
    updatedAt: new Date("2026-03-01T00:00:00Z"),
  } as AdminIntegrationConnector;

  it("offers the Archway help desk only when Archway integrations are on", async () => {
    const view = show(<IntegrationsPanel />, createSampleReviewsAdminClient(), {
      archwayIntegrationsEnabled: true,
    });
    await settle();
    expect(view.container.querySelector('[data-row-id="archway_helpdesk"]')).not.toBeNull();
    const plain = show(<IntegrationsPanel />, createSampleReviewsAdminClient(), {});
    await settle();
    expect(plain.container.querySelector('[data-row-id="archway_helpdesk"]')).toBeNull();
  });

  it("hides the Archway help desk row, provider choices and delivery filter", async () => {
    const view = show(<IntegrationsPanel />, createSampleReviewsAdminClient(), {
      archwayIntegrationsEnabled: false,
    });
    await settle();
    expect(view.container.querySelector('[data-row-id="archway_helpdesk"]')).toBeNull();
    expect(view.container.querySelector('[data-row-id="gorgias"]')).not.toBeNull();
    expect(view.container.textContent).not.toContain("Archway Helpdesk");
    click(view.container.querySelector<HTMLElement>('[data-row-id="gorgias"] button')!);
    const provider = document.querySelector<HTMLElement>('[role="dialog"] [role="combobox"]')!;
    expect(optionLabels(provider)).toEqual(["Gorgias", "Zendesk"]);
  });

  it("hides the Archway loyalty provider but keeps one that is already saved", async () => {
    const view = show(<IntegrationsPanel />, createSampleReviewsAdminClient(), {
      archwayIntegrationsEnabled: false,
    });
    await settle();
    click(view.container.querySelector<HTMLElement>('[data-row-id="loyalty"] button')!);
    const provider = byText(document.querySelector('[role="dialog"]')!, "label", "Provider");
    const trigger = document.getElementById(provider.getAttribute("for")!)!;
    expect(optionLabels(trigger)).not.toContain("Archway Loyalty");
    expect(optionLabels(trigger)).toContain("Smile");
  });

  it("keeps a set-up Archway help desk manageable", async () => {
    const client = createSampleReviewsAdminClient();
    vi.spyOn(client, "listIntegrations").mockResolvedValue([archwayHelpdesk]);
    const view = show(<IntegrationsPanel />, client, { archwayIntegrationsEnabled: false });
    await settle();
    expect(view.container.querySelector('[data-row-id="archway_helpdesk"]')?.textContent).toContain(
      "Manage",
    );
  });

  it.each([
    [true, "Archway Commerce"],
    [false, "Standalone"],
  ])("labels a non-Shopify host for archwayIntegrationsEnabled=%s", async (enabled, label) => {
    const client = createSampleReviewsAdminClient();
    const setup = await client.getSetupStatus();
    vi.spyOn(client, "getSetupStatus").mockResolvedValue({
      ...setup,
      host: { ...setup.host, kind: "commerce" } as typeof setup.host,
    });
    const view = show(<SetupPanel />, client, { archwayIntegrationsEnabled: enabled });
    await settle();
    expect(byText(view.container, "dt", "Platform").parentElement?.textContent).toContain(label);
    if (!enabled) expect(view.container.textContent).not.toContain("Archway Commerce");
  });
});

describe("Experiment switcher", () => {
  it("has no placeholder shoppers column", async () => {
    const client = createSampleReviewsAdminClient();
    const experiments = await client.listExperiments();
    const view = mount(<ExperimentSwitcher experiments={experiments} value="" />, { client });
    mounted.push(view);
    await settle();
    const headers = [...view.container.querySelectorAll("th")].map((th) => th.textContent?.trim());
    expect(headers).toEqual(
      expect.arrayContaining(["Experiment", "Where", "Status", "Best so far"]),
    );
    expect(headers).not.toContain("Shoppers");
  });
});
