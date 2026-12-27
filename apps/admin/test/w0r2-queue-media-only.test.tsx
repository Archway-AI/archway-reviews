// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModerationItem } from "../../../src/domain/views.ts";
import { BlindQueueList, QueueTab } from "../src/studio/views/reviews/QueueTab.tsx";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import { click, mount, settle } from "./dom-harness.tsx";

const sample = createSampleReviewsAdminClient({ now: () => new Date("2026-12-01T12:00:00Z") });

const mounted: { unmount: () => void }[] = [];
afterEach(() => {
  for (const view of mounted.splice(0)) view.unmount();
});

/** An auto-published review whose buyer later added a photo: only the photo waits. */
const photoOnly: ModerationItem = {
  review: {
    id: "rev-photo",
    subjectKind: "product",
    productId: "sku-mug",
    authorDisplayName: "Robin",
    state: "published",
    submittedAt: new Date("2026-12-01T12:00:00Z"),
    pending: {
      n: 1,
      title: null,
      body: "Holds a lot of tea.",
      submittedAt: new Date("2026-12-01T12:00:00Z"),
      screening: "clean",
      flags: [],
    },
    media: [{ id: "media-photo", kind: "image", status: "pending", width: 640, height: 480 }],
  },
  published: { n: 1, title: null, body: "Holds a lot of tea." },
};

const pendingReview: ModerationItem = {
  review: {
    ...photoOnly.review,
    id: "rev-pending",
    state: "pending",
    media: [],
  },
  published: null,
};

const labels = (root: ParentNode, id: string) =>
  [
    ...root.querySelectorAll<HTMLButtonElement>(
      `[data-queue-item="${id}"] button:not([data-expand-review])`,
    ),
  ].map((button) => button.textContent);

describe("queue item that waits only on media", () => {
  it("offers Approve and Reject for the pending photo and hides the review decision", () => {
    const onMediaDecision = vi.fn();
    const onPublish = vi.fn();
    const view = mount(
      <BlindQueueList
        items={[photoOnly]}
        onPublish={onPublish}
        onReject={vi.fn()}
        onMediaDecision={onMediaDecision}
      />,
    );
    mounted.push(view);

    expect(labels(view.container, "rev-photo")).toEqual(["Photo 1", "Publish media"]);
    expect(view.container.querySelector("[data-media-id] details")).toBeNull();
    expect(view.container.textContent).toContain("Media waiting");
    expect(view.container.textContent).not.toContain("Pending edit");

    const approve = [...view.container.querySelectorAll("button")].find(
      (button) => button.textContent === "Publish media",
    )!;
    click(approve);
    expect(onMediaDecision).toHaveBeenCalledWith("rev-photo", "media-photo", "restore");
    click([...view.container.querySelectorAll("button")].find((b) => b.textContent === "Photo 1")!);
    const reject = [...document.querySelectorAll("button")].find(
      (button) => button.textContent === "Reject media",
    )!;
    click(reject);
    expect(onMediaDecision).toHaveBeenLastCalledWith("rev-photo", "media-photo", "reject");
    expect(onPublish).not.toHaveBeenCalled();
  });

  it("offers only a retry beside an unavailable preview and opens the selected attachment", () => {
    const preview = vi.fn();
    const view = mount(
      <BlindQueueList
        items={[photoOnly]}
        previewFailures={new Set(["media-photo"])}
        onPreviewMedia={preview}
      />,
    );
    mounted.push(view);
    expect(labels(view.container, "rev-photo")).toEqual(["Photo 1", "Try again"]);
    click(
      [...view.container.querySelectorAll("button")].find(
        (button) => button.textContent === "Try again",
      )!,
    );
    expect(preview).toHaveBeenCalledWith("rev-photo", photoOnly.review.media![0]);
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Preview unavailable");
  });

  it("keeps the review decision for a pending review", () => {
    const view = mount(
      <BlindQueueList items={[pendingReview]} onPublish={vi.fn()} onReject={vi.fn()} />,
    );
    mounted.push(view);
    expect(labels(view.container, "rev-pending")).toEqual(["Publish", "Reject"]);
    expect(view.container.textContent).not.toContain("Media waiting");
  });

  it("leaves the media-only item out of bulk selection", async () => {
    const view = mount(<QueueTab />, {
      client: { ...sample, getModerationQueue: async () => [photoOnly, pendingReview] },
    });
    mounted.push(view);
    await settle();
    const box = (id: string) =>
      view.container.querySelector(`[data-queue-item="${id}"] [role="checkbox"]`);
    expect(box("rev-photo")).toBeNull();
    expect(box("rev-pending")).not.toBeNull();
  });

  it("offers no Publish media on a review that is still pending", () => {
    const withPhoto: ModerationItem = {
      ...pendingReview,
      review: { ...pendingReview.review, media: photoOnly.review.media ?? [] },
    };
    const view = mount(<BlindQueueList items={[withPhoto]} onMediaDecision={vi.fn()} />);
    mounted.push(view);
    expect(labels(view.container, "rev-pending")).toEqual([
      "Photo 1",
      "Reject media",
      "Publish",
      "Reject",
    ]);
  });

  it("selects and clears all with a media-only item on the page", async () => {
    const view = mount(<QueueTab />, {
      client: { ...sample, getModerationQueue: async () => [photoOnly, pendingReview] },
    });
    mounted.push(view);
    await settle();
    const allBox = () =>
      view.container.querySelector<HTMLElement>('[data-bulk-bar] [role="checkbox"]')!;
    const rowBox = () =>
      view.container.querySelector<HTMLElement>(
        '[data-queue-item="rev-pending"] [role="checkbox"]',
      )!;

    click(allBox());
    await settle();
    expect(allBox().getAttribute("aria-checked")).toBe("true");
    expect(rowBox().getAttribute("aria-checked")).toBe("true");
    click(allBox());
    await settle();
    expect(rowBox().getAttribute("aria-checked")).toBe("false");
  });
});
