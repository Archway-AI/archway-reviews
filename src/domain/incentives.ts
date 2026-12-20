import { randomBytes } from "node:crypto";
import { ReviewError } from "./errors.ts";
import { isRecord } from "./policy.ts";

export const DEFAULT_INCENTIVE_DISCLOSURE_TEXT =
  "Reviewer received a thank-you coupon after submitting an honest review (equal reward for all ratings).";

export type RewardType = "percentage_off" | "fixed_amount_off" | "free_shipping";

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

export interface IncentiveProgram extends IncentiveProgramInput {
  readonly tenantId: string;
  readonly updatedAt: Date;
}

export interface IncentiveIssuance {
  readonly id: string;
  readonly tenantId: string;
  readonly reviewId: string;
  readonly rewardType: RewardType;
  readonly rewardValue: number;
  readonly currencyCode: string | null;
  readonly couponCode: string | null;
  readonly externalDiscountId: string | null;
  readonly provider: string;
  readonly state: "pending" | "issued" | "revoked" | "erased";
  readonly issuedAt: Date;
  readonly expiresAt: Date;
  readonly revokedAt: Date | null;
  readonly erasedAt: Date | null;
  readonly revocationPending?: boolean;
}

export type IssuedCouponResult =
  | { readonly issued: true; readonly alreadyIssued: boolean; readonly issuance: IncentiveIssuance }
  | { readonly issued: false; readonly reason: "program_disabled" | "media_required" | "erased" };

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

const CONDITIONAL_DISCLOSURE =
  /(?<!\d[-–—]\s*)\b(?:5[- ]?star|four[- ]?or[- ]?five|positive\s+reviews?|only\s+for\s+(?:[45]\b|positive))\b/i;

function invalid(field: string): never {
  throw new ReviewError("invalid_command", { field });
}

function integerInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

export const MAX_PERCENTAGE_OFF = 95;
export const MAX_FIXED_AMOUNT_OFF_CENTS = 100_000;

const currencies = new Set(Intl.supportedValuesOf("currency"));
const prefixPattern = /^[A-Z0-9]{2,12}$/;

export function validateIncentiveProgramInput(raw: unknown): IncentiveProgramInput {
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
  if (
    rewardType !== "percentage_off" &&
    rewardType !== "fixed_amount_off" &&
    rewardType !== "free_shipping"
  )
    invalid("rewardType");
  if (rewardType === "fixed_amount_off") {
    if (!integerInRange(rewardValue, 1, MAX_FIXED_AMOUNT_OFF_CENTS)) invalid("rewardValue");
    if (typeof currencyCode !== "string" || !currencies.has(currencyCode)) invalid("currencyCode");
  } else {
    if (currencyCode !== null) invalid("currencyCode");
    if (rewardType === "percentage_off") {
      if (!integerInRange(rewardValue, 1, MAX_PERCENTAGE_OFF)) invalid("rewardValue");
    } else if (rewardValue !== 0) invalid("rewardValue");
  }
  if (minOrderCents !== null && !integerInRange(minOrderCents, 0, 2_147_483_647))
    invalid("minOrderCents");
  if (typeof codePrefix !== "string" || !prefixPattern.test(codePrefix)) invalid("codePrefix");
  if (!integerInRange(expiresInDays, 1, 365)) invalid("expiresInDays");
  if (typeof requireMedia !== "boolean") invalid("requireMedia");
  if (
    typeof disclosureText !== "string" ||
    disclosureText.trim().length < 8 ||
    disclosureText.length > 240 ||
    /\p{Cc}|<\/?[a-z!]/iu.test(disclosureText)
  )
    invalid("disclosureText");
  if (CONDITIONAL_DISCLOSURE.test(disclosureText.normalize("NFKC"))) {
    throw new ReviewError("invalid_command", { reason: "rating_gated_incentive_forbidden" });
  }
  return {
    enabled,
    rewardType,
    rewardValue,
    currencyCode,
    minOrderCents,
    codePrefix,
    expiresInDays,
    requireMedia,
    disclosureText: disclosureText.trim(),
  };
}

const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export function generateCouponCode(prefix: string): string {
  if (!prefixPattern.test(prefix)) invalid("codePrefix");
  let code = prefix + "-";
  for (const byte of randomBytes(8)) code += alphabet[byte % alphabet.length];
  return code;
}
