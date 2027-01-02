// @vitest-environment happy-dom
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { CommandDialog } from "../src/studio/StudioApp.tsx";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import { QueueTab } from "../src/studio/views/reviews/QueueTab.tsx";
import { byText, click, mount, setValue, settle } from "./dom-harness.tsx";

let view: ReturnType<typeof mount>;
afterEach(() => {
  view.unmount();
  vi.useRealTimers();
});

it("finds reviews, products and questions and opens each in the matching view", async () => {
  vi.useFakeTimers();
  const client = createSampleReviewsAdminClient();
  view = mount(<CommandDialog open onOpenChange={() => {}} commands={[]} />, { client });
  for (const [group, kind, tab] of [
    ["Reviews", "review", "published"],
    ["Products", "product", "published"],
    ["Questions", "question", "qa"],
  ]) {
    view.rerender(<CommandDialog open onOpenChange={() => {}} commands={[]} />);
    setValue(document.querySelector<HTMLInputElement>('[aria-label="Search Reviews"]')!, "kettle");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    const result = byText(document.body, '[role="option"]', new RegExp(group + "$"));
    click(result);
    view.rerender(<CommandDialog open={false} onOpenChange={() => {}} commands={[]} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(view.runtime.navigate).toHaveBeenLastCalledWith("reviews", {
      tab,
      target: expect.objectContaining({ kind, id: expect.any(String) }),
    });
  }
});

it("clears bulk selection when a search hides the selected reviews", async () => {
  view = mount(<QueueTab />, { client: createSampleReviewsAdminClient() });
  await settle();
  const { container } = view;
  click(container.querySelector('[data-queue-item] [role="checkbox"]')!);
  expect(container.textContent).toContain("Publish selected (1)");
  const search = container.querySelector<HTMLInputElement>('input[type="search"]')!;
  setValue(search, "no such review");
  expect(container.textContent).toContain("No matching reviews");
  setValue(search, "");
  expect(
    container.querySelector('[data-queue-item] [role="checkbox"]')?.getAttribute("aria-checked"),
  ).toBe("false");
  expect(container.textContent).not.toContain("Publish selected (1)");
});

it("explains the embedded search limit if normalization exceeds the input cap", async () => {
  vi.useFakeTimers();
  const client = createSampleReviewsAdminClient();
  const questions = vi.spyOn(client, "listQaQueue");
  view = mount(<CommandDialog open onOpenChange={() => {}} commands={[]} />, { client });
  const input = document.querySelector<HTMLInputElement>('[aria-label="Search Reviews"]')!;
  expect(input.maxLength).toBe(120);
  // Lowercasing a dotted capital I produces two code units.
  setValue(input, "İ".repeat(61));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(300);
  });
  expect(document.body.textContent).toContain("Search text is too long. Try a shorter term.");
  expect(document.body.textContent).not.toContain("Searching…");
  expect(questions).not.toHaveBeenCalled();
});

it("searches one recent question page across multiple terms", async () => {
  vi.useFakeTimers();
  const client = createSampleReviewsAdminClient();
  const list = vi.spyOn(client, "listQaQueue");
  view = mount(<CommandDialog open onOpenChange={() => {}} commands={[]} />, { client });
  for (const term of ["mug", "kettle"]) {
    setValue(document.querySelector<HTMLInputElement>('[aria-label="Search Reviews"]')!, term);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
  }
  expect(list).toHaveBeenCalledTimes(1);
  expect(document.body.textContent).toContain("latest 50 questions");
});
