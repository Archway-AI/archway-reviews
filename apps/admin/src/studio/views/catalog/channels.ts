import type { RetailSyndicationPartner } from "../../../../../../src/domain/retail-syndication-delivery.ts";
import type { SyndicationChannel } from "../../../../../../src/domain/syndication-feed.ts";
export const CHANNEL_LABELS: Readonly<Record<SyndicationChannel, string>> = {
  google_v2_4: "Google Product Reviews",
  meta_commerce: "Meta Commerce",
  tiktok_shop: "TikTok Shop",
  retail_syndication: "Retail syndication",
};
export const PARTNER_OPTIONS = [
  { value: "walmart", label: "Walmart" },
  { value: "target", label: "Target" },
  { value: "bazaarvoice", label: "Bazaarvoice" },
  { value: "powerreviews", label: "PowerReviews" },
  { value: "google_seller_ratings", label: "Google Seller Ratings" },
  { value: "shop_app", label: "Shop app" },
] as const satisfies readonly { value: RetailSyndicationPartner; label: string }[];

export function partnerLabel(partner: RetailSyndicationPartner): string {
  return PARTNER_OPTIONS.find((option) => option.value === partner)?.label ?? partner;
}
