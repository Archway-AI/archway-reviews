import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  createReviewsAdminClient,
  ReviewsAdminApiError,
  type ReviewsAdminClient,
} from "../src/client.ts";
import {
  bindTenant,
  canMutate,
  SETUP_STATUS_KEY,
  type SetupResource,
  StudioProvider,
  type StudioRuntime,
  TenantContext,
  useAction,
  useReadAction,
} from "../src/studio/runtime.tsx";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import { parseStudioSession, type StudioSession } from "../src/studio/session.ts";
import { StudioApp, type StudioViews } from "../src/studio/StudioApp.tsx";
import { STUDIO_ROUTE_IDS, type StudioRouteId } from "../src/studio/routes.ts";
import { ApplyApproval } from "../src/studio/ui.tsx";
import { setupStatus } from "./setup-fixture.ts";

const TENANT_ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const live = parseStudioSession({ mode: "live" });
const shopifyLive = parseStudioSession({
  mode: "live",
  shopifyEmbedded: true,
  shopifyApiKey: "k",
  storeName: "A",
  storeDomain: "a.myshopify.com",
  timezone: "UTC",
});

const setupData = (shopDomain = "a.myshopify.com") =>
  setupStatus({
    tenantId: TENANT_ID,
    host: { kind: "shopify", shopDomain, storefrontBaseUrl: null },
  });

const ready = (extra: Partial<SetupResource> = {}, data: unknown = setupData()): SetupResource =>
  ({ status: "ready", data, ...extra }) as SetupResource;

function runtimeFor(session: StudioSession, notify = vi.fn()): StudioRuntime {
  return {
    client: {} as ReviewsAdminClient,
    session,
    location: { route: "reviews", tab: null, focus: false, embedded: false },
    navigate: vi.fn(),
    setTab: vi.fn(),
    setFocus: vi.fn(),
    notify,
    confirmedSteps: new Set(),
    setStepConfirmed: vi.fn(),
    revision: 0,
    invalidate: vi.fn(),
  };
}

function probeUnder(session: StudioSession, setup: SetupResource) {
  const mutation = vi.fn(async () => "done");
  const read = vi.fn(async () => "read");
  const notify = vi.fn();
  const captured: {
    action?: ReturnType<typeof useAction<[], string>>;
    reader?: ReturnType<typeof useReadAction<[], string>>;
  } = {};
  function Probe() {
    captured.action = useAction(mutation, { invalidate: false });
    captured.reader = useReadAction(read);
    return null;
  }
  renderToStaticMarkup(
    <StudioProvider
      runtime={runtimeFor(session, notify)}
      preload={new Map([[SETUP_STATUS_KEY, setupData()]])}
    >
      <TenantContext value={bindTenant(session, setup)}>
        <Probe />
      </TenantContext>
    </StudioProvider>,
  );
  return { mutation, read, notify, action: captured.action!, reader: captured.reader! };
}

describe("P1-1 tenant revalidation gates mutations", () => {
  it("is verified only when ready, idle, fresh, and well formed", () => {
    expect(bindTenant(live, ready()).state).toBe("verified");
    expect(bindTenant(shopifyLive, ready()).state).toBe("verified");
  });

  it("is verifying while the first load or a refresh is in flight", () => {
    expect(bindTenant(live, { status: "loading" }).state).toBe("verifying");
    expect(bindTenant(live, ready({ refreshing: true })).state).toBe("verifying");
    expect(bindTenant(shopifyLive, ready({ refreshing: true })).state).toBe("verifying");
  });

  it("is unverified after a failed load or a failed refresh, even with older data on screen", () => {
    expect(bindTenant(live, { status: "error", error: new Error("x") }).state).toBe("unverified");
    const failure = new Error("offline");
    expect(bindTenant(live, ready({ refreshError: failure, stale: true }))).toMatchObject({
      state: "unverified",
      error: failure,
    });
    expect(bindTenant(live, ready({ stale: true })).state).toBe("unverified");
    expect(bindTenant(live, ready({ refreshError: failure })).state).toBe("unverified");
  });

  it("re-enables once a later revalidation succeeds", () => {
    const failure = new Error("offline");
    expect(canMutate(bindTenant(live, ready({ refreshError: failure, stale: true })))).toBe(false);
    expect(canMutate(bindTenant(live, ready({ refreshing: false, refreshError: null })))).toBe(
      true,
    );
  });

  it("keeps the sample session mutable while it refreshes", () => {
    const sample = parseStudioSession({});
    expect(bindTenant(sample, ready({ refreshing: true })).state).toBe("sample");
  });

  it.each([
    ["refreshing", { refreshing: true }],
    ["refresh failed", { refreshError: new Error("offline"), stale: true }],
    ["stale", { stale: true }],
  ])("disables and blocks mutations while %s", async (_name, extra) => {
    const { mutation, notify, action } = probeUnder(live, ready(extra));
    expect(action.blocked).toBe(true);
    expect(action.disabled).toBe(true);
    expect(await action.run()).toBeUndefined();
    expect(mutation).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ tone: "err" }));
  });

  it("runs mutations again after revalidation succeeds", async () => {
    const { mutation, action } = probeUnder(live, ready({ refreshing: false, refreshError: null }));
    expect(action.blocked).toBe(false);
    expect(await action.run()).toBe("done");
    expect(mutation).toHaveBeenCalledOnce();
  });

  it.each([
    ["refreshing", { refreshing: true }],
    ["refresh failed", { refreshError: new Error("offline"), stale: true }],
  ])("keeps read-only actions available while %s", async (_name, extra) => {
    const { read, reader } = probeUnder(live, ready(extra));
    expect(await reader.run()).toBe("read");
    expect(read).toHaveBeenCalledOnce();
  });

  it("disables the approval button while refreshing or stale", () => {
    for (const extra of [{ refreshing: true }, { stale: true, refreshError: new Error("x") }]) {
      const html = renderToStaticMarkup(
        <StudioProvider runtime={runtimeFor(live)}>
          <TenantContext value={bindTenant(live, ready(extra))}>
            <ApplyApproval summary="Apply" onApprove={vi.fn()} />
          </TenantContext>
        </StudioProvider>,
      );
      expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Approve and apply/);
    }
  });
});

const malformed: readonly [string, unknown][] = [
  ["an empty object", {}],
  ["a missing tenant id", { host: { kind: "shopify" } }],
  ["an empty tenant id", { tenantId: "", host: { kind: "shopify" } }],
  ["a missing host", { tenantId: TENANT_ID }],
  ["an unknown host kind", { tenantId: TENANT_ID, host: { kind: "other" } }],
  ["null", null],
  ["a string", "<html></html>"],
];

describe("P2-12 a malformed setup payload", () => {
  it.each(malformed)("binds %s as unverified without throwing", (_name, data) => {
    const binding = bindTenant(live, ready({}, data));
    expect(binding.state).toBe("unverified");
    expect(canMutate(binding)).toBe(false);
  });

  it.each(malformed)("renders the Studio shell without crashing for %s", (_name, data) => {
    const views = {} as Record<StudioRouteId, () => null>;
    for (const id of STUDIO_ROUTE_IDS) views[id] = () => null;
    const render = () =>
      renderToStaticMarkup(
        createElement(StudioApp, {
          session: live,
          client: createSampleReviewsAdminClient(),
          views: views as unknown as StudioViews,
          initialLocation: { route: "overview", tab: null, focus: false, embedded: false },
          preload: new Map([[SETUP_STATUS_KEY, data]]),
        }),
      );
    expect(render).not.toThrow();
  });

  it("blocks approval for a malformed live payload", () => {
    const html = renderToStaticMarkup(
      <StudioProvider runtime={runtimeFor(live)} preload={new Map([[SETUP_STATUS_KEY, {}]])}>
        <ApplyApproval summary="Apply" onApprove={vi.fn()} />
      </StudioProvider>,
    );
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Approve and apply/);
  });
});

function clientReturning(status: number, body: string | null) {
  const fetchImpl: typeof fetch = async () => new Response(body, { status });
  return createReviewsAdminClient({ baseUrl: "https://reviews.example.test", fetchImpl });
}

describe("P2-12 client rejects malformed successful responses", () => {
  it.each([
    ["an HTML proxy page", "<html><body>Gateway</body></html>"],
    ["an empty object", "{}"],
    ["an array", "[]"],
    ["a setup payload without a host", JSON.stringify({ tenantId: TENANT_ID, counts: {} })],
    [
      "a setup payload without counts",
      JSON.stringify({ tenantId: TENANT_ID, host: { kind: "commerce" } }),
    ],
  ])("getSetupStatus throws for %s", async (_name, body) => {
    const error = await clientReturning(200, body)
      .getSetupStatus()
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ReviewsAdminApiError);
    expect(error).toMatchObject({ status: 200, code: "invalid_response" });
  });

  it("accepts a well-formed setup payload", async () => {
    const body = JSON.stringify(setupData());
    await expect(clientReturning(200, body).getSetupStatus()).resolves.toMatchObject({
      tenantId: TENANT_ID,
    });
  });

  it("throws invalid_response for any endpoint that answers 200 with non-JSON", async () => {
    const client = clientReturning(200, "<html>Gateway</html>");
    for (const call of [
      () => client.getBillingSubscription(),
      () => client.listDecidedReviews(),
      () => client.listProductGroups(),
    ])
      await expect(call()).rejects.toMatchObject({ code: "invalid_response", status: 200 });
  });

  it("returns an empty result only for 204", async () => {
    await expect(clientReturning(204, null).deleteOutboundWebhook("e1")).resolves.toBeNull();
    await expect(clientReturning(200, "").deleteOutboundWebhook("e1")).rejects.toMatchObject({
      status: 200,
      code: "invalid_response",
    });
  });

  it("keeps mapping error statuses with non-JSON bodies to the generic API error", async () => {
    const error = await clientReturning(502, "<html>Bad gateway</html>")
      .getBillingSubscription()
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ status: 502, code: "http_error" });
  });
});
