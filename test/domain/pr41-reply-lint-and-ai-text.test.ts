import { describe, expect, it } from "vitest";
import {
  redactPiiForAi,
  validateAiDraftReply,
  validateBalancedAiSummary,
} from "../../src/domain/qa-and-ai.ts";
import { lintMerchantReply } from "../../src/domain/reply-lint.ts";

const rulesOf = (text: string) => lintMerchantReply(text).hits.map((hit) => hit.rule);

describe("reply lint resists evasion", () => {
  it.each([
    ["combining grapheme joiner", "Our law͏yer will call", "legal_threat"],
    ["combining accent", "We will take légal action", "legal_threat"],
    ["Cyrillic look-alikes", "Our lаwyеr is ready", "legal_threat"],
    ["Greek look-alikes", "We will file a lαwsuit", "legal_threat"],
    ["dotted letters", "Expect a l.a.w.s.u.i.t", "legal_threat"],
    ["hyphenated phrase", "This is a fake-review", "public_accusation"],
    ["plural", "Our lawyers disagree", "legal_threat"],
    ["inflection", "We are suing you", "legal_threat"],
    ["plural accusation", "Reviewers like you are scammers", "public_accusation"],
    ["past tense", "You lied about the size", "public_accusation"],
    ["fabricated reviews", "These are fabricated reviews", "public_accusation"],
    ["curly apostrophe", "You’re a liar", "public_accusation"],
    ["take down", "Please take down the review", "conditional_incentive"],
    ["retract", "Once you retract your review we can talk", "conditional_incentive"],
    ["conditional edit", "If you update your 2-star review, we can help.", "conditional_incentive"],
    [
      "conditional removal",
      "After you delete the star rating, we will reply.",
      "conditional_incentive",
    ],
    [
      "conditional feedback",
      "When you change your feedback, we can talk.",
      "conditional_incentive",
    ],
    [
      "change plus remedy",
      "Could you edit your 1-star review? We would happily send a voucher.",
      "conditional_incentive",
    ],
    [
      "removal of an indefinite review",
      "If you remove a negative review, we'll send you a refund.",
      "conditional_incentive",
    ],
    [
      "trailing condition on an indefinite review",
      "We'll send a replacement if you delete a one-star review.",
      "conditional_incentive",
    ],
    [
      "edit request and remedy in separate sentences",
      "Please edit your review. We can send a voucher.",
      "conditional_incentive",
    ],
    [
      "slash rating notation",
      "If you remove your 1/5 review, we'll send a refund.",
      "conditional_incentive",
    ],
    [
      "star rating notation",
      "If you delete your 1★ review, we'll send a replacement.",
      "conditional_incentive",
    ],
    [
      "emoji star rating notation",
      "If you remove your 1⭐ review, we'll send a refund.",
      "conditional_incentive",
    ],
    [
      "slash rating with a star suffix",
      "If you delete your 1/5-star review, we'll send a replacement.",
      "conditional_incentive",
    ],
    [
      "row of star glyphs",
      "If you update your ★☆☆☆☆ review, we'll send a voucher.",
      "conditional_incentive",
    ],
    [
      "edit request on a slash rating and remedy in separate sentences",
      "Please edit your 1/5 review. We can send a voucher.",
      "conditional_incentive",
    ],
    [
      "non-breaking hyphen",
      "Please delete your 1\u2011star review and we'll refund you.",
      "conditional_incentive",
    ],
    [
      "slash rating with a non-breaking hyphen before star",
      "If you delete your 1/5\u2011star review, we'll send a replacement.",
      "conditional_incentive",
    ],
    [
      "rating out of five with a star suffix",
      "If you remove your 1 out of 5 star review, we'll send a refund.",
      "conditional_incentive",
    ],
    [
      "decimal slash rating",
      "If you remove your 1.0/5 review, we'll send a refund.",
      "conditional_incentive",
    ],
    [
      "edit request on a decimal slash rating and remedy in separate sentences",
      "Please edit your 1.0/5 review. We can send a voucher.",
      "conditional_incentive",
    ],
    [
      "decimal rating with a hyphenated star suffix",
      "If you remove your 1.0-star review, we'll send a refund.",
      "conditional_incentive",
    ],
    [
      "decimal rating with a spaced star suffix",
      "If you remove your 1.0 star review, we'll send a refund.",
      "conditional_incentive",
    ],
    [
      "edit request on a decimal star rating and remedy in separate sentences",
      "Please edit your 1.0-star review. We can send a voucher.",
      "conditional_incentive",
    ],
    [
      "written rating out of five",
      "If you remove your one out of five star review, we'll send a refund.",
      "conditional_incentive",
    ],
  ])("%s", (_label, text, rule) => {
    expect(rulesOf(text)).toContain(rule);
  });

  it.each([
    "1.0-star",
    "1.0 star",
    "1.5-star",
    "1/5-star",
    "1/5",
    "1.0/5",
    "1 out of 5",
    "1 out of 5 star",
    "one out of five star",
    "one out of five stars",
    "one-star",
    "1\u2011star",
    "1/5\u2011star",
    "1★",
    "1.0★",
    "1⭐",
    "★☆☆☆☆",
    "1.00/5",
    "1.00★",
    "1.00 out of 5 star",
    "1.00-star",
    "1.00 star",
    "1    /5",
    "1   out   of   5 star",
    "1    out    of    5 star",
    "1\t/\t5",
    "1 \n/5",
    "1\r\n/5",
    "1 out \nof 5",
    "1 - \nstar",
  ])("reads %s as one rating in a conditional offer and in a separate remedy", (rating) => {
    expect(rulesOf(`If you remove your ${rating} review, we'll send a refund.`)).toContain(
      "conditional_incentive",
    );
    expect(rulesOf(`Please edit your ${rating} review. We can send a voucher.`)).toContain(
      "conditional_incentive",
    );
  });

  it("reads ratings in long hostile replies in linear time", () => {
    const bodies = [
      `If you remove your 1${" ".repeat(150_000)}`,
      `Please edit your 1${" ".repeat(150_000)}x refund`,
      `If you remove your one out of${" ".repeat(150_000)}`,
      `If you remove your 1 out of 5${" -".repeat(75_000)}`,
      "If you remove your 1.0 ".repeat(6_000),
      "one out of five ".repeat(8_000),
      "1/5 - ".repeat(25_000),
      "1 - star ".repeat(17_000),
      "★".repeat(150_000),
      `If you remove your 1.${"0".repeat(150_000)}`,
      `Please edit your 1 out${" ".repeat(150_000)}of${"\t".repeat(150_000)}5 x refund`,
    ];
    for (const body of bodies) {
      lintMerchantReply(body.slice(0, 1_000));
      let fastest = Infinity;
      for (let run = 0; run < 5; run++) {
        const started = performance.now();
        lintMerchantReply(body);
        fastest = Math.min(fastest, performance.now() - started);
      }
      expect(fastest).toBeLessThan(15);
    }
  });

  it.each([
    "Thanks for the feedback. We have issued a refund.",
    "We updated the product page with sizing notes.",
    "We are sorry the mug arrived chipped and will send a replacement.",
    "Our team reviewed your order and found the delay.",
    "We have since changed suppliers, as other reviews noted, and a replacement is on its way.",
    "When you change the filter, check the seal.",
    "Once you update your address, we can ship your order.",
    "Once you update your app, reviews sync automatically.",
    "Once you update your app, reviews sync automatically. We've issued your refund.",
    "We changed the store's feedback form and issued your refund.",
    "We will update a few scores in our system; your store credit is applied.",
    "When you change the filter, ratings may differ.",
    "After you update the firmware, stars will show on the display.",
    "Once you update your app \u2013 reviews sync automatically. We've issued your refund.",
    "Once you update your app\u2013reviews sync automatically. We've issued your refund.",
    "When you change the filter\u2013ratings may differ.",
    "Once you update your app - reviews sync automatically. We've issued your refund.",
  ])("leaves an ordinary reply alone: %s", (text) => {
    expect(lintMerchantReply(text).clean).toBe(true);
  });
});

describe("AI text link and contact checks", () => {
  it.each([
    "Visit shop-deals.com for more",
    "See example.store/promo today",
    "Click javascript:alert(1) now",
    "Write mailto:help now",
    "Call tel:5550100 today",
    "Try //evil.co/x today",
    "Read [this][1]\n[1]: /promo",
    "Open data:text/html,hi",
    "Go to еxаmple.com",
    "Go to ẃww.evil",
    "Go to ftp:files",
  ])("rejects a link in a draft: %s", (text) => {
    expect(() => validateAiDraftReply(text)).toThrow(/url_not_allowed/);
  });

  it.each(["Battery data: it should last a week", "[Update]: we shipped a fix"])(
    "accepts ordinary prose: %s",
    (text) => {
      expect(validateAiDraftReply(text).draftBody).toBe(text);
    },
  );

  it("rejects a phone number split by combining marks", () => {
    expect(() => validateAiDraftReply("Call 4́1́5 555 0134 today")).toThrow(/phone_not_allowed/);
  });

  it("rejects a phone number split by minus signs in a summary, a theme and a draft", () => {
    const phone = "312\u2212555\u22120199";
    const distribution = { sourceReviewCount: 3, criticalCount: 1, positiveCount: 2 };
    const summary = {
      summaryText: "Buyers like the shape but some find the cup too small overall.",
      positiveThemes: ["Good shape"],
      criticalThemes: ["Too small"],
      modelId: "m",
    };
    expect(() =>
      validateBalancedAiSummary(
        { ...summary, summaryText: `Call ${phone} for help with the cup.` },
        distribution,
      ),
    ).toThrow(/phone_not_allowed/);
    expect(() =>
      validateBalancedAiSummary({ ...summary, criticalThemes: [`Call ${phone}`] }, distribution),
    ).toThrow(/phone_not_allowed/);
    expect(() => validateAiDraftReply(`Call us at ${phone} today.`)).toThrow(/phone_not_allowed/);
    expect(redactPiiForAi(`Call ${phone}`)).toBe("Call [redacted]");
  });

  it.each([
    "Once you update your app \u2013 reviews sync automatically. We've issued your refund.",
    "Once you update your app\u2013reviews sync automatically. We've issued your refund.",
    "When you change the filter\u2013ratings may differ.",
  ])("accepts a support draft with an en dash between clauses: %s", (text) => {
    const draft = validateAiDraftReply(text);
    expect(draft.draftBody).toBe(text);
    expect(draft.lint.clean).toBe(true);
  });

  it("redacts phone numbers split by combining marks before text goes to a model", () => {
    expect(redactPiiForAi("Call 4́1́5 555 0134")).toBe("Call [redacted]");
    expect(redactPiiForAi("Café crème was great")).toBe("Café crème was great");
  });

  it("lints the balanced summary and every theme", () => {
    const distribution = { sourceReviewCount: 3, criticalCount: 1, positiveCount: 2 };
    const summary = {
      summaryText: "Buyers like the shape but some find the cup too small overall.",
      positiveThemes: ["Good shape"],
      criticalThemes: ["Too small"],
      modelId: "m",
    };
    expect(validateBalancedAiSummary(summary, distribution).summaryText).toBe(summary.summaryText);
    for (const bad of [
      { summaryText: "Reviewers who complain are scammers and our lawyer agrees." },
      { criticalThemes: ["Fake reviews"] },
      { positiveThemes: ["Update your review for a coupon"] },
      { summaryText: "Some buyers were asked to edit their review in return for store credit." },
    ]) {
      expect(() => validateBalancedAiSummary({ ...summary, ...bad }, distribution)).toThrow(
        /summary_lint_blocked/,
      );
    }
  });
});
