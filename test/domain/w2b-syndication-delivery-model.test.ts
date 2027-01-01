import { describe, expect, it } from "vitest";
import {
  RETAIL_SYNDICATION_PARTNERS,
  RETAIL_SYNDICATION_PARTNER_DESCRIPTORS,
  SYNDICATION_DELIVERY_MODELS,
} from "../../src/domain/retail-syndication-delivery.ts";
import {
  SYNDICATION_CHANNELS,
  SYNDICATION_CHANNEL_DESCRIPTORS,
} from "../../src/domain/syndication-feed.ts";

describe("syndication delivery models", () => {
  it("labels every channel and partner with a known model", () => {
    for (const channel of SYNDICATION_CHANNELS) {
      expect(SYNDICATION_DELIVERY_MODELS).toContain(
        SYNDICATION_CHANNEL_DESCRIPTORS[channel].deliveryModel,
      );
    }
    for (const partner of RETAIL_SYNDICATION_PARTNERS) {
      expect(SYNDICATION_DELIVERY_MODELS).toContain(
        RETAIL_SYNDICATION_PARTNER_DESCRIPTORS[partner].deliveryModel,
      );
    }
  });

  it("labels hosted feeds first_party_feed", () => {
    expect(
      Object.fromEntries(SYNDICATION_CHANNELS.map((c) => [c, SYNDICATION_CHANNEL_DESCRIPTORS[c]])),
    ).toEqual({
      google_v2_4: { deliveryModel: "first_party_feed" },
      meta_commerce: { deliveryModel: "first_party_feed" },
      tiktok_shop: { deliveryModel: "first_party_feed" },
      retail_syndication: { deliveryModel: "first_party_feed" },
    });
  });

  it("labels every merchant-endpoint partner relay custom_webhook", () => {
    for (const partner of ["walmart", "target", "google_seller_ratings"] as const) {
      expect(RETAIL_SYNDICATION_PARTNER_DESCRIPTORS[partner].deliveryModel).toBe("custom_webhook");
    }
  });

  it("claims no certified partner integration, because none calls a partner API", () => {
    const labels = [
      ...Object.values(SYNDICATION_CHANNEL_DESCRIPTORS),
      ...Object.values(RETAIL_SYNDICATION_PARTNER_DESCRIPTORS),
    ].map((d) => d.deliveryModel);
    expect(labels).not.toContain("partner_certified");
  });
});
