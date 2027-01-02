import { ReviewError } from "./errors.ts";
import {
  DEFAULT_SAFE_INCENTIVE_DISCLOSURE,
  INCENTIVE_REWARD_TYPES,
  canonicalIncentiveDisclosureFallback,
  currencyMinorUnitDigits,
  disclosureProblem,
  isDefaultIncentiveDisclosure,
  isIncentiveDisclosurePresetId,
  renderStructuredIncentiveDisclosure,
  vettedIncentiveDisclosureFor,
  type IncentiveDisclosureFacts,
  type IncentiveRewardType,
} from "./incentive-disclosure.ts";
import { isRecord } from "./policy.ts";

export const DEFAULT_INCENTIVE_DISCLOSURE_TEXT = DEFAULT_SAFE_INCENTIVE_DISCLOSURE;

export type RewardType = IncentiveRewardType;

const REWARD_TYPES: ReadonlySet<unknown> = new Set<RewardType>(INCENTIVE_REWARD_TYPES);

function isRewardType(value: unknown): value is RewardType {
  return REWARD_TYPES.has(value);
}

export interface IncentiveProgramInput {
  readonly enabled: boolean;
  readonly rewardType: RewardType;
  readonly rewardValue: number;
  readonly currencyCode: string | null;
  readonly minOrderCents: number | null;
  readonly codePrefix: string;
  readonly expiresInDays: number;
  readonly requireMedia: boolean;
  readonly disclosureText: string;
}

const allowedProgramKeys = new Set([
  "enabled",
  "rewardType",
  "rewardValue",
  "currencyCode",
  "minOrderCents",
  "codePrefix",
  "expiresInDays",
  "requireMedia",
  "disclosureText",
  "disclosurePresetId",
]);

const ratingGateTokens = new Set([
  "rating",
  "ratings",
  "star",
  "stars",
  "sentiment",
  "positive",
  "negative",
  "threshold",
]);

function isRatingGateKey(key: string): boolean {
  const tokens = key
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  return tokens.some((token) => ratingGateTokens.has(token));
}

function rejectRatingGates(raw: unknown): void {
  const pending = [raw];
  const seen = new Set<object>();
  while (pending.length) {
    const item = pending.pop();
    if (typeof item !== "object" || item === null || seen.has(item)) continue;
    seen.add(item);
    for (const [key, value] of Object.entries(item)) {
      if (isRatingGateKey(key)) {
        throw new ReviewError("invalid_command", { reason: "rating_gated_incentive_forbidden" });
      }
      pending.push(value);
    }
  }
}

function invalid(field: string): never {
  throw new ReviewError("invalid_command", { field });
}

function integerInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

export const MAX_PERCENTAGE_OFF = 95;
export const MAX_FIXED_AMOUNT_OFF_CENTS = 100_000;
export const MAX_LOYALTY_POINTS = 1_000_000;
export const INCENTIVE_PREFIX_PATTERN = /^[A-Z0-9]{2,12}$/;

const currencies = new Set(Intl.supportedValuesOf("currency"));

export function isSupportedCurrencyCode(code: string): boolean {
  return currencies.has(code);
}

/**
 * Decimal places in one major unit of `currencyCode` (JPY 0, USD 2, KWD 3). An empty or unknown
 * code, such as one a merchant is still typing, counts as 2.
 */
export function minorUnitDigits(currencyCode: string | null | undefined): number {
  return currencyCode && currencies.has(currencyCode) ? currencyMinorUnitDigits(currencyCode) : 2;
}

/** 500 USD minor units is 5, 100 JPY is 100, 100000 KWD is 100. */
export function fromMinorUnits(
  minorUnits: number,
  currencyCode: string | null | undefined,
): number {
  return minorUnits / 10 ** minorUnitDigits(currencyCode);
}

/** 5 USD is 500 minor units, 100 JPY is 100, 100 KWD is 100000. */
export function toMinorUnits(majorAmount: number, currencyCode: string | null | undefined): number {
  return Math.round(majorAmount * 10 ** minorUnitDigits(currencyCode));
}

/** Minor units as the plain decimal a discount provider takes: "5.00" USD, "100" JPY, "100.000" KWD. */
export function formatMinorUnitAmount(
  minorUnits: number,
  currencyCode: string | null | undefined,
): string {
  const digits = minorUnitDigits(currencyCode);
  return (minorUnits / 10 ** digits).toFixed(digits);
}

/**
 * A typed major-unit amount in minor units: "5.00" USD is 500, "100" JPY is 100, "10.5" KWD is
 * 10500. Empty text is null. Anything else that is not a plain decimal with at most the currency's
 * decimals, such as "100.5" JPY or "1,000", is NaN.
 */
export function parseMinorUnitAmount(
  text: string,
  currencyCode: string | null | undefined,
): number | null {
  const trimmed = text.trim();
  if (trimmed === "") return null;
  const digits = minorUnitDigits(currencyCode);
  const match = /^(\d*)(?:\.(\d*))?$/.exec(trimmed);
  const whole = match?.[1] ?? "";
  const fraction = match?.[2] ?? "";
  if (!match || (whole === "" && fraction === "") || fraction.length > digits) return Number.NaN;
  const value = Number(whole || "0") * 10 ** digits + Number(fraction.padEnd(digits, "0") || "0");
  return Number.isSafeInteger(value) ? value : Number.NaN;
}

/** An amount in the currency's minor units (cents, yen, fils), formatted in its major unit. */
function money(minorUnits: number, currencyCode: string | null): string {
  if (currencyCode && currencies.has(currencyCode)) {
    const digits = currencyMinorUnitDigits(currencyCode);
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: currencyCode,
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    }).format(fromMinorUnits(minorUnits, currencyCode));
  }
  return formatMinorUnitAmount(minorUnits, currencyCode);
}

/** "10% off", "$10.00 off", "Free shipping" or "1,500 points". */
export function rewardSummary(
  rewardType: RewardType,
  rewardValue: number,
  currencyCode: string | null,
): string {
  switch (rewardType) {
    case "percentage_off":
      return `${rewardValue}% off`;
    case "fixed_amount_off":
      return `${money(rewardValue, currencyCode)} off`;
    case "free_shipping":
      return "Free shipping";
    case "loyalty_points":
      return `${new Intl.NumberFormat("en-US").format(rewardValue)} ${rewardValue === 1 ? "point" : "points"}`;
  }
}

/**
 * The unit a stored amount off and minimum order are in. `iso4217_minor` is the currency's minor
 * unit (JPY 0 decimals, USD 2, KWD 3). `legacy_hundredths` is hundredths of the major unit, which
 * Studio saved for every currency before migration 0077.
 */
export type AmountUnitScale = "legacy_hundredths" | "iso4217_minor";

/**
 * Whether amounts saved at `scale` in `currencyCode` read differently in minor units, so no coupon
 * may be made from them until the merchant saves the program again. Hundredths and minor units
 * agree for a 2-decimal currency. A missing scale is `iso4217_minor`.
 */
export function needsAmountReconciliation(
  scale: AmountUnitScale | undefined,
  currencyCode: string | null,
): boolean {
  return (
    scale === "legacy_hundredths" && currencyCode !== null && minorUnitDigits(currencyCode) !== 2
  );
}

/**
 * The reward facts a disclosure states for a program, in the currency's minor units. A legacy
 * JPY 10000 off a 20000 minimum is hundredths, so it states ¥100 off orders of ¥200. An amount
 * with no whole minor-unit reading (JPY 1050, ¥10.50) states no figure rather than a wrong one.
 */
export function presentationDisclosureFacts(
  program: IncentiveDisclosureFacts & { readonly amountUnitScale?: AmountUnitScale },
): IncentiveDisclosureFacts {
  const {
    rewardType,
    rewardValue = null,
    currencyCode = null,
    minOrderCents = null,
    requireMedia = null,
  } = program;
  if (!needsAmountReconciliation(program.amountUnitScale, currencyCode)) {
    return { rewardType, rewardValue, currencyCode, minOrderCents, requireMedia };
  }
  const digits = minorUnitDigits(currencyCode);
  const convert = (hundredths: number | null) => {
    if (hundredths === null) return null;
    const minor = (hundredths * 10 ** digits) / 100;
    return Number.isSafeInteger(minor) && minor > 0 ? minor : null;
  };
  return {
    rewardType,
    rewardValue: convert(rewardValue),
    currencyCode,
    minOrderCents: convert(minOrderCents),
    requireMedia,
  };
}

/**
 * Whether a program may be offered to buyers: enabled, and with amounts that read the same in the
 * currency's minor units. A legacy JPY 10000 meant ¥100.00 and issues nothing, so no invitation,
 * form or preview may promise it.
 */
export function isProgramOfferable<
  P extends {
    readonly enabled: boolean;
    readonly amountUnitScale?: AmountUnitScale;
    readonly currencyCode: string | null;
  },
>(program: P | null | undefined): program is P {
  return Boolean(
    program?.enabled && !needsAmountReconciliation(program.amountUnitScale, program.currencyCode),
  );
}

/** Whether two programs promise the same reward: its type, value, currency and minimum order. */
export function sameMonetaryTerms(a: IncentiveProgramInput, b: IncentiveProgramInput): boolean {
  return (
    a.rewardType === b.rewardType &&
    a.rewardValue === b.rewardValue &&
    a.currencyCode === b.currencyCode &&
    a.minOrderCents === b.minOrderCents
  );
}

/** The largest reward value a program may be saved with today. */
export function maxRewardValue(rewardType: RewardType): number {
  switch (rewardType) {
    case "percentage_off":
      return MAX_PERCENTAGE_OFF;
    case "fixed_amount_off":
      return MAX_FIXED_AMOUNT_OFF_CENTS;
    case "loyalty_points":
      return MAX_LOYALTY_POINTS;
    case "free_shipping":
      return 0;
  }
}

type RewardTerms = IncentiveDisclosureFacts & {
  readonly rewardValue: number;
  readonly disclosureText: string;
  readonly amountUnitScale?: AmountUnitScale;
};

/** `program` with a new reward value. A disclosure that states the value is restated in its preset. */
export function withRewardValue<P extends RewardTerms>(program: P, rewardValue: number): P {
  if (rewardValue === program.rewardValue) return program;
  const vetted = vettedIncentiveDisclosureFor(
    program.disclosureText,
    presentationDisclosureFacts(program),
  );
  const next = { ...program, rewardValue };
  if (!vetted?.statesValue) return next;
  return {
    ...next,
    disclosureText: renderStructuredIncentiveDisclosure({
      ...presentationDisclosureFacts(next),
      presetId: vetted.presetId,
    }),
  };
}

/**
 * A stored program with its reward value within today's cap. The database still accepts values
 * saved under older caps (100% off, an amount off up to 10,000,000 minor units) that no save
 * accepts now, so a stored program is capped before it is exported or sent back disabled.
 */
export function withinRewardCap<P extends RewardTerms>(program: P): P {
  const max = maxRewardValue(program.rewardType);
  return program.rewardValue > max ? withRewardValue(program, max) : program;
}

/**
 * A disabled save that sends back a stored reward above today's cap carries the capped value, so
 * turning a legacy program off always succeeds. Any other input is returned unchanged.
 */
export function capStoredRewardOnDisable(
  raw: unknown,
  stored: IncentiveProgramInput | null,
): unknown {
  if (!stored || !isRecord(raw) || raw.enabled !== false) return raw;
  const capped = withinRewardCap(stored);
  if (
    capped.rewardValue === stored.rewardValue ||
    raw.rewardType !== stored.rewardType ||
    raw.rewardValue !== stored.rewardValue
  )
    return raw;
  return { ...raw, rewardValue: capped.rewardValue };
}

export interface CouponEmailInput {
  readonly storeName: string;
  readonly couponCode: string;
  readonly rewardType: RewardType;
  readonly rewardValue: number;
  readonly currencyCode: string | null;
  readonly minOrderCents: number | null;
  readonly expiresAt: Date;
}

export interface CouponEmail {
  readonly subject: string;
  readonly html: string;
  readonly text: string;
  /** The same facts as plain values, for senders that render their own email (Klaviyo). */
  readonly properties: Readonly<Record<string, string>>;
}

const HTML_ESCAPES: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};
const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch] ?? ch);

/**
 * The thank-you email for an issued coupon. It says the reward is the same for every review,
 * because it is: nothing about the coupon depends on the rating (16 CFR 465.4).
 */
export function couponEmail(input: CouponEmailInput): CouponEmail {
  const reward = rewardSummary(input.rewardType, input.rewardValue, input.currencyCode);
  const expires = new Intl.DateTimeFormat("en-US", {
    dateStyle: "long",
    timeZone: "UTC",
  }).format(input.expiresAt);
  const minimum =
    input.minOrderCents !== null && input.minOrderCents > 0
      ? money(input.minOrderCents, input.currencyCode)
      : null;
  const facts = [
    `Reward: ${reward}`,
    ...(minimum ? [`Minimum order: ${minimum}`] : []),
    `Expires: ${expires}`,
  ];
  const thanks = `Thank you for reviewing your order from ${input.storeName}.`;
  const same = "Every reviewer gets the same thank-you, whatever their rating, one per order.";
  return {
    subject: `Your thank-you coupon from ${input.storeName}`,
    text: [thanks, "", `Your coupon code: ${input.couponCode}`, ...facts, "", same].join("\n"),
    html: [
      `<p>${escapeHtml(thanks)}</p>`,
      `<p>Your coupon code: <strong>${escapeHtml(input.couponCode)}</strong></p>`,
      `<ul>${facts.map((fact) => `<li>${escapeHtml(fact)}</li>`).join("")}</ul>`,
      `<p>${escapeHtml(same)}</p>`,
    ].join(""),
    properties: {
      store_name: input.storeName,
      coupon_code: input.couponCode,
      reward_summary: reward,
      ...(minimum ? { minimum_order: minimum } : {}),
      expires_at: input.expiresAt.toISOString(),
    },
  };
}

/**
 * A program input as a save may store it. `amountUnitScale` is the unit the amounts are in: a
 * legacy_hundredths program's disclosure states them in the currency's minor units.
 */
export function validateIncentiveProgramInput(
  raw: unknown,
  options: { readonly amountUnitScale?: AmountUnitScale } = {},
): IncentiveProgramInput {
  rejectRatingGates(raw);
  if (!isRecord(raw)) invalid("program");
  for (const key of Object.keys(raw)) {
    if (!allowedProgramKeys.has(key)) invalid(key);
  }
  const {
    enabled,
    rewardType,
    rewardValue,
    currencyCode = null,
    minOrderCents = null,
    codePrefix,
    expiresInDays,
    requireMedia,
    disclosureText,
  } = raw;
  if (typeof enabled !== "boolean") invalid("enabled");
  if (!isRewardType(rewardType)) invalid("rewardType");
  if (rewardType === "fixed_amount_off") {
    if (!integerInRange(rewardValue, 1, MAX_FIXED_AMOUNT_OFF_CENTS)) invalid("rewardValue");
    if (typeof currencyCode !== "string" || !currencies.has(currencyCode)) invalid("currencyCode");
  } else {
    if (currencyCode !== null) invalid("currencyCode");
    if (rewardType === "percentage_off") {
      if (!integerInRange(rewardValue, 1, MAX_PERCENTAGE_OFF)) invalid("rewardValue");
    } else if (rewardType === "loyalty_points") {
      if (!integerInRange(rewardValue, 1, MAX_LOYALTY_POINTS)) invalid("rewardValue");
    } else if (rewardValue !== 0) invalid("rewardValue");
  }
  // A points award has no checkout, so an order minimum would be a term nobody can meet.
  if (rewardType === "loyalty_points" && minOrderCents !== null) invalid("minOrderCents");
  if (minOrderCents !== null && !integerInRange(minOrderCents, 0, 2_147_483_647))
    invalid("minOrderCents");
  if (typeof codePrefix !== "string" || !INCENTIVE_PREFIX_PATTERN.test(codePrefix))
    invalid("codePrefix");
  if (!integerInRange(expiresInDays, 1, 365)) invalid("expiresInDays");
  if (typeof requireMedia !== "boolean") invalid("requireMedia");
  const disclosure = resolveDisclosureText(
    presentationDisclosureFacts({
      rewardType,
      rewardValue,
      currencyCode,
      minOrderCents,
      requireMedia,
      ...(options.amountUnitScale ? { amountUnitScale: options.amountUnitScale } : {}),
    }),
    enabled,
    raw.disclosurePresetId,
    disclosureText,
  );
  return {
    enabled,
    rewardType,
    rewardValue,
    currencyCode,
    minOrderCents,
    codePrefix,
    expiresInDays,
    requireMedia,
    disclosureText: disclosure,
  };
}

/**
 * The disclosure a program stores: always a vetted catalog text for its own reward facts. A
 * `disclosurePresetId` renders one; a `disclosureText` must spell one (a built-in default of any
 * reward type is mapped to this reward's canonical text). Chosen wording must state a media
 * requirement when there is one (`media_requirement_undisclosed`) and only then (`media_not_required`).
 * Rating-gated copy is refused as `rating_gated_incentive_forbidden`; any other prose as
 * `unapproved_disclosure_template`, except on a disabled program, whose pre-catalog wording is
 * replaced with the canonical text so turning a legacy program off always succeeds.
 */
function resolveDisclosureText(
  facts: IncentiveDisclosureFacts,
  enabled: boolean,
  presetId: unknown,
  text: unknown,
): string {
  if (presetId !== undefined) {
    if (!isIncentiveDisclosurePresetId(presetId)) {
      throw new ReviewError("invalid_command", {
        field: "disclosurePresetId",
        reason: "unknown_preset",
      });
    }
    if ((presetId === "media_required") !== (facts.requireMedia === true)) {
      throw new ReviewError("invalid_command", {
        field: "disclosurePresetId",
        reason:
          facts.requireMedia === true ? "media_requirement_undisclosed" : "media_not_required",
      });
    }
    const rendered = renderStructuredIncentiveDisclosure({ ...facts, presetId });
    if (
      text !== undefined &&
      (typeof text !== "string" || vettedIncentiveDisclosureFor(text, facts)?.text !== rendered)
    ) {
      throw new ReviewError("invalid_command", {
        field: "disclosureText",
        reason: "conflicts_with_preset",
      });
    }
    return rendered;
  }
  if (typeof text !== "string") invalid("disclosureText");
  const vetted = vettedIncentiveDisclosureFor(text, facts);
  if (vetted) return vetted.text;
  const problem = disclosureProblem(text);
  if (problem === "rating_gated")
    throw new ReviewError("invalid_command", { reason: "rating_gated_incentive_forbidden" });
  if (problem) invalid("disclosureText");
  // A disabled program shows no disclosure, and a built-in default is the system's placeholder,
  // not the merchant's wording, so both become the canonical text for these facts.
  if (!enabled || isDefaultIncentiveDisclosure(text)) {
    return canonicalIncentiveDisclosureFallback(facts);
  }
  const requireMedia = facts.requireMedia === true;
  if (vettedIncentiveDisclosureFor(text, { ...facts, requireMedia: !requireMedia })) {
    throw new ReviewError("invalid_command", {
      field: "disclosureText",
      reason: requireMedia ? "media_requirement_undisclosed" : "media_not_required",
    });
  }
  throw new ReviewError("invalid_command", {
    field: "disclosureText",
    reason: "unapproved_disclosure_template",
  });
}
