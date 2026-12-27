// @vitest-environment happy-dom
import { act } from "react";
import { BulkFollowUp } from "../src/studio/views/reviews/BulkFollowUp.tsx";
import { afterEach, expect, it, vi } from "vitest";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import { ReviewsAdminApiError } from "../src/client.ts";
import { FollowUpPanel } from "../src/studio/views/reviews/FollowUpPanel.tsx";
import { QueueTab } from "../src/studio/views/reviews/QueueTab.tsx";
import { ReviewsView } from "../src/studio/views/ReviewsView.tsx";
import { mount, byText, click, settle, setValue, runtimeFor, deferred } from "./dom-harness.tsx";
import type { ReviewWorkspace } from "../../../src/domain/review-views.ts";

const mounted: ReturnType<typeof mount>[] = [];
afterEach(() => {
  for (const v of mounted.splice(0)) v.unmount();
});
const sampleId = "rev-d-201";
const mountPanel = (client: ReturnType<typeof createSampleReviewsAdminClient>) => {
  const view = mount(<FollowUpPanel reviewId={sampleId} />, { client });
  mounted.push(view);
  return view;
};
const saved: ReviewWorkspace = {
  version: 1,
  shared: [],
  views: [
    {
      name: "My escalations",
      layout: "table",
      shared: false,
      pinned: false,
      defaultView: true,
      filters: {
        state: "all",
        rating: "all",
        reply: "all",
        subject: "all",
        productId: "",
        assignment: "mine",
        escalation: "open",
        tag: "fit",
      },
    },
  ],
};

it("escalates and clears a pending review without a decision or a public reply", async () => {
  const client = createSampleReviewsAdminClient();
  const delay = deferred<void>();
  const save = client.setPendingEscalation;
  vi.spyOn(client, "setPendingEscalation").mockImplementationOnce(async (id, cmd) => {
    await delay.promise;
    return save(id, cmd);
  });
  const decide = vi.spyOn(client, "decideReview");
  const send = vi.spyOn(client, "postReply");
  const view = mount(<QueueTab />, { client });
  mounted.push(view);
  await settle();
  const pending = (await client.getModerationQueue()).find((i) => i.review.state === "pending")!;
  const read = () => client.getModerationItem(pending.review.id);
  const card = () =>
    view.container.querySelector<HTMLElement>('[data-queue-item="' + pending.review.id + '"]')!;
  click(card().querySelector<HTMLElement>('[role="checkbox"]')!);
  const publishSelected = () =>
    byText<HTMLButtonElement>(view.container, "button", "Publish selected (1)");
  expect(publishSelected().disabled).toBe(false);
  click(byText(card(), "button", "Escalate"));
  await settle();
  expect(publishSelected().disabled).toBe(true);
  for (const label of ["Publish", "Reject…", "Escalate"])
    expect(byText<HTMLButtonElement>(card(), "button", label).disabled).toBe(true);
  await act(async () => delay.resolve());
  expect(publishSelected().disabled).toBe(false);
  expect((await read()).escalation).toEqual({ escalated: true, version: 1 });
  expect(view.runtime.invalidate).toHaveBeenCalledOnce();
  view.rerender(<QueueTab key="reopened" />);
  await settle();
  expect(card().textContent).toContain("Escalated");
  expect(card().textContent).toContain("deadline");
  click(byText(card(), "button", "Clear escalation"));
  await settle();
  expect((await read()).escalation).toEqual({ escalated: false, version: 2 });
  expect((await read()).review).toEqual(pending.review);
  expect(decide).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it("loads a note on demand, saves it separately and exposes only badges in the list", async () => {
  const client = createSampleReviewsAdminClient();
  const read = vi.spyOn(client, "getReviewFollowUp");
  const send = vi.spyOn(client, "postReply");
  const { container: root, runtime } = mountPanel(client);
  const button = (name: string) => byText<HTMLButtonElement>(root, "button", name);
  expect(read).not.toHaveBeenCalled();
  click(button("Open team follow-up"));
  await settle();
  click(button("Assign to me"));
  const tags = root.querySelector<HTMLInputElement>("input[maxlength]")!;
  setValue(tags, "Fit, FIT");
  expect(button("Save follow-up").disabled).toBe(true);
  setValue(tags, "Fit, Packaging");
  setValue(root.querySelector("textarea")!, "For colleagues only");
  click(root.querySelector('input[type="checkbox"]')!);
  click(button("Save follow-up"));
  await settle();
  expect(root.textContent).toContain("Assigned to you");
  expect(root.textContent).toContain("Recent team activity");
  const filtered = await client.listDecidedReviews({
    assignment: "mine",
    tag: "fit",
    escalation: "open",
  });
  expect(filtered).toMatchObject({
    total: 1,
    items: [
      { id: sampleId, followUp: { tags: ["fit", "packaging"], escalated: true, assigned: true } },
    ],
  });
  expect(JSON.stringify(filtered)).not.toContain("For colleagues only");
  expect(await client.exportReviewRatings({ assignment: "mine" })).toHaveLength(1);
  expect(send).not.toHaveBeenCalled();
  expect(runtime.invalidate).toHaveBeenCalled();
});

it("stages a handoff, restores the draft on undo and saves the release and escalation together", async () => {
  const client = createSampleReviewsAdminClient();
  const save = vi.spyOn(client, "saveReviewFollowUp");
  const send = vi.spyOn(client, "postReply");
  const { container: root } = mountPanel(client);
  const press = (label: string) => click(byText(root, "button", label));
  press("Open team follow-up");
  await settle();
  expect(root.textContent).not.toContain("Hand off to team");
  press("Assign to me");
  press("Save follow-up");
  await settle();
  const check = root.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  setValue(root.querySelector("textarea")!, "Keep this private");
  press("Hand off to team");
  expect(check.checked).toBe(true);
  expect(check.disabled).toBe(true);
  expect(save).toHaveBeenCalledTimes(1);
  press("Undo assignment change");
  expect(check.checked).toBe(false);
  expect(check.disabled).toBe(false);
  expect(root.querySelector("textarea")!.value).toBe("Keep this private");
  press("Hand off to team");
  press("Save follow-up");
  await settle();
  expect(save).toHaveBeenCalledTimes(2);
  expect(save).toHaveBeenLastCalledWith(sampleId, {
    assignment: "release",
    version: 1,
    escalated: true,
    note: "Keep this private",
    tags: [],
  });
  expect(root.textContent).toContain("Unassigned");
  expect(root.textContent).not.toContain("Hand off to team");
  const page = await client.listDecidedReviews({ assignment: "unassigned", escalation: "open" });
  expect(page.items.map((item) => item.id)).toEqual([sampleId]);
  expect(JSON.stringify(page)).not.toContain("Keep this private");
  expect(send).not.toHaveBeenCalled();
});

it("keeps the draft when the receipt cannot confirm both handoff changes", async () => {
  const client = createSampleReviewsAdminClient();
  const claimed = await client.saveReviewFollowUp(sampleId, {
    version: 0,
    tags: [],
    assignment: "claim",
    escalated: false,
    note: "",
  });
  const { container: root } = mountPanel(client);
  const press = (label: string) => click(byText(root, "button", label));
  press("Open team follow-up");
  await settle();
  vi.spyOn(client, "saveReviewFollowUp").mockResolvedValueOnce({
    ...claimed,
    owner: null,
    mine: false,
    canRelease: false,
    version: claimed.version + 1,
  });
  setValue(root.querySelector("textarea")!, "Private draft");
  press("Hand off to team");
  press("Save follow-up");
  await settle();
  expect(root.textContent).toContain("Could not confirm your changes");
  expect(root.querySelector("textarea")!.value).toBe("Private draft");
  expect(byText<HTMLButtonElement>(root, "button", "Save follow-up").disabled).toBe(true);
  press("Discard draft and reload");
  await settle();
  expect(root.textContent).toContain("Assigned to you");
});

it("keeps another operator's claim intact when release is unavailable", async () => {
  const client = createSampleReviewsAdminClient();
  const current = await client.getReviewFollowUp(sampleId);
  vi.spyOn(client, "getReviewFollowUp").mockResolvedValue({
    ...current,
    owner: "another",
    mine: false,
    canRelease: false,
  });
  const { container: root } = mountPanel(client);
  click(byText(root, "button", "Open team follow-up"));
  await settle();
  expect(root.textContent).toContain("Assigned to another");
  expect(root.textContent).not.toMatch(/Hand off to team|Release claim|Assign to me/);
});

it("preserves a conflicting draft until discarded and clears the panel on review change", async () => {
  const client = createSampleReviewsAdminClient();
  const { container: root, rerender } = mountPanel(client);
  click(byText(root, "button", "Open team follow-up"));
  await settle();
  const note = root.querySelector("textarea")!;
  setValue(note, "Private draft");
  vi.spyOn(client, "saveReviewFollowUp").mockRejectedValueOnce(
    new ReviewsAdminApiError(409, "command_conflict", "busy"),
  );
  click(byText(root, "button", "Save follow-up"));
  await settle();
  expect(root.textContent).toContain("Someone else changed");
  expect(note.value).toBe("Private draft");
  click(byText(root, "button", "Discard draft and reload"));
  await settle();
  expect(root.querySelector("textarea")!.value).toBe("");
  rerender(<FollowUpPanel reviewId="rev-d-202" />);
  expect(root.querySelector("textarea")).toBeNull();
});

function inbox() {
  const client = createSampleReviewsAdminClient();
  const pending = deferred<ReviewWorkspace>();
  vi.spyOn(client, "getReviewViews").mockReturnValueOnce(pending.promise);
  const list = vi.spyOn(client, "listDecidedReviews");
  const runtime = runtimeFor(client);
  const view = mount(<ReviewsView />, {
    runtime: { ...runtime, location: { ...runtime.location, tab: "published" } },
  });
  mounted.push(view);
  return { root: view.container, list, load: () => act(async () => pending.resolve(saved)) };
}

it("restores a personal default including the team filters", async () => {
  const { list, load } = inbox();
  await load();
  await settle();
  expect(list).toHaveBeenLastCalledWith({
    assignment: "mine",
    escalation: "open",
    tag: "fit",
    limit: 25,
    offset: 0,
  });
});

it("does not overwrite operator input when a default arrives late", async () => {
  const { root, list, load } = inbox();
  click(byText(root, "button", "Store reviews"));
  await load();
  await settle();
  expect(list).toHaveBeenLastCalledWith({ subject: "store", limit: 25, offset: 0 });
});

it("opens every unassigned escalation without carrying over an earlier filter or late default", async () => {
  const { root, list, load } = inbox();
  click(byText(root, "button", "Store reviews"));
  click(byText(root, "button", "Unassigned escalations"));
  await load();
  await settle();
  expect(list).toHaveBeenLastCalledWith({
    assignment: "unassigned",
    escalation: "open",
    limit: 25,
    offset: 0,
  });
});

it("previews across pages, keeps exclusions and requires confirmation to make changes", async () => {
  const client = createSampleReviewsAdminClient();
  const page = await client.listDecidedReviews({ limit: 2 });
  const next = await client.listDecidedReviews({ limit: 2, offset: 2 });
  expect(next.items.length).toBeGreaterThan(0);
  const view = mount(<BulkFollowUp options={{ limit: 2, offset: 0 }} page={page} />, { client });
  mounted.push(view);
  const root = view.container;
  setValue(root.querySelector<HTMLInputElement>("input[maxlength]")!, "Priority");
  click(root.querySelector('input[type="checkbox"]')!);
  view.rerender(<BulkFollowUp options={{ limit: 2, offset: 2 }} page={next} />);
  click(byText(root, "button", "Preview update"));
  await settle();
  const apply = byText(root, "button", /Apply to/);
  expect((await client.listDecidedReviews({ tag: "priority" })).total).toBe(0);
  click(apply);
  await settle();
  const tagged = await client.listDecidedReviews({ tag: "priority" });
  expect(tagged.total).toBe(page.total - 1);
  expect((await client.getReviewFollowUp(page.items[0]!.id)).tags).not.toContain("priority");
  expect(view.runtime.invalidate).toHaveBeenCalled();
});

it("resets previews for a different filter and handles outdated counts without applying", async () => {
  const client = createSampleReviewsAdminClient();
  const page = await client.listDecidedReviews({});
  const view = mount(<BulkFollowUp options={{}} page={page} />, { client });
  mounted.push(view);
  const root = view.container;
  const preview = async () => {
    setValue(root.querySelector<HTMLInputElement>("input[maxlength]")!, "priority");
    click(byText(root, "button", "Preview update"));
    await settle();
  };
  await preview();
  expect(root.textContent).toContain("Apply to");
  view.rerender(
    <BulkFollowUp options={{ state: "published" }} page={{ ...page, total: page.total + 1 }} />,
  );
  expect(root.textContent).not.toContain("Apply to");
  await preview();
  expect(root.textContent).toContain("Matches changed");
  expect(root.textContent).not.toContain("Apply to");
  view.rerender(<BulkFollowUp options={{}} page={{ ...page, total: 1001 }} />);
  expect(root.textContent).toContain("Narrow the filters");
  expect(root.textContent).not.toContain("Preview update");
});

it("keeps private team content and saved selections closed for a mismatched store", async () => {
  const client = createSampleReviewsAdminClient();
  const load = vi.spyOn(client, "getReviewViews");
  const page = await client.listDecidedReviews({});
  const runtime = runtimeFor(client);
  const view = mount(
    <>
      <ReviewsView />
      <FollowUpPanel reviewId={sampleId} />
      <BulkFollowUp page={page} options={{}} />
    </>,
    {
      runtime: { ...runtime, location: { ...runtime.location, tab: "published" } },
      tenant: {
        state: "mismatch",
        tenantId: "a",
        store: { domain: "one", name: "A", timezone: "UTC" },
        expectedDomain: "two",
      },
    },
  );
  mounted.push(view);
  await settle();
  expect(load).not.toHaveBeenCalled();
  expect(view.container.textContent).not.toContain("Open team follow-up");
  expect(view.container.textContent).not.toContain("Unassigned escalations");
  expect(view.container.textContent).not.toContain("Preview update");
});
