// @vitest-environment happy-dom
import { act, StrictMode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { type AdminDecidedReview, ReviewsAdminApiError } from "../src/client.ts";
import { withStoreParam } from "../src/studio/auth.ts";
import { resolveStudioLocation, studioHref } from "../src/studio/routes.ts";
import { StudioProvider, type StudioRuntime } from "../src/studio/runtime.tsx";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import { buildStudioSession } from "../src/studio/server.ts";
import { parseStudioSession, type StudioSession } from "../src/studio/session.ts";
import { ReviewsView } from "../src/studio/views/ReviewsView.tsx";
import { IntegrationDeliveryLog } from "../src/studio/views/settings/IntegrationsPanel.tsx";
import {
  byText,
  click,
  deferred,
  mount,
  runtimeFor,
  settle,
  textareaByLabel,
} from "./dom-harness.tsx";
import { setupStatus } from "./setup-fixture.ts";

const id = "2baf9462-e84d-4451-bf60-8d0360a11640";
const other = "0f8fad5b-d9cb-469f-a165-70867728950e";
const link = (reviewId: string) =>
  resolveStudioLocation("/reviews", "?tab=published&review=" + reviewId);
const mounted: { unmount: () => void }[] = [];
afterEach(() => {
  for (const view of mounted.splice(0)) view.unmount();
});

it("preserves a single canonical review link under the Studio base path", () => {
  const href = studioHref("reviews", {
    basePath: "/modules/reviews",
    tab: "published",
    reviewId: id,
    embedded: true,
    storeId: other,
  });
  const url = new URL(href, "https://example.test");
  expect(url.searchParams.get("store_id")).toBe(other);
  expect(resolveStudioLocation(url.pathname, url.search, "", "/modules/reviews")).toEqual({
    route: "reviews",
    tab: "published",
    reviewId: id,
    embedded: true,
    focus: false,
  });
  expect(link(id.toUpperCase())).toEqual(link(id));
});

async function deliveryLink(
  session: StudioSession,
  search: string,
  shopDomain = "fieldwork-goods.myshopify.com",
  reviewId = id,
) {
  const original = window.location.href;
  const delivery = {
    id: "delivery",
    connectorKind: "zendesk",
    action: "helpdesk.ticket",
    eventId: "event",
    status: "delivered",
    attempts: 1,
    lastStatusCode: 201,
    lastError: null,
    reviewId,
    questionId: null,
    createdAt: new Date(),
    deliveredAt: new Date(),
  } as const;
  try {
    window.history.replaceState(null, "", "/settings?" + search);
    const view = mount(<IntegrationDeliveryLog deliveries={[delivery]} />, {
      runtime: {
        ...runtimeFor({ getSetupStatus: async () => setupStatus({ host: { shopDomain } }) }),
        session,
      },
    });
    mounted.push(view);
    await settle();
    return view.container.querySelector("a")?.getAttribute("href") ?? null;
  } finally {
    window.history.replaceState(null, "", original);
  }
}

it("omits links for opaque sample IDs that cannot resolve to a review", async () => {
  expect(await deliveryLink(parseStudioSession({}), "", undefined, "rev-d-201")).toBeNull();
});

it.each(["store_id=", "store_id=invalid", "store_id=" + other + "&store_id=" + id])(
  "keeps an ambiguous review target inactive after sign-in with %s",
  (query) => {
    const address = "/reviews?tab=published&review=" + id + "&" + query;
    const named = withStoreParam(address, other);
    expect(named).toBe(address);
    const url = new URL(named, "https://example.test");
    expect(resolveStudioLocation(url.pathname, url.search)).not.toHaveProperty("reviewId");
  },
);

it("only fills in a missing store after sign-in and preserves the review target", () => {
  const address = "/reviews?tab=published&review=" + id;
  const named = withStoreParam(address + "#panel", other);
  expect(named).toBe(address + "&store_id=" + other + "#panel");
  expect(withStoreParam(named, id)).toBe(named);
});

it("keeps the named store on the delivery log link without copying unrelated parameters", async () => {
  const session = parseStudioSession({ basePath: "/modules/reviews", embedded: true });
  expect(
    await deliveryLink(
      session,
      "store_id=" + other + "&extra=omit&shop=other.myshopify.com&host=abcd",
    ),
  ).toBe(
    "/modules/reviews/reviews?store_id=" + other + "&tab=published&review=" + id + "&embedded=1",
  );
});

const env = { SHOPIFY_API_KEY: "test-client", REVIEWS_API_URL: "https://reviews.example.test" };
const shop = "fieldwork-goods.myshopify.com";
const host = "YWRtaW4uc2hvcGlmeS5jb20vc3RvcmUvZmllbGR3b3Jr";
const frame = "shop=" + shop + "&host=" + host;
const shopify = buildStudioSession(
  new URL("https://studio.example.test/settings?" + frame),
  env,
  "/modules/reviews",
);

it("retains the bound Shopify frame through a fresh request without forwarding credentials", async () => {
  const href = await deliveryLink(
    shopify,
    frame + "&store_id=" + other + "&hmac=omit&id_token=omit&code=omit&state=omit",
  );
  expect(href).toBeTruthy();
  const url = new URL(href!, "https://studio.example.test");
  expect(url.pathname).toBe("/modules/reviews/reviews");
  expect([...url.searchParams]).toEqual([
    ["store_id", other],
    ["tab", "published"],
    ["review", id],
    ["embedded", "1"],
    ["shop", shop],
    ["host", host],
  ]);
  expect(buildStudioSession(url, env, "/modules/reviews")).toMatchObject({
    mode: "live",
    shopifyEmbedded: true,
    storeDomain: shop,
  });
});

it.each([
  "shop=other.myshopify.com&host=" + host,
  "shop=" + shop,
  "shop=" + shop + "&host=invalid%20host",
  frame + "&host=" + host,
  frame + "&shop=" + shop,
  frame + "&store_id=invalid",
  frame + "&store_id=" + other + "&store_id=" + id,
])(
  "withholds the delivery link when the frame address is ambiguous or mismatched (%#)",
  async (search) => {
    expect(await deliveryLink(shopify, search)).toBeNull();
  },
);

it("withholds a Shopify delivery link if the authenticated store differs from the frame", async () => {
  expect(await deliveryLink(shopify, frame, "other.myshopify.com")).toBeNull();
});

it.each([
  ["reviews", "tab=published&review=bad-key"],
  ["reviews", "tab=published&review=" + id + "&review=" + other],
  ["reviews", "tab=published&tab=queue&review=" + id],
  ["reviews", "tab=published&review=" + id + "&question=" + other],
  ["reviews", "tab=published&review=" + id + "&store_id=bad"],
  ["reviews", "tab=published&review=" + id + "&store_id=" + other + "&store_id=" + id],
  ["reviews", "tab=queue&review=" + id],
  ["reviews", "tab=qa&review=" + id],
  ["reviews", "review=" + id],
  ["replies", "tab=published&review=" + id],
  ["settings", "tab=published&review=" + id],
])("ignores ambiguous or misplaced targets at %s?%s", (path, query) => {
  expect(resolveStudioLocation("/" + path, "?" + query)).not.toHaveProperty("reviewId");
});

async function fixture() {
  const sample = createSampleReviewsAdminClient();
  const decided = await sample.getDecidedReview("rev-d-201");
  const review = {
    ...decided,
    id,
    revision: { ...decided.revision, title: "Seam finish", body: "Good stitching." },
    decision: { ...decided.decision, reviewId: id },
  };
  const followUp = {
    ...(await sample.getReviewFollowUp("rev-d-201")),
    reviewId: id,
    note: "Private handoff",
  };
  const client = {
    ...sample,
    getSetupStatus: vi.fn(async () => setupStatus()),
    getDecidedReview: vi.fn(async (_id: string): Promise<AdminDecidedReview> => review),
    listDecidedReviews: vi.fn(sample.listDecidedReviews),
    getReviewFollowUp: vi.fn(async (_id: string) => followUp),
    saveReviewFollowUp: vi.fn(sample.saveReviewFollowUp),
    decideReview: vi.fn(sample.decideReview),
    postReply: vi.fn(sample.postReply),
  };
  const runtime = {
    ...runtimeFor(client),
    session: parseStudioSession({ mode: "live" }),
    location: link(id),
  };
  return { client, runtime, review };
}

function reviewScreen(runtime: StudioRuntime) {
  return (
    <StudioProvider runtime={runtime}>
      <ReviewsView />
    </StudioProvider>
  );
}

function screen(runtime: StudioRuntime) {
  const view = mount(reviewScreen(runtime));
  mounted.push(view);
  return {
    root: view.container,
    change: (next: StudioRuntime) => {
      view.rerender(reviewScreen(next));
    },
  };
}

it("reads an off-page review without fetching the feed or opening private notes", async () => {
  const { runtime, client } = await fixture();
  const { root } = screen(runtime);
  await settle();
  const panel = root.querySelector("[data-linked-review]")!;
  expect(panel.textContent).toContain("Seam finish");
  expect(panel.textContent).toContain("Good stitching.");
  expect(client.getDecidedReview).toHaveBeenCalledExactlyOnceWith(id);
  expect(client.listDecidedReviews).not.toHaveBeenCalled();
  expect(client.getReviewFollowUp).not.toHaveBeenCalled();
  click(byText(panel, "button", "Open team follow-up"));
  await settle();
  expect(client.getReviewFollowUp).toHaveBeenCalledExactlyOnceWith(id);
  expect(textareaByLabel(panel, "Private team note").value).toBe("Private handoff");
  click(byText(panel, "button", "Back to all reviews"));
  expect(runtime.setTab).toHaveBeenCalledWith("published");
  expect(client.saveReviewFollowUp).not.toHaveBeenCalled();
  expect(client.decideReview).not.toHaveBeenCalled();
  expect(client.postReply).not.toHaveBeenCalled();
});

it("does not look up the linked review while Shopify checks the store or if it mismatches", async () => {
  const { runtime, client } = await fixture();
  const setup = deferred<ReturnType<typeof setupStatus>>();
  client.getSetupStatus.mockReturnValueOnce(setup.promise);
  const session = parseStudioSession({
    mode: "live",
    shopifyEmbedded: true,
    shopifyApiKey: "k",
    storeDomain: "different.myshopify.com",
  });
  const { root } = screen({ ...runtime, session });
  await settle();
  expect(client.getDecidedReview).not.toHaveBeenCalled();
  await act(async () => setup.resolve(setupStatus()));
  expect(client.getDecidedReview).not.toHaveBeenCalled();
  expect(root.textContent).not.toContain("Seam finish");
});

it("reads once under Strict Mode and keeps a shadow session free of automatic actions", async () => {
  const { runtime, client } = await fixture();
  const session = parseStudioSession({ mode: "live", shadowMode: true });
  const view = mount(
    <StrictMode>
      <ReviewsView />
    </StrictMode>,
    { runtime: { ...runtime, session } },
  );
  mounted.push(view);
  await settle();
  expect(view.container.textContent).toContain("Good stitching.");
  expect(client.getDecidedReview).toHaveBeenCalledExactlyOnceWith(id);
  expect(client.getReviewFollowUp).not.toHaveBeenCalled();
  expect(client.saveReviewFollowUp).not.toHaveBeenCalled();
  expect(client.decideReview).not.toHaveBeenCalled();
  expect(client.postReply).not.toHaveBeenCalled();
});

it.each([403, 404, 409])("hides denied and unavailable reviews (%i)", async (status) => {
  const { runtime, client } = await fixture();
  client.getDecidedReview.mockRejectedValueOnce(
    new ReviewsAdminApiError(
      status,
      status === 409 ? "review_undecided" : "not_found",
      "Private detail",
    ),
  );
  const { root } = screen(runtime);
  await settle();
  expect(root.textContent).toContain("This review is unavailable.");
  expect(root.textContent).not.toContain("Private detail");
  expect(root.textContent).not.toContain("Open team follow-up");
  expect(client.getReviewFollowUp).not.toHaveBeenCalled();
});

it("leaves follow-up permissions to the signed endpoint", async () => {
  const { runtime, client } = await fixture();
  client.getReviewFollowUp.mockRejectedValueOnce(
    new ReviewsAdminApiError(403, "actor_not_allowed", "Forbidden"),
  );
  const { root } = screen(runtime);
  await settle();
  click(byText(root, "button", "Open team follow-up"));
  await settle();
  expect(root.textContent).toContain("Team follow-up is unavailable.");
  expect(root.querySelector("textarea")).toBeNull();
  expect(client.saveReviewFollowUp).not.toHaveBeenCalled();
});

it("retries an interrupted lookup without replaying any action", async () => {
  const { client, runtime } = await fixture();
  client.getDecidedReview.mockRejectedValueOnce(new Error("private provider detail"));
  const { root } = screen(runtime);
  await settle();
  expect(root.textContent).not.toContain("private provider detail");
  click(byText(root, "button", "Retry"));
  await settle();
  expect(client.getDecidedReview.mock.calls).toEqual([[id], [id]]);
  expect(root.textContent).toContain("Seam finish");
  expect(client.getReviewFollowUp).not.toHaveBeenCalled();
});

it("removes the review and note when the store can no longer be verified", async () => {
  const { client, runtime } = await fixture();
  const { root, change } = screen(runtime);
  await settle();
  click(byText(root, "button", "Open team follow-up"));
  await settle();
  expect(textareaByLabel(root, "Private team note").value).toBe("Private handoff");
  client.getSetupStatus.mockRejectedValueOnce(new Error("disconnected"));
  change({ ...runtime, revision: 1 });
  await settle();
  expect(root.querySelector("[data-linked-review]")).toBeNull();
  expect(root.querySelector("textarea")).toBeNull();
  expect(client.getDecidedReview).toHaveBeenCalledTimes(1);
});

it.each(["item", "decision", "pending"])("hides a mismatched or undecided %s", async (problem) => {
  const { runtime, client, review } = await fixture();
  if (problem === "item") client.getDecidedReview.mockResolvedValueOnce({ ...review, id: other });
  if (problem === "decision")
    client.getDecidedReview.mockResolvedValueOnce({
      ...review,
      decision: { ...review.decision, reviewId: other },
    });
  if (problem === "pending")
    client.getDecidedReview.mockResolvedValueOnce({ ...review, state: "pending" });
  const { root } = screen(runtime);
  await settle();
  expect(root.textContent).not.toContain("Seam finish");
  expect(root.querySelector("[data-rating]")).toBeNull();
  expect(root.textContent).not.toContain("Open team follow-up");
});

it("ignores a late response after navigating to another link", async () => {
  const { runtime, client, review } = await fixture();
  const pending = deferred<AdminDecidedReview>();
  client.getDecidedReview.mockReturnValueOnce(pending.promise).mockResolvedValueOnce({
    ...review,
    id: other,
    decision: { ...review.decision, reviewId: other },
    revision: { ...review.revision, title: "New target" },
  });
  const { root, change } = screen(runtime);
  await settle();
  expect(client.getDecidedReview).toHaveBeenCalledWith(id);
  change({ ...runtime, location: link(other) });
  await settle();
  await act(async () => pending.resolve(review));
  expect(root.textContent).toContain("New target");
  expect(root.textContent).not.toContain("Seam finish");
});
