// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModerationItem } from "../../../src/domain/views.ts";
import type {
  AdminBulkDecideInput,
  AdminBulkDecideResult,
  ReviewsAdminClient,
} from "../src/client.ts";
import { ReviewsAdminApiError } from "../src/client.ts";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import { TenantContext } from "../src/studio/runtime.tsx";
import { QueueTab } from "../src/studio/views/reviews/QueueTab.tsx";
import { byText, click, deferred, mount, selectValue, settle } from "./dom-harness.tsx";

const sample = createSampleReviewsAdminClient({ now: () => new Date("2026-12-01T12:00:00Z") });

const mounted: { unmount: () => void }[] = [];
afterEach(() => {
  for (const view of mounted.splice(0)) view.unmount();
});

const withRevision = (item: ModerationItem, n: number): ModerationItem => ({
  ...item,
  review: { ...item.review, pending: { ...item.review.pending, n } },
});

async function queueOf(count: number): Promise<ModerationItem[]> {
  const [first] = await sample.getModerationQueue();
  if (!first) throw new Error("sample queue is empty");
  return Array.from({ length: count }, (_, i) => ({
    ...first,
    review: { ...first.review, id: `rev-bulk-${i + 1}`, authorDisplayName: `Buyer ${i + 1}` },
  }));
}

async function mountQueue(items: readonly ModerationItem[], client: Partial<ReviewsAdminClient>) {
  const view = mount(<QueueTab />, {
    client: { ...sample, getModerationQueue: async () => [...items], ...client },
  });
  mounted.push(view);
  await settle();
  const rowBox = (id: string) =>
    view.container.querySelector<HTMLElement>(
      `[data-queue-item="${id}"] [role="checkbox"]`,
    ) as HTMLElement;
  const allBox = () =>
    view.container.querySelector<HTMLElement>('[data-bulk-bar] [role="checkbox"]') as HTMLElement;
  const barButton = (label: RegExp) =>
    [...view.container.querySelectorAll<HTMLButtonElement>("[data-bulk-bar] button")].find(
      (button) => label.test(button.textContent ?? ""),
    ) ?? null;
  return { view, rowBox, allBox, barButton };
}

const dialog = () => document.body.querySelector<HTMLElement>('[role="dialog"]');

const outcome = (
  succeeded: readonly string[],
  failed: readonly { reviewId: string; message: string }[],
): AdminBulkDecideResult =>
  ({
    succeeded: succeeded.map((reviewId) => ({ reviewId, decision: { reviewId } })),
    failed: failed.map((failure) => ({ ...failure, code: "stale_revision" })),
  }) as unknown as AdminBulkDecideResult;

const queueForTenant = (tenantId: string) => (
  <TenantContext
    value={{
      state: "verified",
      tenantId,
      store: { name: tenantId, domain: `${tenantId}.example.com`, timezone: null },
    }}
  >
    <QueueTab />
  </TenantContext>
);

describe("W0d bulk moderation: selection", () => {
  it("never displays the previous store's rows or alerts while the next store loads or fails", async () => {
    const queue = deferred<Awaited<ReturnType<ReviewsAdminClient["getModerationQueue"]>>>();
    const alerts = deferred<Awaited<ReturnType<ReviewsAdminClient["getModerationAlerts"]>>>();
    const view = mount(queueForTenant("A"), {
      client: {
        ...sample,
        getModerationQueue: vi
          .fn()
          .mockResolvedValueOnce(await queueOf(1))
          .mockReturnValue(queue.promise),
        getModerationAlerts: vi
          .fn()
          .mockResolvedValueOnce(await sample.getModerationAlerts({ activeOnly: true }))
          .mockReturnValue(alerts.promise),
      },
    });
    mounted.push(view);
    await settle();
    expect(view.container.textContent).toContain("Buyer 1");
    expect(view.container.querySelector("[data-alert-kind]")).not.toBeNull();
    view.rerender(queueForTenant("B"));
    await settle();
    const checkEmpty = () => {
      expect(view.container.textContent).not.toContain("Buyer 1");
      expect(view.container.querySelector("[data-queue-item]")).toBeNull();
      expect(view.container.querySelector("[data-alert-kind]")).toBeNull();
      expect(view.container.querySelector("[data-bulk-bar]")).toBeNull();
    };
    checkEmpty();
    queue.reject(new Error("Offline"));
    alerts.reject(new Error("Offline"));
    await settle();
    checkEmpty();
  });
  it("never carries a selection or an unconfirmed retry to another authenticated store", async () => {
    const items = await queueOf(1);
    const bulkDecide = vi.fn().mockRejectedValue(new Error("Interrupted"));
    const view = mount(queueForTenant("A"), {
      client: { ...sample, getModerationQueue: async () => items, bulkDecide },
    });
    mounted.push(view);
    await settle();
    click(view.container.querySelector('[data-bulk-bar] [role="checkbox"]')!);
    click(byText(view.container, "button", "Publish selected (1)"));
    await settle();
    expect(view.container.textContent).toContain("Retry publishing (1)");
    view.rerender(queueForTenant("B"));
    await settle();
    expect(view.container.querySelector("[data-bulk-outcome]")).toBeNull();
    expect(view.container.textContent).not.toContain("Publish selected");
    expect(bulkDecide).toHaveBeenCalledTimes(1);
  });
  it("reads just the selected receipt in a 50-row batch and cancels the read when stores change", async () => {
    const queue = await queueOf(50);
    const store = createSampleReviewsAdminClient();
    const decision = (await store.getDecidedReview("rev-d-201")).decision;
    const pending = deferred<Awaited<ReturnType<ReviewsAdminClient["getReviewTimeline"]>>>();
    const getReviewTimeline = vi
      .fn<ReviewsAdminClient["getReviewTimeline"]>()
      .mockReturnValue(pending.promise);
    const view = mount(queueForTenant("A"), {
      client: {
        ...store,
        getModerationQueue: async () => queue,
        bulkDecide: async ({ commandId, items }) => ({
          succeeded: items.map(({ reviewId }) => ({
            reviewId,
            decision: {
              ...decision,
              reviewId,
              id: "d-" + reviewId,
              commandId: commandId + ":" + reviewId,
            },
          })),
          failed: [],
        }),
        getReviewTimeline,
      },
    });
    mounted.push(view);
    await settle();
    click(view.container.querySelector('[data-bulk-bar] [role="checkbox"]')!);
    click(byText(view.container, "button", "Publish selected (50)"));
    await settle();
    expect(getReviewTimeline).not.toHaveBeenCalled();
    click(view.container.querySelector('[aria-label^="Check history for Buyer 50 "]')!);
    await settle();
    expect(getReviewTimeline).toHaveBeenCalledTimes(1);
    expect(getReviewTimeline.mock.calls[0]![0]).toBe("rev-bulk-50");
    const { signal, decisionId } = getReviewTimeline.mock.calls[0]![1]!;
    expect(decisionId).toBe("d-rev-bulk-50");
    expect(signal?.aborted).toBe(false);
    view.rerender(queueForTenant("B"));
    await settle();
    expect(signal?.aborted).toBe(true);
    pending.resolve({ reviewId: "rev-bulk-50", entries: [] });
    await settle();
    expect(dialog()).toBeNull();
    expect(view.container.querySelector("[data-bulk-outcome]")).toBeNull();
  });
  it("counts only matching reviews in the final rejection action", async () => {
    const items = (await queueOf(5)).map((item, index) =>
      index === 0
        ? item
        : { ...item, review: { ...item.review, pending: { ...item.review.pending, flags: [] } } },
    );
    const { allBox, barButton } = await mountQueue(items, {});
    click(allBox());
    click(barButton(/Reject selected/)!);
    const open = dialog()!;
    selectValue(open.querySelector("select")!, "spam_or_advertising");
    expect(open.querySelector('button[type="submit"]')?.textContent).toBe("Reject 1 review");
    expect(open.textContent).toContain("4 stay in the queue.");
  });

  it("blocks rejection without matching evidence, including form submission", async () => {
    const bulkDecide = vi.fn();
    const { allBox, barButton } = await mountQueue(await queueOf(1), { bulkDecide });
    click(allBox());
    click(barButton(/Reject selected/)!);
    const open = dialog()!;
    const reason = open.querySelector("select")!;
    selectValue(reason, "personal_info");
    const submit = open.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    expect(submit.disabled).toBe(true);
    expect(submit.textContent).toBe("Nothing to reject");
    expect(open.textContent).toContain("This review has no matching flag. It stays in Waiting.");
    open.querySelector("form")!.requestSubmit();
    await settle();
    expect(bulkDecide).not.toHaveBeenCalled();
    selectValue(reason, "spam_or_advertising");
    expect(open.textContent).toContain("This review has a matching flag.");
    expect(submit.disabled).toBe(false);
    expect(submit.textContent).toBe("Reject 1 review");
  });

  it("forgets the rejection draft and selection when the review leaves and returns", async () => {
    const items = await queueOf(1);
    const { view, allBox, barButton } = await mountQueue(items, {});
    click(allBox());
    click(barButton(/Reject selected/) as HTMLButtonElement);
    selectValue(dialog()!.querySelector("select")!, "spam_or_advertising");
    const row = items.pop()!;
    Object.assign(view.runtime, { revision: 1 });
    view.rerender(<QueueTab />);
    await settle();
    items.push(row);
    Object.assign(view.runtime, { revision: 2 });
    view.rerender(<QueueTab />);
    await settle();
    expect(barButton(/Publish selected/)).toBeNull();
    click(allBox());
    expect(dialog()).toBeNull();
    click(barButton(/Reject selected/) as HTMLButtonElement);
    expect(dialog()!.querySelector("select")?.value).toBe("");
  });
  it("counts selected rows and selects or clears the whole page from the header box", async () => {
    const items = await queueOf(3);
    const { rowBox, allBox, barButton } = await mountQueue(items, {});

    expect(barButton(/Publish selected/)).toBeNull();
    click(rowBox("rev-bulk-2"));
    expect(barButton(/Publish selected/)?.textContent).toBe("Publish selected (1)");
    expect(barButton(/Reject selected/)?.textContent).toBe("Reject selected (1)");
    const bar = allBox().closest("[data-bulk-bar]")!;
    expect(bar.textContent).toContain("Up to 50 reviews at a time.");
    expect(bar.textContent).toContain(
      "Reject selected reviews only when a check found proof for the selected reason.",
    );
    expect(allBox().getAttribute("aria-checked")).toBe("mixed");

    click(allBox());
    expect(barButton(/Publish selected/)?.textContent).toBe("Publish selected (3)");
    expect(allBox().getAttribute("aria-checked")).toBe("true");
    expect(rowBox("rev-bulk-1").getAttribute("aria-checked")).toBe("true");

    click(allBox());
    expect(barButton(/Publish selected/)).toBeNull();
    expect(allBox().getAttribute("aria-checked")).toBe("false");

    click(rowBox("rev-bulk-1"));
    click(rowBox("rev-bulk-3"));
    expect(barButton(/Publish selected/)?.textContent).toBe("Publish selected (2)");
    click(barButton(/^Clear$/) as HTMLButtonElement);
    expect(barButton(/Publish selected/)).toBeNull();
    expect(rowBox("rev-bulk-3").getAttribute("aria-checked")).toBe("false");
  });

  it("caps the selection at 50 and says so", async () => {
    const items = await queueOf(52);
    const { view, rowBox, allBox, barButton } = await mountQueue(items, {});

    click(allBox());
    expect(barButton(/Publish selected/)?.textContent).toBe("Publish selected (50)");
    expect(view.container.querySelector("[data-bulk-cap]")?.textContent).toContain("up to 50");
    expect(rowBox("rev-bulk-51").getAttribute("aria-checked")).toBe("false");

    click(rowBox("rev-bulk-1"));
    expect(barButton(/Publish selected/)?.textContent).toBe("Publish selected (49)");
    expect(view.container.querySelector("[data-bulk-cap]")).toBeNull();
    click(rowBox("rev-bulk-51"));
    click(rowBox("rev-bulk-52"));
    expect(barButton(/Publish selected/)?.textContent).toBe("Publish selected (50)");
    expect(rowBox("rev-bulk-52").getAttribute("aria-checked")).toBe("false");
    expect(view.container.querySelector("[data-bulk-cap]")).not.toBeNull();
  });
});

async function interrupted(count: number, action: "publish" | "reject" = "publish") {
  const items = await queueOf(count);
  const getModerationItem = vi.fn<ReviewsAdminClient["getModerationItem"]>();
  const bulkDecide = vi
    .fn<ReviewsAdminClient["bulkDecide"]>()
    .mockRejectedValueOnce(new Error("Lost response"));
  const { view, allBox, barButton } = await mountQueue(items, { getModerationItem, bulkDecide });
  click(allBox());
  if (action === "publish") click(barButton(/Publish selected/)!);
  else {
    click(barButton(/Reject selected/)!);
    selectValue(dialog()!.querySelector("select")!, "spam_or_advertising");
    click(byText(dialog()!, "button", `Reject ${count} reviews`));
  }
  await settle();
  expect(view.container.querySelector("[data-check-decision]")).toBeNull();
  const missing = items.shift()!;
  Object.assign(view.runtime, { revision: 1 });
  view.rerender(<QueueTab />);
  await settle();
  const check = () => click(byText(view.container, "button", "Check review"));
  expect(getModerationItem).not.toHaveBeenCalled();
  return { view, missing, bulkDecide, getModerationItem, check, items };
}

describe("recovering decisions outside the loaded page", () => {
  it.each(["publish", "reject"] as const)(
    "recovers just one missing %s without replaying the selected rows",
    async (action) => {
      const { view, missing, bulkDecide, getModerationItem, check } = await interrupted(3, action);
      const first = bulkDecide.mock.calls[0]![0];
      getModerationItem.mockResolvedValue(missing);
      check();
      await settle();
      expect(getModerationItem).toHaveBeenCalledExactlyOnceWith(missing.review.id, {
        signal: expect.any(AbortSignal),
      });
      expect(dialog()!.textContent).toContain(missing.review.pending.body);
      expect(dialog()!.textContent).not.toMatch(/stars?|rating/i);
      expect(bulkDecide).toHaveBeenCalledTimes(1);
      click(byText(dialog()!, "button", "Cancel"));
      expect(dialog()).toBeNull();
      expect(bulkDecide).toHaveBeenCalledTimes(1);
      check();
      await settle();
      bulkDecide.mockResolvedValueOnce(outcome([missing.review.id], []));
      click(
        byText(
          dialog()!,
          "button",
          action === "publish" ? "Retry publishing this review" : "Retry rejecting this review",
        ),
      );
      await settle();
      expect(bulkDecide.mock.calls[1]![0]).toEqual({
        ...first,
        ...(action === "publish" ? { requireNoPendingMedia: true } : {}),
        items: [first.items[0]],
      });
      expect(view.container.textContent).toContain("2 unconfirmed");
      expect(view.container.textContent).toContain(
        action === "publish" ? "Retry publishing (2)" : "Retry rejecting (2)",
      );
      expect(view.container.querySelector("[data-check-decision]")).toBeNull();
    },
  );

  it.each(["image", "video"] as const)(
    "routes a pending %s to the full queue without publishing",
    async (kind) => {
      const { view, missing, getModerationItem, bulkDecide, check } = await interrupted(1);
      const withMedia = {
        ...missing,
        review: {
          ...missing.review,
          media: [{ id: "late", kind, status: "pending" as const, width: null, height: null }],
        },
      };
      getModerationItem.mockResolvedValue(withMedia);
      check();
      await settle();
      expect(dialog()!.textContent).not.toContain("Retry publishing");
      click(byText(dialog()!, "button", "Review attachments in queue"));
      await settle();
      expect(dialog()).toBeNull();
      expect(
        view.container.querySelector("[data-highlighted=true] [data-media-id=late]"),
      ).not.toBeNull();
      expect(bulkDecide).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["moved", "media", "gone", "offline", "different"] as const)(
    "refuses an off-page retry when the read is %s",
    async (reason) => {
      const { missing, getModerationItem, bulkDecide, check } = await interrupted(1);
      if (reason === "gone")
        getModerationItem.mockRejectedValue(new ReviewsAdminApiError(404, "not_found", "Gone"));
      if (reason === "offline") getModerationItem.mockRejectedValue(new Error("Lost connection"));
      if (reason === "moved") getModerationItem.mockResolvedValue(withRevision(missing, 2));
      if (reason === "different")
        getModerationItem.mockResolvedValue({
          ...missing,
          review: { ...missing.review, id: "other" },
        });
      if (reason === "media")
        getModerationItem.mockResolvedValue({ ...missing, published: missing.review.pending });
      check();
      await settle();
      expect(dialog()!.textContent).toMatch(/cannot retry|couldn.t check/i);
      expect(dialog()!.textContent).not.toContain(missing.review.pending.body);
      expect(dialog()!.textContent).not.toContain("Retry publishing");
      expect(bulkDecide).toHaveBeenCalledTimes(1);
    },
  );

  it("routes a server refusal after a concurrent upload back to the queue", async () => {
    const { view, missing, getModerationItem, bulkDecide, check } = await interrupted(1);
    getModerationItem.mockResolvedValueOnce(missing).mockResolvedValue({
      ...missing,
      review: {
        ...missing.review,
        media: [{ id: "late", kind: "video", status: "pending", width: null, height: null }],
      },
    });
    check();
    await settle();
    bulkDecide.mockResolvedValueOnce({
      succeeded: [],
      failed: [{ reviewId: missing.review.id, code: "pending_media", message: "New attachment." }],
    });
    click(byText(dialog()!, "button", "Retry publishing this review"));
    await settle();
    click(byText(view.container, "button", "Review attachments in queue"));
    await settle();
    expect(
      view.container.querySelector("[data-highlighted=true] [data-media-id=late]"),
    ).not.toBeNull();
    expect(bulkDecide).toHaveBeenCalledTimes(2);
  });

  it("cancels a stuck read and ignores its stale result after reopening", async () => {
    const { view, missing, getModerationItem, bulkDecide, check } = await interrupted(1);
    const gate = deferred<ModerationItem>();
    getModerationItem
      .mockReturnValueOnce(gate.promise)
      .mockResolvedValueOnce(withRevision(missing, 2));
    check();
    const signal = getModerationItem.mock.calls[0]![1]!.signal!;
    expect(signal.aborted).toBe(false);
    click(byText(dialog()!, "button", "Close"));
    expect(signal.aborted).toBe(true);
    const button = view.container.querySelector<HTMLButtonElement>("[data-check-decision]")!;
    expect(button.disabled).toBe(false);
    check();
    await settle();
    gate.resolve(missing);
    await settle();
    expect(dialog()!.textContent).toContain("cannot retry");
    expect(dialog()!.textContent).not.toContain("Retry publishing");
    expect(getModerationItem).toHaveBeenCalledTimes(2);
    expect(bulkDecide).toHaveBeenCalledTimes(1);
  });

  it("keeps the sample store's pending attachment private under the same precondition", async () => {
    const store = createSampleReviewsAdminClient();
    const item = (await store.getModerationQueue()).find((row) =>
      row.review.media?.some((media) => media.status === "pending"),
    )!;
    const command = {
      action: "publish" as const,
      commandId: "guarded",
      items: [{ reviewId: item.review.id, expectedRevision: item.review.pending.n }],
    };
    expect(await store.bulkDecide({ ...command, requireNoPendingMedia: true })).toMatchObject({
      failed: [{ code: "pending_media" }],
      succeeded: [],
    });
    const normal = await store.bulkDecide(command);
    expect(normal.succeeded).toHaveLength(1);
    expect(await store.bulkDecide({ ...command, requireNoPendingMedia: true })).toEqual(normal);
  });

  it("drops a delayed response if the item returns to the queue", async () => {
    const { view, missing, getModerationItem, bulkDecide, check, items } = await interrupted(1);
    const gate = deferred<ModerationItem>();
    getModerationItem.mockReturnValue(gate.promise);
    check();
    items.push(missing);
    Object.assign(view.runtime, { revision: 2 });
    view.rerender(<QueueTab />);
    await settle();
    gate.resolve(missing);
    await settle();
    expect(dialog()).toBeNull();
    expect(view.container.querySelector("[data-check-decision]")).toBeNull();
    expect(view.container.textContent).not.toContain("Retry publishing");
    expect(bulkDecide).toHaveBeenCalledTimes(1);
  });
});

describe("W0d bulk moderation: submit", () => {
  it("confirms a lost publication by batch without resubmitting or clearing other retries", async () => {
    const store = createSampleReviewsAdminClient();
    const items = (await store.getModerationQueue()).slice(0, 2);
    const reviewId = items[0]!.review.id;
    const bulkDecide = vi.fn<ReviewsAdminClient["bulkDecide"]>(async (input) => {
      await store.bulkDecide({ ...input, items: input.items.slice(0, 1) });
      throw new Error("Response lost");
    });
    const getReviewTimeline = vi.fn(store.getReviewTimeline);
    const { view, allBox, barButton } = await mountQueue(items, { bulkDecide, getReviewTimeline });
    click(allBox());
    click(barButton(/Publish selected/)!);
    await settle();
    expect(getReviewTimeline).not.toHaveBeenCalled();
    const notice = view.container.querySelector("[data-bulk-outcome]")!;
    const [first, second] = notice.querySelectorAll<HTMLButtonElement>(
      '[aria-label^="Find receipt for"]',
    );
    expect(first).toBeDefined();
    click(second!);
    await settle();
    expect(dialog()?.textContent).toContain("We couldn’t confirm");
    click(byText(dialog()!, "button", "Done"));
    expect(notice.textContent).toContain("2 unconfirmed");
    const batchId = bulkDecide.mock.calls[0]![0].commandId;
    const entry = (await store.getReviewTimeline(reviewId, { batchId })).entries[0];
    if (entry?.kind !== "decision") throw new Error("Missing publication");
    const mismatches = [
      await store.getReviewTimeline(reviewId),
      ...[{ action: "reject" as const }, { revisionN: 99 }, { commandId: "other" }].map(
        (change) => ({
          reviewId,
          entries: [{ ...entry, decision: { ...entry.decision, ...change } }],
        }),
      ),
    ];
    for (const mismatch of mismatches) {
      getReviewTimeline.mockResolvedValueOnce(mismatch);
      click(first!);
      await settle();
      expect(dialog()?.textContent).toContain("We couldn’t confirm");
      click(byText(dialog()!, "button", "Done"));
      expect(notice.textContent).toContain("2 unconfirmed");
    }
    click(first!);
    await settle();
    expect(getReviewTimeline).toHaveBeenLastCalledWith(reviewId, {
      batchId,
      signal: expect.any(AbortSignal),
    });
    expect(dialog()?.textContent).toContain("Published");
    expect(dialog()?.textContent).not.toMatch(/rating|flagId|person-sample-owner/);
    click(byText(dialog()!, "button", "Done"));
    await settle();
    expect(notice.textContent).toContain("1 published, 1 unconfirmed");
    expect(notice.textContent).toContain("Retry publishing (1)");
    expect(notice.querySelectorAll('[aria-label^="Check history for"]')).toHaveLength(1);
    expect(barButton(/Publish selected/)?.textContent).toContain("(1)");
    expect(bulkDecide).toHaveBeenCalledTimes(1);
    expect(getReviewTimeline).toHaveBeenCalledTimes(2 + mismatches.length);
  });

  it("finds a lost rejection and its reversal without offering a second undo", async () => {
    const store = createSampleReviewsAdminClient();
    const items = (await store.getModerationQueue()).filter(
      ({ review }) => review.id === "rev-q-102",
    );
    const bulkDecide = vi.fn<ReviewsAdminClient["bulkDecide"]>(async (input) => {
      const { succeeded } = await store.bulkDecide(input);
      const { reviewId, decision } = succeeded[0]!;
      await store.decideReview(reviewId, {
        decision: { action: "revert", decisionId: decision.id },
        commandId: "another-undo",
      });
      throw new Error("Response lost");
    });
    const { view, allBox, barButton } = await mountQueue(items, {
      bulkDecide,
      getReviewTimeline: store.getReviewTimeline,
    });
    click(allBox());
    click(barButton(/Reject selected/)!);
    selectValue(dialog()!.querySelector("select")!, "personal_info");
    click(byText(dialog()!, "button", "Reject 1 review"));
    await settle();
    const notice = view.container.querySelector("[data-bulk-outcome]")!;
    click(byText(notice, "button", "Find receipt"));
    await settle();
    expect(dialog()?.textContent).toContain("Personal information");
    expect(dialog()?.textContent).toContain("Decision reversed");
    click(byText(dialog()!, "button", "Done"));
    await settle();
    expect(notice.textContent).toContain("Decision reversed");
    expect(notice.textContent).not.toMatch(/Undo rejection|Retry rejecting|unconfirmed/);
    expect(bulkDecide).toHaveBeenCalledTimes(1);
  });

  it("shows a replay as a historical receipt and retires undo only after a newer queue confirms the same pending revision", async () => {
    const store = createSampleReviewsAdminClient({ now: () => new Date("2026-12-01T12:00:00Z") });
    const getModerationQueue = vi.fn(async () =>
      (await store.getModerationQueue()).filter(({ review }) => review.id === "rev-q-102"),
    );
    const initial = await getModerationQueue();
    const bulkDecide = vi
      .fn<ReviewsAdminClient["bulkDecide"]>()
      .mockImplementationOnce(async (input) => {
        const { succeeded } = await store.bulkDecide(input);
        const { reviewId, decision } = succeeded[0]!;
        await store.decideReview(reviewId, {
          decision: { action: "revert", decisionId: decision.id },
          commandId: "another-undo",
        });
        throw new Error("Response lost");
      })
      .mockImplementation(store.bulkDecide);
    const { view, allBox, barButton } = await mountQueue(initial, {
      getModerationQueue,
      bulkDecide,
    });
    const refresh = async (revision: number) => {
      Object.assign(view.runtime, { revision });
      view.rerender(<QueueTab />);
      await settle();
    };
    click(allBox());
    click(barButton(/Reject selected/) as HTMLButtonElement);
    const open = dialog()!;
    selectValue(open.querySelector("select")!, "personal_info");
    click(byText(open, "button", "Reject 1 review"));
    await settle();
    await refresh(1);
    const notice = view.container.querySelector("[data-bulk-outcome]")!;
    click(byText(notice, "button", "Retry rejecting (1)"));
    await settle();
    expect(bulkDecide.mock.calls[1]).toEqual(bulkDecide.mock.calls[0]);
    expect(notice.textContent).toContain("1 rejected");
    expect(notice.textContent).toContain("Undo rejection");
    getModerationQueue.mockRejectedValueOnce(new Error("Offline"));
    await refresh(2);
    expect(byText<HTMLButtonElement>(notice, "button", "Undo rejection").disabled).toBe(true);
    getModerationQueue.mockResolvedValueOnce([withRevision(initial[0]!, 2)]);
    await refresh(3);
    expect(notice.textContent).toContain("Undo rejection");
    await refresh(4);
    expect(notice.textContent).not.toContain("Undo rejection");
    expect(notice.textContent).toContain("Decision receipts");
    expect(notice.textContent).toContain("1 rejected");
    expect(notice.textContent).toContain("Back in queue");
    expect(view.container.querySelector('[data-queue-item="rev-q-102"]')).not.toBeNull();
    getModerationQueue.mockResolvedValueOnce([]);
    await refresh(5);
    expect(notice.textContent).not.toContain("Undo rejection");
  });
  it("undoes only the named rejection after confirmation and replays a lost undo receipt", async () => {
    const store = createSampleReviewsAdminClient({ now: () => new Date("2026-12-01T12:00:00Z") });
    const items = (await store.getModerationQueue()).filter((item) =>
      ["rev-q-101", "rev-q-102"].includes(item.review.id),
    );
    const decideReview = vi
      .fn<ReviewsAdminClient["decideReview"]>()
      .mockImplementationOnce(async (id, input) => {
        await store.decideReview(id, input);
        throw new Error("Response lost");
      })
      .mockImplementation(store.decideReview);
    const { view, allBox, barButton } = await mountQueue(items, {
      bulkDecide: store.bulkDecide,
      getReviewTimeline: store.getReviewTimeline,
      getModerationQueue: async () =>
        (await store.getModerationQueue()).filter(({ review }) =>
          items.some((item) => item.review.id === review.id),
        ),
      decideReview,
    });
    click(allBox());
    click(barButton(/Reject selected/) as HTMLButtonElement);
    const open = dialog()!;
    selectValue(open.querySelector("select")!, "personal_info");
    expect(open.textContent).toContain("1 stays in the queue.");
    click(byText(open, "button", "Reject 1 review"));
    await settle();
    const rejection = (await store.getDecidedReview("rev-q-102")).decision;
    Object.assign(view.runtime, { revision: 1 });
    view.rerender(<QueueTab />);
    await settle();
    expect(view.container.querySelector('[data-queue-item="rev-q-102"]')).toBeNull();
    const notice = view.container.querySelector("[data-bulk-outcome]")!;
    expect(notice.textContent).toContain("1 rejected, 1 could not be decided");
    expect(notice.textContent).toContain("Skipped");
    const undo = byText(notice, "button", "Undo rejection");
    click(undo);
    expect(dialog()?.textContent).toContain("Marcus T.");
    expect(dialog()?.textContent).toContain("publish automatically");
    click(byText(dialog()!, "button", "Keep rejection"));
    expect(decideReview).not.toHaveBeenCalled();
    click(undo);
    click(byText(dialog()!, "button", "Return to queue"));
    await settle();
    expect(dialog()?.textContent).toContain("Could not confirm");
    expect(notice.textContent).not.toContain("1 undone");
    click(byText(dialog()!, "button", "Return to queue"));
    await settle();
    expect(decideReview).toHaveBeenCalledTimes(2);
    expect(decideReview.mock.calls[0]).toEqual([
      "rev-q-102",
      { commandId: expect.any(String), decision: { action: "revert", decisionId: rejection.id } },
    ]);
    expect(decideReview.mock.calls[1]).toEqual(decideReview.mock.calls[0]);
    expect(dialog()).toBeNull();
    expect(notice.textContent).toContain("1 undone");
    expect(notice.textContent).not.toContain("Undo rejection");
    const events = (await store.getReviewTimeline("rev-q-102")).entries.filter(
      (entry) => entry.kind === "decision",
    );
    expect(events.map((event) => event.decision.action)).toEqual(["reject", "revert"]);
    expect(notice.querySelectorAll('[aria-label^="Check history for"]')).toHaveLength(1);
    click(byText(notice, "button", "Check history"));
    await settle();
    expect(dialog()?.textContent).toContain("Rejected");
    expect(dialog()?.textContent).toContain("Personal information");
    expect(dialog()?.textContent).toContain("Decision reversed");
    expect(dialog()?.textContent).not.toMatch(/rating|flagId|person-sample-owner/);
    expect(decideReview).toHaveBeenCalledTimes(2);
    expect((await store.getModerationQueue()).some((item) => item.review.id === "rev-q-102")).toBe(
      true,
    );
  });

  it("checks a publication on demand and never substitutes other events or a cached read", async () => {
    const store = createSampleReviewsAdminClient();
    const items = (await store.getModerationQueue()).slice(0, 2);
    const bulkDecide = vi.fn(store.bulkDecide);
    const getReviewTimeline = vi.fn(store.getReviewTimeline);
    const { view, allBox, barButton } = await mountQueue(items, { bulkDecide, getReviewTimeline });
    click(allBox());
    click(barButton(/Publish selected/) as HTMLButtonElement);
    await settle();
    expect(getReviewTimeline).not.toHaveBeenCalled();
    const history = view.container.querySelectorAll<HTMLButtonElement>(
      '[aria-label^="Check history for"]',
    );
    expect(history.length).toBe(2);
    const trigger = history[1]!;
    const reviewId = items[1]!.review.id;
    const decision = (await store.getDecidedReview(reviewId)).decision;
    click(trigger);
    await settle();
    expect(getReviewTimeline).toHaveBeenCalledWith(reviewId, {
      decisionId: decision.id,
      signal: expect.anything(),
    });
    expect(dialog()?.textContent).toContain(decision.id);
    expect(dialog()?.textContent).toContain("Published");
    expect(dialog()?.textContent).not.toMatch(/rating|person-sample-owner|Undo rejection/);
    click(byText(dialog()!, "button", "Done"));
    const read = await store.getReviewTimeline(reviewId, { decisionId: decision.id });
    for (const change of [
      { id: "different" },
      { revisionN: 42 },
      { commandId: "another batch" },
      { reviewId: "different" },
    ]) {
      getReviewTimeline.mockResolvedValueOnce({
        reviewId,
        entries: [
          {
            kind: "decision",
            at: decision.at,
            decision: {
              ...decision,
              evidence: null,
              actor: { ...decision.actor, id: null },
              ...change,
            },
          },
        ],
      });
      click(trigger);
      await settle();
      expect(dialog()?.textContent).toContain("We couldn’t confirm");
      expect(dialog()?.textContent).not.toContain("Published");
      click(byText(dialog()!, "button", "Done"));
    }
    const pending = deferred<typeof read>();
    getReviewTimeline.mockReturnValueOnce(pending.promise);
    click(trigger);
    await settle();
    expect(dialog()?.textContent).toContain("Checking");
    click(byText(dialog()!, "button", "Done"));
    expect(getReviewTimeline.mock.calls.at(-1)?.[1]?.signal?.aborted).toBe(true);
    getReviewTimeline.mockRejectedValueOnce(new Error("unavailable"));
    click(trigger);
    pending.resolve(read);
    await settle();
    expect(dialog()?.textContent).toContain("We couldn’t confirm");
    expect(dialog()?.textContent).not.toContain("Published");
    expect(bulkDecide).toHaveBeenCalledTimes(1);
  });

  it("never offers an undo that would expose an older published revision", async () => {
    const items = await queueOf(1);
    const bulkDecide = vi.fn().mockResolvedValue({
      succeeded: [
        {
          reviewId: "rev-bulk-1",
          decision: {
            id: "d",
            action: "reject",
            scope: "revision",
            stateBefore: "published",
            stateAfter: "published",
          },
        },
      ],
      failed: [],
    });
    const { view, allBox, barButton } = await mountQueue(items, { bulkDecide });
    click(allBox());
    click(barButton(/Reject selected/) as HTMLButtonElement);
    const open = dialog()!;
    selectValue(open.querySelector("select")!, "spam_or_advertising");
    click(byText(open, "button", "Reject 1 review"));
    await settle();
    expect(view.container.textContent).toContain("1 rejected");
    expect(view.container.textContent).not.toContain("Undo rejection");
  });

  it("drops a selected revision after refresh instead of publishing its replacement", async () => {
    const items = await queueOf(2);
    const bulkDecide = vi.fn(async () => outcome(["rev-bulk-2"], []));
    const { view, allBox, rowBox, barButton } = await mountQueue(items, { bulkDecide });
    click(allBox());
    items[0] = withRevision(items[0]!, 2);
    Object.assign(view.runtime, { revision: 1 });
    view.rerender(<QueueTab />);
    await settle();
    expect(rowBox("rev-bulk-1").getAttribute("aria-checked")).toBe("false");
    expect(barButton(/Publish selected/)?.textContent).toBe("Publish selected (1)");
    click(barButton(/Publish selected/) as HTMLButtonElement);
    await settle();
    expect(bulkDecide).toHaveBeenCalledWith(
      expect.objectContaining({
        items: [{ reviewId: "rev-bulk-2", expectedRevision: 1 }],
      }),
    );
  });

  it("retries only selected, unchanged transient failures and retains earlier outcomes", async () => {
    const items = await queueOf(5);
    const failed = items.slice(1).map(({ review }, index) => ({
      reviewId: review.id,
      code: index === 0 ? "evidence_required" : "internal_error",
      message: index === 0 ? "Missing flag." : "Unknown.",
    }));
    const bulkDecide = vi
      .fn<ReviewsAdminClient["bulkDecide"]>()
      .mockResolvedValueOnce({ ...outcome(["rev-bulk-1"], []), failed })
      .mockResolvedValueOnce(outcome(["rev-bulk-3"], []));
    const { view, allBox, rowBox, barButton } = await mountQueue(items, { bulkDecide });
    click(allBox());
    click(barButton(/Publish selected/) as HTMLButtonElement);
    await settle();
    items[3] = withRevision(items[3]!, 2);
    items[0] = withRevision(items[0]!, 2);
    Object.assign(view.runtime, { revision: 1 });
    view.rerender(<QueueTab />);
    await settle();
    click(rowBox("rev-bulk-1"));
    click(rowBox("rev-bulk-5"));
    click(byText(view.container, "button", "Retry publishing (1)"));
    await settle();
    expect(bulkDecide.mock.calls.map(([input]) => input)).toEqual([
      expect.anything(),
      {
        action: "publish",
        commandId: bulkDecide.mock.calls[0]![0].commandId,
        items: [{ reviewId: "rev-bulk-3", expectedRevision: 1 }],
      },
    ]);
    const notice = view.container.querySelector("[data-bulk-outcome]")!;
    expect(notice.textContent).toContain("2 published");
    expect(notice.textContent).toContain("Missing flag.");
    expect(notice.querySelector('[data-bulk-failed="rev-bulk-3"]')).toBeNull();
    expect(rowBox("rev-bulk-1").getAttribute("aria-checked")).toBe("true");
    expect(rowBox("rev-bulk-5").getAttribute("aria-checked")).toBe("false");
    expect(rowBox("rev-bulk-4").getAttribute("aria-checked")).toBe("false");
  });

  it("requires a deliberate retry of an unconfirmed rejection with the same command and reason", async () => {
    const items = (await queueOf(2)).map((item) => ({
      ...item,
      review: { ...item.review, authorDisplayName: null },
    }));
    const gate = deferred<AdminBulkDecideResult>();
    const bulkDecide = vi
      .fn<ReviewsAdminClient["bulkDecide"]>()
      .mockRejectedValueOnce(new Error("Lost response"))
      .mockReturnValueOnce(gate.promise);
    const { view, allBox, rowBox, barButton } = await mountQueue(items, { bulkDecide });
    click(allBox());
    click(barButton(/Reject selected/) as HTMLButtonElement);
    const open = dialog()!;
    selectValue(open.querySelector("select")!, "spam_or_advertising");
    click(byText(open, "button", "Reject 2 reviews"));
    await settle();
    expect(dialog()).toBeNull();
    expect(bulkDecide).toHaveBeenCalledTimes(1);
    const notice = view.container.querySelector("[data-bulk-outcome]")!;
    expect(notice.textContent).toContain("2 unconfirmed");
    for (const { review } of items) {
      const failure = notice.querySelector(`[data-bulk-failed="${review.id}"]`)!;
      expect(failure.textContent).toContain("Anonymous");
      expect(failure.textContent).toContain(review.id);
    }
    expect(notice.textContent).not.toContain("could not be decided");
    click(rowBox("rev-bulk-1"));
    click(byText(notice, "button", "Retry rejecting (1)"));
    const first: AdminBulkDecideInput = bulkDecide.mock.calls[0]![0];
    expect(bulkDecide.mock.calls[1]![0]).toEqual({ ...first, items: [first.items[1]] });
    expect(byText<HTMLButtonElement>(notice, "button", /Retry rejecting/).disabled).toBe(true);
    gate.resolve(outcome(["rev-bulk-2"], []));
    await settle();
    expect(notice.textContent).toContain("1 rejected");
    expect(notice.textContent).toContain("1 unconfirmed");
    expect(view.runtime.invalidate).toHaveBeenCalled();
  });

  it("publishes with the revision each row shows, a fresh command id and no rating", async () => {
    const [a, b, c] = await queueOf(3);
    const items = [a!, withRevision(b!, 2), c!];
    const bulkDecide = vi.fn(async (request: AdminBulkDecideInput) =>
      outcome(
        request.items.map((item) => item.reviewId),
        [],
      ),
    );
    const { view, rowBox, barButton } = await mountQueue(items, { bulkDecide });

    click(rowBox("rev-bulk-1"));
    click(rowBox("rev-bulk-2"));
    click(barButton(/Publish selected/) as HTMLButtonElement);
    await settle();

    expect(bulkDecide).toHaveBeenCalledTimes(1);
    const sent = bulkDecide.mock.calls[0]![0];
    expect(sent).toEqual({
      action: "publish",
      commandId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      items: [
        { reviewId: "rev-bulk-1", expectedRevision: 1 },
        { reviewId: "rev-bulk-2", expectedRevision: 2 },
      ],
    });
    expect(JSON.stringify(sent)).not.toMatch(/rating/i);

    click(rowBox("rev-bulk-3"));
    click(barButton(/Publish selected/) as HTMLButtonElement);
    await settle();
    const again = bulkDecide.mock.calls[1]![0];
    expect(again.commandId).not.toBe(sent.commandId);
    const receipts = view.container.querySelectorAll("[data-bulk-outcome] li");
    expect(receipts).toHaveLength(1);
    expect(receipts[0]!.textContent).toContain("rev-bulk-3");
  });

  it("reports partial failure, keeps the failed rows selected and refreshes the queue", async () => {
    const items = await queueOf(3);
    const bulkDecide = vi.fn(async () =>
      outcome(
        ["rev-bulk-1", "rev-bulk-3"],
        [{ reviewId: "rev-bulk-2", message: "The review changed after it was read." }],
      ),
    );
    const { view, rowBox, allBox, barButton } = await mountQueue(items, { bulkDecide });

    click(allBox());
    click(barButton(/Publish selected/) as HTMLButtonElement);
    await settle();

    const notice = view.container.querySelector("[data-bulk-outcome]") as HTMLElement;
    expect(notice.textContent).toContain("2 published, 1 could not be decided");
    const failure = notice.querySelector('[data-bulk-failed="rev-bulk-2"]') as HTMLElement;
    expect(failure.textContent).toBe(
      "Buyer 2 · revision 1 · rev-bulk-2: The review changed after it was read.",
    );
    expect(rowBox("rev-bulk-2").getAttribute("aria-checked")).toBe("true");
    expect(rowBox("rev-bulk-1").getAttribute("aria-checked")).toBe("false");
    expect(barButton(/Publish selected/)?.textContent).toBe("Publish selected (1)");
    expect(view.runtime.invalidate).toHaveBeenCalled();
  });

  it("offers only the bulk reasons and lets the server pick each review's flag", async () => {
    const items = await queueOf(2);
    const bulkDecide = vi.fn(async () => outcome([], []));
    const { allBox, barButton } = await mountQueue(items, { bulkDecide });

    click(allBox());
    click(barButton(/Reject selected/) as HTMLButtonElement);
    const open = dialog() as HTMLElement;
    const select = open.querySelector("select") as HTMLSelectElement;
    expect([...select.options].map((option) => option.value).filter(Boolean)).toEqual([
      "personal_info",
      "abusive_or_obscene",
      "spam_or_advertising",
    ]);
    expect([...select.options].map((option) => option.textContent)).toContain(
      "Abusive or obscene language",
    );
    expect(open.textContent).toContain("Each review must have a screening flag");
    expect(open.textContent).toContain("Reject selected reviews?");
    selectValue(select, "personal_info");
    expect(open.querySelectorAll("tbody tr")).toHaveLength(2);

    selectValue(select, "spam_or_advertising");
    click(byText(open, "button", "Reject 2 reviews"));
    await settle();

    expect(bulkDecide).toHaveBeenCalledWith({
      action: "reject",
      reason: "spam_or_advertising",
      commandId: expect.any(String),
      items: [
        { reviewId: "rev-bulk-1", expectedRevision: 1 },
        { reviewId: "rev-bulk-2", expectedRevision: 1 },
      ],
    });
    expect(dialog()).toBeNull();
  });
});
