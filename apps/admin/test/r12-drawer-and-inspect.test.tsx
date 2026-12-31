// @vitest-environment happy-dom
import { act, type ReactNode, useMemo, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModerationItem } from "../../../src/domain/views.ts";
import { ReviewsAdminApiError, type ReviewsAdminClient } from "../src/client.ts";
import { StudioProvider } from "../src/studio/runtime.tsx";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import {
  AffiliationForm,
  AttributesEditor,
  attributeRowsIssue,
  type DecidedItem,
} from "../src/studio/views/reviews/DrawerSections.tsx";
import {
  DecidedTab,
  decidedReviewsKey,
  INITIAL_DECIDED_FILTERS,
} from "../src/studio/views/reviews/DecidedTab.tsx";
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

const NOW = new Date("2026-12-01T12:00:00Z");
const sample = createSampleReviewsAdminClient({ now: () => NOW });

/** The shared drop-down only mirrors its value in a native select inside a form. */
function AffiliationInForm(props: Parameters<typeof AffiliationForm>[0]) {
  return (
    <form>
      <AffiliationForm {...props} />
    </form>
  );
}

const mounted: { unmount: () => void }[] = [];
afterEach(() => {
  for (const view of mounted.splice(0)) view.unmount();
});

function show(...args: Parameters<typeof mount>) {
  const view = mount(...args);
  mounted.push(view);
  return view;
}

async function baseDecidedItem(): Promise<DecidedItem> {
  const page = await sample.listDecidedReviews({ state: "published", limit: 100 });
  const item = page.items[0];
  if (!item) throw new Error("sample has no decided review");
  return { ...item, affiliation: "none", attributes: [] };
}

describe("R12 P2-08 drawer editors sync on pristine refresh and guard stale or unchanged submits", () => {
  it("syncs AffiliationForm when pristine, blocks unchanged submits, and flags stale drafts", async () => {
    const item = await baseDecidedItem();
    const setReviewAffiliation = vi.fn(sample.setReviewAffiliation);
    const view = show(<AffiliationInForm item={item} />, {
      client: { ...sample, setReviewAffiliation },
    });
    const select = () => view.container.querySelector("select") as HTMLSelectElement;
    const saveButton = () => byText<HTMLButtonElement>(view.container, "button", "Save connection");

    expect(select().value).toBe("none");
    setValue(textareaByLabel(view.container, "Reason for the change"), "Staff review");
    expect(saveButton().disabled).toBe(true);

    view.rerender(<AffiliationInForm item={{ ...item, affiliation: "employee" }} />);
    expect(select().value).toBe("employee");
    expect(saveButton().disabled).toBe(true);

    selectValue(select(), "affiliated");
    expect(saveButton().disabled).toBe(false);

    view.rerender(<AffiliationInForm item={{ ...item, affiliation: "none" }} />);
    expect(select().value).toBe("affiliated");
    expect(view.container.querySelector("[data-affiliation-stale]")).not.toBeNull();
    expect(saveButton().disabled).toBe(true);

    click(byText(view.container, "button", "Load latest"));
    expect(select().value).toBe("none");
    expect(view.container.querySelector("[data-affiliation-stale]")).toBeNull();
    expect(setReviewAffiliation).not.toHaveBeenCalled();
  });

  it("syncs AttributesEditor when pristine, prevents empty overwrite, and guards stale drafts", async () => {
    const item = await baseDecidedItem();
    const setReviewAttributes = vi.fn(sample.setReviewAttributes);
    const view = show(<AttributesEditor item={item} />, {
      client: { ...sample, setReviewAttributes },
    });
    const saveButton = () => byText<HTMLButtonElement>(view.container, "button", "Save attributes");

    expect(saveButton().disabled).toBe(true);

    const refreshed: DecidedItem = {
      ...item,
      attributes: [
        { attributeKey: "size", attributeLabel: "Size", valueText: "Medium", numericScale: null },
      ],
    };
    view.rerender(<AttributesEditor item={refreshed} />);
    const inputs = () => [...view.container.querySelectorAll("input")];
    expect(inputs().map((input) => input.value)).toEqual(["size", "Size", "Medium"]);
    expect(saveButton().disabled).toBe(true);

    setValue(inputs()[2] as HTMLInputElement, "Large");
    expect(saveButton().disabled).toBe(false);

    view.rerender(
      <AttributesEditor
        item={{
          ...refreshed,
          attributes: [
            ...refreshed.attributes,
            {
              attributeKey: "color",
              attributeLabel: "Color",
              valueText: "Clay",
              numericScale: null,
            },
          ],
        }}
      />,
    );
    expect(inputs().map((input) => input.value)).toEqual(["size", "Size", "Large"]);
    expect(view.container.querySelector("[data-attributes-stale]")).not.toBeNull();
    expect(saveButton().disabled).toBe(true);

    click(byText(view.container, "button", "Load latest"));
    expect(inputs().map((input) => input.value)).toEqual([
      "size",
      "Size",
      "Medium",
      "color",
      "Color",
      "Clay",
    ]);
    expect(setReviewAttributes).not.toHaveBeenCalled();
  });
});

async function alertsFixture() {
  const [queued, offPage] = await sample.getModerationQueue();
  const alerts = await sample.getModerationAlerts({ activeOnly: true });
  if (!queued || !offPage || alerts.length < 2) throw new Error("sample needs 2 queue + alerts");
  const alertA = { ...alerts[0]!, id: "alert-offpage", reviewId: offPage.review.id };
  const alertB = { ...alerts[1]!, id: "alert-queued", reviewId: queued.review.id };
  return { queued, offPage, alerts: [alertA, alertB] };
}

describe("R12 P2-09 delayed alert lookup never overrides a newer inspection or unmounted view", () => {
  it("ignores a stale 404 lookup after inspecting a newer queued review", async () => {
    const { queued, offPage, alerts } = await alertsFixture();
    const lookupA = deferred<ModerationItem>();
    const runtime = runtimeFor({
      ...sample,
      getModerationQueue: async () => [queued],
      getModerationAlerts: async () => alerts,
      getModerationItem: vi.fn((id: string) =>
        id === offPage.review.id ? lookupA.promise : Promise.resolve(queued),
      ),
    });
    const view = show(<QueueTab />, { runtime });
    await settle();

    const inspectButtons = [...view.container.querySelectorAll("button")].filter(
      (btn) => btn.textContent?.trim() === "Inspect review",
    );
    expect(inspectButtons).toHaveLength(2);

    click(inspectButtons[0]!);
    click(inspectButtons[1]!);
    await settle();
    expect(
      view.container
        .querySelector(`[data-queue-item="${queued.review.id}"]`)
        ?.getAttribute("data-highlighted"),
    ).toBe("true");

    lookupA.reject(new ReviewsAdminApiError(404, "not_found", "Gone"));
    await settle();

    expect(runtime.setTab).not.toHaveBeenCalled();
    expect(runtime.notify).not.toHaveBeenCalled();
    expect(
      view.container
        .querySelector(`[data-queue-item="${queued.review.id}"]`)
        ?.getAttribute("data-highlighted"),
    ).toBe("true");
  });

  it("ignores a stale pending lookup after inspecting a newer queued review", async () => {
    const { queued, offPage, alerts } = await alertsFixture();
    const lookupA = deferred<ModerationItem>();
    const runtime = runtimeFor({
      ...sample,
      getModerationQueue: async () => [queued],
      getModerationAlerts: async () => alerts,
      getModerationItem: vi.fn(() => lookupA.promise),
    });
    const view = show(<QueueTab />, { runtime });
    await settle();

    const inspectButtons = [...view.container.querySelectorAll("button")].filter(
      (btn) => btn.textContent?.trim() === "Inspect review",
    );
    click(inspectButtons[0]!);
    click(inspectButtons[1]!);
    await settle();

    lookupA.resolve(offPage);
    await settle();

    expect(view.container.querySelector(`[data-queue-item="${offPage.review.id}"]`)).toBeNull();
    expect(
      view.container
        .querySelector(`[data-queue-item="${queued.review.id}"]`)
        ?.getAttribute("data-highlighted"),
    ).toBe("true");
  });

  it("ignores an in-flight lookup that resolves after QueueTab unmounts", async () => {
    const { queued, alerts } = await alertsFixture();
    const lookupA = deferred<ModerationItem>();
    const runtime = runtimeFor({
      ...sample,
      getModerationQueue: async () => [queued],
      getModerationAlerts: async () => alerts,
      getModerationItem: vi.fn(() => lookupA.promise),
    });
    const view = show(<QueueTab />, { runtime });
    await settle();

    const inspectButtons = [...view.container.querySelectorAll("button")].filter(
      (btn) => btn.textContent?.trim() === "Inspect review",
    );
    click(inspectButtons[0]!);
    view.unmount();

    lookupA.reject(new ReviewsAdminApiError(404, "not_found", "Gone"));
    await settle();

    expect(runtime.setTab).not.toHaveBeenCalled();
    expect(runtime.notify).not.toHaveBeenCalled();
  });
});

const openDrawer = () => document.body.querySelector("[data-review-drawer]") as HTMLElement;

describe("R13 P2-08/09 off-page drawer guard and acknowledged save baseline", () => {
  it("P2-08 disables AffiliationForm and AttributesEditor when an open review leaves the current list page", async () => {
    const item = await baseDecidedItem();
    const detail = await sample.getDecidedReview(item.id);
    const setReviewAttributes = vi.fn(sample.setReviewAttributes);
    const setReviewAffiliation = vi.fn(sample.setReviewAffiliation);
    let pageItems: DecidedItem[] = [item];
    const runtime = runtimeFor({
      ...sample,
      listDecidedReviews: async () => ({
        items: pageItems,
        total: pageItems.length,
        limit: 10,
        offset: 0,
      }),
      getDecidedReview: async () => detail,
      setReviewAttributes,
      setReviewAffiliation,
    });
    const view = show(<DecidedTab />, { runtime });
    await settle();

    click(view.container.querySelector(`[data-decided-row="${item.id}"]`) as HTMLElement);
    await settle();
    expect(openDrawer().querySelector("[data-attributes-unavailable]")).toBeNull();
    expect(openDrawer().querySelector("[data-affiliation-unavailable]")).toBeNull();

    pageItems = [];
    click(view.container.querySelector('[data-status-chip="rejected"]') as HTMLElement);
    await settle();
    await settle();
    expect(openDrawer().querySelector("[data-attributes-unavailable]")).not.toBeNull();
    expect(openDrawer().querySelector("[data-affiliation-unavailable]")).not.toBeNull();
    expect(byText<HTMLButtonElement>(openDrawer(), "button", "Save attributes").disabled).toBe(
      true,
    );
    expect(byText<HTMLButtonElement>(openDrawer(), "button", "Save connection").disabled).toBe(
      true,
    );
    expect(byText<HTMLButtonElement>(openDrawer(), "button", "Add attribute").disabled).toBe(true);
    expect(setReviewAttributes).not.toHaveBeenCalled();
    expect(setReviewAffiliation).not.toHaveBeenCalled();
  });

  it("P2-09 retains acknowledged buyer details across immediate follow-up edits before props refresh", async () => {
    const initial: DecidedItem = {
      ...(await baseDecidedItem()),
      attributes: [
        { attributeKey: "size", attributeLabel: "Size", valueText: "Medium", numericScale: null },
      ],
    };
    const setReviewAttributes = vi.fn(async (_id: string, attrs: readonly unknown[]) => [...attrs]);
    const view = show(<AttributesEditor item={initial} />, {
      client: {
        ...sample,
        setReviewAttributes: setReviewAttributes as unknown as typeof sample.setReviewAttributes,
      },
    });
    const inputs = () => [...view.container.querySelectorAll("input")];
    const saveButton = () => byText<HTMLButtonElement>(view.container, "button", "Save attributes");

    click(byText(view.container, "button", "Add attribute"));
    setValue(inputs()[3] as HTMLInputElement, "color");
    setValue(inputs()[4] as HTMLInputElement, "Color");
    setValue(inputs()[5] as HTMLInputElement, "Clay");
    click(saveButton());
    await settle();

    // Props have not refreshed yet, yet the acknowledged Color row stays visible and Save is disabled.
    expect(inputs().map((i) => i.value)).toEqual([
      "size",
      "Size",
      "Medium",
      "color",
      "Color",
      "Clay",
    ]);
    expect(saveButton().disabled).toBe(true);

    // Editing Size before props refresh preserves Color in the second save.
    setValue(inputs()[2] as HTMLInputElement, "Large");
    expect(saveButton().disabled).toBe(false);
    click(saveButton());
    await settle();

    expect(setReviewAttributes).toHaveBeenCalledTimes(2);
    expect(setReviewAttributes).toHaveBeenLastCalledWith(initial.id, [
      { attributeKey: "size", attributeLabel: "Size", valueText: "Large" },
      { attributeKey: "color", attributeLabel: "Color", valueText: "Clay" },
    ]);

    // A delayed refresh carrying the intermediate first-save state never reverts the second save.
    view.rerender(
      <AttributesEditor
        item={{
          ...initial,
          attributes: [
            {
              attributeKey: "size",
              attributeLabel: "Size",
              valueText: "Medium",
              numericScale: null,
            },
            {
              attributeKey: "color",
              attributeLabel: "Color",
              valueText: "Clay",
              numericScale: null,
            },
          ],
        }}
      />,
    );
    expect(inputs().map((i) => i.value)).toEqual([
      "size",
      "Size",
      "Large",
      "color",
      "Color",
      "Clay",
    ]);
  });

  it("P2-09 retains acknowledged affiliation before props refresh", async () => {
    const initial = await baseDecidedItem();
    const setReviewAffiliation = vi.fn(
      async (_id: string, input: { readonly affiliation: DecidedItem["affiliation"] }) => ({
        reviewId: initial.id,
        affiliation: input.affiliation,
      }),
    );
    const view = show(<AffiliationInForm item={initial} />, {
      client: { ...sample, setReviewAffiliation },
    });
    const select = () => view.container.querySelector("select") as HTMLSelectElement;
    const saveButton = () => byText<HTMLButtonElement>(view.container, "button", "Save connection");

    selectValue(select(), "employee");
    setValue(textareaByLabel(view.container, "Reason for the change"), "Verified staff");
    click(saveButton());
    await settle();

    expect(select().value).toBe("employee");
    expect(saveButton().disabled).toBe(true);
  });

  it("R14 P2-01 locks cached drawer editors with a refresh alert while list refresh is pending", async () => {
    const item: DecidedItem = {
      ...(await baseDecidedItem()),
      attributes: [
        { attributeKey: "size", attributeLabel: "Size", valueText: "Medium", numericScale: null },
      ],
    };
    let pageCalls = 0;
    const secondPage = deferred<{
      readonly items: readonly DecidedItem[];
      readonly total: number;
      readonly limit: number;
      readonly offset: number;
    }>();
    const runtime = runtimeFor({
      ...sample,
      listDecidedReviews: vi.fn(() => {
        pageCalls += 1;
        if (pageCalls === 1) {
          return Promise.resolve({ items: [item], total: 1, limit: 10, offset: 0 });
        }
        return secondPage.promise;
      }),
    });
    const view = show(<DecidedTab />, { runtime });
    await settle();

    click(view.container.querySelector(`[data-decided-row="${item.id}"]`) as HTMLElement);
    await settle();
    expect(openDrawer().querySelector("[data-attributes-refreshing]")).toBeNull();
    view.unmount();

    // Reopen on cached page data while the list refresh is still in-flight.
    const cache = new Map<string, unknown>([
      [
        decidedReviewsKey(INITIAL_DECIDED_FILTERS),
        { items: [item], total: 1, limit: 10, offset: 0 },
      ],
    ]);
    const refreshingPage = deferred<{
      readonly items: readonly DecidedItem[];
      readonly total: number;
      readonly limit: number;
      readonly offset: number;
    }>();
    const reopened = show(<DecidedTab />, {
      preload: cache,
      runtime: runtimeFor({
        ...sample,
        listDecidedReviews: vi.fn(() => refreshingPage.promise),
      }),
    });
    await settle();
    click(reopened.container.querySelector(`[data-decided-row="${item.id}"]`) as HTMLElement);
    await settle();
    expect(openDrawer().querySelector("[data-attributes-refreshing]")).not.toBeNull();
    expect(openDrawer().querySelector("[data-affiliation-refreshing]")).not.toBeNull();
    expect(byText<HTMLButtonElement>(openDrawer(), "button", "Save attributes").disabled).toBe(
      true,
    );
    expect(byText<HTMLButtonElement>(openDrawer(), "button", "Add attribute").disabled).toBe(true);

    refreshingPage.resolve({
      items: [
        {
          ...item,
          attributes: [
            ...item.attributes,
            {
              attributeKey: "color",
              attributeLabel: "Color",
              valueText: "Clay",
              numericScale: null,
            },
          ],
        },
      ],
      total: 1,
      limit: 10,
      offset: 0,
    });
    await settle();
    expect(openDrawer().querySelector("[data-attributes-refreshing]")).toBeNull();
    expect([...openDrawer().querySelectorAll("input")].map((input) => input.value)).toEqual([
      "size",
      "Size",
      "Medium",
      "color",
      "Color",
      "Clay",
    ]);
  });

  it("R14 P2-02 preserves second acknowledged save when intermediate refresh lands mid-flight", async () => {
    const initial: DecidedItem = {
      ...(await baseDecidedItem()),
      attributes: [
        { attributeKey: "size", attributeLabel: "Size", valueText: "Medium", numericScale: null },
      ],
    };
    const save2Gate = deferred<
      readonly {
        readonly attributeKey: string;
        readonly attributeLabel: string;
        readonly valueText: string;
      }[]
    >();
    const setReviewAttributes = vi
      .fn()
      .mockResolvedValueOnce([{ attributeKey: "size", attributeLabel: "Size", valueText: "Large" }])
      .mockImplementationOnce(() => save2Gate.promise);
    const view = show(<AttributesEditor item={initial} />, {
      client: { ...sample, setReviewAttributes },
    });
    const inputs = () => [...view.container.querySelectorAll("input")];
    const saveButton = () => byText<HTMLButtonElement>(view.container, "button", "Save attributes");

    setValue(inputs()[2] as HTMLInputElement, "Large");
    click(saveButton());
    await settle();
    expect(inputs()[2]?.value).toBe("Large");

    setValue(inputs()[2] as HTMLInputElement, "XL");
    click(saveButton());

    // First refresh returns Large while second save (XL) is still pending.
    view.rerender(
      <AttributesEditor
        item={{
          ...initial,
          attributes: [
            {
              attributeKey: "size",
              attributeLabel: "Size",
              valueText: "Large",
              numericScale: null,
            },
          ],
        }}
      />,
    );
    await settle();

    save2Gate.resolve([{ attributeKey: "size", attributeLabel: "Size", valueText: "XL" }]);
    await settle();

    expect(inputs()[2]?.value).toBe("XL");
    expect(saveButton().disabled).toBe(true);
  });

  it("R14 P2-03 ignores SQL key-order differences between save response and list refresh", async () => {
    const initial: DecidedItem = {
      ...(await baseDecidedItem()),
      attributes: [
        { attributeKey: "size", attributeLabel: "Size", valueText: "Medium", numericScale: null },
      ],
    };
    const setReviewAttributes = vi.fn(async (_id: string, attrs: readonly unknown[]) => [...attrs]);
    const view = show(<AttributesEditor item={initial} />, {
      client: {
        ...sample,
        setReviewAttributes: setReviewAttributes as unknown as typeof sample.setReviewAttributes,
      },
    });
    const inputs = () => [...view.container.querySelectorAll("input")];
    const saveButton = () => byText<HTMLButtonElement>(view.container, "button", "Save attributes");

    click(byText(view.container, "button", "Add attribute"));
    setValue(inputs()[3] as HTMLInputElement, "color");
    setValue(inputs()[4] as HTMLInputElement, "Color");
    setValue(inputs()[5] as HTMLInputElement, "Clay");
    click(saveButton());
    await settle();

    // Immediately edit Size, then list refresh returns [color, size] (sorted by attributeKey).
    setValue(inputs()[2] as HTMLInputElement, "Large");
    view.rerender(
      <AttributesEditor
        item={{
          ...initial,
          attributes: [
            {
              attributeKey: "color",
              attributeLabel: "Color",
              valueText: "Clay",
              numericScale: null,
            },
            {
              attributeKey: "size",
              attributeLabel: "Size",
              valueText: "Medium",
              numericScale: null,
            },
          ],
        }}
      />,
    );
    await settle();

    expect(view.container.querySelector("[data-attributes-stale]")).toBeNull();
    expect(saveButton().disabled).toBe(false);
  });

  it("R14 P2-04 locks inputs while saving and preserves a mid-flight revert draft if triggered", async () => {
    const initial: DecidedItem = {
      ...(await baseDecidedItem()),
      attributes: [
        { attributeKey: "size", attributeLabel: "Size", valueText: "Medium", numericScale: null },
      ],
    };
    const gate = deferred<
      readonly {
        readonly attributeKey: string;
        readonly attributeLabel: string;
        readonly valueText: string;
      }[]
    >();
    const setReviewAttributes = vi.fn(() => gate.promise);
    const view = show(<AttributesEditor item={initial} />, {
      client: { ...sample, setReviewAttributes },
    });
    const inputs = () => [...view.container.querySelectorAll("input")];
    const saveButton = () => byText<HTMLButtonElement>(view.container, "button", "Save attributes");

    setValue(inputs()[2] as HTMLInputElement, "Large");
    click(saveButton());
    expect((inputs()[2] as HTMLInputElement).disabled).toBe(true);

    // Simulate editing back to Medium during submission.
    setValue(inputs()[2] as HTMLInputElement, "Medium");
    gate.resolve([{ attributeKey: "size", attributeLabel: "Size", valueText: "Large" }]);
    await settle();

    expect(inputs()[2]?.value).toBe("Medium");
    expect(saveButton().disabled).toBe(false);
  });

  it("R14 P2-13 blocks buyer detail labels > 60 chars and values > 80 chars in the editor", async () => {
    expect(attributeRowsIssue([{ key: "fit", label: "Fit", value: "x".repeat(81) }])).toContain(
      "80",
    );
    expect(attributeRowsIssue([{ key: "fit", label: "x".repeat(61), value: "Good" }])).toContain(
      "60",
    );

    const initial = await baseDecidedItem();
    const view = show(<AttributesEditor item={initial} />, { client: sample });
    click(byText(view.container, "button", "Add attribute"));
    const inputs = [...view.container.querySelectorAll("input")];
    setValue(inputs[0] as HTMLInputElement, "fit");
    setValue(inputs[1] as HTMLInputElement, "Fit");
    setValue(inputs[2] as HTMLInputElement, "x".repeat(81));
    expect(view.container.textContent).toContain("at most 80 characters");
    expect(byText<HTMLButtonElement>(view.container, "button", "Save attributes").disabled).toBe(
      true,
    );
  });

  it("R15 P2-01 keeps drawer metadata editing locked across close and reopen until in-flight write and refresh settle", async () => {
    const initial: DecidedItem = {
      ...(await baseDecidedItem()),
      attributes: [
        { attributeKey: "size", attributeLabel: "Size", valueText: "Medium", numericScale: null },
      ],
    };
    const saveGate = deferred<
      readonly {
        readonly attributeKey: string;
        readonly attributeLabel: string;
        readonly valueText: string;
      }[]
    >();
    const refreshGate = deferred<{
      readonly items: readonly DecidedItem[];
      readonly total: number;
      readonly limit: number;
      readonly offset: number;
    }>();
    let listCalls = 0;
    const setReviewAttributes = vi.fn(() => saveGate.promise);
    const listDecidedReviews = vi.fn(() => {
      listCalls += 1;
      if (listCalls === 1) {
        return Promise.resolve({ items: [initial], total: 1, limit: 10, offset: 0 });
      }
      return refreshGate.promise;
    });

    function LiveHost(props: { readonly children: ReactNode }) {
      const [revision, setRevision] = useState(0);
      const runtime = useMemo(
        () => ({
          ...runtimeFor({
            ...sample,
            listDecidedReviews,
            setReviewAttributes,
          } as Partial<ReviewsAdminClient>),
          revision,
          invalidate: () => setRevision((n) => n + 1),
        }),
        [revision],
      );
      return <StudioProvider runtime={runtime}>{props.children}</StudioProvider>;
    }

    const view = show(
      <LiveHost>
        <DecidedTab />
      </LiveHost>,
    );
    await settle();

    // Open drawer and start saving Size -> Large.
    click(view.container.querySelector(`[data-decided-row="${initial.id}"]`) as HTMLElement);
    await settle();
    const drawerInputs = () => [...openDrawer().querySelectorAll("input")];
    setValue(drawerInputs()[2] as HTMLInputElement, "Large");
    click(byText<HTMLButtonElement>(openDrawer(), "button", "Save attributes"));
    await settle();
    expect(setReviewAttributes).toHaveBeenCalledTimes(1);

    // Close and reopen the drawer before the write settles.
    act(() => {
      openDrawer().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await settle();
    expect(document.body.querySelector("[data-review-drawer]")).toBeNull();

    click(view.container.querySelector(`[data-decided-row="${initial.id}"]`) as HTMLElement);
    await settle();
    expect(openDrawer().querySelector("[data-attributes-refreshing]")).not.toBeNull();
    expect((drawerInputs()[2] as HTMLInputElement).disabled).toBe(true);
    expect(byText<HTMLButtonElement>(openDrawer(), "button", "Save attributes").disabled).toBe(
      true,
    );
    expect(byText<HTMLButtonElement>(openDrawer(), "button", "Add attribute").disabled).toBe(true);

    // Resolve the save, leaving the post-save list refresh still pending: editing stays locked.
    saveGate.resolve([{ attributeKey: "size", attributeLabel: "Size", valueText: "Large" }]);
    await settle();
    expect(openDrawer().querySelector("[data-attributes-refreshing]")).not.toBeNull();
    expect(byText<HTMLButtonElement>(openDrawer(), "button", "Save attributes").disabled).toBe(
      true,
    );

    // Once the post-save list refresh lands with Large, editing unlocks with the fresh value.
    refreshGate.resolve({
      items: [
        {
          ...initial,
          attributes: [
            {
              attributeKey: "size",
              attributeLabel: "Size",
              valueText: "Large",
              numericScale: null,
            },
          ],
        },
      ],
      total: 1,
      limit: 10,
      offset: 0,
    });
    await settle();
    expect(openDrawer().querySelector("[data-attributes-refreshing]")).toBeNull();
    expect(drawerInputs()[2]?.value).toBe("Large");
    expect((drawerInputs()[2] as HTMLInputElement).disabled).toBe(false);
  });

  it("R15 P2-02 retires acknowledged attributes and affiliation when a post-save refresh restores the prior value", async () => {
    const initial: DecidedItem = {
      ...(await baseDecidedItem()),
      affiliation: "none",
      attributes: [
        { attributeKey: "size", attributeLabel: "Size", valueText: "Medium", numericScale: null },
      ],
    };
    let fetchId = 1;
    const currentFetchId = () => fetchId;
    const setReviewAttributes = vi.fn(async (_id: string, attrs: readonly unknown[]) => [...attrs]);
    const attrView = show(
      <AttributesEditor item={initial} listFetchGen={{ current: currentFetchId, settled: 1 }} />,
      {
        client: {
          ...sample,
          setReviewAttributes: setReviewAttributes as unknown as typeof sample.setReviewAttributes,
        },
      },
    );
    const attrInputs = () => [...attrView.container.querySelectorAll("input")];
    setValue(attrInputs()[2] as HTMLInputElement, "Large");
    click(byText<HTMLButtonElement>(attrView.container, "button", "Save attributes"));
    await settle();
    expect(attrInputs()[2]?.value).toBe("Large");

    // Pre-save refresh (settled = 1 < 2) does not retire the acknowledgment.
    attrView.rerender(
      <AttributesEditor item={initial} listFetchGen={{ current: currentFetchId, settled: 1 }} />,
    );
    expect(attrInputs()[2]?.value).toBe("Large");

    // Authoritative post-save refresh (settled = 2 >= 2) where another admin restored Medium retires it.
    fetchId = 2;
    attrView.rerender(
      <AttributesEditor item={initial} listFetchGen={{ current: currentFetchId, settled: 2 }} />,
    );
    await settle();
    expect(attrInputs()[2]?.value).toBe("Medium");

    // Same behavior for AffiliationForm.
    let affFetchId = 1;
    const setReviewAffiliation = vi.fn(
      async (_id: string, input: { readonly affiliation: DecidedItem["affiliation"] }) => ({
        reviewId: initial.id,
        affiliation: input.affiliation,
      }),
    );
    const affView = show(
      <AffiliationInForm item={initial} listFetchGen={{ current: () => affFetchId, settled: 1 }} />,
      { client: { ...sample, setReviewAffiliation } },
    );
    const select = () => affView.container.querySelector("select") as HTMLSelectElement;
    selectValue(select(), "employee");
    setValue(textareaByLabel(affView.container, "Reason for the change"), "Verified staff");
    click(byText<HTMLButtonElement>(affView.container, "button", "Save connection"));
    await settle();
    expect(select().value).toBe("employee");

    affFetchId = 2;
    affView.rerender(
      <AffiliationInForm item={initial} listFetchGen={{ current: () => affFetchId, settled: 2 }} />,
    );
    await settle();
    expect(select().value).toBe("none");
  });

  it("R15 P2-03 rebases a mid-flight revert draft when a refresh delivers the acknowledged value before onSuccess", async () => {
    const initial: DecidedItem = {
      ...(await baseDecidedItem()),
      affiliation: "none",
      attributes: [
        { attributeKey: "size", attributeLabel: "Size", valueText: "Medium", numericScale: null },
      ],
    };
    const attrGate = deferred<
      readonly {
        readonly attributeKey: string;
        readonly attributeLabel: string;
        readonly valueText: string;
      }[]
    >();
    const attrView = show(<AttributesEditor item={initial} />, {
      client: { ...sample, setReviewAttributes: vi.fn(() => attrGate.promise) },
    });
    const attrInputs = () => [...attrView.container.querySelectorAll("input")];
    const attrSave = () =>
      byText<HTMLButtonElement>(attrView.container, "button", "Save attributes");

    setValue(attrInputs()[2] as HTMLInputElement, "Large");
    click(attrSave());
    // Revert draft back to Medium mid-flight, and refresh delivers Large before onSuccess runs.
    setValue(attrInputs()[2] as HTMLInputElement, "Medium");
    attrView.rerender(
      <AttributesEditor
        item={{
          ...initial,
          attributes: [
            {
              attributeKey: "size",
              attributeLabel: "Size",
              valueText: "Large",
              numericScale: null,
            },
          ],
        }}
      />,
    );
    attrGate.resolve([{ attributeKey: "size", attributeLabel: "Size", valueText: "Large" }]);
    await settle();

    expect(attrInputs()[2]?.value).toBe("Medium");
    expect(attrView.container.querySelector("[data-attributes-stale]")).toBeNull();
    expect(attrSave().disabled).toBe(false);

    // Same race for AffiliationForm.
    const affGate = deferred<{
      readonly reviewId: string;
      readonly affiliation: DecidedItem["affiliation"];
    }>();
    const affView = show(<AffiliationInForm item={initial} />, {
      client: { ...sample, setReviewAffiliation: vi.fn(() => affGate.promise) },
    });
    const select = () => affView.container.querySelector("select") as HTMLSelectElement;
    const affSave = () => byText<HTMLButtonElement>(affView.container, "button", "Save connection");

    selectValue(select(), "employee");
    setValue(textareaByLabel(affView.container, "Reason for the change"), "Staff");
    click(affSave());
    selectValue(select(), "none");
    affView.rerender(<AffiliationInForm item={{ ...initial, affiliation: "employee" }} />);
    affGate.resolve({ reviewId: initial.id, affiliation: "employee" });
    await settle();

    expect(select().value).toBe("none");
    expect(affView.container.querySelector("[data-affiliation-stale]")).toBeNull();
    setValue(textareaByLabel(affView.container, "Reason for the change"), "Revert staff tag");
    expect(affSave().disabled).toBe(false);
  });

  it("R15 P2-09 rejects leading or trailing control characters in buyer details before trimming", async () => {
    expect(attributeRowsIssue([{ key: "fit", label: "Fit", value: "\tMedium" }])).toContain(
      "unsupported characters",
    );
    expect(attributeRowsIssue([{ key: "fit", label: "Fit\t", value: "Medium" }])).toContain(
      "unsupported characters",
    );
    expect(attributeRowsIssue([{ key: "fit", label: " Fit ", value: " Medium " }])).toBeNull();

    const initial = await baseDecidedItem();
    const view = show(<AttributesEditor item={initial} />, { client: sample });
    click(byText(view.container, "button", "Add attribute"));
    const inputs = [...view.container.querySelectorAll("input")];
    setValue(inputs[0] as HTMLInputElement, "fit");
    setValue(inputs[1] as HTMLInputElement, "Fit");
    setValue(inputs[2] as HTMLInputElement, "\tMedium");
    expect(view.container.textContent).toContain("unsupported characters");
    expect(byText<HTMLButtonElement>(view.container, "button", "Save attributes").disabled).toBe(
      true,
    );
  });

  it("R16 P2-01 keeps metadata write lock across route unmount and remount until write and post-write refresh finish", async () => {
    const initial: DecidedItem = {
      ...(await baseDecidedItem()),
      attributes: [
        { attributeKey: "size", attributeLabel: "Size", valueText: "Medium", numericScale: null },
      ],
    };
    const saveGate = deferred<
      readonly {
        readonly attributeKey: string;
        readonly attributeLabel: string;
        readonly valueText: string;
      }[]
    >();
    const postWriteRefresh = deferred<{
      readonly items: readonly DecidedItem[];
      readonly total: number;
      readonly limit: number;
      readonly offset: number;
    }>();
    let listCalls = 0;
    const setReviewAttributes = vi.fn(() => saveGate.promise);
    const listDecidedReviews = vi.fn(() => {
      listCalls += 1;
      if (listCalls <= 2) {
        return Promise.resolve({ items: [initial], total: 1, limit: 10, offset: 0 });
      }
      return postWriteRefresh.promise;
    });

    let switchView!: (showTab: boolean) => void;
    function NavigatingHost() {
      const [revision, setRevision] = useState(0);
      const [tabVisible, setTabVisible] = useState(true);
      switchView = setTabVisible;
      const runtime = useMemo(
        () => ({
          ...runtimeFor({
            ...sample,
            listDecidedReviews,
            setReviewAttributes,
          } as Partial<ReviewsAdminClient>),
          revision,
          invalidate: () => setRevision((n) => n + 1),
        }),
        [revision],
      );
      return (
        <StudioProvider runtime={runtime}>{tabVisible ? <DecidedTab /> : <div />}</StudioProvider>
      );
    }

    const view = show(<NavigatingHost />);
    await settle();

    click(view.container.querySelector(`[data-decided-row="${initial.id}"]`) as HTMLElement);
    await settle();
    const drawerInputs = () => [...openDrawer().querySelectorAll("input")];
    setValue(drawerInputs()[2] as HTMLInputElement, "Large");
    click(byText<HTMLButtonElement>(openDrawer(), "button", "Save attributes"));
    await settle();
    expect(setReviewAttributes).toHaveBeenCalledTimes(1);

    // Close drawer, navigate away (unmounting DecidedTab), then return while write is still in flight.
    act(() => {
      openDrawer().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await settle();
    act(() => switchView(false));
    await settle();
    act(() => switchView(true));
    await settle();

    // Even though the remount fetch returned stale Medium, reopening the drawer stays locked.
    click(view.container.querySelector(`[data-decided-row="${initial.id}"]`) as HTMLElement);
    await settle();
    expect(openDrawer().querySelector("[data-attributes-refreshing]")).not.toBeNull();
    expect(byText<HTMLButtonElement>(openDrawer(), "button", "Save attributes").disabled).toBe(
      true,
    );

    // Resolve write -> still locked while post-write refresh is pending.
    saveGate.resolve([{ attributeKey: "size", attributeLabel: "Size", valueText: "Large" }]);
    await settle();
    expect(openDrawer().querySelector("[data-attributes-refreshing]")).not.toBeNull();

    // Post-write refresh resolves with Large -> unlocks with fresh data.
    postWriteRefresh.resolve({
      items: [
        {
          ...initial,
          attributes: [
            {
              attributeKey: "size",
              attributeLabel: "Size",
              valueText: "Large",
              numericScale: null,
            },
          ],
        },
      ],
      total: 1,
      limit: 10,
      offset: 0,
    });
    await settle();
    expect(openDrawer().querySelector("[data-attributes-refreshing]")).toBeNull();
    expect(drawerInputs()[2]?.value).toBe("Large");
    expect((drawerInputs()[2] as HTMLInputElement).disabled).toBe(false);
  });

  it("R16 P2-02 locks metadata editing and forces a refresh after an indeterminate write failure", async () => {
    const initial: DecidedItem = {
      ...(await baseDecidedItem()),
      attributes: [
        { attributeKey: "size", attributeLabel: "Size", valueText: "Medium", numericScale: null },
      ],
    };
    const saveGate = deferred<
      readonly {
        readonly attributeKey: string;
        readonly attributeLabel: string;
        readonly valueText: string;
      }[]
    >();
    const recoveryRefresh = deferred<{
      readonly items: readonly DecidedItem[];
      readonly total: number;
      readonly limit: number;
      readonly offset: number;
    }>();
    let listCalls = 0;
    const setReviewAttributes = vi.fn(() => saveGate.promise);
    const listDecidedReviews = vi.fn(() => {
      listCalls += 1;
      if (listCalls === 1) {
        return Promise.resolve({ items: [initial], total: 1, limit: 10, offset: 0 });
      }
      return recoveryRefresh.promise;
    });

    function LiveHost(props: { readonly children: ReactNode }) {
      const [revision, setRevision] = useState(0);
      const runtime = useMemo(
        () => ({
          ...runtimeFor({
            ...sample,
            listDecidedReviews,
            setReviewAttributes,
          } as Partial<ReviewsAdminClient>),
          revision,
          invalidate: () => setRevision((n) => n + 1),
        }),
        [revision],
      );
      return <StudioProvider runtime={runtime}>{props.children}</StudioProvider>;
    }

    const view = show(
      <LiveHost>
        <DecidedTab />
      </LiveHost>,
    );
    await settle();

    click(view.container.querySelector(`[data-decided-row="${initial.id}"]`) as HTMLElement);
    await settle();
    const drawerInputs = () => [...openDrawer().querySelectorAll("input")];
    setValue(drawerInputs()[2] as HTMLInputElement, "Large");
    click(byText<HTMLButtonElement>(openDrawer(), "button", "Save attributes"));
    await settle();

    // Server committed Large, then the network response was lost.
    saveGate.reject(new TypeError("network failed"));
    await settle();

    // Editing stays locked while the forced recovery refresh runs.
    expect(listDecidedReviews).toHaveBeenCalledTimes(2);
    expect(openDrawer().querySelector("[data-attributes-refreshing]")).not.toBeNull();
    expect(byText<HTMLButtonElement>(openDrawer(), "button", "Save attributes").disabled).toBe(
      true,
    );

    // Recovery refresh returns Large; stale draft cannot overwrite it without reloading latest.
    recoveryRefresh.resolve({
      items: [
        {
          ...initial,
          attributes: [
            {
              attributeKey: "size",
              attributeLabel: "Size",
              valueText: "Large",
              numericScale: null,
            },
          ],
        },
      ],
      total: 1,
      limit: 10,
      offset: 0,
    });
    await settle();
    expect(openDrawer().querySelector("[data-attributes-refreshing]")).toBeNull();
    expect(openDrawer().querySelector("[data-attributes-stale]")).not.toBeNull();
    expect(byText<HTMLButtonElement>(openDrawer(), "button", "Save attributes").disabled).toBe(
      true,
    );
  });
});
