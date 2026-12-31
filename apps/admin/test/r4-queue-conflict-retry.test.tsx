// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModerationItem } from "../../../src/domain/views.ts";
import { ReviewsAdminApiError, type ReviewsAdminClient } from "../src/client.ts";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import { QueueTab } from "../src/studio/views/reviews/QueueTab.tsx";
import { byText, click, mount, selectValue, setValue, settle } from "./dom-harness.tsx";

const sample = createSampleReviewsAdminClient({ now: () => new Date("2026-12-01T12:00:00Z") });

const mounted: { unmount: () => void }[] = [];
afterEach(() => {
  for (const view of mounted.splice(0)) view.unmount();
});

const withRevision = (item: ModerationItem, n: number): ModerationItem => ({
  ...item,
  review: { ...item.review, pending: { ...item.review.pending, n } },
});

async function firstItem(): Promise<ModerationItem> {
  const [item] = await sample.getModerationQueue();
  if (!item) throw new Error("sample queue is empty");
  return item;
}

async function openRejectConflict(getModerationItem: ReviewsAdminClient["getModerationItem"]) {
  const item = await firstItem();
  const decideReview = vi.fn(async () => {
    throw new ReviewsAdminApiError(409, "stale_revision", "Revision changed");
  });
  const view = mount(<QueueTab />, {
    client: {
      ...sample,
      getModerationQueue: async () => [item],
      getModerationItem,
      decideReview,
    },
  });
  mounted.push(view);
  await settle();
  const card = view.container.querySelector(`[data-queue-item="${item.review.id}"]`);
  if (!card) throw new Error("queue item missing");
  click(byText(card as HTMLElement, "button", "Reject"));
  const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]');
  if (!dialog) throw new Error("evidence dialog did not open");
  selectValue(dialog.querySelector("select") as HTMLSelectElement, "fake");
  selectValue(dialog.querySelectorAll("select")[1] as HTMLSelectElement, "note");
  setValue(
    dialog.querySelector("textarea") as HTMLTextAreaElement,
    "The same text was posted on several other products.",
  );
  click(byText(dialog, "button", "Reject review"));
  await settle();
  return { item, view, decideReview };
}

const dialog = () => document.body.querySelector<HTMLElement>('[role="dialog"]');
const dialogOpen = () => document.body.textContent?.includes("Reject this review") ?? false;
const banner = (container: HTMLElement) => container.querySelector("[data-pin-error]");
const conflictAlert = () => dialog()?.querySelector<HTMLElement>("[data-conflict-error]") ?? null;
const retryInDialog = () => byText(conflictAlert() as HTMLElement, "button", "Try again");

describe("P2-5 Conflict Retry reconciles a review that was never pinned", () => {
  it("offers Retry inside the open dialog, not behind it", async () => {
    const getModerationItem = vi.fn().mockRejectedValue(new Error("offline"));
    const { view } = await openRejectConflict(getModerationItem);
    expect(conflictAlert()?.getAttribute("role")).toBe("alert");
    expect(dialog()?.contains(retryInDialog())).toBe(true);
    expect(banner(view.container)).toBeNull();
    expect(dialog()?.querySelector("textarea")?.value).toBe(
      "The same text was posted on several other products.",
    );
  });

  it("fetches the review again and closes the stale dialog once its revision changed", async () => {
    const getModerationItem = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(withRevision(await firstItem(), 2));
    const { item, view, decideReview } = await openRejectConflict(getModerationItem);
    expect(decideReview).toHaveBeenCalledOnce();
    expect(getModerationItem).toHaveBeenCalledTimes(1);
    expect(getModerationItem).toHaveBeenLastCalledWith(item.review.id);
    expect(dialogOpen()).toBe(true);

    click(retryInDialog());
    await settle();

    expect(getModerationItem).toHaveBeenCalledTimes(2);
    expect(getModerationItem).toHaveBeenLastCalledWith(item.review.id);
    expect(dialogOpen()).toBe(false);
    expect(banner(view.container)).toBeNull();
  });

  it("closes the stale dialog when the retry finds the review gone", async () => {
    const getModerationItem = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockRejectedValueOnce(new ReviewsAdminApiError(404, "not_found", "Gone"));
    const { view } = await openRejectConflict(getModerationItem);
    click(retryInDialog());
    await settle();
    expect(getModerationItem).toHaveBeenCalledTimes(2);
    expect(dialogOpen()).toBe(false);
    expect(banner(view.container)).toBeNull();
  });

  it("keeps the retryable alert and the dialog while the review still cannot be loaded", async () => {
    const getModerationItem = vi.fn().mockRejectedValue(new Error("offline"));
    await openRejectConflict(getModerationItem);
    click(retryInDialog());
    await settle();
    expect(getModerationItem).toHaveBeenCalledTimes(2);
    expect(conflictAlert()).not.toBeNull();
    expect(dialogOpen()).toBe(true);
  });

  it("keeps the dialog when the retry shows the same revision is still pending", async () => {
    const getModerationItem = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(await firstItem());
    await openRejectConflict(getModerationItem);
    click(retryInDialog());
    await settle();
    expect(getModerationItem).toHaveBeenCalledTimes(2);
    expect(conflictAlert()).toBeNull();
    expect(dialogOpen()).toBe(true);
  });

  it("moves Retry to the queue once the merchant cancels the dialog", async () => {
    const getModerationItem = vi.fn().mockRejectedValue(new Error("offline"));
    const { view } = await openRejectConflict(getModerationItem);
    click(byText(dialog() as HTMLElement, "button", "Cancel"));
    await settle();
    expect(dialogOpen()).toBe(false);
    click(byText(banner(view.container) as HTMLElement, "button", "Try again"));
    await settle();
    expect(getModerationItem).toHaveBeenCalledTimes(2);
  });
});
