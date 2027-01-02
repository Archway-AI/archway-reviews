import { createHash, randomBytes } from "node:crypto";
import { ReviewError } from "./errors.ts";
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

export interface IncentiveProgram extends IncentiveProgramInput {
  readonly tenantId: string;
  readonly updatedAt: Date;
  /** Absent on a program that was never stored, which is `iso4217_minor`. */
  readonly amountUnitScale?: AmountUnitScale;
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

// Keep terms out of URLs. Compare values, since edits can share a timestamp and
// saving the same program again does not change the offer.
export function invitationOffer(program: IncentiveProgram): InvitationOffer {
  const terms = [
    program.tenantId,
    program.rewardType,
    program.rewardValue,
    program.currencyCode,
    program.minOrderCents,
    program.codePrefix,
    program.expiresInDays,
    program.requireMedia,
    program.disclosureText,
  ];
  return {
    kind: program.rewardType === "loyalty_points" ? "points" : "coupon",
    ref: createHash("sha256").update(JSON.stringify(terms)).digest("base64url"),
  };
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
