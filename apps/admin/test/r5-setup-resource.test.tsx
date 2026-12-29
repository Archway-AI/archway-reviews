// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createReviewsAdminClient,
  ReviewsAdminApiError,
  type ReviewsAdminClient,
} from "../src/client.ts";
import { STUDIO_ROUTE_IDS, type StudioRouteId } from "../src/studio/routes.ts";
import { useAction, useStudio, useTenant } from "../src/studio/runtime.tsx";
import { parseStudioSession } from "../src/studio/session.ts";
import { StudioApp, type StudioViews } from "../src/studio/StudioApp.tsx";
import { OverviewView } from "../src/studio/views/OverviewView.tsx";
import { byText, click, settle } from "./dom-harness.tsx";
import { setupStatus } from "./setup-fixture.ts";

const BASE = "https://reviews.example.test";
const live = parseStudioSession({ mode: "live" });
const wire = (value: unknown) => JSON.stringify(value);

/** A client whose `/v1/admin/setup` answers with `reply()` (a response or a thrown error); other paths 404. */
function clientWith(reply: () => Response | Error) {
  const fetchImpl = vi.fn<typeof fetch>(async (input) => {
    if (!String(input).endsWith("/v1/admin/setup")) return new Response("{}", { status: 404 });
    const next = reply();
    if (next instanceof Error) throw next;
    return next;
  });
  return { fetchImpl, client: createReviewsAdminClient({ baseUrl: BASE, fetchImpl }) };
}

const json = (body: string, status = 200) => new Response(body, { status });

const clientReturning = (body: string) =>
  createReviewsAdminClient({
    baseUrl: BASE,
    fetchImpl: async () => new Response(body, { status: 200 }),
  });

async function rejection(call: () => Promise<unknown>) {
  return call().then(
    () => null,
    (error: unknown) => error,
  );
}

const mounted: (() => void)[] = [];
afterEach(() => mounted.splice(0).forEach((unmount) => unmount()));

function mountStudio(client: ReviewsAdminClient) {
  const mutation = vi.fn(async () => "done");
  const probe: {
    reload?: () => void;
    tenant?: string;
    action?: ReturnType<typeof useAction<[], string>>;
  } = {};
  function Overview() {
    probe.reload = useStudio().setup.reload;
    probe.tenant = useTenant().state;
    probe.action = useAction(mutation, { invalidate: false });
    return <OverviewView />;
  }
  const views = {} as Record<StudioRouteId, () => null>;
  for (const id of STUDIO_ROUTE_IDS) views[id] = () => null;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  act(() =>
    root.render(
      <StudioApp
        session={live}
        client={client}
        views={{ ...views, overview: Overview } as unknown as StudioViews}
        initialLocation={{ route: "overview", tab: null, focus: false, embedded: false }}
      />,
    ),
  );
  mounted.push(() => {
    act(() => root.unmount());
    container.remove();
  });
  return { container, mutation, probe };
}

const withExtension = (override: Record<string, string>) =>
  setupStatus({
    shopifyExtensions: { ...setupStatus().shopifyExtensions, ...override } as never,
  });

describe("Finding 10: partial setup payloads", () => {
  const partial: readonly [string, unknown][] = [
    [
      "only a tenant, a host kind and empty counts",
      { tenantId: "t1", host: { kind: "commerce" }, counts: {} },
    ],
    ["a non-string shop domain", setupStatus({ host: { shopDomain: 42 as never } })],
    ["a non-string storefront URL", setupStatus({ host: { storefrontBaseUrl: {} as never } })],
    ["a missing connected flag", setupStatus({ host: { connected: undefined as never } })],
    [
      "a negative count",
      setupStatus({ counts: { ...setupStatus().counts, pendingModeration: -1 } }),
    ],
    [
      "a missing count",
      setupStatus({ counts: { ...setupStatus().counts, retailTargets: undefined as never } }),
    ],
    [
      "a string metafield count",
      setupStatus({
        metafieldSync: { ...setupStatus().metafieldSync, syncedProducts: "3" as never },
      }),
    ],
    ["missing request settings", setupStatus({ requests: undefined as never })],
    ["missing publish policy", setupStatus({ publishPolicy: undefined as never })],
    ["missing Shopify extensions", setupStatus({ shopifyExtensions: undefined as never })],
    ["an empty app embed handle", withExtension({ appEmbed: "" })],
    ["an empty block handle", withExtension({ starRatingBlock: "" })],
    ["an unknown app embed handle", withExtension({ appEmbed: "reviews-core-v2" })],
    ["an unknown block handle", withExtension({ customerAccountBlock: "unknown-block" })],
  ];

  it.each(partial)("getSetupStatus rejects %s as invalid_response", async (_name, body) => {
    const { client } = clientWith(() => json(wire(body)));
    const error = await rejection(() => client.getSetupStatus());
    expect(error).toBeInstanceOf(ReviewsAdminApiError);
    expect(error).toMatchObject({ status: 200, code: "invalid_response" });
  });

  it("accepts a complete payload and revives lastSyncedAt", async () => {
    const { client } = clientWith(() => json(wire(setupStatus())));
    await expect(client.getSetupStatus()).resolves.toEqual(setupStatus());
  });

  it.each([partial[0]!, partial[1]!, partial[10]!])(
    "Studio shows the recoverable unverified state for %s",
    async (_name, body) => {
      const { client } = clientWith(() => json(wire(body)));
      const { container, probe } = mountStudio(client);
      await settle();
      expect(byText(container, "button", "Try again")).toBeTruthy();
      expect(probe.tenant).toBe("unverified");
      expect(probe.action?.blocked).toBe(true);
    },
  );
});

describe("Finding 11: empty HTTP 200 bodies", () => {
  const calls: readonly [string, (c: ReviewsAdminClient) => Promise<unknown>][] = [
    ["listDecidedReviews", (c) => c.listDecidedReviews()],
    ["getModerationQueue", (c) => c.getModerationQueue()],
    ["getSetupStatus", (c) => c.getSetupStatus()],
    ["getModerationAlerts", (c) => c.getModerationAlerts()],
    ["listQaQueue", (c) => c.listQaQueue()],
    ["listProductGroups", (c) => c.listProductGroups()],
    ["getBillingSubscription", (c) => c.getBillingSubscription()],
    ["listReviewReplies", (c) => c.listReviewReplies("r1")],
    ["decideReview", (c) => c.decideReview("r1", { decision: {}, commandId: "c1" })],
    ["deleteOutboundWebhook", (c) => c.deleteOutboundWebhook("e1")],
  ];

  it.each(calls)("%s throws invalid_response on an empty 200", async (_name, call) => {
    const error = await rejection(() => call(clientReturning("")));
    expect(error).toBeInstanceOf(ReviewsAdminApiError);
    expect(error).toMatchObject({ status: 200, code: "invalid_response" });
  });

  it.each(calls)("%s throws invalid_response on a JSON null body", async (_name, call) => {
    await expect(call(clientReturning("null"))).rejects.toMatchObject({
      code: "invalid_response",
    });
  });

  it.each([
    ["getModerationQueue", (c: ReviewsAdminClient) => c.getModerationQueue(), "{}"],
    ["listDecidedReviews", (c: ReviewsAdminClient) => c.listDecidedReviews(), '{"items":null}'],
    ["listQaQueue", (c: ReviewsAdminClient) => c.listQaQueue(), "{}"],
    ["getModerationAlerts", (c: ReviewsAdminClient) => c.getModerationAlerts(), "[]"],
    ["listProductGroups", (c: ReviewsAdminClient) => c.listProductGroups(), '{"groups":{}}'],
    ["listFeedStatus", (c: ReviewsAdminClient) => c.listFeedStatus(), '{"channels":[]}'],
    ["getReviewTimeline", (c: ReviewsAdminClient) => c.getReviewTimeline("r1"), "{}"],
    ["getDecidedReview", (c: ReviewsAdminClient) => c.getDecidedReview("r1"), '{"id":"r1"}'],
    ["getIntegrityReport", (c: ReviewsAdminClient) => c.getIntegrityReport(), "{}"],
  ])("%s throws invalid_response for a wrong collection shape", async (_name, call, body) => {
    const error = await rejection(() => call(clientReturning(body)));
    expect(error).toBeInstanceOf(ReviewsAdminApiError);
    expect(error).toMatchObject({ code: "invalid_response" });
  });

  it("still unwraps both moderation queue shapes", async () => {
    await expect(clientReturning("[]").getModerationQueue()).resolves.toEqual([]);
    await expect(clientReturning('{"items":[]}').getModerationQueue()).resolves.toEqual([]);
  });
});

describe("Finding 12: one setup resource for the whole Studio", () => {
  it("a successful Try again verifies the tenant and unblocks live mutations without reload", async () => {
    let online = false;
    const { client, fetchImpl } = clientWith(() =>
      online ? json(wire(setupStatus())) : new TypeError("Failed to fetch"),
    );
    const { container, mutation, probe } = mountStudio(client);
    await settle();
    expect(probe.tenant).toBe("unverified");
    expect(probe.action?.blocked).toBe(true);
    const menu = () => container.querySelector(".aui-frame__menu")?.textContent;
    expect(menu()).toContain("Overview");
    expect(menu()).not.toContain("Finish setup");

    expect(fetchImpl).toHaveBeenCalledOnce();

    online = true;
    click(byText(container, "button", "Try again"));
    await settle();

    // Overview cards load analytics, latest reviews, and attribution once setup is ready, so count setup calls only.
    const setupReads = fetchImpl.mock.calls.filter(([url]) =>
      String(url).endsWith("/v1/admin/setup"),
    );
    expect(setupReads).toHaveLength(2);
    expect(probe.tenant).toBe("verified");
    expect(probe.action?.blocked).toBe(false);
    expect(menu()).toContain("Reviews settings");
    expect(container.textContent).toContain("Needs you");
    expect(container.textContent).toContain("2 setup steps are left");
    await act(async () => {
      expect(await probe.action?.run()).toBe("done");
    });
    expect(mutation).toHaveBeenCalledOnce();
  });
});

it("announces loading queue counts until the first setup response", async () => {
  const { container } = mountStudio(clientReturning(wire(setupStatus())));
  for (const label of ["Reviews", "Questions"]) {
    expect(container.querySelector(`[aria-label="${label}, count loading"]`)).not.toBeNull();
  }
  await settle();
  expect(container.querySelector('[aria-label$=", count loading"]')).toBeNull();
});

it("hides stale queue counts after a failed refresh and restores fresh counts", async () => {
  let online = true;
  const { client } = clientWith(() => (online ? json(wire(setupStatus())) : new Error("Offline")));
  const { container, probe } = mountStudio(client);
  const queues = () =>
    ["Reviews", "Questions"].map(
      (label) => byText(container, "nav a span", label).closest("a")?.textContent,
    );
  await settle();
  expect(queues()).toEqual(["Reviews4", "Questions2"]);

  online = false;
  act(() => probe.reload?.());
  expect(queues()).toEqual(["Reviews…", "Questions…"]);
  await settle();
  expect(probe.tenant).toBe("unverified");
  expect(queues()).toEqual(["Reviews", "Questions"]);

  online = true;
  act(() => probe.reload?.());
  await settle();
  expect(queues()).toEqual(["Reviews4", "Questions2"]);
});
