// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModerationItem } from "../../../src/domain/views.ts";
import { ReviewsAdminApiError, type ReviewsAdminClient } from "../src/client.ts";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import { DecidedTab } from "../src/studio/views/reviews/DecidedTab.tsx";
import { QueueTab } from "../src/studio/views/reviews/QueueTab.tsx";
import { byText, click, deferred, mount, selectValue, setValue, settle } from "./dom-harness.tsx";
import { setupStatus } from "./setup-fixture.ts";

const sample = createSampleReviewsAdminClient({ now: () => new Date("2026-12-01T12:00:00Z") });

const mounted: { unmount: () => void }[] = [];
afterEach(() => {
  for (const view of mounted.splice(0)) view.unmount();
});

type Decided = Awaited<ReturnType<ReviewsAdminClient["decideReview"]>>;

const withRevision = (item: ModerationItem, n: number): ModerationItem => ({
  ...item,
  review: { ...item.review, pending: { ...item.review.pending, n } },
});

async function twoItems(): Promise<[ModerationItem, ModerationItem]> {
  const [a, b] = await sample.getModerationQueue();
  if (!a || !b) throw new Error("sample queue needs two reviews");
  return [a, b];
}

const dialog = () => document.body.querySelector<HTMLElement>('[role="dialog"]');
const conflictAlert = () => dialog()?.querySelector<HTMLElement>("[data-conflict-error]") ?? null;
const submitButton = () =>
  byText<HTMLButtonElement>(dialog() as HTMLElement, "button", /Reject review|Saving…/);

function fillNote(note: string) {
  const open = dialog() as HTMLElement;
  selectValue(open.querySelector("select") as HTMLSelectElement, "fake");
  selectValue(open.querySelectorAll("select")[1] as HTMLSelectElement, "note");
  setValue(open.querySelector("textarea") as HTMLTextAreaElement, note);
}

async function mountQueue(items: readonly ModerationItem[], client: Partial<ReviewsAdminClient>) {
  const view = mount(<QueueTab />, {
    client: { ...sample, getModerationQueue: async () => [...items], ...client },
  });
  mounted.push(view);
  await settle();
  const card = (id: string) =>
    view.container.querySelector<HTMLElement>(`[data-queue-item="${id}"]`) as HTMLElement;
  const button = (id: string, label: string) =>
    byText<HTMLButtonElement>(card(id), "button", label);
  return { view, card, button };
}

describe("a review that the old app held back", () => {
  it("says so on its card, and that only a person puts it on the store", async () => {
    const [a, b] = await twoItems();
    const { card } = await mountQueue(
      [a, { ...b, published: null, review: { ...b.review, heldBackAs: "rejected" } }],
      {},
    );
    expect(card(b.review.id).textContent).toContain("Rejected in the old app");
    expect(card(b.review.id).textContent).toContain(
      "stays off your store until someone publishes it",
    );
    expect(card(a.review.id).textContent).not.toContain("old app");
  });
});

describe("a queue with more reviews than the API sends", () => {
  it.each([
    [200, 1250, "1,250 waiting", true],
    [200, 200, "200 waiting", false],
    [3, 1250, "3 waiting", false],
  ])("with %i of %i says %s", async (sent, waiting, badge, more) => {
    const [a] = await twoItems();
    const items = Array.from({ length: sent }, (_, i) => ({
      ...a,
      review: { ...a.review, id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}` },
    }));
    const { view } = await mountQueue(items, {
      getSetupStatus: async () =>
        setupStatus({ counts: { ...setupStatus().counts, pendingModeration: waiting } }),
    });
    expect(view.container.textContent).toContain(badge);
    const hint = "These are the first 200. The rest follow as you decide.";
    expect(view.container.textContent?.includes(hint)).toBe(more);
  });

  it.each([
    ["is loading", () => new Promise<never>(() => {})],
    ["failed", () => Promise.reject(new Error("offline"))],
  ])("does not call 200 the whole number while the count %s", async (_, getSetupStatus) => {
    const [a] = await twoItems();
    const items = Array.from({ length: 200 }, (_, i) => ({
      ...a,
      review: { ...a.review, id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}` },
    }));
    const { view } = await mountQueue(items, { getSetupStatus });
    expect(view.container.textContent).toContain("200+ waiting");
    expect(view.container.textContent).toContain("These are the first 200.");
  });
});

const NOTE = "The same text was posted on several other products.";
const REPLACEMENT = "This one reads like a paid placement from a reseller.";

describe("P2-07 a failed conflict reconciliation never leaves Retry stuck", () => {
  const failures: readonly [string, () => ReviewsAdminClient["getModerationItem"]][] = [
    [
      "an invalid_response rejection",
      () => vi.fn().mockRejectedValueOnce(new ReviewsAdminApiError(200, "invalid_response", "Bad")),
    ],
    [
      "a malformed review that throws a TypeError",
      () => vi.fn().mockResolvedValueOnce({} as ModerationItem),
    ],
  ];

  it.each(failures)("clears the busy state after %s and Retry works", async (_, failing) => {
    const [a] = await twoItems();
    const getModerationItem = vi.mocked(failing()).mockResolvedValueOnce(withRevision(a, 2));
    const decideReview = vi.fn(async () => {
      throw new ReviewsAdminApiError(409, "stale_revision", "Revision changed");
    });
    const { button } = await mountQueue([a], { getModerationItem, decideReview });

    click(button(a.review.id, "Reject"));
    expect(dialog()?.textContent).toContain(
      "The review stays hidden and the buyer is not emailed.",
    );
    fillNote(NOTE);
    click(submitButton());
    await settle();

    const retry = byText<HTMLButtonElement>(conflictAlert() as HTMLElement, "button", "Try again");
    expect(retry.closest("form")).not.toBeNull();
    expect(retry.type).toBe("button");
    expect(retry.disabled).toBe(false);
    click(retry);
    await settle();

    expect(getModerationItem).toHaveBeenCalledTimes(2);
    expect(dialog()).toBeNull();
  });
});

describe("P2-08 pending decisions are tracked per review and per evidence session", () => {
  it("keeps A busy until A settles, even when B publishes first", async () => {
    const [a, b] = await twoItems();
    const gates = new Map([
      [a.review.id, deferred<Decided>()],
      [b.review.id, deferred<Decided>()],
    ]);
    const decideReview = vi.fn(
      (reviewId: string) => (gates.get(reviewId) as { promise: Promise<Decided> }).promise,
    );
    const { button } = await mountQueue([a, b], { decideReview });

    click(button(a.review.id, "Publish"));
    click(button(b.review.id, "Publish"));
    expect(decideReview).toHaveBeenCalledTimes(2);
    expect(button(a.review.id, "Publish").disabled).toBe(true);
    expect(button(b.review.id, "Publish").disabled).toBe(true);

    gates.get(b.review.id)?.resolve({} as Decided);
    await settle();
    expect(button(a.review.id, "Publish").disabled).toBe(true);
    expect(button(a.review.id, "Reject").disabled).toBe(true);
    expect(button(b.review.id, "Publish").disabled).toBe(false);

    gates.get(a.review.id)?.resolve({} as Decided);
    await settle();
    expect(button(a.review.id, "Publish").disabled).toBe(false);
  });

  it("does not carry a canceled rejection's Saving state into another review's dialog", async () => {
    const [a, b] = await twoItems();
    const gate = deferred<Decided>();
    const decideReview = vi.fn().mockReturnValueOnce(gate.promise).mockResolvedValueOnce({});
    const { button } = await mountQueue([a, b], { decideReview });

    click(button(a.review.id, "Reject"));
    fillNote(NOTE);
    click(submitButton());
    expect(submitButton().textContent).toBe("Saving…");
    click(byText(dialog() as HTMLElement, "button", "Cancel"));
    await settle();

    click(button(b.review.id, "Reject"));
    fillNote(REPLACEMENT);
    expect(submitButton().textContent).toBe("Reject review");
    expect(submitButton().disabled).toBe(false);
    click(submitButton());
    await settle();

    expect(decideReview).toHaveBeenCalledTimes(2);
    expect(decideReview).toHaveBeenLastCalledWith(b.review.id, expect.anything());
    expect(dialog()).toBeNull();
    gate.resolve({} as Decided);
    await settle();
  });
});

const RECONCILE_OUTCOMES: readonly [string, (a: ModerationItem) => Promise<ModerationItem>][] = [
  ["a changed revision", async (a) => withRevision(a, 2)],
  [
    "a 404",
    async () => {
      throw new ReviewsAdminApiError(404, "not_found", "Gone");
    },
  ],
];

describe("P2-09 a stale reconciliation never closes a replacement evidence session", () => {
  it.each(RECONCILE_OUTCOMES)(
    "keeps the reopened dialog and its draft after %s",
    async (_, outcome) => {
      const [a] = await twoItems();
      const reload = deferred<void>();
      const getModerationItem = vi.fn(async () => {
        await reload.promise;
        return outcome(a);
      });
      const decideReview = vi.fn(async () => {
        throw new ReviewsAdminApiError(409, "stale_revision", "Revision changed");
      });
      const { button } = await mountQueue([a], { getModerationItem, decideReview });

      click(button(a.review.id, "Reject"));
      fillNote(NOTE);
      click(submitButton());
      await settle();
      expect(getModerationItem).toHaveBeenCalledOnce();

      click(byText(dialog() as HTMLElement, "button", "Cancel"));
      await settle();
      click(button(a.review.id, "Reject"));
      fillNote(REPLACEMENT);

      reload.resolve();
      await settle();

      expect(dialog()).not.toBeNull();
      expect(dialog()?.querySelector("textarea")?.value).toBe(REPLACEMENT);
    },
  );
});

describe.each(["restore", "reject"] as const)(
  "R7 P2-08 a media %s conflict never touches a rejection draft opened after it",
  (action) => {
    it.each(RECONCILE_OUTCOMES)(
      "keeps the dialog and its draft when reconciliation would see %s",
      async (_, outcome) => {
        const queued = (await sample.getModerationQueue()).find(
          (item) => (item.review.media ?? []).length > 0,
        );
        const [media] = queued?.review.media ?? [];
        if (!queued || !media) throw new Error("sample queue needs a review with media");
        const a: ModerationItem = {
          ...queued,
          review: {
            ...queued.review,
            media: [{ ...media, status: action === "restore" ? "rejected" : "pending" }],
          },
        };
        const mediaGate = deferred<never>();
        const moderateReviewMedia = vi.fn(() => mediaGate.promise);
        const getModerationItem = vi.fn(async () => outcome(a));
        const getModerationQueue = vi.fn(async () => [a]);
        const { button } = await mountQueue([a], {
          moderateReviewMedia,
          getModerationItem,
          getModerationQueue,
        });

        click(button(a.review.id, action === "restore" ? "Restore media" : "Reject media"));
        expect(moderateReviewMedia).toHaveBeenCalledWith(a.review.id, media.id, action);
        click(button(a.review.id, "Reject"));
        fillNote(NOTE);

        mediaGate.reject(new ReviewsAdminApiError(409, "stale_revision", "Revision changed"));
        await settle();

        expect(getModerationQueue).toHaveBeenCalledTimes(2);
        expect(dialog()).not.toBeNull();
        expect(conflictAlert()).toBeNull();
        expect(dialog()?.querySelector("textarea")?.value).toBe(NOTE);
        expect(submitButton().disabled).toBe(false);
      },
    );
  },
);

describe("P2-07 a rejected decided load shows the retryable error state", () => {
  it("renders Try again instead of throwing, and Try again loads the page", async () => {
    const page = await sample.listDecidedReviews({ limit: 100 });
    const listDecidedReviews = vi
      .fn()
      .mockRejectedValueOnce(new ReviewsAdminApiError(200, "invalid_response", "Bad"))
      .mockResolvedValueOnce(page);
    const view = mount(<DecidedTab />, { client: { ...sample, listDecidedReviews } });
    mounted.push(view);
    await settle();

    click(byText(view.container, "button", "Try again"));
    await settle();

    expect(listDecidedReviews).toHaveBeenCalledTimes(2);
    expect(view.container.querySelectorAll("[data-decided-row]").length).toBe(page.items.length);
  });
});

const withId = (item: ModerationItem, id: string): ModerationItem => ({
  ...item,
  review: { ...item.review, id },
});

describe("P2-03 uppercase alert UUIDs match lowercase queue reviews", () => {
  const LOWER = "7f3c2a9e-5b1d-4c8e-9a6f-0d2e4b6c8a11";
  const UPPER = LOWER.toUpperCase();
  const alert = async () => {
    const [row] = await sample.getModerationAlerts({});
    if (!row) throw new Error("sample alerts needs a row");
    return { ...row, reviewId: UPPER };
  };
  const cardsFor = (root: ParentNode) =>
    [...root.querySelectorAll<HTMLElement>("[data-queue-item]")].filter(
      (el) => el.dataset.queueItem?.toLowerCase() === LOWER,
    );

  it("filters to overdue decisions and restores the queue", async () => {
    const [a, b] = await twoItems();
    const { view } = await mountQueue([withId(a, LOWER), b], {
      getModerationAlerts: async () => [{ ...(await alert()), active: true, kind: "decision_sla" }],
    });
    expect(view.container.textContent).toContain("1 decision is overdue");
    expect(view.container.textContent).toContain(
      a.review.authorDisplayName + "’s deadline passed.",
    );
    click(byText(view.container, "button", "Show overdue"));
    expect(view.container.querySelectorAll("[data-queue-item]")).toHaveLength(1);
    expect(cardsFor(view.container)).toHaveLength(1);
    click(byText(view.container, "button", "Show all"));
    expect(view.container.querySelectorAll("[data-queue-item]")).toHaveLength(2);
  });
  it("highlights the queued review once and scrolls to its canonical id", async () => {
    const [a, b] = await twoItems();
    const scrolled: string[] = [];
    const scrollIntoView = vi.fn(function (this: HTMLElement) {
      scrolled.push(this.id);
    });
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: scrollIntoView,
    });
    const getModerationItem = vi.fn(async () => withId(a, LOWER));
    const { view } = await mountQueue([withId(a, LOWER), b], {
      getModerationItem,
      getModerationAlerts: async () => [await alert()],
    });

    click(byText(view.container, "button", "Inspect review"));
    await settle();

    const cards = cardsFor(view.container);
    expect(cards).toHaveLength(1);
    expect(cards[0]?.dataset.queueItem).toBe(LOWER);
    expect(cards[0]?.dataset.highlighted).toBe("true");
    expect(getModerationItem).not.toHaveBeenCalled();
    expect(scrolled).toEqual([`queue-item-${LOWER}`]);
  });

  it("shows a pinned lowercase review once when the refreshed queue lists it in uppercase", async () => {
    const [a, b] = await twoItems();
    const getModerationQueue = vi
      .fn<ReviewsAdminClient["getModerationQueue"]>()
      .mockResolvedValueOnce([b])
      .mockResolvedValue([withId(a, UPPER), b]);
    const { view } = await mountQueue([b], {
      getModerationQueue,
      getModerationItem: async () => withId(a, LOWER),
      getModerationAlerts: async () => [await alert()],
    });

    click(byText(view.container, "button", "Inspect review"));
    await settle();

    expect(getModerationQueue).toHaveBeenCalledTimes(2);
    const cards = cardsFor(view.container);
    expect(cards).toHaveLength(1);
    expect(cards[0]?.dataset.highlighted).toBe("true");
  });
});
