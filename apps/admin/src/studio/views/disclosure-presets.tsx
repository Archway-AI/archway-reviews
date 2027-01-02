import {
  INCENTIVE_DISCLOSURE_PRESET_IDS,
  renderStructuredIncentiveDisclosure,
  vettedIncentiveDisclosureFor,
  type IncentiveDisclosureFacts,
  type IncentiveDisclosurePresetId,
  type VettedIncentiveDisclosure,
} from "../../../../../src/domain/incentive-disclosure.ts";
import {
  SAMPLING_DISCLOSURE_PRESETS as DOMAIN_SAMPLING_PRESETS,
  type SamplingDisclosurePresetId,
} from "../../../../../src/domain/sampling.ts";

/**
 * Vetted FTC 16 CFR 465 disclosures from the domain catalog. Each preset states the material
 * connection and that every rating earns the same reward, and matches the exact API rules.
 */
export type IncentiveDisclosureStyle = IncentiveDisclosurePresetId;

const INCENTIVE_STYLE_LABELS: Readonly<Record<IncentiveDisclosureStyle, string>> = {
  standard: "Standard",
  concise: "Concise",
  media_required: "Photo/video required",
};

export const INCENTIVE_DISCLOSURE_STYLES: readonly {
  readonly id: IncentiveDisclosureStyle;
  readonly label: string;
}[] = INCENTIVE_DISCLOSURE_PRESET_IDS.map((id) => ({ id, label: INCENTIVE_STYLE_LABELS[id] }));

export function incentiveDisclosureText(
  style: IncentiveDisclosureStyle,
  reward: IncentiveDisclosureFacts,
): string {
  if (style === "standard") {
    return renderStructuredIncentiveDisclosure({
      ...reward,
      rewardValue: null,
      presetId: "standard",
    });
  }
  if (style === "media_required") {
    return renderStructuredIncentiveDisclosure({
      ...reward,
      requireMedia: true,
      presetId: "media_required",
    });
  }
  return renderStructuredIncentiveDisclosure({ ...reward, presetId: style });
}

/** Only select a vetted entry that discloses the reward and any media requirement. */
export function incentiveDisclosureEntryOf(
  text: string,
  reward: IncentiveDisclosureFacts,
): VettedIncentiveDisclosure | null {
  const entry = vettedIncentiveDisclosureFor(text, reward);
  return reward.requireMedia && entry?.presetId !== "media_required" ? null : entry;
}

/** The preset id `text` matches for this reward, or null for legacy pre-catalog wording. */
export function incentiveDisclosureStyleOf(
  text: string,
  reward: IncentiveDisclosureFacts,
): IncentiveDisclosureStyle | null {
  return incentiveDisclosureEntryOf(text, reward)?.presetId ?? null;
}

/** FTC 16 CFR 465.5 free-product disclosures for sampling campaigns. */
export const SAMPLING_DISCLOSURE_PRESETS: readonly {
  readonly id: SamplingDisclosurePresetId;
  readonly label: string;
  readonly text: string;
}[] = [
  { id: "standard", label: "Standard", text: DOMAIN_SAMPLING_PRESETS.standard },
  {
    id: "complimentary_sample",
    label: "Complimentary sample",
    text: DOMAIN_SAMPLING_PRESETS.complimentary_sample,
  },
  {
    id: "free_product_honest_review",
    label: "Free product (explicit)",
    text: DOMAIN_SAMPLING_PRESETS.free_product_honest_review,
  },
  {
    id: "free_product_shipping_paid",
    label: "Free product, shipping paid separately",
    text: DOMAIN_SAMPLING_PRESETS.free_product_shipping_paid,
  },
];

export type SamplingDisclosurePreset = SamplingDisclosurePresetId;

/** Why Studio offers vetted presets instead of a free-text box. */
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
