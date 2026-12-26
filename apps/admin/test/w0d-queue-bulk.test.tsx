// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModerationItem } from "../../../src/domain/views.ts";
import type { AdminBulkDecideResult, ReviewsAdminClient } from "../src/client.ts";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import { QueueTab } from "../src/studio/views/reviews/QueueTab.tsx";
import { byText, click, mount, selectValue, settle } from "./dom-harness.tsx";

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

describe("W0d bulk moderation: selection", () => {
  it("counts selected rows and selects or clears the whole page from the header box", async () => {
    const items = await queueOf(3);
    const { rowBox, allBox, barButton } = await mountQueue(items, {});

    expect(barButton(/Publish selected/)).toBeNull();
    click(rowBox("rev-bulk-2"));
    expect(barButton(/Publish selected/)?.textContent).toBe("Publish selected (1)");
    expect(barButton(/Reject selected/)?.textContent).toBe("Reject selected (1)");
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

describe("W0d bulk moderation: submit", () => {
  it("publishes with the revision each row shows, a fresh command id and no rating", async () => {
    const [a, b, c] = await queueOf(3);
    const items = [a!, withRevision(b!, 2), c!];
    const bulkDecide = vi.fn(async () => outcome(["rev-bulk-1", "rev-bulk-2"], []));
    const { rowBox, barButton } = await mountQueue(items, { bulkDecide });

    click(rowBox("rev-bulk-1"));
    click(rowBox("rev-bulk-2"));
    click(barButton(/Publish selected/) as HTMLButtonElement);
    await settle();

    expect(bulkDecide).toHaveBeenCalledTimes(1);
    const sent = (bulkDecide.mock.calls[0] as unknown[])[0] as Record<string, unknown>;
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
    const again = (bulkDecide.mock.calls[1] as unknown[])[0] as { commandId: string };
    expect(again.commandId).not.toBe(sent.commandId);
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
    expect(notice.textContent).toContain("2 published, 1 not applied");
    const failure = notice.querySelector('[data-bulk-failed="rev-bulk-2"]') as HTMLElement;
    expect(failure.textContent).toBe("Buyer 2 · revision 1: The review changed after it was read.");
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
