import {
  CHECKOUT_BLOCK_SLOTS,
  formatReviewCount,
} from "../../../../../../src/domain/checkout-cro-spec.ts";
import type {
  CheckoutBlockSlot,
  CheckoutCroBlockSpec,
  CheckoutCroExperimentConfig,
} from "../../../../../../src/domain/reviews-profile.ts";

export type BlockType = CheckoutCroBlockSpec["type"];
export type ExperimentStatus = CheckoutCroExperimentConfig["status"];

export const CHECKOUT_SLOT_LABELS: Readonly<Record<CheckoutBlockSlot, string>> = {
  before_express_checkout: "Above express checkout",
  after_order_summary: "Below the order summary",
  before_pay_button: "Above the pay button",
  thank_you_after_details: "Thank-you page, after order details",
  order_status_after_details: "Order status page, after order details",
};

/** Slots on the Thank You and Order Status pages. The buyer has already paid, so no experiment can measure checkout completion there. */
export const POST_PURCHASE_SLOTS = [
  "thank_you_after_details",
  "order_status_after_details",
] as const satisfies readonly CheckoutBlockSlot[];

export type ExperimentSlot = Exclude<CheckoutBlockSlot, (typeof POST_PURCHASE_SLOTS)[number]>;

/** The slots an experiment may use: every block slot before purchase. Static blocks keep all slots. */
export const EXPERIMENT_SLOTS: readonly ExperimentSlot[] = CHECKOUT_BLOCK_SLOTS.filter(
  (slot): slot is ExperimentSlot => !(POST_PURCHASE_SLOTS as readonly string[]).includes(slot),
);

export function isExperimentSlot(slot: string): slot is ExperimentSlot {
  return (EXPERIMENT_SLOTS as readonly string[]).includes(slot);
}

export const EXPERIMENT_SLOT_NOTE =
  "Cart-completion experiments run on pre-purchase checkout slots. Use static blocks for Thank You and Order Status pages.";

export const BLOCK_TYPE_LABELS: Readonly<Record<BlockType, string>> = {
  rating_banner: "Rating banner",
  trust_grid: "Trust grid",
  quote_card: "Review quote",
  callout_banner: "Callout",
  control_holdout: "Control holdout",
};

export const BLOCK_TYPES = Object.keys(BLOCK_TYPE_LABELS) as readonly BlockType[];

export const STATUS_LABELS: Readonly<Record<ExperimentStatus, string>> = {
  draft: "Draft",
  running: "Running",
  paused: "Paused",
  concluded: "Ended",
};

export function slotLabel(slot: string): string {
  return CHECKOUT_SLOT_LABELS[slot as CheckoutBlockSlot] ?? slot;
}

export function describeBlock(block: CheckoutCroBlockSpec): {
  readonly kind: string;
  readonly detail: string;
} {
  const kind = BLOCK_TYPE_LABELS[block.type];
  switch (block.type) {
    case "rating_banner":
      return {
        kind,
        detail: `For example "${block.labelTemplate
          .replaceAll("{score}", "4.8")
          .replaceAll(
            "{count}",
            formatReviewCount(
              Math.max(120, block.minReviewsToShow),
              block.countFormat,
              block.countFloorStep,
            ),
          )}"`,
      };
    case "trust_grid":
      return {
        kind,
        detail:
          block.items
            .map((item) => item.title.trim())
            .filter(Boolean)
            .join(", ") || "No item titles yet",
      };
    case "quote_card":
      return {
        kind,
        detail:
          block.matchMode === "cart_product_first"
            ? "Quotes a review of a product in the cart"
            : "Quotes a top review from the store",
      };
    case "callout_banner":
      return { kind, detail: block.title.trim() || "No title yet" };
    case "control_holdout":
      return { kind, detail: "Shows nothing, to measure the effect of the other blocks" };
  }
}

/** A new block of each type. Text fields start empty so the merchant writes their own copy. */
export function newBlockSpec(type: BlockType): CheckoutCroBlockSpec {
  switch (type) {
    case "rating_banner":
      return {
        type,
        scoreMode: "live",
        minReviewsToShow: 1,
        countFormat: "exact",
        maxStars: 5,
        starStyle: "stars",
        starColor: "#C8892B",
        labelTemplate: "Rated {score} from {count} reviews",
        backgroundColor: "#FAF7F2",
      };
    case "trust_grid":
      return {
        type,
        columns: 2,
        items: [
          { icon: "truck", title: "", subtitle: "" },
          { icon: "shield-check", title: "", subtitle: "" },
        ],
      };
    case "quote_card":
      return {
        type,
        matchMode: "cart_product_first",
        verifiedOnly: true,
        minRating: 5,
        maxBodyChars: 180,
      };
    case "callout_banner":
      return { type, tone: "info", title: "", body: "" };
    case "control_holdout":
      return { type };
  }
}

/** A new draft experiment with two even variants and no blocks chosen yet. */
export function newExperiment(takenIds: readonly string[]): CheckoutCroExperimentConfig {
  return {
    experimentId: nextId("experiment", takenIds),
    name: "",
    slot: "before_pay_button",
    status: "draft",
    winnerVariantKey: null,
    variants: [
      { variantKey: "control", weight: 50, blocks: [] },
      { variantKey: "variant-b", weight: 50, blocks: [] },
    ],
  };
}

export const HOLDOUT_BLOCKS = [
  { id: "holdout", order: 1, block: { type: "control_holdout" } },
] as const satisfies CheckoutCroExperimentConfig["variants"][number]["blocks"];

/** The first `<prefix>-<n>` not in `taken`. Ids are slugs, so they pass the profile's id rule. */
export function nextId(prefix: string, taken: readonly string[]): string {
  const used = new Set(taken);
  for (let n = 1; ; n++) {
    const id = `${prefix}-${n}`;
    if (!used.has(id)) return id;
  }
}

export function variantName(key: string): string {
  const words = key.replace(/[-_]+/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}
