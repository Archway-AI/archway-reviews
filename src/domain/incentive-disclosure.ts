/** Pure and browser-safe, so Studio validates a disclosure with the exact rule the API enforces. */

/** A reward tied to a rating. A range such as "1-5 star" is not a gate, so a leading `n-` is allowed. */
export const CONDITIONAL_DISCLOSURE =
  /(?<!\d[-–—]\s*)\b(?:5[- ]?star|four[- ]?or[- ]?five|positive\s+reviews?|only\s+for\s+(?:[45]\b|positive))\b/i;

export type DisclosureProblem = "length" | "markup" | "rating_gated";

export function disclosureProblem(text: string): DisclosureProblem | null {
  if (text.trim().length < 8 || text.length > 240) return "length";
  if (/\p{Cc}|<\/?[a-z!]/iu.test(text)) return "markup";
  if (CONDITIONAL_DISCLOSURE.test(text.normalize("NFKC"))) return "rating_gated";
  return null;
}
