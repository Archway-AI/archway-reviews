// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AdminSetupStatus, ReviewsAdminClient } from "../src/client.ts";
import { SetupPanel } from "../src/studio/views/settings/SetupPanel.tsx";
import { mount, runtimeFor, settle } from "./dom-harness.tsx";
import { setupStatus } from "./setup-fixture.ts";

const mounted: { unmount: () => void }[] = [];
afterEach(() => {
  for (const view of mounted.splice(0)) view.unmount();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

const TENANT = {
  state: "sample",
  store: { name: "Fieldwork Goods", domain: "fieldworkgoods.example.com", timezone: "UTC" },
} as const;

function show(client: Partial<ReviewsAdminClient>) {
  const runtime = {
    ...runtimeFor(client),
    location: { route: "settings", tab: "setup", focus: false, embedded: false },
  } as ReturnType<typeof runtimeFor>;
  const view = mount(<SetupPanel />, { runtime, tenant: TENANT });
  mounted.push(view);
  return view;
}

type Host = Partial<AdminSetupStatus["host"]>;
const withHost = (host: Host): Partial<ReviewsAdminClient> => ({
  getSetupStatus: async () => setupStatus({ actorRole: "lead", host }),
});
const withRefresh = (
  refreshProgress?: NonNullable<AdminSetupStatus["metafieldSync"]["refreshProgress"]>,
): Partial<ReviewsAdminClient> => ({
  getSetupStatus: async () =>
    setupStatus({
      metafieldSync: {
        enabled: true,
        syncedProducts: 3,
        pendingProducts: 1,
        failedProducts: 0,
        lastSyncedAt: new Date("2026-03-04T18:00:00.000Z"),
        ...(refreshProgress ? { refreshProgress } : {}),
      },
    }),
});

const notice = (root: ParentNode) => root.querySelector<HTMLElement>("[data-missing-scopes]");
const refresh = (root: ParentNode) => root.querySelector<HTMLElement>("[data-metafield-refresh]");
const reconnectButtons = (root: ParentNode) =>
  [...root.querySelectorAll("button")].filter((b) => b.textContent?.includes("Reconnect Shopify"));

describe("Setup: missing Shopify scopes", () => {
  it("names each missing scope and says full functionality needs them", async () => {
    const view = show(
      withHost({
        installed: true,
        authorized: true,
        missingScopes: ["read_orders", "write_products"],
      }),
    );
    await settle();
    const found = notice(view.container);
    expect(found).not.toBeNull();
    const scopes = [...found!.querySelectorAll("[data-missing-scope-list] code")].map(
      (code) => code.textContent,
    );
    expect(scopes).toEqual(["read_orders", "write_products"]);
    expect(found!.textContent).toContain("full functionality needs them");
    expect(found!.querySelector("svg")?.getAttribute("class")).toContain("text-ds-warning");
  });

  it("uses the singular for one missing scope", async () => {
    const view = show(
      withHost({ installed: true, authorized: true, missingScopes: ["read_orders"] }),
    );
    await settle();
    expect(notice(view.container)?.textContent).toContain("this scope");
    expect(notice(view.container)?.textContent).toContain("full functionality needs it");
  });

  it.each([
    ["an empty list", { missingScopes: [] }],
    ["an older payload without the field", {}],
  ])("shows nothing for %s", async (_name, host) => {
    const view = show(withHost({ installed: true, authorized: true, ...host }));
    await settle();
    expect(notice(view.container)).toBeNull();
    expect(view.container.textContent).not.toContain("full functionality");
  });

  it("names the feature behind each capability that is off, and only those", async () => {
    const view = show(
      withHost({
        installed: true,
        authorized: true,
        missingScopes: ["read_orders", "write_products"],
        capabilityScopes: { orders: false, metafields: false, discounts: true },
      }),
    );
    await settle();
    const features = notice(view.container)?.querySelector("[data-missing-features]")?.textContent;
    expect(features).toContain("review requests from orders");
    expect(features).toContain("storefront star ratings");
    expect(features).not.toContain("review incentives");
  });

  it("names review incentives when the discounts capability is off", async () => {
    const view = show(
      withHost({
        installed: true,
        authorized: true,
        missingScopes: ["write_discounts"],
        capabilityScopes: { orders: true, metafields: true, discounts: false },
      }),
    );
    await settle();
    const features = notice(view.container)?.querySelector("[data-missing-features]")?.textContent;
    expect(features).toContain("review incentives");
    expect(features).not.toContain("storefront star ratings");
  });

  it("names no feature when every capability is on or unreported", async () => {
    const view = show(
      withHost({ installed: true, authorized: true, missingScopes: ["read_orders"] }),
    );
    await settle();
    expect(notice(view.container)?.querySelector("[data-missing-features]")).toBeNull();
  });

  it("points to the Shopify access request and offers no token reconnect for scopes", async () => {
    const view = show(
      withHost({ installed: true, authorized: true, missingScopes: ["read_orders"] }),
    );
    await settle();
    expect(notice(view.container)?.textContent).toContain("approve the updated access request");
    expect(reconnectButtons(view.container)).toHaveLength(0);
  });

  it("leaves the only reconnect button to the authorization notice when the token failed", async () => {
    const view = show(
      withHost({
        installed: true,
        authorized: false,
        connected: false,
        tokenExchangeError: "invalid_subject_token",
        missingScopes: ["read_orders"],
      }),
    );
    await settle();
    expect(notice(view.container)?.textContent).toContain("read_orders");
    expect(reconnectButtons(view.container)).toHaveLength(1);
    expect(reconnectButtons(notice(view.container)!)).toHaveLength(0);
  });
});

describe("Setup: storefront metafield refresh progress", () => {
  it.each([
    [1, "Refreshing storefront metafields: 1 refresh job in progress."],
    [4, "Refreshing storefront metafields: 4 refresh jobs queued."],
  ])("counts %i pending job(s) as jobs, never as products", async (pendingJobs, text) => {
    const view = show(withRefresh({ pendingJobs, processedProducts: 0, failedProducts: 0 }));
    await settle();
    expect(refresh(view.container)?.textContent).toBe(text);
    expect(refresh(view.container)?.textContent).not.toMatch(/product/);
  });

  it("names the products the job queued for metafield sync", async () => {
    const view = show(withRefresh({ pendingJobs: 1, processedProducts: 1, failedProducts: 0 }));
    await settle();
    expect(refresh(view.container)?.textContent).toBe(
      "Refreshing storefront metafields: 1 refresh job in progress. 1 product queued for metafield sync so far.",
    );
  });

  it("keeps jobs, queued products and products it could not queue apart", async () => {
    const view = show(withRefresh({ pendingJobs: 2, processedProducts: 10, failedProducts: 3 }));
    await settle();
    expect(refresh(view.container)?.textContent).toBe(
      "Refreshing storefront metafields: 2 refresh jobs queued. 10 products queued for metafield sync so far. 3 products could not be queued.",
    );
  });

  it("labels synced, waiting and failed products by what happened to their Shopify write", async () => {
    const view = show(withRefresh({ pendingJobs: 1, processedProducts: 10, failedProducts: 0 }));
    await settle();
    const rows = Object.fromEntries(
      [...view.container.querySelectorAll("dl > div")].map((row) => [
        row.querySelector("dt")?.textContent ?? "",
        row.querySelector("dd")?.textContent ?? "",
      ]),
    );
    expect(rows).toMatchObject({
      "Products synced": "3",
      "Waiting for Shopify write": "1",
      "Could not sync": "0",
    });
    expect(rows).not.toHaveProperty("Waiting");
  });

  it("is absent when no jobs are queued, even if some failed", async () => {
    const view = show(withRefresh({ pendingJobs: 0, processedProducts: 10, failedProducts: 2 }));
    await settle();
    expect(refresh(view.container)).toBeNull();
    expect(view.container.textContent).not.toContain("Refreshing storefront metafields");
  });

  it("is absent on an older payload without refresh progress", async () => {
    const view = show(withRefresh());
    await settle();
    expect(refresh(view.container)).toBeNull();
  });
});
