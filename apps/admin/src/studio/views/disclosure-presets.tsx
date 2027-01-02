import {
  FREE_PRODUCT_DISCLOSURE_TEXT,
  safeIncentiveDisclosureForReward,
} from "../../../../../src/domain/incentive-disclosure.ts";
import type { AdminIncentiveProgramInput } from "../../client.ts";
import { fromHundredths } from "../../hundredths.ts";

/**
 * Vetted FTC 16 CFR 465 disclosures. Each preset states the material connection and that the
 * reward is the same for every rating, and passes the API's copy checks for every reward value.
 */
export type IncentiveDisclosureStyle = "standard" | "concise" | "media";

export const INCENTIVE_DISCLOSURE_STYLES: readonly {
  readonly id: IncentiveDisclosureStyle;
  readonly label: string;
}[] = [
  { id: "standard", label: "Standard" },
  { id: "concise", label: "Concise" },
  { id: "media", label: "Photo/video required" },
];

type Reward = Pick<AdminIncentiveProgramInput, "rewardType" | "rewardValue" | "currencyCode">;

const REWARD_NOUN: Readonly<Record<Reward["rewardType"], string>> = {
  percentage_off: "a thank-you coupon",
  fixed_amount_off: "a thank-you coupon",
  free_shipping: "a free-shipping reward",
  loyalty_points: "loyalty points",
};

function money(cents: number, currency: string | null): string | null {
  if (!currency) return null;
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency }).format(
      fromHundredths(cents),
    );
  } catch {
    return null;
  }
}

/** The reward with its value, or the plain noun while the value is not a valid amount yet. */
function rewardWithValue({ rewardType, rewardValue, currencyCode }: Reward): string {
  const valid = Number.isInteger(rewardValue) && rewardValue > 0;
  if (rewardType === "free_shipping") return "free shipping";
  if (!valid) return REWARD_NOUN[rewardType];
  if (rewardType === "percentage_off") return `a ${rewardValue}% off coupon`;
  if (rewardType === "loyalty_points")
    return `${rewardValue.toLocaleString("en-US")} loyalty ${rewardValue === 1 ? "point" : "points"}`;
  const amount = money(rewardValue, currencyCode);
  return amount ? `a ${amount} off coupon` : REWARD_NOUN[rewardType];
}

export function incentiveDisclosureText(style: IncentiveDisclosureStyle, reward: Reward): string {
  if (style === "standard") return safeIncentiveDisclosureForReward(reward.rewardType);
  if (style === "concise")
    return `Received ${rewardWithValue(reward)} for an honest review (same reward for any rating).`;
  return `Reviewer received ${REWARD_NOUN[reward.rewardType]} after submitting an honest review with a photo or video (equal reward for all ratings).`;
}

/** The preset `text` is for this reward, or null when it is the merchant's own wording. */
export function incentiveDisclosureStyleOf(
  text: string,
  reward: Reward,
): IncentiveDisclosureStyle | null {
  const trimmed = text.trim();
  return (
    INCENTIVE_DISCLOSURE_STYLES.find(({ id }) => incentiveDisclosureText(id, reward) === trimmed)
      ?.id ?? null
  );
}

/** FTC 16 CFR 465.5 free-product disclosures for sampling campaigns. */
export const SAMPLING_DISCLOSURE_PRESETS = [
  { id: "standard", label: "Standard", text: FREE_PRODUCT_DISCLOSURE_TEXT },
  {
    id: "complimentary",
    label: "Complimentary sample",
    text: "Reviewer received a complimentary product sample in exchange for an honest review.",
  },
  {
    id: "free_explicit",
    label: "Free product (explicit)",
    text: "Reviewer received this product for free in exchange for an honest review.",
  },
  {
    id: "shipping_paid",
    label: "Free product, shipping paid separately",
    text: "Reviewer received a free product in exchange for an honest review (reviewer paid shipping only).",
  },
] as const;

export type SamplingDisclosurePreset = (typeof SAMPLING_DISCLOSURE_PRESETS)[number]["id"];

/** Why Studio offers fixed wording instead of a free-text box first. */
export const MATERIAL_CONNECTION_NOTE =
  "Archway uses vetted FTC 16 CFR 465 wording for material connections, so the disclosure is always clear, neutral and the same for every rating.";

/** The exact disclosure a shopper reads, drawn read-only so the merchant checks it before saving. */
export function DisclosurePreview(props: { readonly title: string; readonly text: string }) {
  return (
    <figure
      data-disclosure-preview=""
      className="min-w-0 rounded-ds-md border border-ds-line bg-ds-subtle px-3 py-2.5"
    >
      <figcaption className="text-xs font-medium text-ds-muted">{props.title}</figcaption>
      <p className="mt-1 text-sm text-ds-foreground [overflow-wrap:anywhere]">{props.text}</p>
    </figure>
  );
}
