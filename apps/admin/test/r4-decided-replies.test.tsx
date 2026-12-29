// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { ReviewsAdminApiError } from "../src/client.ts";
import type { AdminReviewReplyPage, ReviewsAdminClient } from "../src/client.ts";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import { DecidedTab } from "../src/studio/views/reviews/DecidedTab.tsx";
import { REPLIES_PAGE_SIZE, ReplyComposer } from "../src/studio/views/reviews/DrawerSections.tsx";
import { byText, click, mount, settle } from "./dom-harness.tsx";

const sample = createSampleReviewsAdminClient({ now: () => new Date("2026-12-01T12:00:00Z") });

const mounted: { unmount: () => void }[] = [];
afterEach(() => {
  for (const view of mounted.splice(0)) view.unmount();
});

function show(...args: Parameters<typeof mount>) {
  const view = mount(...args);
  mounted.push(view);
  return view;
}

it("gates a denied review list before showing filters", async () => {
  const { container } = show(<DecidedTab />, {
    client: {
      ...sample,
      listDecidedReviews: async () => {
        throw new ReviewsAdminApiError(403, "actor_not_allowed", "Denied");
      },
    },
  });
  await settle();
  expect(container.textContent).toContain("You do not have access to Reviews");
  expect(container.textContent).toContain("Ask a store admin to check your Reviews access.");
  expect(container.textContent).not.toMatch(/make this change|Published/);
  expect(byText(container, "button", "Try again")).toBeTruthy();
});
const reply = (n: number): AdminReviewReplyPage["items"][number] => ({
  id: `reply-${n}`,
  body: `Reply number ${n}`,
  shownOnSite: true,
  emailed: false,
  createdAt: new Date("2026-11-30T12:00:00Z"),
});

const repliesOf = (total: number, cut = Infinity) =>
  vi.fn(async (_id: string, page: { limit?: number; offset?: number } = {}) => {
    const offset = page.offset ?? 0;
    const asked = page.limit ?? REPLIES_PAGE_SIZE;
    const items = Array.from(
      { length: Math.max(0, Math.min(asked, cut, total - offset)) },
      (_, i) => reply(offset + i + 1),
    );
    return { items, total, limit: items.length < asked ? Math.min(asked, cut) : asked, offset };
  });

async function drawerItem(replyCount: number) {
  const page = await sample.listDecidedReviews({ state: "published", limit: 100 });
  const item = page.items[0];
  if (!item) throw new Error("sample has no published review");
  return { ...item, replyCount };
}

describe("P2-11 the drawer pages replies through listReviewReplies", () => {
  it("shows the count and pages with Previous and Next", async () => {
    const listReviewReplies = repliesOf(45);
    const item = await drawerItem(45);
    const { container } = show(<ReplyComposer item={item} />, {
      client: { ...sample, listReviewReplies },
    });
    await settle();
    expect(container.textContent).toContain("45 replies");
    expect(container.textContent).toContain("Reply number 1");
    expect(container.textContent).not.toContain("Reply number 21");
    expect(listReviewReplies).toHaveBeenLastCalledWith(item.id, {
      limit: REPLIES_PAGE_SIZE,
      offset: 0,
    });

    click(byText(container, "button", "Next"));
    await settle();
    expect(listReviewReplies).toHaveBeenLastCalledWith(item.id, {
      limit: REPLIES_PAGE_SIZE,
      offset: 20,
    });
    expect(container.textContent).toContain("Reply number 21");
    expect(container.textContent).not.toContain("Reply number 1 ");

    click(byText(container, "button", "Previous"));
    await settle();
    expect(listReviewReplies).toHaveBeenLastCalledWith(item.id, {
      limit: REPLIES_PAGE_SIZE,
      offset: 0,
    });
  });

  it("advances by the returned limit when the server cut the page short", async () => {
    const listReviewReplies = repliesOf(45, 7);
    const item = await drawerItem(45);
    const { container } = show(<ReplyComposer item={item} />, {
      client: { ...sample, listReviewReplies },
    });
    await settle();
    click(byText(container, "button", "Next"));
    await settle();
    expect(listReviewReplies).toHaveBeenLastCalledWith(item.id, {
      limit: REPLIES_PAGE_SIZE,
      offset: 7,
    });
    expect(container.textContent).toContain("Reply number 8");
  });

  it("keeps Previous and Back to page 1 when a later reply page fails", async () => {
    const ok = repliesOf(45);
    const listReviewReplies = vi.fn(async (id: string, page: { offset?: number } = {}) => {
      if ((page.offset ?? 0) > 0) throw new Error("offline");
      return ok(id, page);
    });
    const item = await drawerItem(45);
    const { container } = show(<ReplyComposer item={item} />, {
      client: { ...sample, listReviewReplies },
    });
    await settle();
    click(byText(container, "button", "Next"));
    await settle();
    expect(container.querySelector("[data-offset-recovery]")).not.toBeNull();
    click(byText(container, "button", "Back to page 1"));
    await settle();
    expect(container.textContent).toContain("Reply number 1");
  });

  it.each([false, true])(
    "steps Previous back through shortened reply pages (failure at 14: %s)",
    async (failAt14) => {
      const short = repliesOf(45, 7);
      const listReviewReplies = vi.fn(async (id: string, page: { offset?: number } = {}) => {
        if (failAt14 && page.offset === 14) throw new Error("offline");
        return short(id, page);
      });
      const item = await drawerItem(45);
      const { container } = show(<ReplyComposer item={item} />, {
        client: { ...sample, listReviewReplies },
      });
      const lastOffset = () => listReviewReplies.mock.lastCall?.[1]?.offset;
      await settle();
      click(byText(container, "button", "Next"));
      await settle();
      click(byText(container, "button", "Next"));
      await settle();
      expect(lastOffset()).toBe(14);
      expect(container.querySelector("[data-offset-recovery]") !== null).toBe(failAt14);
      click(byText(container, "button", "Previous"));
      await settle();
      expect(lastOffset()).toBe(7);
      click(byText(container, "button", "Previous"));
      await settle();
      expect(lastOffset()).toBe(0);
    },
  );

  it("does not request replies for a review without any", async () => {
    const listReviewReplies = repliesOf(0);
    const item = await drawerItem(0);
    show(<ReplyComposer item={item} />, { client: { ...sample, listReviewReplies } });
    await settle();
    expect(listReviewReplies).not.toHaveBeenCalled();
  });
});

describe("P2-11 Decided tab pagination", () => {
  type Page = Awaited<ReturnType<ReviewsAdminClient["listDecidedReviews"]>>;

  it("keeps Previous and Back to page 1 when a later page fails to load", async () => {
    const full = await sample.listDecidedReviews({ limit: 10 });
    const listDecidedReviews = vi.fn(async (options: { offset?: number } = {}): Promise<Page> => {
      if ((options.offset ?? 0) > 0) throw new Error("offline");
      return full;
    });
    const { container } = show(<DecidedTab />, { client: { ...sample, listDecidedReviews } });
    await settle();
    click(byText(container, "button", "Show more"));
    await settle();
    expect(listDecidedReviews).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 10 }));
    expect(container.querySelector("[role=alert]")).not.toBeNull();
    byText(container, "button", "Previous");
    click(byText(container, "button", "Back to page 1"));
    await settle();
    expect(listDecidedReviews).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 0 }));
    expect(container.querySelector("[data-offset-recovery]")).toBeNull();
  });

  it("steps Previous back one page from a failed page", async () => {
    const full = await sample.listDecidedReviews({ limit: 10 });
    const listDecidedReviews = vi.fn(async (options: { offset?: number } = {}): Promise<Page> => {
      if ((options.offset ?? 0) > 0) throw new Error("offline");
      return full;
    });
    const { container } = show(<DecidedTab />, { client: { ...sample, listDecidedReviews } });
    await settle();
    click(byText(container, "button", "Show more"));
    await settle();
    click(byText(container, "button", "Previous"));
    await settle();
    expect(listDecidedReviews).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 0 }));
  });

  it("advances by the returned limit when the server cut the page short", async () => {
    const full = await sample.listDecidedReviews({ limit: 10 });
    const cut: Page = { ...full, items: full.items.slice(0, 4), limit: 4, offset: 0 };
    const listDecidedReviews = vi.fn(async (): Promise<Page> => cut);
    const { container } = show(<DecidedTab />, { client: { ...sample, listDecidedReviews } });
    await settle();
    click(byText(container, "button", "Show more"));
    await settle();
    expect(listDecidedReviews).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 4 }));
  });

  it.each([false, true])(
    "steps Previous back through shortened pages (failure at 14: %s)",
    async (failAt14) => {
      const full = await sample.listDecidedReviews({ limit: 10 });
      const listDecidedReviews = vi.fn(async (options: { offset?: number } = {}) => {
        const offset = options.offset ?? 0;
        if (failAt14 && offset === 14) throw new Error("offline");
        return { ...full, items: full.items.slice(0, 7), total: 30, limit: 7, offset };
      });
      const { container } = show(<DecidedTab />, { client: { ...sample, listDecidedReviews } });
      const lastOffset = () => listDecidedReviews.mock.lastCall?.[0]?.offset;
      await settle();
      click(byText(container, "button", "Show more"));
      await settle();
      click(byText(container, "button", "Show more"));
      await settle();
      expect(lastOffset()).toBe(14);
      expect(container.querySelector("[data-offset-recovery]") !== null).toBe(failAt14);
      click(byText(container, "button", "Previous"));
      await settle();
      expect(lastOffset()).toBe(7);
      click(byText(container, "button", "Previous"));
      await settle();
      expect(lastOffset()).toBe(0);
    },
  );

  it("lists decided reviews from replyCount alone", async () => {
    const full = await sample.listDecidedReviews({ limit: 10 });
    for (const item of full.items) expect(item).not.toHaveProperty("replies");
    expect(full.items.some((item) => item.replyCount > 0)).toBe(true);
  });
});
