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

const forbiddenKeys = new Set([
  "minRating",
  "min_rating",
  "positiveOnly",
  "positive_only",
  "ratingThreshold",
  "rating_threshold",
  "requirePositive",
  "require_positive",
  "sentiment",
  "minStars",
  "min_stars",
]);

function rejectRatingGates(raw: unknown): void {
  const pending = [raw];
  const seen = new Set<object>();
  while (pending.length) {
    const item = pending.pop();
    if (typeof item !== "object" || item === null || seen.has(item)) continue;
    seen.add(item);
    for (const [key, value] of Object.entries(item)) {
      if (forbiddenKeys.has(key)) {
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

const currencies = new Set(Intl.supportedValuesOf("currency"));
const prefixPattern = /^[A-Z0-9]{2,12}$/;

export function validateIncentiveProgramInput(raw: unknown): IncentiveProgramInput {
  rejectRatingGates(raw);
  if (!isRecord(raw)) invalid("program");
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
    if (!integerInRange(rewardValue, 1, 10_000_000)) invalid("rewardValue");
    if (typeof currencyCode !== "string" || !currencies.has(currencyCode)) invalid("currencyCode");
  } else {
    if (currencyCode !== null) invalid("currencyCode");
    if (rewardType === "percentage_off") {
      if (!integerInRange(rewardValue, 1, 100)) invalid("rewardValue");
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
