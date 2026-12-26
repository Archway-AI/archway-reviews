/** Pure and browser-safe, so Studio validates a disclosure with the exact rule the API enforces. */

/** A reward tied to a rating. A range such as "1-5 star" is not a gate, so a leading `n-` is allowed. */
export const CONDITIONAL_DISCLOSURE =
  /(?<!\d[-–—]\s*)\b(?:5[- ]?star|four[- ]?or[- ]?five|positive\s+reviews?|only\s+for\s+(?:[45]\b|positive))\b/i;

/** FTC 16 CFR 465.5: the visible disclosure for a review written in exchange for a free product. */
export const FREE_PRODUCT_DISCLOSURE_TEXT =
  "Received free product in exchange for an honest review";

/** The disclosure for any other incentive (coupon and the like) that was disclosed. */
export const INCENTIVIZED_REVIEW_LABEL = "Incentivized review";

/**
 * The visible disclosure for a stored `review.incentive`, or null when there is none. A free
 * product is always disclosed, even when `disclosed` is somehow false.
 */
export function incentiveDisclosureLabel(
  incentive: { readonly kind?: unknown; readonly disclosed?: unknown } | null | undefined,
): string | null {
  if (incentive?.kind === "free_product") return FREE_PRODUCT_DISCLOSURE_TEXT;
  if (incentive?.disclosed === true) return INCENTIVIZED_REVIEW_LABEL;
  return null;
}

export function isIncentivizedReview(
  incentive: { readonly kind?: unknown; readonly disclosed?: unknown } | null | undefined,
): boolean {
  return incentiveDisclosureLabel(incentive) !== null;
}

/**
 * The disclosure text a feed or payload adds beside its existing incentivized flag: only a
 * specific text (free product), so a coupon review keeps the exact output it always had.
 */
export function specificIncentiveDisclosure(label: string | null | undefined): string | null {
  return label && label !== INCENTIVIZED_REVIEW_LABEL ? label : null;
}

export type DisclosureProblem = "length" | "markup" | "rating_gated";

export function disclosureProblem(text: string): DisclosureProblem | null {
  if (text.trim().length < 8 || text.length > 240) return "length";
  if (/\p{Cc}|<\/?[a-z!]/iu.test(text)) return "markup";
  if (CONDITIONAL_DISCLOSURE.test(text.normalize("NFKC"))) return "rating_gated";
  return null;
}
