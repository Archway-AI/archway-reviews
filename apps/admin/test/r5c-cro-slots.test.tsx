// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CHECKOUT_BLOCK_SLOTS,
  isCheckoutCroConfig,
} from "../../../src/domain/checkout-cro-spec.ts";
import type {
  CheckoutBlockSlot,
  CheckoutCroExperimentConfig,
} from "../../../src/domain/reviews-profile.ts";
import { ExperimentForm } from "../src/studio/views/cro/ExperimentForm.tsx";
import { EXPERIMENT_SLOTS, isExperimentSlot, newBlockSpec } from "../src/studio/views/cro/model.ts";
import { blockErrors, experimentErrors } from "../src/studio/views/cro/validate.ts";
import { byText, chooseOption, click, mount, optionLabels } from "./dom-harness.tsx";

const NOTE =
  "Cart-completion experiments run on pre-purchase checkout slots. Use static blocks for Thank You and Order Status pages.";
const PRE_PURCHASE: readonly CheckoutBlockSlot[] = [
  "before_express_checkout",
  "after_order_summary",
  "before_pay_button",
];
const POST_PURCHASE: readonly CheckoutBlockSlot[] = [
  "thank_you_after_details",
  "order_status_after_details",
];
const PRE_LABELS = ["Above express checkout", "Below the order summary", "Above the pay button"];

const experiment = (slot: CheckoutBlockSlot): CheckoutCroExperimentConfig => ({
  experimentId: "exp-1",
  name: "Free returns test",
  slot,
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
      blocks: [
        {
          id: "block-1",
          order: 1,
          block: { type: "callout_banner", tone: "info", title: "Free returns", body: "30 days" },
        },
      ],
    },
  ],
});

const mounted: { unmount: () => void }[] = [];
afterEach(() => {
  for (const view of mounted.splice(0)) view.unmount();
});

function form(slot: CheckoutBlockSlot, onSave = vi.fn()) {
  const view = mount(
    <ExperimentForm
      initial={experiment(slot)}
      isNew={false}
      blocks={[]}
      takenIds={[]}
      onCancel={vi.fn()}
      onSave={onSave}
    />,
  );
  mounted.push(view);
  return view;
}

function slotField(root: ParentNode): HTMLElement {
  const label = byText<HTMLLabelElement>(root, "label", "Where it shows");
  const found = document.getElementById(label.getAttribute("for") ?? "");
  if (!found) throw new Error("No slot field");
  return found;
}

const saveButton = (root: ParentNode) =>
  byText<HTMLButtonElement>(root, "button", "Save to changes");

describe("experiment slots", () => {
  it("are the pre-purchase slots, and static blocks keep all five", () => {
    expect([...EXPERIMENT_SLOTS]).toEqual(PRE_PURCHASE);
    for (const slot of PRE_PURCHASE) expect(isExperimentSlot(slot)).toBe(true);
    for (const slot of POST_PURCHASE) expect(isExperimentSlot(slot)).toBe(false);
    expect([...CHECKOUT_BLOCK_SLOTS]).toHaveLength(5);
  });

  it("list exactly the three pre-purchase slots in the form, with the note", () => {
    const view = form("before_pay_button");
    expect(optionLabels(slotField(view.container))).toEqual(PRE_LABELS);
    expect(view.container.querySelector("[data-slot-note]")?.textContent).toBe(NOTE);
  });

  it("keep the note beside the slot error", () => {
    const view = form("thank_you_after_details");
    expect(view.container.querySelector("[data-slot-note]")?.textContent).toBe(NOTE);
    expect(view.container.textContent).toContain(
      "Experiments cannot run on the Thank You or Order Status pages.",
    );
  });
});

describe("experiment slot validation", () => {
  it.each(POST_PURCHASE)("rejects %s", (slot) => {
    expect(experimentErrors(experiment(slot), []).slot).toMatch(
      /cannot run on the Thank You or Order Status pages/,
    );
  });

  it.each(PRE_PURCHASE)("accepts %s", (slot) => {
    expect(experimentErrors(experiment(slot), [])).toEqual({});
  });

  it("still accepts a static block on a post-purchase slot", () => {
    const block = newBlockSpec("callout_banner");
    if (block.type !== "callout_banner") throw new Error("expected a callout");
    const filled = { ...block, title: "Thanks", body: "Your order is on its way" };
    expect(blockErrors(filled)).toEqual({});
    for (const slot of POST_PURCHASE) {
      expect(
        isCheckoutCroConfig({
          blocks: [{ id: "thanks", slot, order: 1, enabled: true, block: filled }],
          experiments: [],
        }),
      ).toBe(true);
    }
  });
});

describe("experiment form with a loaded post-purchase slot", () => {
  it("shows the slot as the current value, flags it and blocks saving", () => {
    const onSave = vi.fn();
    const view = form("order_status_after_details", onSave);
    expect(slotField(view.container).textContent).toContain(
      "Order status page, after order details",
    );
    expect(view.container.querySelector("[role=alert]")?.textContent).toContain(
      "Experiments cannot run on the Thank You or Order Status pages.",
    );
    expect(saveButton(view.container).disabled).toBe(true);
    click(saveButton(view.container));
    expect(onSave).not.toHaveBeenCalled();
  });

  it("lets the merchant move to a pre-purchase slot and save", () => {
    const onSave = vi.fn();
    const view = form("thank_you_after_details", onSave);
    chooseOption(slotField(view.container), "Above the pay button");
    expect(saveButton(view.container).disabled).toBe(false);
    click(saveButton(view.container));
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ slot: "before_pay_button" }));
  });
});
