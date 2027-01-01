// @vitest-environment happy-dom
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdminIntegrationDelivery, ReviewsAdminClient } from "../src/client.ts";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import { resolveStudioLocation } from "../src/studio/routes.ts";
import { sampleStudioSession } from "../src/studio/session.ts";
import { StudioApp } from "../src/studio/StudioApp.tsx";
import { STUDIO_VIEWS } from "../src/studio/views.ts";
import { DecidedTab } from "../src/studio/views/reviews/DecidedTab.tsx";
import { QaTab } from "../src/studio/views/reviews/QaTab.tsx";
import { IntegrationDeliveryLog } from "../src/studio/views/settings/IntegrationsPanel.tsx";
import { byText, mount, runtimeFor, settle } from "./dom-harness.tsx";

const mounted: { unmount: () => void }[] = [];
const ADDRESS = "shop=acme.myshopify.com&host=YWRtaW4uc2hvcGlmeS5jb20&store_id=st_1";
const REVIEW_ID = "rev-d-201";

beforeEach(() => {
  window.history.replaceState(null, "", "/");
});
afterEach(() => {
  for (const view of mounted.splice(0)) view.unmount();
  vi.restoreAllMocks();
});

const delivery = (patch: Partial<AdminIntegrationDelivery>): AdminIntegrationDelivery => ({
  id: "idl-x",
  connectorKind: "klaviyo",
  action: "klaviyo.event",
  eventId: "review.published:1",
  status: "delivered",
  attempts: 1,
  lastStatusCode: 202,
  lastError: null,
  reviewId: null,
  questionId: null,
  createdAt: new Date("2026-03-04T10:00:00Z"),
  deliveredAt: new Date("2026-03-04T10:00:01Z"),
  ...patch,
});

/** A click that a link handler can cancel, as a real browser click is. */
function clickLink(link: Element): MouseEvent {
  const event = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
  act(() => {
    link.dispatchEvent(event);
  });
  return event;
}

describe("Integration Delivery Log links", () => {
  it("keep shop, host and store_id in the href and navigate in the page on a plain click", () => {
    window.history.replaceState(null, "", `/settings?tab=integrations&${ADDRESS}`);
    const runtime = runtimeFor({});
    const view = mount(
      <IntegrationDeliveryLog
        deliveries={[
          delivery({ id: "a", reviewId: REVIEW_ID }),
          delivery({ id: "b", questionId: "q-7", reviewId: null }),
        ]}
      />,
      { runtime },
    );
    mounted.push(view);

    const review = byText<HTMLAnchorElement>(view.container, "a", "Open review");
    const href = new URL(review.getAttribute("href")!, "https://studio.test");
    expect(href.pathname).toBe("/reviews");
    expect(Object.fromEntries(href.searchParams)).toEqual({
      tab: "published",
      shop: "acme.myshopify.com",
      host: "YWRtaW4uc2hvcGlmeS5jb20",
      store_id: "st_1",
      review: REVIEW_ID,
    });

    const question = byText<HTMLAnchorElement>(view.container, "a", "Open question");
    const questionHref = new URL(question.getAttribute("href")!, "https://studio.test");
    expect(questionHref.searchParams.get("tab")).toBe("qa");
    expect(questionHref.searchParams.get("question")).toBe("q-7");
    expect(questionHref.searchParams.get("store_id")).toBe("st_1");

    expect(clickLink(review).defaultPrevented).toBe(true);
    expect(runtime.navigate).toHaveBeenLastCalledWith("reviews", {
      tab: "published",
      target: { kind: "review", id: REVIEW_ID, query: "" },
    });
    expect(clickLink(question).defaultPrevented).toBe(true);
    expect(runtime.navigate).toHaveBeenLastCalledWith("reviews", {
      tab: "qa",
      target: { kind: "question", id: "q-7" },
    });
  });

  it("leave a modified click to the browser so a new tab opens the same store", () => {
    const runtime = runtimeFor({});
    const view = mount(
      <IntegrationDeliveryLog deliveries={[delivery({ reviewId: REVIEW_ID })]} />,
      {
        runtime,
      },
    );
    mounted.push(view);
    const link = byText(view.container, "a", "Open review");
    const event = new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      button: 0,
      ctrlKey: true,
    });
    act(() => {
      link.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(false);
    expect(runtime.navigate).not.toHaveBeenCalled();
  });

  it("sit under the mount prefix", () => {
    const runtime = runtimeFor({});
    const view = mount(
      <IntegrationDeliveryLog deliveries={[delivery({ reviewId: REVIEW_ID })]} />,
      {
        runtime: { ...runtime, session: { ...runtime.session, basePath: "/modules/reviews" } },
      },
    );
    mounted.push(view);
    expect(byText(view.container, "a", "Open review").getAttribute("href")).toMatch(
      /^\/modules\/reviews\/reviews\?tab=published&review=/,
    );
  });
});

describe("Delivery Log in the running Studio", () => {
  it(
    "opens the review in the same page with the store addressing kept",
    { timeout: 30_000 },
    async () => {
      window.history.replaceState(null, "", `/settings?tab=integrations&${ADDRESS}`);
      const marker = {};
      (window as unknown as { pageMarker: object }).pageMarker = marker;
      const client = createSampleReviewsAdminClient();
      const pushed = vi.spyOn(window.history, "pushState");
      const view = mount(
        <StudioApp session={sampleStudioSession()} client={client} views={STUDIO_VIEWS} />,
      );
      mounted.push(view);
      // The Settings and Reviews screens load on first visit.
      await vi.waitFor(
        async () => {
          await settle();
          expect(view.container.textContent).toContain("Recent connector deliveries");
        },
        { timeout: 20_000, interval: 100 },
      );

      const link = byText(view.container, "a", "Open review");
      const event = clickLink(link);
      for (let i = 0; i < 6; i++) await settle();

      expect(event.defaultPrevented).toBe(true);
      expect((window as unknown as { pageMarker: object }).pageMarker).toBe(marker);
      expect(pushed).toHaveBeenCalledTimes(1);
      expect(window.location.pathname).toBe("/reviews");
      const params = new URLSearchParams(window.location.search);
      expect(params.get("shop")).toBe("acme.myshopify.com");
      expect(params.get("host")).toBe("YWRtaW4uc2hvcGlmeS5jb20");
      expect(params.get("store_id")).toBe("st_1");
      await vi.waitFor(
        async () => {
          await settle();
          expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
            "Worth every penny",
          );
        },
        { timeout: 20_000, interval: 100 },
      );
    },
  );
});

function runtimeAt(client: Partial<ReviewsAdminClient>, url: string) {
  const parsed = new URL(url, "https://studio.test");
  const base = runtimeFor(client);
  return {
    ...base,
    location: resolveStudioLocation(parsed.pathname, parsed.search),
  };
}

describe("Reviews tabs open the linked item", () => {
  it("DecidedTab opens the review named by ?review=", async () => {
    const client = createSampleReviewsAdminClient();
    const view = mount(<DecidedTab />, {
      runtime: runtimeAt(client, `/reviews?tab=published&review=${REVIEW_ID}`),
      tenant: {
        state: "sample",
        store: { name: "Fieldwork Goods", domain: "fieldworkgoods.example.com", timezone: "UTC" },
      },
    });
    mounted.push(view);
    for (let i = 0; i < 4; i++) await settle();
    const drawer = document.querySelector('[role="dialog"]');
    expect(drawer?.textContent).toContain("Worth every penny");
    expect(drawer?.textContent).toContain("Hannah L.");
  });

  it("DecidedTab opens a linked review that is not on the first page", async () => {
    const client = createSampleReviewsAdminClient();
    const list = client.listDecidedReviews.bind(client);
    const linked = (await list({ limit: 100 })).items.find((row) => row.id === REVIEW_ID)!;
    // The unfiltered first page leaves the linked review out, as a long list would.
    const listDecidedReviews = vi
      .spyOn(client, "listDecidedReviews")
      .mockImplementation(async (options) => {
        const page = await list(options);
        return options?.search === undefined
          ? { ...page, items: page.items.filter((row) => row.id !== REVIEW_ID) }
          : page;
      });
    const getDecidedReview = vi.spyOn(client, "getDecidedReview");
    const view = mount(<DecidedTab />, {
      runtime: runtimeAt(client, `/reviews?tab=published&review=${REVIEW_ID}`),
      tenant: {
        state: "sample",
        store: { name: "Fieldwork Goods", domain: "fieldworkgoods.example.com", timezone: "UTC" },
      },
    });
    mounted.push(view);
    for (let i = 0; i < 6; i++) await settle();
    const drawer = document.querySelector('[role="dialog"]');
    expect(drawer?.textContent).toContain("Worth every penny");
    expect(drawer?.textContent).toContain(linked.authorDisplayName);
    expect(getDecidedReview).toHaveBeenCalledWith(REVIEW_ID);
    expect(listDecidedReviews).toHaveBeenCalledWith(
      expect.objectContaining({ search: expect.any(String) }),
    );
    expect(view.container.textContent).not.toContain("The review link could not be opened.");
  });

  it("DecidedTab says the link could not be opened for an unknown review", async () => {
    const client = createSampleReviewsAdminClient();
    const view = mount(<DecidedTab />, {
      runtime: runtimeAt(client, "/reviews?tab=published&review=rev-missing"),
      tenant: {
        state: "sample",
        store: { name: "Fieldwork Goods", domain: "fieldworkgoods.example.com", timezone: "UTC" },
      },
    });
    mounted.push(view);
    for (let i = 0; i < 4; i++) await settle();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(view.container.textContent).toContain("The review link could not be opened.");
  });

  it("QaTab focuses the question named by ?question=", async () => {
    const client = createSampleReviewsAdminClient();
    const questions = await client.listQaQueue({ state: "all", limit: 50, offset: 0 });
    // Pick one the default Waiting filter would hide, so only the link can bring it up.
    const hidden = questions.find((q) => q.state !== "pending")!;
    expect(hidden).toBeDefined();
    const view = mount(<QaTab />, {
      runtime: runtimeAt(client, `/reviews?tab=qa&question=${hidden.id}`),
      tenant: {
        state: "sample",
        store: { name: "Fieldwork Goods", domain: "fieldworkgoods.example.com", timezone: "UTC" },
      },
    });
    mounted.push(view);
    for (let i = 0; i < 4; i++) await settle();
    const row = document.getElementById(`question-${hidden.id}`);
    expect(row).not.toBeNull();
    expect(document.activeElement).toBe(row);
    expect(view.container.textContent).not.toContain("The question link could not be opened");
  });
});
