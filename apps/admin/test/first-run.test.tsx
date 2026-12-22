// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { type AdminSetupStatus, ReviewsAdminApiError } from "../src/client.ts";
import { parseStudioSession } from "../src/studio/session.ts";
import { describeError, SETUP_STATUS_KEY } from "../src/studio/runtime.tsx";
import { SetupPanel } from "../src/studio/views/settings/SetupPanel.tsx";
import { mount, runtimeFor, settle } from "./dom-harness.tsx";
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
