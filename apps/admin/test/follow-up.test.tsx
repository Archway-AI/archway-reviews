// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { StudioApp } from "../src/studio/StudioApp.tsx";
import { useStudio } from "../src/studio/runtime.tsx";
import { parseStudioSession } from "../src/studio/session.ts";
import { STUDIO_VIEWS } from "../src/studio/views.ts";
import { BulkFollowUp } from "../src/studio/views/reviews/BulkFollowUp.tsx";
import { afterEach, expect, it, vi } from "vitest";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import { ReviewsAdminApiError } from "../src/client.ts";
import { FollowUpPanel } from "../src/studio/views/reviews/FollowUpPanel.tsx";
import { QueueTab } from "../src/studio/views/reviews/QueueTab.tsx";
import { ReviewsView } from "../src/studio/views/ReviewsView.tsx";
import {
  mount,
  byText,
  click,
  settle,
  setValue,
  runtimeFor,
  deferred,
  textareaByLabel,
} from "./dom-harness.tsx";
import { setupStatus } from "./setup-fixture.ts";
import type { ReviewWorkspace } from "../../../src/domain/review-views.ts";

const mounted: { unmount: () => void }[] = [];
afterEach(() => {
  for (const v of mounted.splice(0)) v.unmount();
});
const sampleId = "rev-d-201";
const queueOptions = {
  assignment: "unassigned",
  escalation: "open",
  limit: 25,
  offset: 0,
} as const;
const mountPanel = (client: ReturnType<typeof createSampleReviewsAdminClient>) => {
  const reloadList = vi.fn();
  const view = mount(<FollowUpPanel reviewId={sampleId} reloadList={reloadList} />, { client });
  mounted.push(view);
  return { ...view, reloadList };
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
  for (const label of ["Publish", "Reject", "Escalate"])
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
  const { container: root, runtime, reloadList } = mountPanel(client);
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
  expect(reloadList).toHaveBeenCalledOnce();
  expect(runtime.invalidate).not.toHaveBeenCalled();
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

function ReviewsWithRecheck() {
  const { invalidate } = useStudio();
  return (
    <>
      <button onClick={invalidate}>Recheck tenant</button>
      <ReviewsView />
    </>
  );
}

async function openVerifiedQueue() {
  const client = createSampleReviewsAdminClient();
  await client.saveReviewFollowUp(sampleId, {
    version: 0,
    tags: [],
    assignment: "keep",
    escalated: true,
    note: "",
  });
  const nextSetup = deferred<ReturnType<typeof setupStatus>>();
  const setup = vi
    .spyOn(client, "getSetupStatus")
    .mockResolvedValueOnce(setupStatus())
    .mockReturnValue(nextSetup.promise);
  const list = vi.spyOn(client, "listDecidedReviews");
  const session = parseStudioSession({
    mode: "live",
    shopifyEmbedded: true,
    shopifyApiKey: "test",
    storeName: "Fieldwork Goods",
    storeDomain: "fieldwork-goods.myshopify.com",
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  mounted.push({
    unmount: () => {
      act(() => root.unmount());
      container.remove();
    },
  });
  act(() =>
    root.render(
      <StudioApp
        session={session}
        client={client}
        views={{ ...STUDIO_VIEWS, reviews: ReviewsWithRecheck }}
        initialLocation={{ route: "reviews", tab: "published", focus: false, embedded: true }}
      />,
    ),
  );
  await settle();
  click(byText(container, "button", "Filter"));
  click(byText(document.body, "button", "Unassigned escalations"));
  await settle();
  click(byText(document.body, "button", "Cards"));
  click(byText(document.body, "button", "Done"));
  const card = () => container.querySelector<HTMLElement>(`[data-review-card="${sampleId}"]`);
  click(byText(card()!, "button", "Reply"));
  await settle();
  const drawer = document.querySelector<HTMLElement>("[data-review-drawer]")!;
  const button = (name: string) => byText<HTMLButtonElement>(drawer, "button", name);
  click(button("Open team follow-up"));
  await settle();
  return { client, container, drawer, button, card, list, setup, nextSetup };
}

it.each(["saved", "lost", "stale"])(
  "keeps a citation claim in the verified drawer through a %s response",
  async (outcome) => {
    const { client, drawer, button, list } = await openVerifiedQueue();
    const note = textareaByLabel(drawer, "Private team note");
    setValue(note, "Unsent note");
    const evidence = await client.getFitEvidence("boots");
    const cited = "rev-d-202";
    const citations = [sampleId, cited].map((reviewId) => ({
      reviewId,
      revision: 1,
      signal: "narrow" as const,
      quote: "Runs narrow.",
      domain: "footwear" as const,
    }));
    vi.spyOn(client, "getFitEvidence").mockResolvedValue({
      ...evidence,
      current: { ...evidence.current, citations },
    });
    const before = {
      reviewId: cited,
      version: 2,
      owner: null,
      mine: false,
      canRelease: false,
      note: "another private note",
      escalated: true,
      tags: [],
      history: [],
    };
    const after = { ...before, owner: "operator", mine: true, canRelease: true, version: 3 };
    const get = vi
      .spyOn(client, "getReviewFollowUp")
      .mockResolvedValueOnce(before)
      .mockResolvedValueOnce(after);
    const save = vi.spyOn(client, "saveReviewFollowUp").mockImplementationOnce(async () => {
      if (outcome === "lost") throw new Error("lost reply");
      if (outcome === "stale") throw new ReviewsAdminApiError(409, "command_conflict", "busy");
      return after;
    });
    const page = await client.listDecidedReviews(queueOptions);
    const next = deferred<typeof page>();
    list.mockClear().mockReturnValueOnce(next.promise);
    click(button("Check published reviews"));
    await settle();
    const summary = drawer.querySelector("summary")!;
    click(summary);
    await settle();
    const panel = drawer.querySelector<HTMLElement>('[aria-label="Product fit"]')!;
    const actions = () =>
      [...panel.querySelectorAll<HTMLButtonElement>("button")].filter(
        (b) => b.textContent === "Check follow-up",
      );
    expect(actions()).toHaveLength(1);
    const check = actions()[0]!;
    check.focus();
    click(check);
    await settle();
    expect(get).toHaveBeenCalledExactlyOnceWith(cited);
    expect(check.textContent).toBe("Assign to me");
    click(check);
    await settle();
    if (outcome === "stale") {
      expect(panel.textContent).toContain("Refresh evidence");
      click(check);
      await settle();
      expect(get).toHaveBeenCalledOnce();
      expect(list).not.toHaveBeenCalled();
    } else {
      if (outcome === "lost") {
        expect(list).not.toHaveBeenCalled();
        click(check);
        await settle();
      }
      expect(list).toHaveBeenCalledExactlyOnceWith(queueOptions);
      expect(check.isConnected).toBe(true);
      expect(panel.textContent).toContain("Assigned to you.");
      await act(async () => next.resolve(page));
      expect(document.activeElement).toBe(check);
      expect(panel.textContent).toContain("Assigned to you.");
    }
    expect(save).toHaveBeenCalledOnce();
    expect(note.value).toBe("Unsent note");
    expect(drawer.textContent).not.toContain(before.note);
  },
);

it("keeps a verified drawer, draft and filters through claim and handoff until tenant revalidation", async () => {
  const { client, container, drawer, button, card, list, setup, nextSetup } =
    await openVerifiedQueue();
  const write = client.saveReviewFollowUp;
  const saves = vi.spyOn(client, "saveReviewFollowUp");
  const send = vi.spyOn(client, "postReply");
  const reply = textareaByLabel(drawer, "Reply");
  setValue(reply, "Unsent draft");
  for (const action of ["Assign to me", "Hand off to team"]) {
    const pending = deferred<void>();
    saves.mockClear().mockImplementationOnce(async (id, edit) => {
      await pending.promise;
      return write(id, edit);
    });
    list.mockClear();
    click(button(action));
    const save = button("Save follow-up");
    save.focus();
    click(save);
    expect(save.getAttribute("aria-disabled")).toBe("true");
    expect(textareaByLabel(drawer, "Private team note").disabled).toBe(true);
    click(save);
    expect(saves).toHaveBeenCalledOnce();
    expect(list).not.toHaveBeenCalled();
    if (action === "Hand off to team") reply.focus();
    await act(async () => pending.resolve());
    expect(drawer.isConnected).toBe(true);
    expect(document.activeElement).toBe(action === "Assign to me" ? save : reply);
    expect(save.hasAttribute("aria-disabled")).toBe(false);
    expect(textareaByLabel(drawer, "Reply").value).toBe("Unsent draft");
    expect(setup).toHaveBeenCalledOnce();
    expect(list).toHaveBeenCalledExactlyOnceWith(queueOptions);
    expect(Boolean(card())).toBe(action === "Hand off to team");
  }
  expect(send).not.toHaveBeenCalled();
  click(byText(container, "button", "Recheck tenant"));
  await settle();
  expect(setup).toHaveBeenCalledTimes(2);
  expect(drawer.isConnected).toBe(false);
  expect(container.textContent).not.toContain("Unassigned escalations");
  await act(async () =>
    nextSetup.resolve(setupStatus({ host: { shopDomain: "other.myshopify.com" } })),
  );
  expect(container.textContent).not.toContain("Unassigned escalations");
  expect(document.querySelector("[data-review-drawer]")).toBeNull();
});

it.each(["saved", "conflict", "shop changed"])(
  "handles a claim that settles after the drawer closes (%s)",
  async (outcome) => {
    const { client, container, drawer, button, card, list, setup, nextSetup } =
      await openVerifiedQueue();
    const pending = deferred<void>();
    const write = client.saveReviewFollowUp;
    const save = vi.spyOn(client, "saveReviewFollowUp").mockImplementationOnce(async (id, edit) => {
      await pending.promise;
      if (outcome === "conflict") throw new ReviewsAdminApiError(409, "command_conflict", "busy");
      return write(id, edit);
    });
    list.mockClear();
    setValue(textareaByLabel(drawer, "Private team note"), "Internal claim details");
    click(button("Assign to me"));
    click(button("Save follow-up"));
    expect(save).toHaveBeenCalledOnce();
    act(() => {
      drawer.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await settle();
    expect(drawer.isConnected).toBe(false);
    expect(card()).not.toBeNull();
    expect(list).not.toHaveBeenCalled();
    if (outcome === "shop changed") {
      click(byText(container, "button", "Recheck tenant"));
      await act(async () =>
        nextSetup.resolve(setupStatus({ host: { shopDomain: "other.myshopify.com" } })),
      );
      expect(container.textContent).not.toContain("Unassigned escalations");
      list.mockClear();
    }
    await act(async () => pending.resolve());
    expect(document.querySelector("[data-review-drawer]")).toBeNull();
    expect(document.body.textContent).not.toMatch(
      /Team follow-up saved|Internal claim details|Someone else changed/,
    );
    expect(setup).toHaveBeenCalledTimes(outcome === "shop changed" ? 2 : 1);
    if (outcome === "saved") {
      expect(list).toHaveBeenCalledExactlyOnceWith(queueOptions);
      expect(card()).toBeNull();
    } else {
      expect(list).not.toHaveBeenCalled();
      if (outcome === "conflict") expect(card()).not.toBeNull();
      else expect(container.textContent).not.toContain("Unassigned escalations");
    }
  },
);

it.each(["lost response", "conflict"])(
  "refreshes the filtered queue only after a successful reconciliation (%s)",
  async (failure) => {
    const { client, drawer, button, card, list, setup } = await openVerifiedQueue();
    const write = client.saveReviewFollowUp;
    vi.spyOn(client, "saveReviewFollowUp").mockImplementationOnce(async (id, edit) => {
      if ("citation" in edit) throw new Error("Expected a full team edit");
      if (failure === "conflict") {
        await write(id, {
          ...edit,
          assignment: "keep",
          escalated: false,
          note: "Updated elsewhere",
        });
        throw new ReviewsAdminApiError(409, "command_conflict", "busy");
      }
      await write(id, edit);
      throw new Error("Disconnected");
    });
    list.mockClear();
    setValue(textareaByLabel(drawer, "Private team note"), "Team draft");
    click(button("Assign to me"));
    click(button("Save follow-up"));
    await settle();
    vi.spyOn(client, "getReviewFollowUp").mockRejectedValueOnce(new Error("Still offline"));
    click(button("Discard draft and reload"));
    await settle();
    expect(textareaByLabel(drawer, "Private team note").value).toBe("Team draft");
    expect(card()).not.toBeNull();
    expect(list).not.toHaveBeenCalled();
    click(button("Discard draft and reload"));
    await settle();
    expect(textareaByLabel(drawer, "Private team note").value).toBe(
      failure === "conflict" ? "Updated elsewhere" : "Team draft",
    );
    expect(list).toHaveBeenCalledExactlyOnceWith(queueOptions);
    expect(card()).toBeNull();
    expect(setup).toHaveBeenCalledOnce();
    expect(document.body.textContent).not.toContain("Team follow-up saved");
  },
);

it("keeps the draft when the receipt cannot confirm both handoff changes", async () => {
  const client = createSampleReviewsAdminClient();
  const claimed = await client.saveReviewFollowUp(sampleId, {
    version: 0,
    tags: [],
    assignment: "claim",
    escalated: false,
    note: "",
  });
  const { container: root, reloadList } = mountPanel(client);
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
  expect(reloadList).not.toHaveBeenCalled();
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
  rerender(<FollowUpPanel reviewId="rev-d-202" reloadList={vi.fn()} />);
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
  expect(list).toHaveBeenLastCalledWith(queueOptions);
});

it("checks again for a colleague’s handoff when the empty queue is reopened", async () => {
  const client = createSampleReviewsAdminClient();
  const list = vi.spyOn(client, "listDecidedReviews");
  const runtime = runtimeFor(client);
  const view = mount(<ReviewsView />, {
    runtime: { ...runtime, location: { ...runtime.location, tab: "published" } },
  });
  mounted.push(view);
  await settle();
  const open = async () => {
    list.mockClear();
    click(byText(view.container, "button", "Unassigned escalations"));
    await settle();
    expect(list).toHaveBeenCalledExactlyOnceWith(queueOptions);
  };
  await open();
  expect(view.container.querySelector("[data-decided-row]")).toBeNull();
  await client.saveReviewFollowUp(sampleId, {
    version: 0,
    tags: [],
    assignment: "claim",
    escalated: false,
    note: "",
  });
  await client.saveReviewFollowUp(sampleId, {
    version: 1,
    tags: [],
    assignment: "release",
    escalated: true,
    note: "",
  });
  await open();
  expect(view.container.querySelector("[data-decided-row]")?.getAttribute("data-decided-row")).toBe(
    sampleId,
  );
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
      <FollowUpPanel reviewId={sampleId} reloadList={vi.fn()} />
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

it("offers saved view recovery above the closed filters", async () => {
  const client = createSampleReviewsAdminClient();
  const load = vi.spyOn(client, "getReviewViews").mockRejectedValueOnce(new Error("offline"));
  const runtime = runtimeFor(client);
  const view = mount(<ReviewsView />, {
    runtime: { ...runtime, location: { ...runtime.location, tab: "published" } },
  });
  mounted.push(view);
  await settle();
  const reload = byText(view.container, "button", "Reload views");
  expect(reload.closest('[role="alert"]')?.textContent).toContain("Could not load saved views");
  expect(reload.closest("details, .hidden")).toBeNull();
  click(reload);
  await settle();
  expect(load).toHaveBeenCalledTimes(2);
  expect(view.container.textContent).not.toContain("Could not load saved views");
});
