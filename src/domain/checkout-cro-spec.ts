// Browser-safe copy of the checkout block rules in reviews-profile.ts, which imports node:crypto.
// test/domain/checkout-cro-spec-parity.test.ts keeps the two in step.
import type {
  BuiltinTrustIcon,
  CheckoutBlockSlot,
  CheckoutCroBlockSpec,
  CheckoutCroConfig,
  CheckoutCroExperimentConfig,
  RatingBannerBlockSpec,
} from "./reviews-profile.ts";

export const MAX_STATIC_CHECKOUT_BLOCKS = 10;

export const CHECKOUT_BLOCK_SLOTS = [
  "before_express_checkout",
  "after_order_summary",
  "before_pay_button",
  "thank_you_after_details",
  "order_status_after_details",
] as const satisfies readonly CheckoutBlockSlot[];

/** Slots shown after the order exists. Static blocks may use them; experiments may not. */
const POST_PURCHASE_CHECKOUT_SLOTS = [
  "thank_you_after_details",
  "order_status_after_details",
] as const satisfies readonly CheckoutBlockSlot[];

export type CheckoutExperimentSlot = Exclude<
  CheckoutBlockSlot,
  (typeof POST_PURCHASE_CHECKOUT_SLOTS)[number]
>;

/** The pre-purchase slots an experiment may run in. The one source for every experiment check. */
export const CHECKOUT_EXPERIMENT_ELIGIBLE_SLOTS: readonly CheckoutExperimentSlot[] =
  CHECKOUT_BLOCK_SLOTS.filter(
    (slot): slot is CheckoutExperimentSlot =>
      !(POST_PURCHASE_CHECKOUT_SLOTS as readonly string[]).includes(slot),
  );

export const BUILTIN_TRUST_ICONS = [
  "book",
  "shield-check",
  "truck",
  "sparkles",
  "star",
  "lock",
  "gift",
  "heart",
] as const satisfies readonly BuiltinTrustIcon[];

type Check = (value: unknown) => boolean;

const HEX_COLOR = /^#[0-9A-Fa-f]{6}$/;
const EMAIL = /[\w.%+-]+@[\w.-]+\.[a-z]{2,}/i;

const optional =
  (check: Check): Check =>
  (value) =>
    value === undefined || check(value);
const oneOf =
  (...values: readonly unknown[]): Check =>
  (value) =>
    values.includes(value);
const intIn =
  (min: number, max: number): Check =>
  (value) =>
    Number.isInteger(value) && (value as number) >= min && (value as number) <= max;
const isBoolean: Check = (value) => typeof value === "boolean";
const isHex: Check = (value) => typeof value === "string" && HEX_COLOR.test(value);

function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if ((code < 32 && code !== 9 && code !== 10 && code !== 13) || code === 127) return true;
  }
  return false;
}

const plainText =
  (min: number, max: number): Check =>
  (value) => {
    if (typeof value !== "string") return false;
    const text = value.trim();
    return text.length >= min && text.length <= max && !hasControlChars(text) && !EMAIL.test(text);
  };

export function isRatingBannerLabel(template: string): boolean {
  if (!template.includes("{count}")) return false;
  const literal = template.replace(/\{(?:count|score)\}/g, "");
  return !/\p{N}/u.test(literal) && !/\p{N}/u.test(literal.normalize("NFKC"));
}

const isHttpsAssetUrl: Check = (value) => {
  if (typeof value !== "string" || value.includes("#") || /\p{Cc}/u.test(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.username === "" && url.password === "";
  } catch {
    return false;
  }
};

function fields(value: unknown, checks: Readonly<Record<string, Check>>): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    Object.keys(record).every((key) => Object.hasOwn(checks, key)) &&
    Object.entries(checks).every(([key, check]) => check(record[key]))
  );
}

const isTrustIcon: Check = (value) =>
  (typeof value === "string" && (BUILTIN_TRUST_ICONS as readonly string[]).includes(value)) ||
  fields(value, { url: isHttpsAssetUrl, alt: plainText(1, 60) });

const isTrustItem: Check = (value) =>
  fields(value, { icon: isTrustIcon, title: plainText(1, 60), subtitle: plainText(1, 120) });

const BLOCK_FIELDS: Readonly<
  Record<CheckoutCroBlockSpec["type"], Readonly<Record<string, Check>>>
> = {
  rating_banner: {
    type: oneOf("rating_banner"),
    verifiedOnly: optional(isBoolean),
    scoreMode: oneOf("live"),
    minReviewsToShow: intIn(1, 100_000),
    countFormat: oneOf("exact", "rounded_floor_plus"),
    countFloorStep: optional(intIn(10, 100_000)),
    maxStars: oneOf(5),
    starStyle: oneOf("trustpilot", "stars"),
    starColor: isHex,
    labelTemplate: (value) =>
      plainText(1, 120)(value) && isRatingBannerLabel((value as string).trim()),
    backgroundColor: isHex,
    backgroundEndColor: optional(isHex),
    borderColor: optional(isHex),
    textColor: optional(isHex),
  },
  trust_grid: {
    type: oneOf("trust_grid"),
    heading: optional(plainText(1, 80)),
    columns: oneOf(1, 2),
    items: (value) =>
      Array.isArray(value) && value.length >= 2 && value.length <= 6 && value.every(isTrustItem),
  },
  quote_card: {
    type: oneOf("quote_card"),
    heading: optional(plainText(1, 80)),
    matchMode: oneOf("cart_product_first", "store_top"),
    verifiedOnly: isBoolean,
    minRating: oneOf(4, 5),
    maxBodyChars: intIn(40, 280),
    backgroundColor: optional(isHex),
    borderColor: optional(isHex),
    textColor: optional(isHex),
  },
  callout_banner: {
    type: oneOf("callout_banner"),
    tone: oneOf("info", "success", "warning", "neutral"),
    title: plainText(1, 80),
    body: plainText(1, 240),
  },
  control_holdout: { type: oneOf("control_holdout") },
};

/** True when `value` is a block the profile validator accepts, in its stored (normalized) form. */
export function isCheckoutBlockSpec(value: unknown): value is CheckoutCroBlockSpec {
  if (typeof value !== "object" || value === null) return false;
  const type = (value as { readonly type?: unknown }).type;
  return (
    typeof type === "string" &&
    Object.hasOwn(BLOCK_FIELDS, type) &&
    fields(value, BLOCK_FIELDS[type as CheckoutCroBlockSpec["type"]])
  );
}

export function isCheckoutBlockSlot(value: unknown): value is CheckoutBlockSlot {
  return typeof value === "string" && (CHECKOUT_BLOCK_SLOTS as readonly string[]).includes(value);
}

export function isCheckoutExperimentSlot(value: unknown): value is CheckoutExperimentSlot {
  return (
    typeof value === "string" &&
    (CHECKOUT_EXPERIMENT_ELIGIBLE_SLOTS as readonly string[]).includes(value)
  );
}

const SLUG_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const isSlug: Check = (value) => typeof value === "string" && SLUG_ID.test(value);
const unique = (values: readonly unknown[]): boolean => new Set(values).size === values.length;
const listOf =
  (min: number, max: number, item: Check) =>
  (value: unknown): value is readonly unknown[] =>
    Array.isArray(value) && value.length >= min && value.length <= max && value.every(item);
const uniqueBy =
  (list: (value: unknown) => value is readonly unknown[], key: string): Check =>
  (value) =>
    list(value) && unique(value.map((entry) => (entry as Record<string, unknown>)[key]));

const isVariantBlocks = uniqueBy(
  listOf(1, 4, (value) =>
    fields(value, { id: isSlug, order: intIn(1, 100), block: isCheckoutBlockSpec }),
  ),
  "id",
);

const isVariants = uniqueBy(
  listOf(1, 6, (value) =>
    fields(value, {
      variantKey: isSlug,
      isHoldout: optional(isBoolean),
      weight: intIn(1, 100),
      blocks: isVariantBlocks,
    }),
  ),
  "variantKey",
);

/** True when `value` is an experiment the profile validator accepts, in its stored form. */
export function isCheckoutExperiment(value: unknown): value is CheckoutCroExperimentConfig {
  if (
    !fields(value, {
      experimentId: isSlug,
      name: plainText(1, 120),
      slot: isCheckoutExperimentSlot,
      status: oneOf("draft", "running", "paused", "concluded"),
      winnerVariantKey: (key) => key === null || typeof key === "string",
      variants: isVariants,
    })
  ) {
    return false;
  }
  const { status, winnerVariantKey, variants } = value as CheckoutCroExperimentConfig;
  return (
    variants.reduce((sum, variant) => sum + variant.weight, 0) === 100 &&
    (winnerVariantKey === null
      ? status !== "concluded"
      : variants.some((variant) => variant.variantKey === winnerVariantKey))
  );
}

/** True for an experiment list with unique ids and at most one running experiment per slot. */
export function isCheckoutExperimentList(
  value: unknown,
): value is readonly CheckoutCroExperimentConfig[] {
  if (!uniqueBy(listOf(0, Infinity, isCheckoutExperiment), "experimentId")(value)) return false;
  const running = (value as readonly CheckoutCroExperimentConfig[]).filter(
    (experiment) => experiment.status === "running",
  );
  return unique(running.map((experiment) => experiment.slot));
}

const isStaticBlocks = uniqueBy(
  listOf(0, MAX_STATIC_CHECKOUT_BLOCKS, (value) =>
    fields(value, {
      id: isSlug,
      slot: isCheckoutBlockSlot,
      order: intIn(1, 100),
      enabled: isBoolean,
      block: isCheckoutBlockSpec,
    }),
  ),
  "id",
);

/** True when `value` is a checkout configuration the profile validator accepts, in stored form. */
export function isCheckoutCroConfig(value: unknown): value is CheckoutCroConfig {
  return fields(value, { blocks: isStaticBlocks, experiments: isCheckoutExperimentList });
}

export function formatReviewCount(
  count: number,
  format: RatingBannerBlockSpec["countFormat"],
  floorStep = 1000,
): string {
  const safeCount = Math.max(0, Math.floor(count));
  if (format === "rounded_floor_plus" && floorStep > 0 && safeCount >= floorStep) {
    const floored = Math.floor(safeCount / floorStep) * floorStep;
    return `${floored.toLocaleString("en-US")}+`;
  }
  return safeCount.toLocaleString("en-US");
}
