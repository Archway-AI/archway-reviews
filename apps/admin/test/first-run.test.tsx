// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type AdminSetupStatus, isAdminSetupStatus, ReviewsAdminApiError } from "../src/client.ts";
import { parseStudioSession } from "../src/studio/session.ts";
import { describeError, SETUP_STATUS_KEY, StudioProvider } from "../src/studio/runtime.tsx";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import { CollectView } from "../src/studio/views/CollectView.tsx";
import { OverviewView } from "../src/studio/views/OverviewView.tsx";
import { QueueTab } from "../src/studio/views/reviews/QueueTab.tsx";
import { BillingPanel } from "../src/studio/views/settings/BillingPanel.tsx";
import { ModerationPanel } from "../src/studio/views/settings/ModerationPanel.tsx";
import { WidgetsView } from "../src/studio/views/WidgetsView.tsx";
import { SetupPanel } from "../src/studio/views/settings/SetupPanel.tsx";
import { click, mount, runtimeFor, settle } from "./dom-harness.tsx";
import { setupStatus } from "./setup-fixture.ts";

const mounted: (() => void)[] = [];
afterEach(() => mounted.splice(0).forEach((unmount) => unmount()));

const API = "https://api.reviews.example.test";
const ASK = "Ask an owner or admin of your organization";
const SHOP = "kiln-and-co.myshopify.com";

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

/** A Shopify tenant nothing is installed on yet, on an API that can install it. */
const waiting = (host: Partial<AdminSetupStatus["host"]> = {}, viewerIsLead = true) =>
  setupStatus({
    viewerIsLead,
    host: { kind: "shopify", connected: false, shopKey: SHOP, shopDomain: SHOP, ...host },
  });

/** `value` as an older API sends it: without `key`. */
function without<T extends object, K extends keyof T>(value: T, key: K): Omit<T, K> {
  const { [key]: _dropped, ...rest } = value;
  return rest;
}
const unsent = (status: AdminSetupStatus, fact: "shopKey" | "installConfigured") => ({
  ...status,
  host: without(status.host, fact),
});

describe("installing from the setup checklist", () => {
  it("links to the install route on Settings, where no other button leads anywhere", async () => {
    const { container } = await show(<SetupPanel />, waiting());
    const link = connectStep(container).querySelector("a")!;
    expect(link.textContent).toContain("Install on Shopify");
    expect(link.getAttribute("href")).toBe(`${API}/v1/auth/shopify/install?shop=${SHOP}`);
  });

  it("installs the tenant's own store when the profile's address names another one", async () => {
    const { container } = await show(
      <SetupPanel />,
      waiting({ shopDomain: "someone-else.myshopify.com" }),
    );
    expect(connectStep(container).querySelector("a")!.getAttribute("href")).toBe(
      `${API}/v1/auth/shopify/install?shop=${SHOP}`,
    );
  });

  it.each([
    ["the tenant's key is not a store address", waiting({ shopKey: "kiln-and-co" }), API],
    ["the API sends no tenant key", unsent(waiting(), "shopKey"), API],
    ["the API has no Shopify credentials", waiting({ installConfigured: false }), API],
    ["the API does not say it has them", unsent(waiting(), "installConfigured"), API],
    ["the store is on Archway Commerce", waiting({ kind: "commerce" }), API],
    ["the public API address is not set", waiting(), null],
    ["the public API address has a query", waiting(), `${API}/?tenant=1`],
    ["the public API address ends in a bare question mark", waiting(), `${API}/?`],
  ])("says who to ask instead of linking when %s", async (_case, status, publicApiUrl) => {
    const { container } = await show(<SetupPanel />, status, { publicApiUrl });
    const step = connectStep(container);
    expect(step.querySelector("a")).toBeNull();
    expect(step.textContent).toContain(
      "Ask the person who set up Reviews for your organization for the install link.",
    );
  });

  it("gives a member no install link and says whom to ask", async () => {
    const { container } = await show(<SetupPanel />, waiting({}, false));
    const step = connectStep(container);
    expect(step.querySelector("a")).toBeNull();
    expect(step.textContent).toContain(`${ASK} to connect the store.`);
  });

  it("offers no install link once the store is connected", async () => {
    const { container } = await show(<SetupPanel />, waiting({ connected: true }));
    expect(connectStep(container).querySelector("a")).toBeNull();
  });
});

describe("a setup payload from an older API", () => {
  it("is still accepted without the newer facts", () => {
    const status = setupStatus();
    const older = {
      ...without(status, "viewerIsLead"),
      host: without(without(status.host, "shopKey"), "installConfigured"),
      requests: without(status.requests, "deploymentSender"),
      metafieldSync: { ...status.metafieldSync, lastSyncedAt: null },
    };
    expect(isAdminSetupStatus(older)).toBe(true);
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

const counts = (over: Partial<AdminSetupStatus["counts"]> = {}): AdminSetupStatus["counts"] => ({
  pendingModeration: 0,
  activeAlerts: 0,
  publishedReviews: 0,
  decidedReviews: 0,
  pendingQuestions: 0,
  productGroups: 0,
  runningExperiments: 0,
  outboundWebhooks: 0,
  retailTargets: 0,
  ...over,
});

const requests = (
  over: Partial<AdminSetupStatus["requests"]> = {},
): AdminSetupStatus["requests"] => ({
  enabled: false,
  senderAdapter: "capture",
  senderConfigured: false,
  deploymentSender: "resend",
  delayBasis: "delivered",
  delayDays: 7,
  ...over,
});

const nothingYet = setupStatus({
  host: { kind: "commerce", connected: false, shopDomain: null },
  requests: requests(),
  counts: counts(),
});
/** Connected, but no review yet and requests never turned on. */
const connected = setupStatus({ requests: requests(), counts: counts() });
const emailing = requests({ enabled: true, senderAdapter: "resend", senderConfigured: true });
/** A running store: reviews, and requests that email. */
const running = setupStatus({ requests: emailing });

/** Renders a whole view on its route, with sample data behind it and `status` as the store. */
async function page(
  node: React.ReactNode,
  route: "overview" | "reviews" | "widgets" | "collect" | "settings",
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
const noteText = (container: HTMLElement) =>
  [...(note(container)?.querySelectorAll("p") ?? [])].map((p) => p.textContent).join(" | ");
const noteButton = (container: HTMLElement) => note(container)?.querySelector("button") ?? null;

describe.each([
  ["Widgets", <WidgetsView />, "widgets", "No published reviews yet"],
  ["Requests", <CollectView />, "collect", "Review requests are off"],
  ["Moderation", <ModerationPanel />, "settings", "No reviews yet"],
] as const)("%s on a store with nothing yet", (_name, view, route, title) => {
  it("says what is true", async () => {
    const { container } = await page(view, route, async () => nothingYet);
    expect(note(container)?.textContent).toContain(title);
  });

  it("says nothing once the store has reviews and requests email", async () => {
    const { container } = await page(view, route, async () => running);
    expect(note(container)).toBeNull();
  });

  it("does not read a failed load as an empty store", async () => {
    const { container } = await page(view, route, async () => {
      throw new Error("offline");
    });
    expect(note(container)).toBeNull();
  });

  it("points below only once there is something below", async () => {
    const { container } = await page(view, route, async () => connected, {
      exportProfile: async () => {
        throw new Error("offline");
      },
    });
    expect(note(container)).toBeNull();
  });
});

describe("Overview for a store with no address", () => {
  it("does not name it in the subtitle", async () => {
    const { container } = await page(<OverviewView />, "overview", async () =>
      setupStatus({ host: { shopDomain: null, storefrontBaseUrl: null } }),
    );
    expect(container.textContent).toContain("Moderation, published reviews, and checkout tests.");
    expect(container.textContent).not.toContain("tests for Your store");
  });

  it("names a store that has one", async () => {
    const { container } = await page(<OverviewView />, "overview", async () => setupStatus());
    expect(container.textContent).toContain("checkout tests for fieldwork-goods.myshopify.com.");
  });
});

const collect = (status: AdminSetupStatus, saved: object = {}) => {
  const sample = createSampleReviewsAdminClient();
  return page(<CollectView />, "collect", async () => status, {
    exportProfile: async () => {
      const exported = await sample.exportProfile();
      const requestPolicy = {
        ...exported.profile.requestPolicy,
        senderName: null,
        postalAddress: null,
        ...saved,
      };
      return { ...exported, profile: { ...exported.profile, requestPolicy } };
    },
  });
};

describe("the Requests note", () => {
  const named = { senderName: "Kiln & Co", postalAddress: "1 Clay Lane, Austin, TX" };
  const then = "Then choose Review changes, then Approve and apply.";

  it("names every step from off to sending", async () => {
    const { container } = await collect(connected);
    expect(noteText(container)).toBe(
      `Review requests are off | No customer is asked for a review. To start, turn on Send review requests after delivery, add a sender name, add a postal address, and set Sending method to Resend below. ${then}`,
    );
    expect(noteButton(container)).toBeNull();
  });

  it("stays while requests are on in test mode, naming what is left", async () => {
    const { container } = await collect(
      setupStatus({ requests: requests({ enabled: true }) }),
      named,
    );
    expect(noteText(container)).toBe(
      `Review requests are in test mode | No customer gets an email. To start, set Sending method to Resend below. ${then}`,
    );
  });

  it("does not take a sender that only records mail for one that sends", async () => {
    const status = setupStatus({
      requests: requests({ enabled: true, senderConfigured: true, deploymentSender: null }),
    });
    const { container } = await collect(status, named);
    expect(note(container)?.textContent).toContain("Review requests are in test mode");
  });

  it("stays when this service cannot send through the chosen method", async () => {
    const status = setupStatus({
      requests: requests({ enabled: true, senderAdapter: "klaviyo_event" }),
    });
    const { container } = await collect(status, named);
    expect(noteText(container)).toBe(
      `No review emails go out yet | No customer gets an email. To start, set Sending method to Resend below. ${then}`,
    );
  });

  it("says who can fix a service that cannot send at all", async () => {
    const { container } = await collect(
      setupStatus({ requests: requests({ deploymentSender: null }) }),
    );
    expect(noteText(container)).toBe(
      "Review requests are off | No customer is asked for a review. Reviews cannot send email here yet. Ask the person who set up Reviews for your organization to set up email sending.",
    );
  });

  it("does not name a sender an older API did not send", async () => {
    const status = setupStatus({ requests: without(requests(), "deploymentSender") });
    const { container } = await collect(status, named);
    expect(note(container)?.textContent).toContain(
      "set Sending method to one other than test mode",
    );
  });

  it("leads an unconnected store to Setup, even with requests set to send", async () => {
    const status = setupStatus({ host: { connected: false }, requests: emailing });
    const { container, runtime } = await collect(status, named);
    expect(noteText(container)).toBe(
      "No review emails go out yet | No customer gets an email. Orders reach Reviews after your store is connected.",
    );
    click(noteButton(container)!);
    expect(runtime.navigate).toHaveBeenCalledWith("settings", { tab: "setup" });
  });

  it.each([
    [true, "set up review requests"],
    [false, "connect the store"],
  ])("tells a member whom to ask (connected: %s)", async (isConnected, what) => {
    const status = setupStatus({
      viewerIsLead: false,
      host: { connected: isConnected },
      requests: requests(),
    });
    const { container } = await collect(status);
    expect(noteText(container)).toBe(
      `Review requests are off | No customer is asked for a review. ${ASK} to ${what}.`,
    );
    expect(noteButton(container)).toBeNull();
  });
});

const widgets = (status: AdminSetupStatus) => page(<WidgetsView />, "widgets", async () => status);

describe("the Widgets note", () => {
  it("leads an unconnected store to Setup", async () => {
    const { container, runtime } = await widgets(nothingYet);
    click(noteButton(container)!);
    expect(runtime.navigate).toHaveBeenCalledWith("settings", { tab: "setup" });
  });

  it("leads a store with reviews waiting to the queue", async () => {
    const { container, runtime } = await widgets(
      setupStatus({ counts: counts({ pendingModeration: 2 }) }),
    );
    expect(noteButton(container)!.textContent).toBe("Open the review queue");
    click(noteButton(container)!);
    expect(runtime.navigate).toHaveBeenCalledWith("reviews", { tab: "queue" });
  });

  it("leads a connected store with nothing to show to the install tab", async () => {
    const { container, runtime } = await widgets(connected);
    click(noteButton(container)!);
    expect(runtime.navigate).toHaveBeenCalledWith("widgets", { tab: "install" });
  });

  it("says nothing once a review is published, with none waiting", async () => {
    const { container } = await widgets(
      setupStatus({ counts: counts({ publishedReviews: 3, decidedReviews: 3 }) }),
    );
    expect(note(container)).toBeNull();
  });

  it("tells a member whom to ask to connect", async () => {
    const { container } = await widgets({ ...nothingYet, viewerIsLead: false });
    expect(note(container)?.textContent).toContain(`${ASK} to connect the store.`);
    expect(noteButton(container)).toBeNull();
  });
});

const moderation = (status: AdminSetupStatus) =>
  page(<ModerationPanel />, "settings", async () => status);

describe("the Moderation note", () => {
  it("says the rules apply to new reviews", async () => {
    const { container } = await moderation(nothingYet);
    expect(noteText(container)).toBe(
      "No reviews yet | These rules apply to new reviews. Keep them as they are or change them below.",
    );
  });

  it.each(["pendingModeration", "publishedReviews", "decidedReviews"] as const)(
    "says nothing when the store has %s",
    async (count) => {
      const { container } = await moderation(setupStatus({ counts: counts({ [count]: 1 }) }));
      expect(note(container)).toBeNull();
    },
  );

  it("tells a member whom to ask", async () => {
    const { container } = await moderation({ ...nothingYet, viewerIsLead: false });
    expect(noteText(container)).toBe(
      `No reviews yet | These rules apply to new reviews. ${ASK} to change them.`,
    );
  });
});

const queue = (status: () => Promise<AdminSetupStatus>) =>
  page(<QueueTab />, "reviews", status, {
    getModerationQueue: async () => [],
    getModerationAlerts: async () => [],
  });

describe("an empty review queue", () => {
  it("says there are no reviews yet when every review count is zero", async () => {
    const { container } = await queue(async () => connected);
    expect(container.textContent).toContain("No reviews yet.");
    expect(container.textContent).not.toContain("All caught up");
  });

  it.each(["pendingModeration", "publishedReviews", "decidedReviews"] as const)(
    "says all caught up when the store has %s",
    async (count) => {
      const { container } = await queue(async () =>
        setupStatus({ counts: counts({ [count]: 1 }) }),
      );
      expect(container.textContent).toContain("All caught up.");
    },
  );

  it("does not say there are no reviews when the counts did not load", async () => {
    const { container } = await queue(async () => {
      throw new Error("offline");
    });
    expect(container.textContent).not.toContain("No reviews yet");
  });
});

const form = (container: HTMLElement) => container.querySelector("form");

describe("billing", () => {
  const sample = createSampleReviewsAdminClient();
  const chosen = new Date("2026-03-04T18:00:00.000Z");
  const billing = (status: AdminSetupStatus, updatedAt: Date | null) =>
    page(<BillingPanel />, "settings", async () => status, {
      getBillingSubscription: async () => {
        const snapshot = await sample.getBillingSubscription();
        return { ...snapshot, subscription: { ...snapshot.subscription, updatedAt } };
      },
    });
  const start = "Your store is on the Starter free trial.";
  const commerce = setupStatus({ host: { kind: "commerce" } });
  const offline = setupStatus({ host: { connected: false } });
  const member = setupStatus({ viewerIsLead: false });
  const memberOffline = setupStatus({ viewerIsLead: false, host: { connected: false } });

  it.each([
    ["a connected store", connected, `${start} Choose a plan below when you are ready.`, true],
    ["a Commerce store", commerce, `${start} A plan cannot be changed here yet.`, false],
    [
      "an unconnected store",
      offline,
      `${start} Connect your store before you choose a plan.`,
      false,
    ],
    ["a member", member, `${start} ${ASK} to choose a plan.`, false],
    [
      "a member of an unconnected store",
      memberOffline,
      `${start} ${ASK} to connect the store first.`,
      false,
    ],
  ])("says what %s can do before a plan is chosen", async (_case, status, body, hasForm) => {
    const { container } = await billing(status, null);
    expect(noteText(container)).toBe(`You have not chosen a plan | ${body}`);
    expect(form(container) !== null).toBe(hasForm);
    expect(container.textContent?.includes("Shopify asks you to confirm")).toBe(hasForm);
  });

  it.each([
    [
      "a Commerce store",
      commerce,
      "Your plan cannot be changed here yet | The plan below is the one on file.",
    ],
    [
      "an unconnected store",
      offline,
      "Your store is not connected | Connect your store before you change your plan.",
    ],
    [
      "a member",
      member,
      `Only an owner or admin can change the plan | ${ASK} to change your plan.`,
    ],
  ])("says why %s has no form for a saved plan", async (_case, status, text) => {
    const { container } = await billing(status, chosen);
    expect(noteText(container)).toBe(text);
    expect(form(container)).toBeNull();
  });

  it("offers the form with no note for a saved plan on a connected store", async () => {
    const { container } = await billing(connected, chosen);
    expect(note(container)).toBeNull();
    expect(form(container)).not.toBeNull();
  });

  it("leads an unconnected store to Setup", async () => {
    const { container, runtime } = await billing(offline, null);
    click(noteButton(container)!);
    expect(runtime.navigate).toHaveBeenCalledWith("settings", { tab: "setup" });
  });
});
