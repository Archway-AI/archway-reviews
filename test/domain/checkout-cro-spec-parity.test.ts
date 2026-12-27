import { describe, expect, it } from "vitest";
import {
  BUILTIN_TRUST_ICONS,
  CHECKOUT_BLOCK_SLOTS,
  isCheckoutBlockSlot,
  isCheckoutBlockSpec,
  isCheckoutCroConfig,
  isCheckoutExperimentList,
  MAX_STATIC_CHECKOUT_BLOCKS,
} from "../../src/domain/checkout-cro-spec.ts";
import * as profile from "../../src/domain/reviews-profile.ts";

function domainAccepts(block: unknown, slot: unknown = "before_pay_button"): boolean {
  try {
    profile.parseProfile({
      schemaVersion: profile.REVIEWS_PROFILE_SCHEMA_VERSION,
      checkoutCro: { blocks: [{ id: "b1", slot, order: 1, enabled: true, block }] },
    });
    return true;
  } catch {
    return false;
  }
}

const banner = {
  type: "rating_banner",
  scoreMode: "live",
  minReviewsToShow: 1,
  countFormat: "exact",
  maxStars: 5,
  starStyle: "stars",
  starColor: "#FFAA00",
  labelTemplate: "{count} reviews",
  backgroundColor: "#000000",
};
const item = { icon: "star", title: "Fast", subtitle: "Ships today" };
const grid = { type: "trust_grid", columns: 2, items: [item, item] };
const quote = {
  type: "quote_card",
  matchMode: "store_top",
  verifiedOnly: true,
  minRating: 5,
  maxBodyChars: 180,
};
const callout = { type: "callout_banner", tone: "info", title: "Hi", body: "There" };
const text = (n: number) => "a".repeat(n);

const cases: readonly (readonly [string, unknown])[] = [
  ["banner", banner],
  [
    "banner with every optional field",
    {
      ...banner,
      verifiedOnly: false,
      countFormat: "rounded_floor_plus",
      countFloorStep: 10,
      backgroundEndColor: "#abcdef",
      borderColor: "#ABCDEF",
      textColor: "#123456",
    },
  ],
  ["banner minReviewsToShow 0", { ...banner, minReviewsToShow: 0 }],
  ["banner minReviewsToShow 100000", { ...banner, minReviewsToShow: 100_000 }],
  ["banner minReviewsToShow 100001", { ...banner, minReviewsToShow: 100_001 }],
  ["banner minReviewsToShow 1.5", { ...banner, minReviewsToShow: 1.5 }],
  ["banner countFloorStep 9", { ...banner, countFloorStep: 9 }],
  ["banner countFloorStep 100000", { ...banner, countFloorStep: 100_000 }],
  ["banner maxStars 4", { ...banner, maxStars: 4 }],
  ["banner starStyle hearts", { ...banner, starStyle: "hearts" }],
  ["banner starColor green", { ...banner, starColor: "green" }],
  ["banner starColor #fff", { ...banner, starColor: "#fff" }],
  ["banner textColor green", { ...banner, textColor: "green" }],
  ["banner label without count", { ...banner, labelTemplate: "reviews" }],
  ["banner label with numerals", { ...banner, labelTemplate: "{count} reviews 5" }],
  ["banner label 120 chars", { ...banner, labelTemplate: `{count}${text(113)}` }],
  ["banner label 121 chars", { ...banner, labelTemplate: `{count}${text(114)}` }],
  ["banner label with email", { ...banner, labelTemplate: "{count} a@b.co" }],
  ["banner unknown key", { ...banner, extra: true }],
  ["banner countFormat fuzzy", { ...banner, countFormat: "fuzzy" }],
  ["grid", grid],
  ["grid with heading", { ...grid, heading: "Shop with confidence" }],
  ["grid heading too long", { ...grid, heading: text(81) }],
  [
    "grid one column, six items",
    { ...grid, columns: 1, items: Array.from({ length: 6 }, () => item) },
  ],
  ["grid columns 3", { ...grid, columns: 3 }],
  ["grid empty items", { ...grid, items: [] }],
  ["grid one item", { ...grid, items: [item] }],
  ["grid seven items", { ...grid, items: Array.from({ length: 7 }, () => item) }],
  [
    "grid every builtin icon",
    { ...grid, items: BUILTIN_TRUST_ICONS.map((icon) => ({ ...item, icon })) },
  ],
  ["grid icon spaceship", { ...grid, items: [{ ...item, icon: "spaceship" }, item] }],
  [
    "grid url icon",
    { ...grid, items: [{ ...item, icon: { url: "https://cdn.test/i.png", alt: "i" } }, item] },
  ],
  [
    "grid http icon",
    { ...grid, items: [{ ...item, icon: { url: "http://cdn.test/i.png", alt: "i" } }, item] },
  ],
  [
    "grid icon with fragment",
    { ...grid, items: [{ ...item, icon: { url: "https://cdn.test/i.png#x", alt: "i" } }, item] },
  ],
  [
    "grid icon with userinfo",
    { ...grid, items: [{ ...item, icon: { url: "https://u:p@cdn.test/i.png", alt: "i" } }, item] },
  ],
  [
    "grid icon empty alt",
    { ...grid, items: [{ ...item, icon: { url: "https://cdn.test/i.png", alt: " " } }, item] },
  ],
  ["grid title 60 chars", { ...grid, items: [{ ...item, title: text(60) }, item] }],
  ["grid title 61 chars", { ...grid, items: [{ ...item, title: text(61) }, item] }],
  ["grid subtitle 121 chars", { ...grid, items: [{ ...item, subtitle: text(121) }, item] }],
  ["grid title control char", { ...grid, items: [{ ...item, title: "a\u0001b" }, item] }],
  ["grid item missing subtitle", { ...grid, items: [{ icon: "star", title: "T" }, item] }],
  ["quote", quote],
  [
    "quote with every optional field",
    {
      ...quote,
      heading: "Loved",
      backgroundColor: "#FFFFFF",
      borderColor: "#000000",
      textColor: "#111111",
    },
  ],
  ["quote maxBodyChars 0", { ...quote, maxBodyChars: 0 }],
  ["quote maxBodyChars 39", { ...quote, maxBodyChars: 39 }],
  ["quote maxBodyChars 40", { ...quote, maxBodyChars: 40 }],
  ["quote maxBodyChars 280", { ...quote, maxBodyChars: 280 }],
  ["quote maxBodyChars 281", { ...quote, maxBodyChars: 281 }],
  ["quote color green", { ...quote, backgroundColor: "green" }],
  ["quote minRating 3", { ...quote, minRating: 3 }],
  ["quote matchMode random", { ...quote, matchMode: "random" }],
  ["quote heading 81 chars", { ...quote, heading: text(81) }],
  ["callout", callout],
  ...["success", "warning", "neutral"].map(
    (tone) => [`callout tone ${tone}`, { ...callout, tone }] as const,
  ),
  ["callout tone loud", { ...callout, tone: "loud" }],
  ["callout title 81 chars", { ...callout, title: text(81) }],
  ["callout body 240 chars", { ...callout, body: text(240) }],
  ["callout body 241 chars", { ...callout, body: text(241) }],
  ["callout empty title", { ...callout, title: "  " }],
  ["holdout", { type: "control_holdout" }],
  ["holdout unknown key", { type: "control_holdout", extra: 1 }],
  ["unknown type", { type: "marquee" }],
  ["null", null],
];

describe("checkout-cro-spec matches reviews-profile", () => {
  it("copies the slot and icon lists exactly", () => {
    expect(CHECKOUT_BLOCK_SLOTS).toEqual(profile.CHECKOUT_BLOCK_SLOTS);
    expect(BUILTIN_TRUST_ICONS).toEqual(profile.BUILTIN_TRUST_ICONS);
  });

  it.each(cases)("agrees on %s", (_name, block) => {
    expect(isCheckoutBlockSpec(block)).toBe(domainAccepts(block));
  });

  it("covers both outcomes, including the four Round 9 cases", () => {
    const outcomes = new Map(cases.map(([name, block]) => [name, isCheckoutBlockSpec(block)]));
    for (const name of [
      "grid icon spaceship",
      "grid empty items",
      "quote color green",
      "quote maxBodyChars 0",
    ]) {
      expect(outcomes.get(name)).toBe(false);
    }
    expect([...outcomes.values()].filter(Boolean).length).toBeGreaterThan(10);
  });

  it.each([...CHECKOUT_BLOCK_SLOTS, "header", "purchase.checkout.block.render", 1, null])(
    "agrees on slot %s",
    (slot) => {
      expect(isCheckoutBlockSlot(slot)).toBe(domainAccepts({ type: "control_holdout" }, slot));
    },
  );
});

function domainAcceptsConfig(checkoutCro: unknown): boolean {
  try {
    profile.parseProfile({ schemaVersion: profile.REVIEWS_PROFILE_SCHEMA_VERSION, checkoutCro });
    return true;
  } catch {
    return false;
  }
}

const holdout = { type: "control_holdout" };
const staticBlock = (patch: object = {}) => ({
  id: "b1",
  slot: "before_pay_button",
  order: 1,
  enabled: true,
  block: holdout,
  ...patch,
});
const variantBlock = (patch: object = {}) => ({ id: "x", order: 1, block: holdout, ...patch });
const variant = (patch: object = {}) => ({
  variantKey: "a",
  weight: 100,
  blocks: [variantBlock()],
  ...patch,
});
const experiment = (patch: object = {}) => ({
  experimentId: "e1",
  name: "Banner test",
  slot: "before_pay_button",
  status: "draft",
  winnerVariantKey: null,
  variants: [variant()],
  ...patch,
});
const split = (a: number, b: number) => [
  variant({ variantKey: "a", weight: a }),
  variant({ variantKey: "b", weight: b }),
];

const configCases: readonly (readonly [string, unknown])[] = [
  ["empty", { blocks: [], experiments: [] }],
  ["static block", { blocks: [staticBlock()], experiments: [] }],
  ["static block order 0", { blocks: [staticBlock({ order: 0 })], experiments: [] }],
  ["static block order 100", { blocks: [staticBlock({ order: 100 })], experiments: [] }],
  ["static block order 101", { blocks: [staticBlock({ order: 101 })], experiments: [] }],
  ["static block order 1.5", { blocks: [staticBlock({ order: 1.5 })], experiments: [] }],
  ["static block bad id", { blocks: [staticBlock({ id: "-b" })], experiments: [] }],
  ["static block id 64 chars", { blocks: [staticBlock({ id: text(64) })], experiments: [] }],
  ["static block id 65 chars", { blocks: [staticBlock({ id: text(65) })], experiments: [] }],
  ["static block enabled string", { blocks: [staticBlock({ enabled: "yes" })], experiments: [] }],
  ["static block unknown key", { blocks: [staticBlock({ extra: 1 })], experiments: [] }],
  [
    "static blocks duplicate id",
    { blocks: [staticBlock(), staticBlock({ order: 2 })], experiments: [] },
  ],
  [
    "static blocks at the maximum",
    {
      blocks: Array.from({ length: MAX_STATIC_CHECKOUT_BLOCKS }, (_, i) =>
        staticBlock({ id: `b${i}` }),
      ),
      experiments: [],
    },
  ],
  [
    "static blocks over the maximum",
    {
      blocks: Array.from({ length: MAX_STATIC_CHECKOUT_BLOCKS + 1 }, (_, i) =>
        staticBlock({ id: `b${i}` }),
      ),
      experiments: [],
    },
  ],
  ["experiment", { blocks: [], experiments: [experiment()] }],
  ["experiment name 120 chars", { blocks: [], experiments: [experiment({ name: text(120) })] }],
  ["experiment name 121 chars", { blocks: [], experiments: [experiment({ name: text(121) })] }],
  ["experiment empty name", { blocks: [], experiments: [experiment({ name: " " })] }],
  ["experiment name with email", { blocks: [], experiments: [experiment({ name: "a@b.co" })] }],
  ["experiment bad id", { blocks: [], experiments: [experiment({ experimentId: "e 1" })] }],
  ["experiment bad slot", { blocks: [], experiments: [experiment({ slot: "header" })] }],
  ["experiment bad status", { blocks: [], experiments: [experiment({ status: "live" })] }],
  ["experiment unknown key", { blocks: [], experiments: [experiment({ extra: 1 })] }],
  ["experiment empty variants", { blocks: [], experiments: [experiment({ variants: [] })] }],
  [
    "experiment six variants",
    {
      blocks: [],
      experiments: [
        experiment({
          variants: [20, 20, 20, 20, 10, 10].map((weight, i) =>
            variant({ variantKey: `v${i}`, weight }),
          ),
        }),
      ],
    },
  ],
  [
    "experiment seven variants",
    {
      blocks: [],
      experiments: [
        experiment({
          variants: [20, 20, 20, 10, 10, 10, 10].map((weight, i) =>
            variant({ variantKey: `v${i}`, weight }),
          ),
        }),
      ],
    },
  ],
  ["variant weight 0", { blocks: [], experiments: [experiment({ variants: split(0, 100) })] }],
  ["variant weight 1", { blocks: [], experiments: [experiment({ variants: split(1, 99) })] }],
  ["variant weight 101", { blocks: [], experiments: [experiment({ variants: split(101, -1) })] }],
  ["variant weight 1.5", { blocks: [], experiments: [experiment({ variants: split(1.5, 98.5) })] }],
  [
    "variant weights totaling 50",
    { blocks: [], experiments: [experiment({ variants: [variant({ weight: 50 })] })] },
  ],
  [
    "variant weights totaling 110",
    { blocks: [], experiments: [experiment({ variants: split(60, 50) })] },
  ],
  [
    "variant keys duplicated",
    {
      blocks: [],
      experiments: [experiment({ variants: [variant({ weight: 50 }), variant({ weight: 50 })] })],
    },
  ],
  [
    "variant isHoldout",
    { blocks: [], experiments: [experiment({ variants: [variant({ isHoldout: true })] })] },
  ],
  [
    "variant isHoldout string",
    { blocks: [], experiments: [experiment({ variants: [variant({ isHoldout: "yes" })] })] },
  ],
  [
    "variant unknown key",
    { blocks: [], experiments: [experiment({ variants: [variant({ extra: 1 })] })] },
  ],
  [
    "variant empty blocks",
    { blocks: [], experiments: [experiment({ variants: [variant({ blocks: [] })] })] },
  ],
  [
    "variant four blocks",
    {
      blocks: [],
      experiments: [
        experiment({
          variants: [
            variant({ blocks: [1, 2, 3, 4].map((n) => variantBlock({ id: `x${n}`, order: n })) }),
          ],
        }),
      ],
    },
  ],
  [
    "variant five blocks",
    {
      blocks: [],
      experiments: [
        experiment({
          variants: [
            variant({
              blocks: [1, 2, 3, 4, 5].map((n) => variantBlock({ id: `x${n}`, order: n })),
            }),
          ],
        }),
      ],
    },
  ],
  [
    "variant block order 0",
    {
      blocks: [],
      experiments: [experiment({ variants: [variant({ blocks: [variantBlock({ order: 0 })] })] })],
    },
  ],
  [
    "variant block duplicate id",
    {
      blocks: [],
      experiments: [
        experiment({
          variants: [variant({ blocks: [variantBlock(), variantBlock({ order: 2 })] })],
        }),
      ],
    },
  ],
  [
    "variant block bad block",
    {
      blocks: [],
      experiments: [
        experiment({ variants: [variant({ blocks: [variantBlock({ block: { type: "x" } })] })] }),
      ],
    },
  ],
  [
    "concluded with winner",
    { blocks: [], experiments: [experiment({ status: "concluded", winnerVariantKey: "a" })] },
  ],
  ["concluded without winner", { blocks: [], experiments: [experiment({ status: "concluded" })] }],
  ["winner not a variant", { blocks: [], experiments: [experiment({ winnerVariantKey: "z" })] }],
  ["duplicate experiment ids", { blocks: [], experiments: [experiment(), experiment()] }],
  [
    "two running experiments on one slot",
    {
      blocks: [],
      experiments: [
        experiment({ status: "running" }),
        experiment({ experimentId: "e2", status: "running" }),
      ],
    },
  ],
  [
    "running experiments on two slots",
    {
      blocks: [],
      experiments: [
        experiment({ status: "running" }),
        experiment({ experimentId: "e2", status: "running", slot: "after_order_summary" }),
      ],
    },
  ],
];

describe("checkout-cro-spec matches reviews-profile on enclosing bounds", () => {
  it("copies the static block maximum", () => {
    expect(MAX_STATIC_CHECKOUT_BLOCKS).toBe(profile.MAX_STATIC_CHECKOUT_BLOCKS);
  });

  it.each(configCases)("agrees on %s", (_name, checkoutCro) => {
    expect(isCheckoutCroConfig(checkoutCro)).toBe(domainAcceptsConfig(checkoutCro));
    expect(isCheckoutExperimentList((checkoutCro as { experiments: unknown }).experiments)).toBe(
      domainAcceptsConfig({ experiments: (checkoutCro as { experiments: unknown }).experiments }),
    );
  });

  it("rejects the six Round 10 cases", () => {
    const outcomes = new Map(configCases.map(([name, c]) => [name, isCheckoutCroConfig(c)]));
    for (const name of [
      "static block order 0",
      "experiment name 121 chars",
      "variant weight 0",
      "variant weights totaling 50",
      "experiment empty variants",
      "variant empty blocks",
    ]) {
      expect(outcomes.get(name)).toBe(false);
    }
    expect([...outcomes.values()].filter(Boolean).length).toBeGreaterThan(8);
  });
});
