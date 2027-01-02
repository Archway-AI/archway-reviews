// @vitest-environment happy-dom
import { act, type ReactNode, useMemo, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ReviewsAdminApiError, type ReviewsAdminClient } from "../src/client.ts";
import { StudioProvider } from "../src/studio/runtime.tsx";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import { DecidedTab } from "../src/studio/views/reviews/DecidedTab.tsx";
import { MAX_NOTE_CHARS } from "../../../src/domain/reasons.ts";
import { QueueTab } from "../src/studio/views/reviews/QueueTab.tsx";
import {
  byText,
  click,
  deferred,
  mount,
  runtimeFor,
  selectValue,
  setValue,
  settle,
  textareaByLabel,
} from "./dom-harness.tsx";

const sample = createSampleReviewsAdminClient({ now: () => new Date("2026-12-01T12:00:00Z") });

const mounted: { unmount: () => void }[] = [];
afterEach(() => {
  for (const view of mounted.splice(0)) view.unmount();
});

type Decided = Awaited<ReturnType<ReviewsAdminClient["decideReview"]>>;

const dialog = () => document.body.querySelector<HTMLElement>('[role="dialog"]');

const drawer = () =>
  document.body.querySelector<HTMLElement>(".aui-side-panel:has([data-review-drawer])");
const nested = () =>
  [...document.body.querySelectorAll<HTMLElement>('[role="dialog"]')].find(
    (element) => !element.classList.contains("aui-side-panel"),
  ) ?? null;

function pressEscape() {
  act(() => {
    (dialog() as HTMLElement).dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
  });
}

describe("P2-14 a delayed decision closes only its own drawer session", () => {
  it("keeps another review's drawer and reply draft open", async ({ onTestFinished }) => {
    const errors = vi.spyOn(console, "error");
    onTestFinished(() => {
      errors.mockRestore();
    });
    const page = await sample.listDecidedReviews({ limit: 100 });
    const a = page.items.find((item) => item.state === "rejected");
    const b = page.items.find((item) => item.id !== a?.id && item.title);
    if (!a || !b) throw new Error("sample needs a rejected review and another titled review");
    const gate = deferred<Decided>();
    const decideReview = vi.fn(() => gate.promise);
    const view = mount(<DecidedTab />, {
      client: {
        ...sample,
        listDecidedReviews: async () => ({ ...page, items: [a, b], total: 2 }),
        decideReview,
      },
    });
    mounted.push(view);
    await settle();

    click(view.container.querySelector(`[data-decided-row="${a.id}"]`) as HTMLElement);
    await settle();
    click(byText(dialog() as HTMLElement, "button", "Revert"));
    click(byText(nested() as HTMLElement, "button", "Yes, revert"));
    expect(decideReview).toHaveBeenCalledOnce();
    click(byText(nested() as HTMLElement, "button", "Cancel"));
    await settle();
    pressEscape();
    await settle();
    expect(dialog()).toBeNull();

    click(view.container.querySelector(`[data-decided-row="${b.id}"]`) as HTMLElement);
    await settle();
    setValue(textareaByLabel(drawer()!, "Reply"), "Thanks for writing in.");

    gate.resolve({} as Decided);
    await settle();

    expect(dialog()?.textContent).toContain(b.title);
    expect(textareaByLabel(drawer()!, "Reply").value).toBe("Thanks for writing in.");
    expect(errors.mock.calls.flat().join(" ")).not.toContain("children with the same key");
  });
});

describe("P2-14 a delayed rejection closes only its own evidence session", () => {
  it("keeps another review's evidence dialog and draft open", async () => {
    const [a, b] = await sample.getModerationQueue();
    if (!a || !b) throw new Error("sample queue needs two reviews");
    const gate = deferred<Decided>();
    const decideReview = vi.fn(() => gate.promise);
    const view = mount(<QueueTab />, {
      client: { ...sample, getModerationQueue: async () => [a, b], decideReview },
    });
    mounted.push(view);
    await settle();
    const card = (id: string) =>
      view.container.querySelector<HTMLElement>(`[data-queue-item="${id}"]`) as HTMLElement;
    const fillNote = (note: string) => {
      const open = dialog() as HTMLElement;
      selectValue(open.querySelector("select") as HTMLSelectElement, "fake");
      selectValue(open.querySelectorAll("select")[1] as HTMLSelectElement, "note");
      setValue(open.querySelector("textarea") as HTMLTextAreaElement, note);
    };

    click(byText(card(a.review.id), "button", "Reject"));
    fillNote("The same text was posted on several other products.");
    click(byText(dialog() as HTMLElement, "button", "Reject review"));
    expect(decideReview).toHaveBeenCalledOnce();
    click(byText(dialog() as HTMLElement, "button", "Cancel"));
    await settle();
    expect(dialog()).toBeNull();

    click(byText(card(b.review.id), "button", "Reject"));
    fillNote("This one reads like a paid placement from a reseller.");
    const rejectButton = (id: string) => byText(card(id), "button", "Reject") as HTMLButtonElement;
    expect(rejectButton(a.review.id).disabled).toBe(true);
    expect(rejectButton(b.review.id).disabled).toBe(false);

    gate.resolve({} as Decided);
    await settle();

    expect(dialog()).not.toBeNull();
    expect(dialog()?.querySelector("textarea")?.value).toBe(
      "This one reads like a paid placement from a reseller.",
    );
  });
});

describe("R5-8 the moderator note matches the server cap", () => {
  it("caps the note textarea at MAX_NOTE_CHARS", async () => {
    const [a] = await sample.getModerationQueue();
    if (!a) throw new Error("sample queue needs a review");
    const view = mount(<QueueTab />, {
      client: { ...sample, getModerationQueue: async () => [a] },
    });
    mounted.push(view);
    await settle();
    const card = view.container.querySelector<HTMLElement>(`[data-queue-item="${a.review.id}"]`);
    click(byText(card as HTMLElement, "button", "Reject"));
    const open = dialog() as HTMLElement;
    selectValue(open.querySelector("select") as HTMLSelectElement, "fake");
    selectValue(open.querySelectorAll("select")[1] as HTMLSelectElement, "note");
    expect(open.querySelector("textarea")?.maxLength).toBe(MAX_NOTE_CHARS);
  });
});

describe("P2-10 a canceled nested decision never closes the drawer's replacement dialog", () => {
  it("keeps the drawer and the reopened Change reason draft open", async () => {
    const page = await sample.listDecidedReviews({ limit: 100 });
    const a = page.items.find((item) => item.state === "rejected");
    if (!a) throw new Error("sample needs a rejected review");
    const gate = deferred<Decided>();
    const decideReview = vi.fn(() => gate.promise);
    const view = mount(<DecidedTab />, {
      client: {
        ...sample,
        listDecidedReviews: async () => ({ ...page, items: [a], total: 1 }),
        decideReview,
      },
    });
    mounted.push(view);
    await settle();
    const fillNote = (note: string) => {
      const open = nested() as HTMLElement;
      selectValue(open.querySelector("select") as HTMLSelectElement, "fake");
      selectValue(open.querySelectorAll("select")[1] as HTMLSelectElement, "note");
      setValue(open.querySelector("textarea") as HTMLTextAreaElement, note);
    };
    const submit = () =>
      byText<HTMLButtonElement>(nested() as HTMLElement, "button", /Save reason|Saving…/);

    click(view.container.querySelector(`[data-decided-row="${a.id}"]`) as HTMLElement);
    await settle();
    click(byText(drawer() as HTMLElement, "button", "Change reason"));
    fillNote("The same text was posted on several other products.");
    click(submit());
    expect(decideReview).toHaveBeenCalledOnce();
    click(byText(nested() as HTMLElement, "button", "Cancel"));
    await settle();
    expect(nested()).toBeNull();

    click(byText(drawer() as HTMLElement, "button", "Change reason"));
    fillNote("This one reads like a paid placement from a reseller.");
    expect(submit().textContent).toBe("Save reason");

    gate.resolve({} as Decided);
    await settle();

    expect(drawer()).not.toBeNull();
    expect(nested()?.querySelector("textarea")?.value).toBe(
      "This one reads like a paid placement from a reseller.",
    );
  });
});

/** Mounts `node` under a runtime whose revision bumps on `refresh()`, like a background reload. */
function mountRefreshable(node: ReactNode, client: Partial<ReviewsAdminClient>) {
  let bump: (() => void) | undefined;
  function Refreshable() {
    const [revision, setRevision] = useState(0);
    bump = () => setRevision((n) => n + 1);
    const runtime = useMemo(() => ({ ...runtimeFor(client), revision }), [revision]);
    return <StudioProvider runtime={runtime}>{node}</StudioProvider>;
  }
  const view = mount(<Refreshable />, { client });
  mounted.push(view);
  return { ...view, refresh: () => act(() => bump?.()) };
}

function fillNestedNote(note: string) {
  const open = nested() as HTMLElement;
  selectValue(open.querySelector("select") as HTMLSelectElement, "fake");
  selectValue(open.querySelectorAll("select")[1] as HTMLSelectElement, "note");
  setValue(open.querySelector("textarea") as HTMLTextAreaElement, note);
}

const NOTE = "The same text was posted on several other products.";
const CHANGED = "This review changed while you were editing.";

describe("R7 P2-09 a drawer refresh never silently retargets a nested decision", () => {
  const cases: readonly [
    string,
    Item["state"],
    string,
    (item: Item) => Item,
    (item: Item) => Record<string, unknown>,
  ][] = [
    [
      "Hide",
      "published",
      "Hide",
      (item) => ({ ...item, revisionN: item.revisionN + 1 }),
      (item) => ({ action: "unpublish", revision: item.revisionN }),
    ],
    [
      "Change reason",
      "rejected",
      "Save reason",
      (item) => ({ ...item, decision: { ...item.decision, id: `${item.decision.id}-next` } }),
      (item) => ({ action: "change_reason", decisionId: item.decision.id }),
    ],
  ];

  it.each(cases)(
    "blocks %s on drift until the moderator refreshes the target",
    async (opener, state, submitLabel, drift, target) => {
      const page = await sample.listDecidedReviews({ limit: 100 });
      const original = page.items.find((item) => item.state === state);
      if (!original) throw new Error(`sample needs a ${state} review`);
      const changed = drift(original);
      let live = original;
      const decideReview = vi.fn(async () => ({}) as Decided);
      const view = mountRefreshable(<DecidedTab />, {
        ...sample,
        listDecidedReviews: async () => ({ ...page, items: [live], total: 1 }),
        decideReview,
      });
      await settle();
      const submit = () =>
        byText<HTMLButtonElement>(nested() as HTMLElement, "button", submitLabel);

      click(view.container.querySelector(`[data-decided-row="${original.id}"]`) as HTMLElement);
      await settle();
      click(byText(drawer() as HTMLElement, "button", opener));
      fillNestedNote(NOTE);
      expect(nested()?.textContent).not.toContain(CHANGED);

      live = changed;
      view.refresh();
      await settle();

      expect(nested()?.textContent).toContain(CHANGED);
      expect(submit().disabled).toBe(true);
      click(submit());
      expect(decideReview).not.toHaveBeenCalled();

      click(byText(nested() as HTMLElement, "button", "Refresh target"));
      expect(nested()?.textContent).not.toContain(CHANGED);
      expect(nested()?.querySelector("textarea")?.value).toBe(NOTE);
      expect(submit().disabled).toBe(false);
      click(submit());
      await settle();

      expect(decideReview).toHaveBeenCalledOnce();
      expect(decideReview).toHaveBeenCalledWith(original.id, {
        decision: { ...target(changed), reason: "fake", evidence: { kind: "note", text: NOTE } },
        commandId: expect.any(String),
      });
    },
  );
});

describe("R7 P2-10 Revert never inherits a nested decision's pending state", () => {
  it("offers Yes, revert and sends the revert while a canceled Change reason is in flight", async () => {
    const page = await sample.listDecidedReviews({ limit: 100 });
    const a = page.items.find((item) => item.state === "rejected");
    if (!a) throw new Error("sample needs a rejected review");
    const gate = deferred<Decided>();
    const decideReview = vi
      .fn<ReviewsAdminClient["decideReview"]>()
      .mockReturnValueOnce(gate.promise)
      .mockResolvedValueOnce({} as Decided);
    const view = mount(<DecidedTab />, {
      client: {
        ...sample,
        listDecidedReviews: async () => ({ ...page, items: [a], total: 1 }),
        decideReview,
      },
    });
    mounted.push(view);
    await settle();

    click(view.container.querySelector(`[data-decided-row="${a.id}"]`) as HTMLElement);
    await settle();
    click(byText(drawer() as HTMLElement, "button", "Change reason"));
    fillNestedNote(NOTE);
    click(byText(nested() as HTMLElement, "button", "Save reason"));
    expect(decideReview).toHaveBeenCalledOnce();
    click(byText(nested() as HTMLElement, "button", "Cancel"));
    await settle();
    expect(nested()).toBeNull();

    click(byText(drawer() as HTMLElement, "button", "Revert"));
    const confirm = byText<HTMLButtonElement>(nested() as HTMLElement, "button", "Yes, revert");
    expect(confirm.disabled).toBe(false);
    click(confirm);
    expect(decideReview).toHaveBeenCalledTimes(2);
    expect(decideReview).toHaveBeenLastCalledWith(a.id, {
      decision: { action: "revert", decisionId: a.decision.id },
      commandId: expect.any(String),
    });

    gate.resolve({} as Decided);
    await settle();
  });
});

type Item = Awaited<ReturnType<ReviewsAdminClient["listDecidedReviews"]>>["items"][number];

async function decidedSample(state: Item["state"]) {
  const page = await sample.listDecidedReviews({ limit: 100 });
  const item = page.items.find((candidate) => candidate.state === state);
  if (!item) throw new Error(`sample needs a ${state} review`);
  return { page, item };
}

function openDrawer(view: { container: HTMLElement }, id: string) {
  click(view.container.querySelector(`[data-decided-row="${id}"]`) as HTMLElement);
}

const CHECKING = "Checking latest review status…";

describe("R8 P2-02 Revert confirms only the decision it was opened for", () => {
  it("blocks Yes, revert after the latest decision changes until the target is reconfirmed", async () => {
    const { page, item: a } = await decidedSample("rejected");
    const b = { ...a, decision: { ...a.decision, id: `${a.decision.id}-next` } };
    let live = a;
    const decideReview = vi.fn(async () => ({}) as Decided);
    const view = mountRefreshable(<DecidedTab />, {
      ...sample,
      listDecidedReviews: async () => ({ ...page, items: [live], total: 1 }),
      decideReview,
    });
    await settle();
    const confirm = () =>
      byText<HTMLButtonElement>(nested() as HTMLElement, "button", "Yes, revert");

    openDrawer(view, a.id);
    await settle();
    click(byText(drawer() as HTMLElement, "button", "Revert"));
    live = b;
    view.refresh();
    await settle();

    expect(nested()?.textContent).toContain(CHANGED);
    expect(confirm().disabled).toBe(true);
    click(confirm());
    expect(decideReview).not.toHaveBeenCalled();

    click(byText(nested() as HTMLElement, "button", "Refresh target"));
    expect(confirm().disabled).toBe(false);
    click(confirm());
    expect(decideReview).toHaveBeenCalledWith(a.id, {
      decision: { action: "revert", decisionId: b.decision.id },
      commandId: expect.any(String),
    });
  });
});

describe("R8 P2-03 a cleared screening flag counts as target drift", () => {
  it("blocks Change reason when a flag clears on the same revision and decision", async () => {
    const { page, item } = await decidedSample("rejected");
    const flag = { id: "flag-1", check: "spam_links", span: "https://x.example", status: "open" };
    const original: Item = { ...item, flags: [flag] as Item["flags"] };
    const cleared: Item = { ...original, flags: [{ ...flag, status: "cleared" }] as Item["flags"] };
    let live = original;
    const decideReview = vi.fn(async () => ({}) as Decided);
    const view = mountRefreshable(<DecidedTab />, {
      ...sample,
      listDecidedReviews: async () => ({ ...page, items: [live], total: 1 }),
      decideReview,
    });
    await settle();
    const submit = () =>
      byText<HTMLButtonElement>(nested() as HTMLElement, "button", "Save reason");

    openDrawer(view, item.id);
    await settle();
    click(byText(drawer() as HTMLElement, "button", "Change reason"));
    fillNestedNote(NOTE);
    expect(submit().disabled).toBe(false);

    live = cleared;
    view.refresh();
    await settle();

    expect(nested()?.textContent).toContain(CHANGED);
    expect(submit().disabled).toBe(true);
    click(submit());
    expect(decideReview).not.toHaveBeenCalled();
    click(byText(nested() as HTMLElement, "button", "Refresh target"));
    expect(submit().disabled).toBe(false);
  });
});

describe("R8 P2-05 Refresh never adopts a target the open action no longer applies to", () => {
  it("offers only Close when a published review becomes unpublished under an open Unpublish", async () => {
    const { page, item: original } = await decidedSample("published");
    let live = original;
    const decideReview = vi.fn(async () => ({}) as Decided);
    const view = mountRefreshable(<DecidedTab />, {
      ...sample,
      listDecidedReviews: async () => ({ ...page, items: [live], total: 1 }),
      decideReview,
    });
    await settle();
    const submit = () => byText<HTMLButtonElement>(nested() as HTMLElement, "button", "Hide");

    openDrawer(view, original.id);
    await settle();
    click(byText(drawer() as HTMLElement, "button", "Hide"));
    fillNestedNote(NOTE);
    live = {
      ...original,
      state: "unpublished",
      decision: { ...original.decision, id: `${original.decision.id}-next` },
    };
    view.refresh();
    await settle();

    expect(nested()?.textContent).toContain(
      "This action no longer applies to this review's current state.",
    );
    expect(() => byText(nested() as HTMLElement, "button", "Refresh target")).toThrow();
    expect(submit().disabled).toBe(true);
    click(submit());
    click(byText(nested() as HTMLElement, "button", "Close"));
    await settle();

    expect(nested()).toBeNull();
    expect(drawer()).not.toBeNull();
    expect(decideReview).not.toHaveBeenCalled();
  });
});

describe("R8 P2-04 a review that leaves the decided page is rechecked before any decision", () => {
  it("blocks decisions while checking, then closes the drawer when the review is gone", async () => {
    const { page, item: a } = await decidedSample("rejected");
    let items: readonly Item[] = [a];
    const lookup = deferred<Awaited<ReturnType<ReviewsAdminClient["getDecidedReview"]>>>();
    const getDecidedReview = vi.fn(() => lookup.promise);
    const decideReview = vi.fn(async () => ({}) as Decided);
    const view = mountRefreshable(<DecidedTab />, {
      ...sample,
      listDecidedReviews: async () => ({ ...page, items, total: items.length }),
      getDecidedReview,
      decideReview,
    });
    await settle();
    const submit = () =>
      byText<HTMLButtonElement>(nested() as HTMLElement, "button", "Save reason");

    openDrawer(view, a.id);
    await settle();
    click(byText(drawer() as HTMLElement, "button", "Change reason"));
    fillNestedNote(NOTE);
    items = [];
    view.refresh();
    await settle();

    expect(getDecidedReview).toHaveBeenCalledWith(a.id);
    expect(nested()?.textContent).toContain(CHECKING);
    expect(submit().disabled).toBe(true);
    click(submit());

    lookup.reject(new ReviewsAdminApiError(404, "not_found", "Not found"));
    await settle();

    expect(nested()).toBeNull();
    expect(drawer()).toBeNull();
    expect(decideReview).not.toHaveBeenCalled();
  });

  it("explains disabled Hide and offers Retry with History still closed", async () => {
    const { page, item } = await decidedSample("published");
    let items = [item];
    const view = mountRefreshable(<DecidedTab />, {
      ...sample,
      listDecidedReviews: async () => ({ ...page, items }),
      getDecidedReview: async () => {
        throw new Error("offline");
      },
    });
    await settle();
    openDrawer(view, item.id);
    await settle();
    items = [];
    view.refresh();
    await settle();

    const panel = drawer()!;
    expect(byText<HTMLButtonElement>(panel, "button", "Hide").disabled).toBe(true);
    expect(byText(panel, "summary", "History and details").closest("details")?.open).toBe(false);
    const notice = byText(panel, "p", "We couldn't check this review's latest status.");
    expect(notice.closest("details:not([open])")).toBeNull();
    expect(byText(panel, "button", "Try again").closest("details:not([open])")).toBeNull();
  });

  it("adopts the reloaded review when it moved to another page, with Retry after a failed check", async () => {
    const { page, item: a } = await decidedSample("rejected");
    const other = page.items.find((item) => item.id !== a.id);
    if (!other) throw new Error("sample needs a second decided review");
    let items: readonly Item[] = [a];
    const lookup = deferred<Awaited<ReturnType<ReviewsAdminClient["getDecidedReview"]>>>();
    const getDecidedReview = vi
      .fn<ReviewsAdminClient["getDecidedReview"]>()
      .mockRejectedValueOnce(new Error("network down"))
      .mockReturnValueOnce(lookup.promise);
    const decideReview = vi.fn(async () => ({}) as Decided);
    const view = mountRefreshable(<DecidedTab />, {
      ...sample,
      listDecidedReviews: async () => ({ ...page, items, total: page.total }),
      getDecidedReview,
      decideReview,
    });
    await settle();

    openDrawer(view, a.id);
    await settle();
    items = [other];
    view.refresh();
    await settle();

    const revert = () => byText<HTMLButtonElement>(drawer() as HTMLElement, "button", "Revert");
    expect(drawer()?.textContent).toContain("We couldn't check this review's latest status.");
    expect(revert().disabled).toBe(true);

    click(byText(drawer() as HTMLElement, "button", "Try again"));
    await settle();
    expect(getDecidedReview).toHaveBeenCalledTimes(2);
    expect(drawer()?.textContent).toContain(CHECKING);
    expect(revert().disabled).toBe(true);

    lookup.resolve(await sample.getDecidedReview(a.id));
    await settle();

    expect(drawer()?.textContent).not.toContain(CHECKING);
    expect(revert().disabled).toBe(false);
    click(revert());
    click(byText(nested() as HTMLElement, "button", "Yes, revert"));
    expect(decideReview).toHaveBeenCalledWith(a.id, {
      decision: { action: "revert", decisionId: a.decision.id },
      commandId: expect.any(String),
    });
  });
});

const UNREACHABLE = "We couldn't check this review's latest status.";

describe("AI reply approval needs the current review", () => {
  it.each(["list", "single"])(
    "invalidates approval during a failed %s read and after recovery",
    async (read) => {
      const { page, item } = await decidedSample("published");
      const first = { ...page, items: [item], total: 1 };
      const list = deferred<typeof first>();
      const single = deferred<Awaited<ReturnType<ReviewsAdminClient["getDecidedReview"]>>>();
      const listDecidedReviews = vi
        .fn<ReviewsAdminClient["listDecidedReviews"]>()
        .mockResolvedValueOnce(first)
        .mockReturnValueOnce(
          read === "list" ? list.promise : Promise.resolve({ ...first, items: [] }),
        )
        .mockResolvedValue(first);
      const getDecidedReview = vi.fn(sample.getDecidedReview).mockReturnValueOnce(single.promise);
      const draftAiReply = vi.fn(sample.draftAiReply);
      const postReply = vi.fn(sample.postReply);
      const view = mountRefreshable(<DecidedTab />, {
        ...sample,
        listDecidedReviews,
        getDecidedReview,
        draftAiReply,
        postReply,
      });
      await settle();
      openDrawer(view, item.id);
      await settle();
      const button = (name: string) => byText<HTMLButtonElement>(drawer()!, "button", name);
      click(button("Draft reply"));
      await settle();
      const check = () =>
        byText(drawer()!, "label", /I checked this reply/).querySelector<HTMLButtonElement>(
          '[role="checkbox"]',
        )!;
      click(check());
      expect(button("Post reply").disabled).toBe(false);
      expect(button("Post reply").dataset.variant).toBe("primary");
      expect(button("Issue reward").dataset.variant).toBe("secondary");
      expect(button("Save attributes").dataset.variant).toBe("secondary");
      const draft = textareaByLabel(drawer()!, "Reply").value;
      view.refresh();
      await settle();
      const blocked = () => {
        expect(button("Draft reply").disabled).toBe(true);
        expect(check().disabled).toBe(true);
        expect(button("Post reply").disabled).toBe(true);
        click(button("Post reply"));
        click(button("Draft reply"));
        expect(draftAiReply).toHaveBeenCalledOnce();
        expect(postReply).not.toHaveBeenCalled();
      };
      const reward = () => button("Issue reward");
      blocked();
      expect(reward().disabled).toBe(true);
      expect(reward().previousElementSibling?.textContent).toContain("Checking");
      (read === "list" ? list : single).reject(new Error("offline"));
      await settle();
      blocked();
      expect(reward().disabled).toBe(true);
      expect(reward().previousElementSibling?.querySelector('[role="status"]')?.textContent).toBe(
        read === "list"
          ? "Rewards are paused because the review list could not be refreshed."
          : "Rewards are paused because this review’s latest status could not be checked.",
      );
      const retry = button(read === "list" ? "Refresh review list" : "Recheck review");
      expect(reward().previousElementSibling?.contains(retry)).toBe(true);
      click(retry);
      await settle();
      expect(document.activeElement?.textContent).toBe("Thank-you reward");
      expect(button("Draft reply").disabled).toBe(false);
      expect(reward().disabled).toBe(false);
      expect(textareaByLabel(drawer()!, "Reply").value).toBe(draft);
      expect(check().getAttribute("aria-checked")).toBe("false");
      expect(button("Post reply").disabled).toBe(true);
      click(check());
      expect(button("Post reply").disabled).toBe(false);
    },
  );
});

async function openUnlistedDraft(getDecidedReview: ReviewsAdminClient["getDecidedReview"]) {
  const { page, item: a } = await decidedSample("rejected");
  let items: readonly Item[] = [a];
  const decideReview = vi.fn(async () => ({}) as Decided);
  const view = mountRefreshable(<DecidedTab />, {
    ...sample,
    listDecidedReviews: async () => ({ ...page, items, total: items.length }),
    getDecidedReview,
    decideReview,
  });
  await settle();
  openDrawer(view, a.id);
  await settle();
  click(byText(drawer() as HTMLElement, "button", "Change reason"));
  fillNestedNote(NOTE);
  items = [];
  view.refresh();
  await settle();
  return { a, decideReview, page };
}

const draftNote = () =>
  ((nested() as HTMLElement).querySelector("textarea") as HTMLTextAreaElement).value;
const submitChange = () =>
  byText<HTMLButtonElement>(nested() as HTMLElement, "button", "Save reason");

describe("R9 P2-01 only a genuine review_undecided 409 closes a drawer under recheck", () => {
  it("keeps the open draft with Retry after a transient 409", async () => {
    const getDecidedReview = vi
      .fn<ReviewsAdminClient["getDecidedReview"]>()
      .mockRejectedValueOnce(new ReviewsAdminApiError(409, "command_conflict", "Busy"))
      .mockRejectedValueOnce(new ReviewsAdminApiError(409, "review_undecided", "Undecided"));
    const { a, decideReview } = await openUnlistedDraft(getDecidedReview);

    expect(getDecidedReview).toHaveBeenCalledWith(a.id);
    expect(drawer()).not.toBeNull();
    expect(nested()?.textContent).toContain(UNREACHABLE);
    expect(draftNote()).toBe(NOTE);
    expect(submitChange().disabled).toBe(true);
    click(submitChange());
    expect(decideReview).not.toHaveBeenCalled();

    click(byText(document.body, "button", "Try again"));
    await settle();
    expect(getDecidedReview).toHaveBeenCalledTimes(2);
    expect(nested()).toBeNull();
    expect(drawer()).toBeNull();
  });
});

describe("R9 P2-02 a recheck never adopts another review's detail", () => {
  it("blocks decisions with Retry when the detail is for a different review", async () => {
    const { page, item: listed } = await decidedSample("rejected");
    const other = page.items.find((item) => item.id !== listed.id);
    if (!other) throw new Error("sample needs a second decided review");
    const wrong = await sample.getDecidedReview(other.id);
    const getDecidedReview = vi
      .fn<ReviewsAdminClient["getDecidedReview"]>()
      .mockResolvedValueOnce(wrong);
    const { decideReview } = await openUnlistedDraft(getDecidedReview);

    expect(drawer()).not.toBeNull();
    expect(drawer()?.textContent).not.toContain(wrong.revision.body);
    expect(nested()?.textContent).toContain(UNREACHABLE);
    expect(draftNote()).toBe(NOTE);
    expect(submitChange().disabled).toBe(true);
    click(submitChange());
    expect(decideReview).not.toHaveBeenCalled();
    expect(byText(document.body, "button", "Try again")).toBeTruthy();
  });
});

async function recheck(listedId: string, returnedId: string) {
  const { page, item } = await decidedSample("rejected");
  const detail = await sample.getDecidedReview(item.id);
  const getDecidedReview = vi.fn<ReviewsAdminClient["getDecidedReview"]>().mockResolvedValue({
    ...detail,
    id: returnedId,
    decision: { ...detail.decision, reviewId: returnedId },
  });
  let items: readonly Item[] = [{ ...item, id: listedId }];
  const view = mountRefreshable(<DecidedTab />, {
    ...sample,
    listDecidedReviews: async () => ({ ...page, items, total: items.length }),
    getDecidedReview,
    decideReview: vi.fn(async () => ({}) as Decided),
  });
  await settle();
  openDrawer(view, listedId);
  await settle();
  click(byText(drawer() as HTMLElement, "button", "Change reason"));
  fillNestedNote(NOTE);
  items = [];
  view.refresh();
  await settle();
  expect(getDecidedReview).toHaveBeenCalledWith(listedId);
}

describe("R10 P2-02 a recheck matches review UUIDs in any case", () => {
  const lower = "0f8fad5b-d9cb-469f-a165-70867728950e";
  const upper = lower.toUpperCase();

  it("adopts a lowercase detail for an uppercase listed UUID", async () => {
    await recheck(upper, lower);
    expect(nested()?.textContent).not.toContain(UNREACHABLE);
    expect(submitChange().disabled).toBe(false);
  });

  it.each([
    ["a different UUID", upper, "7c9e6679-7425-40de-944b-e07fc1f90ae7"],
    ["a case-mismatched opaque id", "Rev-d-210", "rev-d-210"],
  ])("blocks decisions for %s", async (_name, listedId, returnedId) => {
    await recheck(listedId, returnedId);
    expect(nested()?.textContent).toContain(UNREACHABLE);
    expect(submitChange().disabled).toBe(true);
  });
});

describe("R11 P2-02 a refreshed list matches the open review UUID in any case", () => {
  const lower = "0f8fad5b-d9cb-469f-a165-70867728950e";
  const upper = lower.toUpperCase();

  it("finds it in the refreshed list, shows the new affiliation and keeps the drawer state", async () => {
    const { page, item } = await decidedSample("rejected");
    let items: readonly Item[] = [{ ...item, id: upper, affiliation: "none" }];
    const getDecidedReview = vi
      .fn<ReviewsAdminClient["getDecidedReview"]>()
      .mockReturnValue(new Promise(() => {}));
    const view = mountRefreshable(<DecidedTab />, {
      ...sample,
      listDecidedReviews: async () => ({ ...page, items, total: items.length }),
      getDecidedReview,
    });
    await settle();
    openDrawer(view, upper);
    await settle();
    click(byText(drawer() as HTMLElement, "button", "Change reason"));
    fillNestedNote(NOTE);
    expect(drawer()?.textContent).not.toContain("Employee");

    items = [{ ...item, id: lower, affiliation: "employee" }];
    view.refresh();
    await settle();

    expect(getDecidedReview).not.toHaveBeenCalled();
    expect(drawer()?.textContent).toContain("Employee");
    expect(drawer()?.textContent).not.toContain(UNREACHABLE);
    expect(drawer()?.textContent).not.toContain(CHECKING);
    expect(draftNote()).toBe(NOTE);
    expect(submitChange().disabled).toBe(false);
  });
});

it("blocks a stale decision until Retry reads that review and clears outdated evidence", async () => {
  const { page, item } = await decidedSample("published");
  const getDecidedReview = vi.fn(sample.getDecidedReview);
  const view = mountRefreshable(<DecidedTab />, {
    ...sample,
    listDecidedReviews: async () => ({ ...page, items: [item], total: 1 }),
    getDecidedReview,
    decideReview: async () => {
      throw new ReviewsAdminApiError(409, "stale_revision", "Changed");
    },
  });
  await settle();
  openDrawer(view, item.id);
  await settle();
  click(byText(drawer()!, "button", "Hide"));
  fillNestedNote(NOTE);
  const save = byText<HTMLButtonElement>(nested()!, "button", "Hide");
  click(save);
  await settle();
  expect(save.textContent).toBe("Hide review");
  expect(save.disabled).toBe(true);
  click(byText(nested()!, "button", "Try again"));
  await settle();
  expect(getDecidedReview).toHaveBeenCalledWith(item.id);
  expect(nested()?.textContent).not.toContain(NOTE);
  expect(nested()?.querySelector("textarea")?.value ?? "").toBe("");
  expect(byText<HTMLButtonElement>(nested()!, "button", "Hide").disabled).toBe(true);
});

it("shows the configured amount and media requirement before issuing a reward", async () => {
  const program = await sample.getIncentiveProgram();
  const issueIncentive = vi.fn();
  const view = mount(<DecidedTab />, {
    client: {
      ...sample,
      issueIncentive,
      getIncentiveProgram: async () => ({
        ...program,
        enabled: true,
        rewardType: "percentage_off",
        rewardValue: 12,
        requireMedia: true,
      }),
    },
  });
  mounted.push(view);
  await settle();
  click(view.container.querySelector("[data-decided-row]") as HTMLElement);
  await settle();
  expect(drawer()?.textContent).toContain("12% off");
  expect(drawer()?.textContent).toContain("Requires a photo or video");
  expect(issueIncentive).not.toHaveBeenCalled();
});
it("keeps a refused hide visible on the review and disables another attempt", async () => {
  const { page, item } = await decidedSample("published");
  const getDecidedReview = vi.fn(sample.getDecidedReview);
  const view = mountRefreshable(<DecidedTab />, {
    ...sample,
    listDecidedReviews: async () => ({ ...page, items: [item], total: 1 }),
    getDecidedReview,
    decideReview: async () => {
      throw new ReviewsAdminApiError(403, "forbidden", "Changed");
    },
  });
  await settle();
  openDrawer(view, item.id);
  await settle();
  const draft = drawer()!.querySelector("textarea")!;
  expect(draft).toBeTruthy();
  click(byText(drawer()!, "button", "Hide"));
  fillNestedNote(NOTE);
  const save = byText<HTMLButtonElement>(nested()!, "button", "Hide");
  click(save);
  await settle();
  expect(nested()).toBeFalsy();
  expect(drawer()?.querySelector("textarea")).toBe(draft);
  expect(drawer()?.textContent).toContain("You do not have permission to hide this review");
  expect(byText<HTMLButtonElement>(drawer()!, "button", "Hide").disabled).toBe(true);
});

it.each([true, false])("locks a confirmed reward (issued earlier = %s)", async (alreadyIssued) => {
  const { page, item } = await decidedSample("published");
  const [issuance] = await sample.listIncentiveIssuances();
  if (!issuance) throw new Error("Missing sample reward");
  const issueIncentive = vi.fn<ReviewsAdminClient["issueIncentive"]>().mockResolvedValue({
    issued: true,
    alreadyIssued,
    issuance: { ...issuance, reviewId: item.id, couponCode: "THANKS" },
  });
  const view = mountRefreshable(<DecidedTab />, {
    ...sample,
    listDecidedReviews: async () => ({ ...page, items: [item], total: 1 }),
    issueIncentive,
  });
  await settle();
  openDrawer(view, item.id);
  await settle();
  const issue = () => byText<HTMLButtonElement>(drawer()!, "button", "Issue reward");
  click(issue());
  await settle();
  expect(drawer()?.textContent).toContain("THANKS");
  expect(issue().disabled).toBe(true);
  expect(drawer()?.textContent).toContain("This review already earned a code.");
  expect(issueIncentive).toHaveBeenCalledOnce();
});

const drawerButtons = () => [...drawer()!.querySelectorAll("button")].map((b) => b.textContent);

/** Opens the drawer of a hidden sample review, changed by `over`. */
async function drawerFor(over: Record<string, unknown>) {
  const page = await sample.listDecidedReviews({ limit: 100 });
  const base = page.items[0];
  if (!base) throw new Error("sample needs a decided review");
  const held = { ...base, state: "unpublished" as const, ...over };
  const decideReview = vi.fn<ReviewsAdminClient["decideReview"]>(async () => ({}) as Decided);
  const view = mount(<DecidedTab />, {
    client: {
      ...sample,
      listDecidedReviews: async () => ({ ...page, items: [held], total: 1 }),
      decideReview,
    },
  });
  mounted.push(view);
  await settle();
  click(view.container.querySelector(`[data-decided-row="${held.id}"]`) as HTMLElement);
  await settle();
  return { held, decideReview };
}

describe("R6 P1-A a source-held review is released, never reverted", () => {
  it("offers Release source hold instead of Revert and sends a publish", async () => {
    const page = await sample.listDecidedReviews({ limit: 100 });
    const { held, decideReview } = await drawerFor({
      heldBackAs: "hidden",
      decision: { ...page.items[0]!.decision, kind: "publish", actorRole: null },
    });
    expect(drawerButtons()).toContain("Release source hold");
    expect(drawerButtons()).not.toContain("Revert");

    click(byText(drawer() as HTMLElement, "button", "Release source hold"));
    expect(nested()?.textContent).toContain("Release the source hold?");
    click(byText(nested() as HTMLElement, "button", "Release and publish"));
    expect(decideReview).toHaveBeenCalledOnce();
    expect(decideReview).toHaveBeenCalledWith(held.id, {
      decision: { action: "publish", revision: held.revisionN },
      commandId: expect.any(String),
    });
    await settle();
  });

  it.each([null, undefined])(
    "keeps Revert for an ordinary hidden review with heldBackAs %s",
    async (heldBackAs) => {
      const page = await sample.listDecidedReviews({ limit: 100 });
      const { held, decideReview } = await drawerFor({
        heldBackAs,
        decision: { ...page.items[0]!.decision, kind: "unpublish" },
      });
      expect(drawerButtons()).toContain("Revert");
      expect(drawerButtons()).not.toContain("Release source hold");
      click(byText(drawer() as HTMLElement, "button", "Revert"));
      click(byText(nested() as HTMLElement, "button", "Yes, revert"));
      expect(decideReview).toHaveBeenCalledWith(held.id, {
        decision: { action: "revert", decisionId: held.decision.id },
        commandId: expect.any(String),
      });
      await settle();
    },
  );

  it("shows the stale notice when the release meets a newer revision", async () => {
    const page = await sample.listDecidedReviews({ limit: 100 });
    const { decideReview } = await drawerFor({
      heldBackAs: "archived",
      decision: { ...page.items[0]!.decision, kind: "publish", actorRole: null },
    });
    decideReview.mockRejectedValueOnce(new ReviewsAdminApiError(409, "stale_revision", "stale"));
    click(byText(drawer() as HTMLElement, "button", "Release source hold"));
    click(byText(nested() as HTMLElement, "button", "Release and publish"));
    await settle();
    expect(nested()?.textContent).toContain("This review changed");
    expect(nested()?.textContent).toContain("Open the latest review before you decide again.");
  });
});
