// @vitest-environment happy-dom
import { ExperimentForm } from "../src/studio/views/cro/ExperimentForm.tsx";
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type CheckoutCroBlockSpec,
  type CheckoutCroConfig,
  type CheckoutCroExperimentConfig,
  DEFAULT_REVIEWS_PROFILE,
  diffProfile,
  exportProfile,
  type ProfileExport,
  type StaticCheckoutBlockEntry,
} from "../../../src/domain/reviews-profile.ts";
import { ReviewsAdminApiError, type ReviewsAdminClient } from "../src/client.ts";
import type { TenantBinding } from "../src/studio/runtime.tsx";
import { describeCroChanges } from "../src/studio/views/cro/changes.ts";
import {
  croDraftReducer,
  croProposal,
  type CroDraftAction,
  statusChangeProblem,
} from "../src/studio/views/cro/draft.ts";
import { newBlockSpec } from "../src/studio/views/cro/model.ts";
import { blockErrors, experimentErrors } from "../src/studio/views/cro/validate.ts";
import { CroView } from "../src/studio/views/CroView.tsx";
import {
  byText,
  click,
  mount,
  runtimeFor,
  chooseOption,
  setValue,
  settle,
} from "./dom-harness.tsx";

const TENANT = "00000000-0000-4000-8000-000000000001";

const callout = (title: string): CheckoutCroBlockSpec => ({
  type: "callout_banner",
  tone: "info",
  title,
  body: "Details here",
});

const entry = (
  id: string,
  slot: StaticCheckoutBlockEntry["slot"],
  order: number,
  block: CheckoutCroBlockSpec = callout(id),
): StaticCheckoutBlockEntry => ({ id, slot, order, enabled: true, block });

const experiment = (
  experimentId: string,
  status: CheckoutCroExperimentConfig["status"],
  slot: CheckoutCroExperimentConfig["slot"] = "before_pay_button",
): CheckoutCroExperimentConfig => ({
  experimentId,
  name: `Test ${experimentId}`,
  slot,
  status,
  winnerVariantKey: status === "concluded" ? "control" : null,
  variants: [
    {
      variantKey: "control",
      weight: 50,
      isHoldout: true,
      blocks: [{ id: "holdout", order: 1, block: { type: "control_holdout" } }],
    },
    {
      variantKey: "variant-b",
      weight: 50,
      blocks: [{ id: "block-1", order: 1, block: callout("Free returns") }],
    },
  ],
});

function exported(config: CheckoutCroConfig, version = 4): ProfileExport {
  return exportProfile(TENANT, version, { ...DEFAULT_REVIEWS_PROFILE, checkoutCro: config });
}

const reduce = (config: CheckoutCroConfig, ...actions: CroDraftAction[]) =>
  actions.reduce(croDraftReducer, config);

describe("checkout draft reducer", () => {
  const base: CheckoutCroConfig = {
    blocks: [
      entry("a", "before_pay_button", 1),
      entry("b", "before_pay_button", 2),
      entry("c", "after_order_summary", 1),
    ],
    experiments: [],
  };

  it("adds a block at the end of its slot, turned on", () => {
    const next = reduce(base, {
      type: "addBlock",
      id: "trust-grid-1",
      slot: "before_pay_button",
      block: newBlockSpec("trust_grid"),
    });
    const added = next.blocks.find((b) => b.id === "trust-grid-1");
    expect(added).toMatchObject({ slot: "before_pay_button", order: 3, enabled: true });
    expect(
      reduce(next, { type: "addBlock", id: "a", slot: "before_pay_button", block: callout("x") }),
    ).toBe(next);
  });

  it("moves a block within its slot and renumbers that slot only", () => {
    expect(reduce(base, { type: "placeBlock", id: "a", target: "c" })).toBe(base);
    const down = reduce(base, { type: "moveBlock", id: "a", direction: "down" });
    expect(reduce(base, { type: "placeBlock", id: "a", target: "b" })).toEqual(down);
    const slot = down.blocks.filter((b) => b.slot === "before_pay_button");
    expect(slot.map((b) => [b.id, b.order])).toEqual([
      ["b", 1],
      ["a", 2],
    ]);
    expect(down.blocks.find((b) => b.id === "c")?.order).toBe(1);
    expect(reduce(base, { type: "moveBlock", id: "a", direction: "up" })).toBe(base);
    expect(reduce(base, { type: "moveBlock", id: "c", direction: "down" })).toBe(base);
  });

  it("turns blocks on and off, edits and deletes them", () => {
    const next = reduce(
      base,
      { type: "toggleBlock", id: "a", enabled: false },
      { type: "updateBlock", id: "b", block: callout("New title") },
      { type: "removeBlock", id: "c" },
    );
    expect(next.blocks.map((b) => [b.id, b.enabled])).toEqual([
      ["a", false],
      ["b", true],
    ]);
    expect(next.blocks[1]?.block).toEqual(callout("New title"));
  });

  it("creates experiments as drafts and edits only drafts", () => {
    const created = reduce(base, {
      type: "upsertExperiment",
      experiment: { ...experiment("exp-1", "running"), winnerVariantKey: "control" },
    });
    expect(created.experiments[0]).toMatchObject({ status: "draft", winnerVariantKey: null });

    const running = { ...base, experiments: [experiment("exp-1", "running")] };
    const edit: CroDraftAction = {
      type: "upsertExperiment",
      experiment: { ...experiment("exp-1", "running"), name: "Renamed" },
    };
    expect(reduce(running, edit)).toBe(running);

    const renamed = reduce(created, {
      type: "upsertExperiment",
      experiment: { ...experiment("exp-2", "draft") },
      replaces: "exp-1",
    });
    expect(renamed.experiments.map((e) => e.experimentId)).toEqual(["exp-2"]);
    expect(reduce(running, { type: "removeExperiment", experimentId: "exp-1" })).toBe(running);
    expect(
      reduce(created, { type: "removeExperiment", experimentId: "exp-1" }).experiments,
    ).toEqual([]);
  });

  it("follows the experiment lifecycle and allows one running experiment per slot", () => {
    const config = {
      ...base,
      experiments: [experiment("exp-a", "running"), experiment("exp-b", "draft")],
    };
    const start: CroDraftAction = {
      type: "setExperimentStatus",
      experimentId: "exp-b",
      change: { status: "running" },
    };
    expect(reduce(config, start)).toBe(config);
    expect(statusChangeProblem(config, "exp-b", { status: "running" })).toMatch(
      /"Test exp-a" is already running above the pay button/,
    );

    const paused = reduce(config, {
      type: "setExperimentStatus",
      experimentId: "exp-a",
      change: { status: "paused" },
    });
    const started = reduce(paused, start);
    expect(started.experiments.map((e) => [e.experimentId, e.status])).toEqual([
      ["exp-a", "paused"],
      ["exp-b", "running"],
    ]);

    const concluded = reduce(started, {
      type: "setExperimentStatus",
      experimentId: "exp-b",
      change: { status: "concluded", winnerVariantKey: "variant-b" },
    });
    expect(concluded.experiments[1]).toMatchObject({
      status: "concluded",
      winnerVariantKey: "variant-b",
    });
    expect(
      statusChangeProblem(config, "exp-b", { status: "concluded", winnerVariantKey: "control" }),
    ).toBe("Only a running or paused experiment can conclude.");
    expect(
      statusChangeProblem(config, "exp-a", { status: "concluded", winnerVariantKey: "nope" }),
    ).toBe("Pick the winning variant.");
  });

  it("produces a proposal the profile accepts unchanged", () => {
    const live = exported(base);
    const draft = reduce(
      live.profile.checkoutCro,
      {
        type: "addBlock",
        id: "quote-card-1",
        slot: "thank_you_after_details",
        block: newBlockSpec("quote_card"),
      },
      { type: "moveBlock", id: "b", direction: "up" },
      { type: "upsertExperiment", experiment: experiment("exp-1", "draft") },
    );
    const plan = diffProfile(live, croProposal(live, draft));
    expect(plan.desired.checkoutCro).toEqual(draft);
    expect(describeCroChanges(live.profile.checkoutCro, plan.desired.checkoutCro)).toEqual([
      'Move Callout "b" above the pay button to position 1',
      'Move Callout "a" above the pay button to position 2',
      "Add Review quote thank-you page, after order details",
      'Add experiment "Test exp-1" as a draft',
    ]);
  });
});

describe("checkout field rules", () => {
  it("names each empty trust grid field", () => {
    const errors = blockErrors(newBlockSpec("trust_grid"));
    expect(Object.keys(errors).toSorted()).toEqual([
      "items.0.subtitle",
      "items.0.title",
      "items.1.subtitle",
      "items.1.title",
    ]);
    expect(blockErrors({ type: "trust_grid", columns: 2, items: [] }).items).toBe(
      "Add 2 to 6 items.",
    );
  });

  it("rejects a rating banner label with digits or no count", () => {
    const banner = newBlockSpec("rating_banner");
    expect(blockErrors(banner)).toEqual({});
    if (banner.type !== "rating_banner") throw new Error("expected a rating banner");
    expect(
      blockErrors({ ...banner, labelTemplate: "Over 500 happy buyers" }).labelTemplate,
    ).toMatch(/Include \{count\}/);
  });

  it("checks that weights add up to 100", () => {
    const exp = experiment("exp-1", "draft");
    expect(experimentErrors(exp, [])).toEqual({});
    const off = { ...exp, variants: exp.variants.map((v) => ({ ...v, weight: 40 })) };
    expect(experimentErrors(off, []).variants).toBe(
      "Weights add up to 80. They must add up to 100.",
    );
    expect(experimentErrors(exp, ["exp-1"]).experimentId).toBe(
      "Another experiment already uses this ID.",
    );
  });
});

const verified: TenantBinding = {
  state: "verified",
  store: { name: "Sample store", domain: "sample.myshopify.com", timezone: "UTC" },
  tenantId: TENANT,
};

const mounted: { unmount: () => void }[] = [];
afterEach(() => {
  for (const view of mounted.splice(0)) view.unmount();
});

function show(config: CheckoutCroConfig, tab: "blocks" | "experiments") {
  const live = exported(config);
  const planProfile = vi.fn(async (proposal: unknown) => diffProfile(live, proposal));
  const applyProfile = vi.fn(async () => ({ version: 5, changed: true }));
  const client: Partial<ReviewsAdminClient> = {
    exportProfile: async () => live,
    planProfile,
    applyProfile,
    getExperimentLift: async (experimentId) => ({
      experimentId,
      controlVariantKey: null,
      variants: [],
    }),
    refreshExperimentRollups: async () => ({ upsertedRows: 0 }),
  };
  const runtime = {
    ...runtimeFor(client),
    location: { route: "cro", tab, focus: false, embedded: false } as const,
  };
  const view = mount(<CroView />, {
    runtime,
    tenant: verified,
    preload: new Map([["exportProfile", live]]),
  });
  mounted.push(view);
  return { ...view, live, planProfile, applyProfile, client };
}

function field<T extends HTMLElement>(root: ParentNode, label: string): T {
  const element = byText<HTMLLabelElement>(root, "label", label);
  const id = element.getAttribute("for");
  const found = id ? document.getElementById(id) : null;
  if (!found) throw new Error(`No field labelled ${label}`);
  return found as T;
}

function slotPanel(root: ParentNode, name: string): HTMLElement {
  const found = root.querySelector<HTMLElement>(`[data-checkout-slot="${name}"]`);
  if (!found) throw new Error(`No slot ${name}`);
  return found;
}

const button = (root: ParentNode, text: string) => byText<HTMLButtonElement>(root, "button", text);
const labelled = (root: ParentNode, label: string) => {
  const found = root.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`);
  if (!found) throw new Error(`No control labelled ${label}`);
  return found;
};

async function reviewAndApply(view: ReturnType<typeof show>) {
  click(button(view.container, "Review changes"));
  await settle();
  click(button(view.container, "Approve and apply"));
  await settle();
}

function sentConfig(view: ReturnType<typeof show>): CheckoutCroConfig {
  return (view.planProfile.mock.calls[0]![0] as { checkoutCro: CheckoutCroConfig }).checkoutCro;
}

const planned = (view: ReturnType<typeof show>) => sentConfig(view).experiments;

describe("Blocks tab", () => {
  const config: CheckoutCroConfig = {
    blocks: [entry("first", "before_pay_button", 1), entry("second", "before_pay_button", 2)],
    experiments: [],
  };

  it("lists all five slots and never sends the merchant to raw config", () => {
    const view = show(config, "blocks");
    expect(view.container.querySelectorAll("[data-checkout-slot]")).toHaveLength(5);
    expect(view.container.querySelectorAll("[data-checkout-block]")).toHaveLength(2);
    expect(view.container.textContent).not.toMatch(/Settings under Config|raw JSON|in your config/);
  });

  it("creates a trust grid with two items, plans it, and applies the plan", async () => {
    const view = show(config, "blocks");
    const pay = slotPanel(view.container, "before_pay_button");
    click(button(pay, "Add block"));
    click(button(pay, "Trust grid"));
    setValue(field(document.body, "Heading (optional)"), "Shop with confidence");
    expect(view.container.querySelector("[data-cro-draft]")).not.toBeNull();
    setValue(field(document.querySelectorAll("[data-trust-item]")[0]!, "Title"), "Free shipping");
    setValue(
      field(document.querySelectorAll("[data-trust-item]")[0]!, "Subtitle"),
      "On every order",
    );
    chooseOption(field(document.querySelectorAll("[data-trust-item]")[1]!, "Icon"), "Lock");
    setValue(field(document.querySelectorAll("[data-trust-item]")[1]!, "Title"), "Secure checkout");
    setValue(
      field(document.querySelectorAll("[data-trust-item]")[1]!, "Subtitle"),
      "Encrypted payments",
    );
    await reviewAndApply(view);

    const proposal = {
      schemaVersion: view.live.profile.schemaVersion,
      checkoutCro: {
        blocks: [
          ...config.blocks,
          {
            id: "trust-grid-1",
            slot: "before_pay_button",
            order: 3,
            enabled: true,
            block: {
              type: "trust_grid",
              heading: "Shop with confidence",
              columns: 2,
              items: [
                { icon: "truck", title: "Free shipping", subtitle: "On every order" },
                { icon: "lock", title: "Secure checkout", subtitle: "Encrypted payments" },
              ],
            },
          },
        ],
        experiments: [],
      },
    };
    expect(view.planProfile).toHaveBeenCalledWith(proposal);
    expect(view.container.querySelector("[data-cro-changes]")?.textContent).toContain(
      "Add Trust grid above the pay button",
    );
    const plan = diffProfile(view.live, proposal);
    expect(view.applyProfile).toHaveBeenCalledWith({
      profile: proposal,
      expectedVersion: 4,
      planHash: plan.planHash,
    });
  });

  it("shows the example rating inside the banner editor", () => {
    const view = show(config, "blocks");
    const slot = slotPanel(view.container, "after_order_summary");
    click(button(slot, "Add block"));
    click(button(slot, "Rating banner"));
    const preview = document.body.querySelector('[aria-label="Shopper preview"]');
    expect(preview?.textContent).toContain("For example");
    expect(preview?.textContent).toContain("4.8");
  });

  it("blocks Review while a field is invalid", () => {
    const view = show(config, "blocks");
    click(button(slotPanel(view.container, "after_order_summary"), "Add block"));
    click(button(slotPanel(view.container, "after_order_summary"), "Trust grid"));
    expect(button(view.container, "Review changes").disabled).toBe(true);
    expect(view.container.textContent).toContain("Needs attention");
    expect(
      [...document.body.querySelectorAll('[role="alert"]')].some(
        (node) => node.textContent === "Required.",
      ),
    ).toBe(true);
    click(button(view.container, "Review changes"));
    expect(view.planProfile).not.toHaveBeenCalled();
  });

  it("keeps the editor closed when activating the reorder handle", () => {
    const view = show(config, "blocks");
    const pay = slotPanel(view.container, "before_pay_button");
    const grip = pay.querySelector<HTMLElement>('[draggable="true"]')!;
    click(grip);
    expect(document.querySelector('[aria-label="Shopper preview"]')).toBeNull();
    expect(grip.getAttribute("aria-label")).toContain("arrow keys");
  });

  it("moves a block from its row handle without opening the editor", () => {
    const view = show(config, "blocks");
    const pay = slotPanel(view.container, "before_pay_button");
    const grip = pay.querySelector<HTMLElement>('[draggable="true"]');
    expect(grip).toBeTruthy();
    act(() => {
      grip!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    expect(pay.querySelector("[data-block-id]")?.getAttribute("data-block-id")).toBe("second");
  });

  it("reorders blocks within a slot", async () => {
    const view = show(config, "blocks");
    const pay = slotPanel(view.container, "before_pay_button");
    click(button(pay, "Edit"));
    expect(labelled(document.body, "Move callout up").disabled).toBe(true);
    click(labelled(document.body, "Move callout down"));
    click(button(document.body, "Done"));
    const ids = [...pay.querySelectorAll("[data-block-id]")].map((n) =>
      n.getAttribute("data-block-id"),
    );
    expect(ids).toEqual(["second", "first"]);
    await reviewAndApply(view);
    const sent = { checkoutCro: sentConfig(view) };
    expect(sent.checkoutCro.blocks.map((b) => [b.id, b.order])).toEqual([
      ["second", 1],
      ["first", 2],
    ]);
    expect(view.applyProfile).toHaveBeenCalledOnce();
  });

  it("deletes and turns off blocks", async () => {
    const view = show(config, "blocks");
    const pay = slotPanel(view.container, "before_pay_button");
    click(button(pay.querySelector('[data-block-id="second"]')!, "Edit"));
    click(labelled(document.body, "Show callout at checkout"));
    click(button(document.body, "Done"));
    click(button(pay.querySelector('[data-block-id="first"]')!, "Delete"));
    await reviewAndApply(view);
    const sent = { checkoutCro: sentConfig(view) };
    expect(sent.checkoutCro.blocks.map((b) => [b.id, b.enabled])).toEqual([["second", false]]);
    const changes = view.container.querySelector("[data-cro-changes]")?.textContent ?? "";
    expect(changes).toContain('Delete Callout "first"');
    expect(changes).toContain('Turn off Callout "second"');
  });

  it("shows the issues the server plan returns", async () => {
    const view = show(config, "blocks");
    view.planProfile.mockRejectedValueOnce(
      new ReviewsAdminApiError(422, "profile_invalid", "invalid", {
        issues: ["checkoutCro.blocks[0].block.title is not allowed here"],
      }),
    );
    click(
      button(
        slotPanel(view.container, "before_pay_button").querySelector('[data-block-id="first"]')!,
        "Delete",
      ),
    );
    click(button(view.container, "Review changes"));
    await settle();
    expect(view.container.querySelector("[data-plan-issues]")?.textContent).toContain(
      "checkoutCro.blocks[0].block.title is not allowed here",
    );
    expect(view.applyProfile).not.toHaveBeenCalled();
  });
});

describe("Experiments tab", () => {
  const blocks = [entry("free-returns", "before_pay_button", 1, callout("Free returns"))];

  it("refuses an experiment whose weights do not add up to 100", async () => {
    const view = show({ blocks, experiments: [] }, "experiments");
    expect(view.container.textContent).toContain("No experiments yet");
    click(button(view.container, "New experiment"));
    const form = view.container.querySelector<HTMLElement>("[data-experiment-form]")!;
    setValue(field(form, "Experiment name"), "Returns callout");
    expect(form.textContent).not.toContain("Shares add up to 100%");
    chooseOption(
      field(form.querySelectorAll<HTMLElement>("li[data-variant]")[0]!, "Shows"),
      "Nothing (holdout)",
    );
    chooseOption(
      field(form.querySelectorAll<HTMLElement>("li[data-variant]")[1]!, "Shows"),
      /Free returns/,
    );
    setValue(field(form.querySelectorAll("li[data-variant]")[1]!, "Share of shoppers"), "40");
    expect(form.querySelector("[data-weight-total]")?.textContent).toBe(
      "Weights add up to 90. They must add up to 100.",
    );
    expect(button(form, "Save to changes").disabled).toBe(true);

    setValue(field(form.querySelectorAll("li[data-variant]")[1]!, "Share of shoppers"), "50");
    click(button(form, "Save to changes"));
    await reviewAndApply(view);
    const sent = { checkoutCro: sentConfig(view) };
    expect(sent.checkoutCro.experiments).toEqual([
      {
        experimentId: "experiment-1",
        name: "Returns callout",
        slot: "before_pay_button",
        status: "draft",
        winnerVariantKey: null,
        variants: [
          {
            variantKey: "control",
            weight: 50,
            isHoldout: true,
            blocks: [{ id: "holdout", order: 1, block: { type: "control_holdout" } }],
          },
          {
            variantKey: "variant-b",
            weight: 50,
            blocks: [{ id: "block-1", order: 1, block: callout("Free returns") }],
          },
        ],
      },
    ]);
    expect(view.applyProfile).toHaveBeenCalledOnce();
  });

  it("starts a draft experiment through plan and apply", async () => {
    const view = show({ blocks, experiments: [experiment("exp-a", "draft")] }, "experiments");
    click(button(view.container, "Start"));
    await settle();
    expect(planned(view)).toMatchObject([{ experimentId: "exp-a", status: "running" }]);
    expect(view.container.querySelector("[data-cro-changes]")?.textContent).toContain(
      'Start "Test exp-a"',
    );
    click(button(view.container, "Approve and apply"));
    await settle();
    expect(view.applyProfile).toHaveBeenCalledOnce();
  });

  it("pauses a running experiment", async () => {
    const view = show({ blocks, experiments: [experiment("exp-a", "running")] }, "experiments");
    click(button(view.container, "Pause"));
    await settle();
    expect(planned(view)).toMatchObject([{ status: "paused", winnerVariantKey: null }]);
  });

  it("concludes an experiment with the chosen winner", async () => {
    const view = show({ blocks, experiments: [experiment("exp-a", "running")] }, "experiments");
    click(button(view.container, "End and keep Variant b"));
    await settle();
    expect(planned(view)).toMatchObject([{ status: "concluded", winnerVariantKey: "variant-b" }]);
    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.textContent).toContain("Variant b");
    chooseOption(field(dialog, "Winning variant"), "Control");
    await settle();
    expect(view.applyProfile).not.toHaveBeenCalled();
    expect(view.planProfile).toHaveBeenCalledTimes(2);
    click(button(dialog, "End with no block"));
    await settle();
    expect(view.applyProfile).toHaveBeenCalledOnce();
  });

  it("refuses to start a second experiment in a slot that already runs one", async () => {
    const view = show(
      { blocks, experiments: [experiment("exp-a", "running"), experiment("exp-b", "draft")] },
      "experiments",
    );
    click(
      view.container.querySelector<HTMLElement>('[data-row-id="exp-b"] [data-slot="table-open"]')!,
    );
    const start = button(view.container, "Start");
    expect(start.disabled).toBe(true);
    expect(view.container.querySelector("[data-start-blocked]")?.textContent).toContain(
      '"Test exp-a" is already running above the pay button',
    );
    click(start);
    await settle();
    expect(view.planProfile).not.toHaveBeenCalled();
  });

  it("waits for unsaved edits before a lifecycle action", () => {
    const view = show(
      { blocks, experiments: [experiment("exp-a", "draft"), experiment("exp-b", "draft")] },
      "experiments",
    );
    click(
      view.container.querySelector<HTMLElement>('[data-row-id="exp-b"] [data-slot="table-open"]')!,
    );
    click(button(view.container, "Delete"));
    expect(button(view.container, "Start").disabled).toBe(true);
    expect(view.container.textContent).toContain("Apply or discard your unsaved changes first.");
    click(button(view.container, "Discard"));
    expect(button(view.container, "Start").disabled).toBe(false);
  });
});

it("reveals an experiment ID taken while the editor is open", async () => {
  const initial = experiment("taken", "draft");
  const form = (takenIds: string[]) => (
    <ExperimentForm
      initial={initial}
      isNew
      blocks={[]}
      takenIds={takenIds}
      onCancel={vi.fn()}
      onSave={vi.fn()}
    />
  );
  const view = mount(form([]));
  mounted.push(view);
  const input = field<HTMLInputElement>(view.container, "Experiment ID");
  const details = input.closest("details")!;
  expect(details.open).toBe(false);
  view.rerender(form(["taken"]));
  await vi.waitFor(() => expect(details.open).toBe(true));
  expect(input.getAttribute("aria-invalid")).toBe("true");
  expect(details.textContent).toContain("Another experiment already uses this ID.");
});
