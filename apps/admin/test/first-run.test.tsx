// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type AdminSetupStatus, ReviewsAdminApiError } from "../src/client.ts";
import { parseStudioSession } from "../src/studio/session.ts";
import { describeError, SETUP_STATUS_KEY, StudioProvider } from "../src/studio/runtime.tsx";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import { CollectView } from "../src/studio/views/CollectView.tsx";
import { BillingPanel } from "../src/studio/views/settings/BillingPanel.tsx";
import { ModerationPanel } from "../src/studio/views/settings/ModerationPanel.tsx";
import { WidgetsView } from "../src/studio/views/WidgetsView.tsx";
import { SetupPanel } from "../src/studio/views/settings/SetupPanel.tsx";
import { click, mount, runtimeFor, settle } from "./dom-harness.tsx";
import { setupStatus } from "./setup-fixture.ts";

const mounted: (() => void)[] = [];
afterEach(() => mounted.splice(0).forEach((unmount) => unmount()));

const API = "https://api.reviews.example.test";

/** Renders `node` for a live store whose setup status is `status`. */
async function show(
  node: React.ReactNode,
  status: AdminSetupStatus,
  options: { readonly publicApiUrl?: string | null; readonly client?: object } = {},
) {
  const runtime = {
    ...runtimeFor({ getSetupStatus: vi.fn(async () => status), ...options.client }),
    session: parseStudioSession({
      mode: "live",
      publicApiUrl: options.publicApiUrl === undefined ? API : options.publicApiUrl,
    }),
  };
  const view = mount(node, { runtime, preload: new Map([[SETUP_STATUS_KEY, status]]) });
  mounted.push(view.unmount);
  await settle();
  return view;
}

const connectStep = (container: HTMLElement) =>
  container.querySelector<HTMLElement>('[data-step="connect"]')!;

describe("installing from the setup checklist", () => {
  const waiting = setupStatus({
    host: { kind: "shopify", connected: false, shopDomain: "kiln-and-co.myshopify.com" },
  });

  it("links to the install route on Settings, where no other button leads anywhere", async () => {
    const { container } = await show(<SetupPanel />, waiting);
    const link = connectStep(container).querySelector("a")!;
    expect(link.textContent).toContain("Install on Shopify");
    expect(link.getAttribute("href")).toBe(
      `${API}/v1/auth/shopify/install?shop=kiln-and-co.myshopify.com`,
    );
  });

  it.each([
    [
      "the store has no address on file",
      setupStatus({ host: { connected: false, shopDomain: null } }),
      API,
    ],
    ["the public API address is not set", waiting, null],
    [
      "the install route would refuse the address",
      setupStatus({
        host: { kind: "commerce", connected: false, shopDomain: "brand.example.com" },
      }),
      API,
    ],
  ])("says who to ask instead of linking when %s", async (_case, status, publicApiUrl) => {
    const { container } = await show(<SetupPanel />, status, { publicApiUrl });
    const step = connectStep(container);
    expect(step.querySelector("a")).toBeNull();
    expect(step.textContent).toContain("Ask the person who set up Reviews for your organization");
  });

  it("offers no install link once the store is connected", async () => {
    const { container } = await show(
      <SetupPanel />,
      setupStatus({ host: { connected: true, shopDomain: "kiln-and-co.myshopify.com" } }),
    );
    expect(connectStep(container).querySelector("a")).toBeNull();
  });
});

describe("a sign-in with no store selected", () => {
  it("says organization, and that a new sign-in is what picks the store up", () => {
    const copy = describeError(new ReviewsAdminApiError(403, "store_selection_required", ""));
    expect(copy.title).toBe("Choose a store first");
    expect(copy.description).toContain("your organization");
    expect(copy.description).toContain("sign out and sign in again");
    expect(copy.description).not.toContain("workspace");
  });
});

const nothingYet = setupStatus({
  host: { kind: "commerce", connected: false, shopDomain: null },
  requests: {
    enabled: false,
    senderAdapter: "capture",
    senderConfigured: false,
    delayBasis: "delivered",
    delayDays: 7,
  },
  counts: {
    pendingModeration: 0,
    activeAlerts: 0,
    publishedReviews: 0,
    decidedReviews: 0,
    pendingQuestions: 0,
    productGroups: 0,
    runningExperiments: 0,
    outboundWebhooks: 0,
    retailTargets: 0,
  },
});

/** Renders a whole view on its route, with sample data behind it and `status` as the store. */
async function page(
  node: React.ReactNode,
  route: "widgets" | "collect" | "settings",
  setup: () => Promise<AdminSetupStatus>,
  client: object = {},
) {
  const runtime = {
    ...runtimeFor({ ...createSampleReviewsAdminClient(), getSetupStatus: setup, ...client }),
    session: parseStudioSession({ mode: "live" }),
    location: { route, tab: null, focus: false, embedded: false },
  };
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  act(() => root.render(<StudioProvider runtime={runtime}>{node}</StudioProvider>));
  mounted.push(() => {
    act(() => root.unmount());
    container.remove();
  });
  await settle();
  await settle();
  return { container, runtime };
}

const note = (container: HTMLElement) => container.querySelector<HTMLElement>("[data-first-run]");

describe.each([
  ["Widgets", <WidgetsView />, "widgets", "No published reviews yet"],
  ["Requests", <CollectView />, "collect", "Review requests are off"],
  ["Moderation", <ModerationPanel />, "settings", "No reviews yet"],
] as const)("%s on a store with nothing yet", (_name, view, route, title) => {
  it("says what is true", async () => {
    const { container } = await page(view, route, async () => nothingYet);
    expect(note(container)?.textContent).toContain(title);
  });

  it("says nothing once the store has reviews and requests on", async () => {
    const { container } = await page(view, route, async () => setupStatus());
    expect(note(container)).toBeNull();
  });

  it("does not read a failed load as an empty store", async () => {
    const { container } = await page(view, route, async () => {
      throw new Error("offline");
    });
    expect(note(container)).toBeNull();
  });
});

describe("the next step from a first-run note", () => {
  it("leads an unconnected store to Setup", async () => {
    const { container, runtime } = await page(<WidgetsView />, "widgets", async () => nothingYet);
    click(note(container)!.querySelector("button")!);
    expect(runtime.navigate).toHaveBeenCalledWith("settings", { tab: "setup" });
  });
});

describe("billing before a plan is chosen", () => {
  const sample = createSampleReviewsAdminClient();
  const billing = (updatedAt: Date | null) => ({
    getBillingSubscription: async () => {
      const snapshot = await sample.getBillingSubscription();
      return { ...snapshot, subscription: { ...snapshot.subscription, updatedAt } };
    },
  });

  it("says the plan shown is not one the merchant chose", async () => {
    const { container } = await page(
      <BillingPanel />,
      "settings",
      async () => nothingYet,
      billing(null),
    );
    expect(note(container)?.textContent).toContain("You have not chosen a plan");
  });

  it("says nothing once a subscription is saved", async () => {
    const { container } = await page(
      <BillingPanel />,
      "settings",
      async () => nothingYet,
      billing(new Date("2026-03-04T18:00:00.000Z")),
    );
    expect(note(container)).toBeNull();
  });
});
