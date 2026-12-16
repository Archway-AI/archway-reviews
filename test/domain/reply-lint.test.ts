import { describe, expect, it } from "vitest";
import { lintMerchantReply } from "../../src/domain/reply-lint.ts";

describe("FTC 16 CFR 465.7(a) reply lint", () => {
  it("accepts constructive merchant replies", () => {
    expect(
      lintMerchantReply(
        "Thank you for sharing this feedback. We have emailed you a replacement order with priority shipping.",
      ),
    ).toEqual({ clean: true, hits: [] });
  });

  it("flags legal threats, false-accusation insults, and conditional removal/change offers", () => {
    const legal = lintMerchantReply("Take this down or our lawyer will pursue legal action.");
    expect(legal.clean).toBe(false);
    expect(legal.hits.some((h) => h.rule === "legal_threat")).toBe(true);

    const accusation = lintMerchantReply("You are lying and this is a fake review from a scammer.");
    expect(accusation.clean).toBe(false);
    expect(accusation.hits.some((h) => h.rule === "public_accusation")).toBe(true);

    const quidProQuo = lintMerchantReply(
      "We can send a full refund if you change your review to 5 stars.",
    );
    expect(quidProQuo.clean).toBe(false);
    expect(quidProQuo.hits.some((h) => h.rule === "conditional_incentive")).toBe(true);
  });
});
