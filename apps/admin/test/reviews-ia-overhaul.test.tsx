// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReviewsAdminClient } from "../src/client.ts";
import {
  activeTab,
  resolveStudioLocation,
  STUDIO_ROUTES,
  studioHref,
} from "../src/studio/routes.ts";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import { Kpi } from "../src/studio/ui.tsx";
import { ReviewsView } from "../src/studio/views/ReviewsView.tsx";
import type { DecidedItem } from "../src/studio/views/reviews/DrawerSections.tsx";
import { QueueTab } from "../src/studio/views/reviews/QueueTab.tsx";
import { productLabel, ReviewCard } from "../src/studio/views/reviews/ReviewCard.tsx";
import { byText, click, mount, runtimeFor, setValue, settle } from "./dom-harness.tsx";

const mounted: ReturnType<typeof mount>[] = [];
afterEach(() => {
  for (const view of mounted.splice(0)) view.unmount();
});

function showReviews(client: Partial<ReviewsAdminClient>, tab: string | null) {
  const runtime = {
    ...runtimeFor(client),
    location: { route: "reviews" as const, tab, focus: false, embedded: false },
  };
  const view = mount(<ReviewsView />, { runtime });
  mounted.push(view);
  return view;
}

const activePanel = (root: ParentNode) => root.querySelector("[data-review-list]") as HTMLElement;

const never = () => new Promise<never>(() => undefined);

const at = (path: string, search = "", hash = "") => {
  const location = resolveStudioLocation(path, search, hash);
  return { route: location.route, tab: activeTab(location) };
};

describe("Reviews routes", () => {
  it("opens All reviews when /reviews has no tab", () => {
    expect(at("/reviews")).toEqual({ route: "reviews", tab: "published" });
    expect(at("/reviews", "?tab=bogus")).toEqual({ route: "reviews", tab: "published" });
  });

  it("keeps every legacy deep link and accepts ?tab=all", () => {
    expect(at("/", "", "#moderation")).toEqual({ route: "reviews", tab: "queue" });
    expect(at("/moderation")).toEqual({ route: "reviews", tab: "queue" });
    expect(at("/replies")).toEqual({ route: "reviews", tab: "published" });
    expect(at("/qa")).toEqual({ route: "reviews", tab: "qa" });
    expect(at("/reviews", "?tab=queue")).toEqual({ route: "reviews", tab: "queue" });
    expect(at("/reviews", "?tab=published")).toEqual({ route: "reviews", tab: "published" });
    expect(at("/reviews", "?tab=all")).toEqual({ route: "reviews", tab: "published" });
    expect(at("/reviews", "?tab=qa")).toEqual({ route: "reviews", tab: "qa" });
    expect(studioHref("reviews", { tab: "all" })).toBe("/reviews?tab=published");
    expect(studioHref("reviews", { tab: "queue" })).toBe("/reviews?tab=queue");
  });

  it("renames the Collect and Catalog menu items without moving them", () => {
    expect(STUDIO_ROUTES.collect).toMatchObject({ path: "/collect", label: "Requests" });
    expect(STUDIO_ROUTES.catalog).toMatchObject({ path: "/catalog", label: "Catalog and feeds" });
  });
});

describe("Needs review tab", () => {
  it("shows the live pending count and never fetches or renders a star rating", async () => {
    const sample = createSampleReviewsAdminClient();
    const pending = (await sample.getSetupStatus()).counts.pendingModeration;
    expect(pending).toBeGreaterThan(0);
    const listDecidedReviews = vi.fn(sample.listDecidedReviews.bind(sample));
    const view = showReviews({ ...sample, listDecidedReviews }, "queue");
    await settle();
    await settle();

    const pill = view.container.querySelector('[data-status-chip="queue"] [data-tab-count]');
    expect(pill?.getAttribute("data-tab-count")).toBe("queue");
    expect(pill?.textContent).toBe(pending.toLocaleString("en-US"));
    expect(pill?.className).toContain("tabular-nums");

    const panel = activePanel(view.container);
    expect(panel.querySelector("[data-queue-item]")).not.toBeNull();
    expect(panel.querySelector("[data-rating]")).toBeNull();
    expect(panel.querySelector(".lucide-star")).toBeNull();
    expect(panel.textContent).not.toMatch(/out of 5|[1-5]\.0\b/);
    expect(panel.textContent).not.toContain("FTC compliant");
    expect(panel.textContent).toContain("Star ratings stay hidden until you decide");
    expect(panel.textContent).toContain("Has a phone number");
    expect(panel.textContent).toContain("Has a link");
    // Rated data is never requested while the merchant moderates.
    expect(listDecidedReviews).not.toHaveBeenCalled();
  });

  it("hides the pill while the count is unknown and shows a zero count", async () => {
    const sample = createSampleReviewsAdminClient();
    const unknown = showReviews({ ...sample, getSetupStatus: never }, "queue");
    expect(unknown.container.querySelector("[data-tab-count]")).toBeNull();

    const status = await sample.getSetupStatus();
    const zero = showReviews(
      {
        ...sample,
        getSetupStatus: () =>
          Promise.resolve({ ...status, counts: { ...status.counts, pendingModeration: 0 } }),
      },
      "queue",
    );
    await settle();
    expect(zero.container.querySelector('[data-status-chip="queue"]')?.textContent).toBe(
      "Waiting0",
    );
    expect(zero.container.querySelector('[data-tab-count="queue"]')?.textContent).toBe("0");
  });

  it("offers All reviews from an empty queue", async () => {
    const runtime = runtimeFor({
      listProducts: async () => [],
      getModerationQueue: () => Promise.resolve([]),
      getModerationAlerts: () => Promise.resolve([]),
      getSetupStatus: never,
    });
    const view = mount(<QueueTab />, { runtime });
    mounted.push(view);
    await settle();
    expect(view.container.textContent).toContain("No reviews waiting");
    expect(view.container.textContent).not.toContain("View all reviews");
    click(view.container.querySelector<HTMLElement>('[data-status-chip="all"]')!);
    expect(runtime.setTab).toHaveBeenCalledWith("published");
  });
});

describe("All reviews tab", () => {
  it("defaults to a table with status filters and review totals", async () => {
    const sample = createSampleReviewsAdminClient();
    const view = showReviews(sample, null);
    await settle();
    await settle();

    const tab = view.container.querySelector('[data-status-chip="published"]');
    expect(tab?.textContent).toMatch(/^Published/);
    expect(tab?.querySelector('[data-tab-count="published"]')?.textContent).toMatch(/^[\d,]+$/);
    const panel = activePanel(view.container);
    expect(panel.querySelector("[data-reviews-summary]")).not.toBeNull();
    expect(
      [...panel.querySelectorAll("[data-status-chip]")].map((chip) => chip.firstChild?.textContent),
    ).toEqual(["Waiting", "All", "Published", "Rejected", "Hidden"]);
    expect(panel.querySelectorAll("tbody tr").length).toBeGreaterThan(0);
    expect(panel.querySelector("[data-review-card]")).toBeNull();
    click(byText(panel, "button", "Filter"));
    expect(document.querySelector('[data-view-toggle="table"]')?.getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(view.container.textContent).not.toMatch(/\bDecided\b|Unpublished/);
  });

  it("switches between cards and the compact table", async () => {
    const view = showReviews(createSampleReviewsAdminClient(), "published");
    await settle();
    const panel = () => activePanel(view.container);
    click(byText(panel(), "button", "Filter"));
    expect(document.querySelector("[data-card-preview]")).not.toBeNull();
    click(document.querySelector('[data-view-toggle="table"]') as HTMLElement);
    expect(panel().querySelector("[data-review-card]")).toBeNull();
    const headers = [...panel().querySelectorAll("th")].map((th) => th.textContent);
    expect(headers).toEqual([
      "Select all",
      "Rating",
      "Review",
      "Customer",
      "Product",
      "Status",
      "Date",
    ]);
    expect(panel().textContent).not.toMatch(/\bDecided\b|Unpublished/);
    click(document.querySelector('[data-view-toggle="cards"]') as HTMLElement);
    expect(panel().querySelector("[data-review-card]")).not.toBeNull();
  });

  it("sends a status chip back to the first page and clears every filter", async () => {
    const sample = createSampleReviewsAdminClient();
    const [first] = (await sample.listDecidedReviews({ limit: 1 })).items;
    const listDecidedReviews = vi.fn((options?: { limit?: number; offset?: number }) =>
      Promise.resolve({
        items: first ? [first] : [],
        total: 60,
        limit: options?.limit ?? 25,
        offset: options?.offset ?? 0,
      }),
    );
    const view = showReviews({ ...sample, listDecidedReviews }, "published");
    await settle();
    const button = (label: string) => byText<HTMLButtonElement>(view.container, "button", label);
    expect(listDecidedReviews).toHaveBeenLastCalledWith({ limit: 25, offset: 0 });
    expect(view.container.textContent).not.toContain("Clear filters");

    click(button("Show more"));
    await settle();
    expect(listDecidedReviews).toHaveBeenLastCalledWith({ limit: 25, offset: 25 });
    expect(button("Previous").disabled).toBe(false);

    click(view.container.querySelector('[data-status-chip="unpublished"]') as HTMLElement);
    await settle();
    expect(listDecidedReviews).toHaveBeenLastCalledWith({
      state: "unpublished",
      limit: 25,
      offset: 0,
    });
    expect(view.container.textContent).not.toContain("Previous");
    expect(view.container.querySelector("[data-active-filters]")?.textContent).toContain(
      "1 filter on",
    );

    const search = view.container.querySelector<HTMLInputElement>(
      'input[placeholder="Search reviews, titles or authors"]',
    );
    setValue(search as HTMLInputElement, "not submitted");
    click(button("Clear filters"));
    await settle();
    expect(listDecidedReviews).toHaveBeenLastCalledWith({ limit: 25, offset: 0 });
    expect(search?.value).toBe("");
    expect(view.container.querySelector("[data-active-filters]")).toBeNull();
  });

  it("opens the drawer in the reply box from a card's Reply button", async () => {
    const view = showReviews(createSampleReviewsAdminClient(), "published");
    await settle();
    click(byText(view.container, "button", "Filter"));
    click(byText(document.body, "button", "Cards"));
    click(byText(document.body, "button", "Done"));
    await settle();
    const replied = [...view.container.querySelectorAll<HTMLElement>("[data-review-card]")].find(
      (card) => /\d+ repl(y|ies)/.test(card.textContent ?? ""),
    );
    const card = replied ?? (view.container.querySelector("[data-review-card]") as HTMLElement);
    click(byText(card, "button", "Reply"));
    await settle();
    const drawer = document.body.querySelector("[data-review-drawer]");
    expect(drawer).not.toBeNull();
    const active = document.activeElement as HTMLElement | null;
    expect(active?.tagName).toBe("TEXTAREA");
    const label = drawer?.querySelector(`label[for="${active?.id}"]`);
    expect(label?.textContent).toBe("Reply");
    expect(drawer?.textContent).not.toMatch(/\bDecided\b|Unpublish/);
  });

  it("jumps to Needs review from the summary", async () => {
    const view = showReviews(createSampleReviewsAdminClient(), "published");
    await settle();
    await settle();
    click(byText(view.container, "button", "Review now"));
    expect(view.runtime.setTab).toHaveBeenCalledWith("queue");
  });

  it("shows - in every summary tile while counts load", () => {
    const view = showReviews({ listDecidedReviews: never, getSetupStatus: never }, "published");
    const tiles = [...view.container.querySelectorAll("[data-reviews-summary] [data-kpi]")];
    expect(tiles).toHaveLength(7);
    for (const tile of tiles) {
      expect(tile.getAttribute("data-unavailable")).toBe("true");
      expect(tile.textContent).not.toMatch(/\b0\b/);
    }
  });
});

const card: DecidedItem = {
  id: "rev-card-1",
  subjectKind: "product",
  productId: "gid://shopify/Product/8123",
  authorDisplayName: null,
  state: "unpublished",
  verifiedBuyer: true,
  affiliation: "none",
  incentiveDisclosed: true,
  submittedAt: new Date("2026-11-20T12:00:00Z"),
  revisionN: 1,
  rating: 5,
  title: "Fieldwork Goods tote holds up",
  body: `${"The canvas is thick and the stitching is even. ".repeat(10)}Final words here.`,
  decision: {
    id: "dec-card-1",
    kind: "unpublish",
    reason: null,
    at: new Date("2026-11-21T18:00:00Z"),
    actorRole: "lead",
  },
  replyCount: 2,
  mediaCount: 3,
  attributes: [
    { attributeKey: "fit", attributeLabel: "Fit", valueText: "True to size", numericScale: null },
  ],
  flags: [],
};

describe("review card", () => {
  it("shows rating, status, disclosures, metadata and reply actions", () => {
    const html = renderToStaticMarkup(<ReviewCard item={card} formatTime={() => "Nov 21, 2026"} />);
    expect(html).toContain('data-review-card="rev-card-1"');
    expect(html).toContain('data-decided-row="rev-card-1"');
    expect(html).toContain('data-rating="5"');
    expect(html).toMatch(/tabular-nums[^>]*>5\.0</);
    expect(html).toContain(">Hidden<");
    expect(html).toContain("Verified buyer");
    expect(html).toContain("Incentive disclosed");
    expect(html).toContain("Anonymous");
    expect(html).toContain("Product 8123");
    expect(html).toContain("Fit: True to size");
    expect(html).toContain("3 photos or videos");
    // Reply always adds a new reply, even when replies exist; editing lives in the drawer history.
    expect(html).toMatch(/>Reply<\/button>/);
    expect(html).not.toContain("Edit reply");
    expect(html).toContain("2 replies");
    expect(html).toContain("Details");
    expect(html).toContain("Nov 21, 2026");
    expect(html).not.toContain("font-mono");
  });

  it("collapses a long body behind Read full review", () => {
    const view = mount(<ReviewCard item={card} formatTime={() => "-"} />);
    mounted.push(view);
    const body = () => view.container.querySelector("[data-review-body]")?.textContent ?? "";
    expect(body()).not.toContain("Final words here.");
    expect(body().length).toBeLessThanOrEqual(321);
    click(byText(view.container, "button", "Read full review"));
    expect(body()).toContain("Final words here.");
    click(byText(view.container, "button", "Show less"));
    expect(body()).not.toContain("Final words here.");
  });

  it("opens the drawer from the card and keeps buttons from double-opening", () => {
    const onOpen = vi.fn();
    const onReply = vi.fn();
    const view = mount(
      <ReviewCard item={card} formatTime={() => "-"} onOpen={onOpen} onReply={onReply} />,
    );
    mounted.push(view);
    click(view.container.querySelector("[data-review-card]") as HTMLElement);
    expect(onOpen).toHaveBeenCalledTimes(1);
    click(byText(view.container, "button", "Reply"));
    expect(onReply).toHaveBeenCalledTimes(1);
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it("labels products without raw ids", () => {
    expect(productLabel(null)).toBe("Whole store");
    expect(productLabel("gid://shopify/Product/42")).toBe("Product 42");
    expect(productLabel("sku-ceramic-mug-12oz")).toBe("Unnamed product");
    expect(productLabel("sku-ceramic-mug-12oz", "Ceramic mug")).toBe("Ceramic mug");
  });
});

describe("Archway New v3 type rules in Studio", () => {
  it("never names Inter or Instrument Serif in Studio stylesheet", () => {
    const css = readFileSync(join(import.meta.dirname, "../src/studio/styles.css"), "utf8");
    expect(css.length).toBeGreaterThan(100);
    expect(css).not.toMatch(/Instrument Serif/i);
    expect(css).not.toMatch(/["'\s,]Inter["',;\s]/);
  });

  it("sets KPI numbers in tabular Instrument Sans, never mono", () => {
    const html = renderToStaticMarkup(<Kpi label="Needs review" value={4} />);
    expect(html).toMatch(/font-sans[^"]*tabular-nums[^>]*>4</);
    expect(html).not.toContain("font-mono");
  });
});

it("announces loading without empty column headings until the first page arrives", async () => {
  const { container } = showReviews({ listDecidedReviews: never }, "published");
  await settle();
  const panel = activePanel(container);
  expect(panel.querySelector('[role="status"]')?.textContent).toContain("Loading reviews");
  expect(panel.querySelector("thead")).toBeNull();
  const loaded = showReviews(createSampleReviewsAdminClient(), "published");
  await settle();
  for (const label of ["Rating", "Review", "Customer", "Product", "Status", "Date"])
    expect(activePanel(loaded.container).textContent).toContain(label);
  expect(panel.textContent).not.toContain("No reviews yet");
});

it("opens a reply from the card preview and closes the filter panel", async () => {
  const view = showReviews(createSampleReviewsAdminClient(), "published");
  await settle();
  click(byText(activePanel(view.container), "button", "Filter"));
  click(byText(document.querySelector<HTMLElement>("[data-card-preview]")!, "button", "Reply"));
  await settle();
  expect(document.querySelector("[data-card-preview]")).toBeNull();
  expect(document.querySelector("[data-review-drawer] textarea")).not.toBeNull();
});

it("opens a selected review without applying a decision", async () => {
  const { container } = showReviews(createSampleReviewsAdminClient(), "published");
  await settle();
  const box = container.querySelector('tbody [role="checkbox"]');
  expect(box).toBeTruthy();
  click(box as HTMLElement);
  click(byText(container, "button", "Open review"));
  await settle();
  expect(document.querySelector("[data-review-drawer]")).not.toBeNull();
});
