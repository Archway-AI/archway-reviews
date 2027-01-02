import { createHash, randomBytes } from "node:crypto";
import { ReviewError } from "./errors.ts";
import {
  INCENTIVE_DISCLOSURE_PRESET_IDS,
  renderStructuredIncentiveDisclosure,
} from "./incentive-disclosure.ts";
import {
  DEFAULT_INCENTIVE_DISCLOSURE_TEXT,
  INCENTIVE_PREFIX_PATTERN,
  MAX_FIXED_AMOUNT_OFF_CENTS,
  MAX_LOYALTY_POINTS,
  MAX_PERCENTAGE_OFF,
  isProgramOfferable,
  validateIncentiveProgramInput,
  type AmountUnitScale,
  type IncentiveProgramInput,
  type RewardType,
} from "./incentive-program.ts";

export {
  DEFAULT_INCENTIVE_DISCLOSURE_TEXT,
  MAX_FIXED_AMOUNT_OFF_CENTS,
  MAX_LOYALTY_POINTS,
  MAX_PERCENTAGE_OFF,
  isProgramOfferable,
  validateIncentiveProgramInput,
  type AmountUnitScale,
  type IncentiveProgramInput,
  type RewardType,
};

/** The `review.incentive.kind` an issuance discloses (16 CFR 465 material connection). */
export type IncentiveDisclosureKind = "coupon" | "points";

/**
 * The rating-neutral disclosure a stored program was saved with before it was repaired on read.
 * Links signed then hashed it, so they still match the program while every other term is the
 * same. A symbol key, so it never reaches JSON, an export or a buyer.
 */
export const LEGACY_OFFER_DISCLOSURE = Symbol("archway.reviews.legacyOfferDisclosure");

export interface IncentiveProgram extends IncentiveProgramInput {
  readonly tenantId: string;
  readonly updatedAt: Date;
  /** Absent on a program that was never stored, which is `iso4217_minor`. */
  readonly amountUnitScale?: AmountUnitScale;
  readonly [LEGACY_OFFER_DISCLOSURE]?: string;
}

/**
 * Whether the store's coupon provider can create what `program` promises now. An offer path given
 * one promises nothing it refuses.
 */
export type CanOfferProgram = (tenantId: string, program: IncentiveProgram) => Promise<boolean>;

export interface InvitationOffer {
  readonly kind: IncentiveDisclosureKind;
  readonly ref: string;
}

function termsRef(program: IncentiveProgram, disclosureText: string): string {
  const terms = [
    program.tenantId,
    program.rewardType,
    program.rewardValue,
    program.currencyCode,
    program.minOrderCents,
    program.codePrefix,
    program.expiresInDays,
    program.requireMedia,
    disclosureText,
  ];
  return createHash("sha256").update(JSON.stringify(terms)).digest("base64url");
}

// Keep terms out of URLs. Compare values, since edits can share a timestamp and
// saving the same program again does not change the offer.
export function invitationOffer(program: IncentiveProgram): InvitationOffer {
  return {
    kind: program.rewardType === "loyalty_points" ? "points" : "coupon",
    ref: termsRef(program, program.disclosureText),
  };
}

/** Built-in disclosures older releases stored, before they stated the reward's minimum order. */
const PRE_MINIMUM_DEFAULT_DISCLOSURES = [
  "Reviewer received a thank-you coupon after submitting an honest review.",
  "Reviewer received a thank-you coupon after submitting an honest review (equal reward for all ratings).",
  "Reviewer received a thank-you reward after submitting an honest review.",
  "Reviewer received a thank-you coupon for submitting a review with photos or video (equal reward for all ratings).",
];

/**
 * The disclosures a link for `program` was signed with before disclosures stated a minimum order.
 * Only the wording differs: every term the offer hashes is the program's own.
 */
function preMinimumDisclosures(program: IncentiveProgram): Set<string> {
  const texts = new Set(PRE_MINIMUM_DEFAULT_DISCLOSURES);
  for (const rewardValue of [program.rewardValue, null]) {
    for (const presetId of INCENTIVE_DISCLOSURE_PRESET_IDS) {
      texts.add(
        renderStructuredIncentiveDisclosure({
          rewardType: program.rewardType,
          rewardValue,
          currencyCode: program.currencyCode,
          requireMedia: program.requireMedia,
          presetId,
        }),
      );
    }
  }
  texts.add(program.disclosureText.replace(/ on orders of .+? or more/, ""));
  return texts;
}

/**
 * Whether a buyer promised `offerRef` is promised `program` as it is now. A link signed with the
 * program's stored disclosure before it was repaired, or before disclosures stated the minimum
 * order, still matches an unchanged program; a change to any reward term matches nothing.
 */
export function matchesInvitationOffer(
  offerRef: string | null | undefined,
  program: IncentiveProgram,
): boolean {
  if (!offerRef) return false;
  if (offerRef === invitationOffer(program).ref) return true;
  const legacy = program[LEGACY_OFFER_DISCLOSURE];
  if (legacy !== undefined && termsRef(program, legacy) === offerRef) return true;
  if (program.minOrderCents === null) return false;
  for (const text of preMinimumDisclosures(program)) {
    if (termsRef(program, text) === offerRef) return true;
  }
  return false;
}

export interface IncentiveIssuance {
  readonly id: string;
  readonly tenantId: string;
  readonly reviewId: string;
  readonly rewardType: RewardType;
  readonly rewardValue: number;
  readonly currencyCode: string | null;
  /** The unit of `rewardValue`, copied from the program when the coupon was reserved. */
  readonly amountUnitScale?: AmountUnitScale;
  /** The minimum order reserved with the reward, in the same unit. */
  readonly minOrderCents?: number | null;
  /**
   * Whether `minOrderCents` was recorded with the reward. A reservation made before 0078 whose
   * program had changed since has no known minimum, so it is never sent to a provider.
   */
  readonly minOrderSnapshotted?: boolean;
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
  | {
      readonly issued: false;
      readonly reason:
        | "program_disabled"
        | "offer_changed"
        | "order_inactive"
        | "checks_not_passed"
        | "order_already_rewarded"
        | "media_required"
        | "erased"
        | "loyalty_connector_missing"
        | "free_product_review"
        | "tenant_inactive";
    };

const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export function generateCouponCode(prefix: string): string {
  if (!INCENTIVE_PREFIX_PATTERN.test(prefix)) {
    throw new ReviewError("invalid_command", { field: "codePrefix" });
  }
  let code = prefix + "-";
  for (const byte of randomBytes(8)) code += alphabet[byte % alphabet.length];
  return code;
}
