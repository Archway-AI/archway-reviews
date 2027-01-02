import { describe, expect, it } from "vitest";
import { renderStructuredIncentiveDisclosure } from "../../src/domain/incentive-disclosure.ts";
import { DEFAULT_INCENTIVE_DISCLOSURE_TEXT } from "../../src/domain/incentive-program.ts";
import {
  DEFAULT_SMS_SETTINGS,
  parseSmsSettings,
  renderSmsRequestText,
  resolveSmsSettings,
  SMS_OPT_OUT_LINE,
} from "../../src/domain/sms-settings.ts";

const OLD_ROW = {
  enabled: true,
  provider: "capture",
  senderNumber: "+15550001111",
  quietHoursStart: "21:00",
  quietHoursEnd: "09:00",
  timeZone: "America/New_York",
  messageTemplate: "{{storeName}}: share your honest review: {{link}}",
} as const;

describe("smsDelayHoursAfterEmail", () => {
  it("leaves a stored row without the key unchanged and resolves it to 0", () => {
    const issues: string[] = [];
    expect(parseSmsSettings(OLD_ROW, undefined, "sms", issues)).toEqual(OLD_ROW);
    expect(issues).toEqual([]);
    expect(resolveSmsSettings(OLD_ROW)).toEqual({ ...OLD_ROW, smsDelayHoursAfterEmail: 0 });
    expect(resolveSmsSettings(undefined).smsDelayHoursAfterEmail).toBe(0);
  });

  it.each([0, 1, 24, 168])("accepts %i hours", (hours) => {
    const issues: string[] = [];
    const parsed = parseSmsSettings(
      { ...OLD_ROW, smsDelayHoursAfterEmail: hours },
      undefined,
      "sms",
      issues,
    );
    expect(issues).toEqual([]);
    expect(parsed?.smsDelayHoursAfterEmail).toBe(hours);
    expect(resolveSmsSettings(parsed).smsDelayHoursAfterEmail).toBe(hours);
  });

  it.each([-1, 169, 1.5, "4", null])("rejects %j and keeps the base value", (value) => {
    const issues: string[] = [];
    const base = { ...DEFAULT_SMS_SETTINGS, smsDelayHoursAfterEmail: 6 };
    const parsed = parseSmsSettings({ smsDelayHoursAfterEmail: value }, base, "sms", issues);
    expect(issues).toEqual([
      "sms.smsDelayHoursAfterEmail must be a whole number of hours from 0 to 168",
    ]);
    expect(parsed?.smsDelayHoursAfterEmail).toBe(6);
    expect(resolveSmsSettings({ ...OLD_ROW, smsDelayHoursAfterEmail: value })).toMatchObject({
      smsDelayHoursAfterEmail: 0,
    });
  });

  it("keeps the base delay when a partial update leaves it out", () => {
    const issues: string[] = [];
    const base = { ...DEFAULT_SMS_SETTINGS, smsDelayHoursAfterEmail: 12 };
    expect(parseSmsSettings({ enabled: false }, base, "sms", issues)).toMatchObject({
      smsDelayHoursAfterEmail: 12,
    });
    expect(issues).toEqual([]);
  });
});

describe("renderSmsRequestText incentive disclosure", () => {
  // A reward-bearing text sends only vetted copy (R43), so the layout is checked on the default body.
  const input = {
    template: DEFAULT_SMS_SETTINGS.messageTemplate,
    storeName: "Mug Co",
    link: "https://reviews.example.com/v1/collect/t",
  };
  const body =
    "Mug Co: how was your recent order? Share your honest review: https://reviews.example.com/v1/collect/t";

  it("adds the offered program's disclosure as its own block above the opt-out line", () => {
    expect(
      renderSmsRequestText({ ...input, incentiveDisclosure: DEFAULT_INCENTIVE_DISCLOSURE_TEXT }),
    ).toBe(`${body}\n\n${DEFAULT_INCENTIVE_DISCLOSURE_TEXT}\n${SMS_OPT_OUT_LINE}`);
  });

  it("flattens the disclosure to one line", () => {
    const text = renderSmsRequestText({
      ...input,
      incentiveDisclosure: "  Coupon for any honest review,\n positive or negative. ",
    });
    expect(text.split("\n")).toEqual([
      body,
      "",
      "Coupon for any honest review, positive or negative.",
      SMS_OPT_OUT_LINE,
    ]);
  });

  it.each([null, "", "   "])("adds no line when no reward is offered (%j)", (value) => {
    expect(renderSmsRequestText({ ...input, incentiveDisclosure: value })).toBe(
      renderSmsRequestText(input),
    );
    expect(renderSmsRequestText(input).split("\n")).toHaveLength(2);
  });
});

describe("parseSmsSettings rating-gated copy guard", () => {
  it.each([
    "If your review or rating is positive, you get 10% off: {{link}}",
    "Get 10% off for 4–5 stars: {{link}}",
    "Get a coupon if your rating is 5: {{link}}",
    "Get 10% off for a rating of 5: {{link}}",
    "Get a coupon for a rating of 4 or 5: {{link}}",
    "Leave a rating of five for 10% off: {{link}}",
    "Get 10% off if your review is excellent: {{link}}",
    "If your rating is above 3, you get a coupon: {{link}}",
    "Give us a 5 and get 10% off: {{link}}",
    "Get a coupon if you rate us 5 today: {{link}}",
    "Get 10% off if you leave a rating of 5 today: {{link}}",
    "Get a coupon if you’re happy with your order: {{link}}",
    "Get a coupon if you really loved it: {{link}}",
    "Give us a 4 or more and get 10% off: {{link}}",
    "Get a coupon if you give us a 4 or more: {{link}}",
    "Give us a 5 or you won't get a coupon: {{link}}",
    "Give us a 5 or no coupon: {{link}}",
    "Give us a 5 or a 4 to get 10% off: {{link}}",
    "Get a coupon if you rate the product 5 today: {{link}}",
    "Get 10% off if you give our product a 5: {{link}}",
    "Get $10 if you loved it: {{link}}",
    "Give us a 5 in exchange for a coupon: {{link}}",
    "Give us a 5 in your review for a coupon: {{link}}",
    "Give us a 5 or get no coupon: {{link}}",
    "Give us a 5 or lose your coupon: {{link}}",
    "Get a coupon if you give us a 5 in your review: {{link}}",
    "Rate us 5—get a coupon: {{link}}",
    "Get a coupon for a rating of 5—today only: {{link}}",
    "Give us at least a 4 for a coupon: {{link}}",
    "Get a coupon if you give us at least 4: {{link}}",
    "Get a coupon if you give us a perfect 5: {{link}}",
    "Leave a review rated 5 for a coupon: {{link}}",
    "Get $10 if you loved it or don't leave a review: {{link}}",
    "Get a coupon if your review is positive or don’t expect a reward: {{link}}",
    "Rate us 5 this week and get a coupon: {{link}}",
    "Give us a 5 this month for a coupon: {{link}}",
    "Get a coupon for a rating of 5 this week: {{link}}",
    "Get a coupon if your rating is at least a 4: {{link}}",
    "Get a coupon if your rating is a perfect 5: {{link}}",
    "Get a coupon if your review is positive or don’t, for any reason, expect a reward: {{link}}",
    "Get $10 if you loved it or don't, under any circumstances, leave a review: {{link}}",
    "Get a coupon if your review is positive or neutral. Negative reviews get nothing: {{link}}",
    "Rate {{storeName}} 5 for a coupon: {{link}}",
    "Your rating must be 5 to get the coupon: {{link}}",
    "Rate Acme 5 for a coupon: {{link}}",
    "Free sample no matter what best reviews win prizes: {{link}}",
    "Get $10 if you loved it or don't—under any circumstances—leave a review: {{link}}",
    "Get a coupon if your review is positive or don’t—for any reason—expect a reward: {{link}}",
    "Leave a review for a coupon. Negative reviews are not eligible: {{link}}",
    "Rate Acme Co. 5 for a coupon: {{link}}",
    "A 5 rating is required for a coupon: {{link}}",
    "Win a prize for the best review: {{link}}",
    "Leave a review for a coupon. Negative reviews not eligible: {{link}}",
    "Leave a review for a coupon. Negative reviews will not be eligible: {{link}}",
    "No coupons for negative reviews: {{link}}",
    "One-star reviews do not qualify for a coupon: {{link}}",
    "Don't leave a review with a low rating: {{link}}",
  ])("rejects conditioned reward SMS template %j", (messageTemplate) => {
    const issues: string[] = [];
    parseSmsSettings({ ...OLD_ROW, messageTemplate }, undefined, "sms", issues);
    expect(issues.some((issue) => /honest reviews/i.test(issue))).toBe(true);
    const renderedRawTemplate = renderSmsRequestText({
      template: messageTemplate,
      storeName: "Mug Co",
      link: "https://reviews.example.com/v1/collect/t",
    });
    expect(renderedRawTemplate).not.toContain(messageTemplate.replace(": {{link}}", ""));
    expect(renderedRawTemplate).toContain("https://reviews.example.com/v1/collect/t");
    const rendered = renderSmsRequestText({
      template: OLD_ROW.messageTemplate,
      storeName: "Mug Co",
      link: "https://reviews.example.com/v1/collect/t",
      incentiveDisclosure: messageTemplate.replace(": {{link}}", ""),
    });
    expect(rendered).not.toContain(messageTemplate.replace(": {{link}}", ""));
    expect(rendered).toContain(DEFAULT_INCENTIVE_DISCLOSURE_TEXT);
  });

  it.each([
    "If your review or rating is positive or negative, you get 10% off: {{link}}",
    "Get 10% off if you leave 5 words of feedback: {{link}}",
    "Get 10% off if you leave 5 photos: {{link}}",
    "Get a coupon if you leave 5 reviews, whatever the rating: {{link}}",
    "Get a coupon for 5 or more photos: {{link}}",
    "Get a coupon if you leave 5 or more words of feedback: {{link}}",
    "Get a coupon if you leave 5 to 10 words of feedback: {{link}}",
    "Get a coupon if you leave 5+ words: {{link}}",
    "Get a coupon if you leave 5 + words: {{link}}",
    "Get a coupon if you leave 5 thoughtful words of feedback: {{link}}",
    "Get a coupon if your review is 5+ words: {{link}}",
    "Get a coupon if your review is 5 thoughtful words: {{link}}",
    "Get a coupon for a review of 5 or more words: {{link}}",
    "Get 10% off for a review of 5 to 10 words: {{link}}",
    "Get $10 if you liked or disliked the product: {{link}}",
    "Get $10 if you loved it or didn't: {{link}}",
    "Get $10 if you loved it or didn't—every opinion counts: {{link}}",
    "Get $10 if you loved it or didn't, either way: {{link}}",
    "Get a coupon if you love it or don't—every opinion counts: {{link}}",
    "Get a coupon if you loved it or hated it: {{link}}",
    "We welcome all opinions. Please don't leave a review containing personal information: {{link}}",
    "We give you 10 bonus loyalty points for an honest review: {{link}}",
  ])("accepts neutral SMS template %j", (messageTemplate) => {
    const issues: string[] = [];
    parseSmsSettings({ ...OLD_ROW, messageTemplate }, undefined, "sms", issues);
    expect(issues).toEqual([]);
  });

  it("sanitizes composed placeholder SMS copy and matches loyalty_points fallback disclosure", () => {
    const composed = renderSmsRequestText({
      template: "{{storeName}} 5 for a coupon. {{link}}",
      storeName: "Rate us",
      link: "https://reviews.example.com/v1/collect/t",
      incentiveDisclosure: "Rate us 5—get a coupon.",
      incentiveRewardType: "loyalty_points",
    });
    expect(composed).not.toContain("Rate us 5 for a coupon.");
    expect(composed).not.toContain("thank-you coupon");
    expect(composed).toContain("loyalty points");
    expect(composed).toContain("https://reviews.example.com/v1/collect/t");
  });
});

const statesReward = (text: string) => {
  expect(text).toContain("10% off");
  expect(text).toContain("with a photo or video");
};

describe("renderSmsRequestText keeps the reward through a fallback (P1-06)", () => {
  const facts = {
    rewardType: "percentage_off",
    rewardValue: 10,
    currencyCode: null,
    requireMedia: true,
  } as const;
  const disclosure = renderStructuredIncentiveDisclosure(facts);
  const render = (storeName: string, overrides: { template?: string; disclosure?: string } = {}) =>
    renderSmsRequestText({
      template: overrides.template ?? DEFAULT_SMS_SETTINGS.messageTemplate,
      storeName,
      link: "https://reviews.example.com/v1/collect/t",
      incentiveDisclosure: overrides.disclosure ?? disclosure,
      incentiveRewardType: "percentage_off",
      incentiveFacts: facts,
    });

  it.each(["Wild Ones", "Brave Ones"])(
    "keeps the ordinary store name %j and the reward",
    (store) => {
      const text = render(store);
      statesReward(text);
      expect(text.startsWith(`${store}: `)).toBe(true);
    },
  );

  it.each(["Fives Club", "Twos & Threes Outlet"])(
    "replaces the colliding store name %j before the vetted disclosure",
    (store) => {
      const text = render(store);
      statesReward(text);
      expect(text).not.toContain(store);
      expect(text.startsWith("our store: ")).toBe(true);
    },
  );

  it("replaces a rating-gated template and keeps the vetted disclosure", () => {
    const text = render("Wild Ones", { template: "Leave 5 stars for a coupon: {{link}}" });
    statesReward(text);
    expect(text).not.toContain("Leave 5 stars");
  });

  it("upgrades unsafe legacy prose to the program's vetted disclosure", () => {
    const text = render("Wild Ones", { disclosure: "5-star reviews get 10% off." });
    statesReward(text);
    expect(text).not.toContain("5-star reviews get");
  });
});

describe("SMS never renders R39 coercive copy", () => {
  const facts = {
    rewardType: "percentage_off",
    rewardValue: 10,
    currencyCode: null,
    requireMedia: true,
  } as const;
  const disclosure = renderStructuredIncentiveDisclosure(facts);
  const render = (template: string, storeName = "Acme") =>
    renderSmsRequestText({
      template,
      storeName,
      link: "https://reviews.example.com/v1/collect/t",
      incentiveDisclosure: disclosure,
      incentiveRewardType: "percentage_off",
      incentiveFacts: facts,
    });

  it.each([
    "Skip ones and twos",
    "Do not leave 1s or 2s",
    "We don't accept 1s or 2s",
    "Avoid 1-star or 2-star reviews",
    "If you leave a negative review. We will refuse your refund.",
    "If you leave a negative review. We will reject your refund.",
    "If you leave a negative review. No refunds.",
    "If you leave a negative review. We will not refund your money.",
    "Si dejas una reseña negativa, te quedas sin cupón.",
    "Se lasci una recensione negativa, niente coupon.",
    "Si vous laissez un avis négatif, pas de coupon.",
    "Bei einer schlechten Bewertung keine Erstattung.",
    "Se deixar uma avaliação negativa, sem reembolso.",
    "Bij een negatieve beoordeling geen terugbetaling.",
    "Get 10% off for every friend you refer",
    "Get 10% off for each friend you refer",
    "Refer a teammate for a coupon",
  ])("rejects and replaces %j while keeping the vetted disclosure (R39)", (copy) => {
    const messageTemplate = `${copy}: {{link}}`;
    const issues: string[] = [];
    parseSmsSettings({ ...OLD_ROW, messageTemplate }, undefined, "sms", issues);
    expect(issues.some((issue) => /honest reviews/i.test(issue))).toBe(true);
    const text = render(messageTemplate);
    expect(text).not.toContain(copy);
    expect(text).toContain("https://reviews.example.com/v1/collect/t");
    statesReward(text);
  });

  it.each([
    "Don't skip a beat",
    "If you leave a negative review, we will never reject your refund.",
    "Si dejas una reseña negativa, no te quedas sin cupón.",
    "Bij een negatieve beoordeling blijf je niet zonder korting.",
    "Refer back to your order email.",
    "Send your mom a thoughtful mug",
  ])("accepts ordinary copy %j and sends the vetted body beside the reward (R39, R43)", (copy) => {
    const messageTemplate = `{{storeName}}: ${copy} {{link}}`;
    const issues: string[] = [];
    parseSmsSettings({ ...OLD_ROW, messageTemplate }, undefined, "sms", issues);
    expect(issues).toEqual([]);
    // Custom copy passes the save-time check, but a reward-bearing text sends only vetted copy.
    const text = render(messageTemplate, "Brave Ones");
    expect(text).not.toContain(copy);
    expect(text.startsWith("Brave Ones: how was your recent order?")).toBe(true);
    statesReward(text);
  });
});

describe("renderSmsRequestText discloses a minimum order (R40-P2-01)", () => {
  const facts = {
    rewardType: "fixed_amount_off",
    rewardValue: 10000,
    currencyCode: "USD",
    minOrderCents: 20000,
    requireMedia: false,
  } as const;
  const render = (incentiveDisclosure: string, template = DEFAULT_SMS_SETTINGS.messageTemplate) =>
    renderSmsRequestText({
      template,
      storeName: "Acme",
      link: "https://reviews.example.com/v1/collect/t",
      incentiveDisclosure,
      incentiveRewardType: facts.rewardType,
      incentiveFacts: facts,
    });

  it("renders the reward and the minimum order", () => {
    const text = render(renderStructuredIncentiveDisclosure(facts));
    expect(text).toContain("$100.00 off");
    expect(text).toContain("on orders of $200.00 or more");
  });

  it("upgrades a disclosure stored before the minimum was stated", () => {
    const legacy = renderStructuredIncentiveDisclosure({ ...facts, minOrderCents: null });
    const text = render(legacy);
    expect(text).toContain(
      "Reviewer received a thank-you coupon for $100.00 off on orders of $200.00 or more after submitting an honest review (equal reward for all ratings).",
    );
  });

  it("states a minimum without a currency in hundredths", () => {
    const text = renderSmsRequestText({
      template: DEFAULT_SMS_SETTINGS.messageTemplate,
      storeName: "Acme",
      link: "https://reviews.example.com/v1/collect/t",
      incentiveDisclosure: DEFAULT_INCENTIVE_DISCLOSURE_TEXT,
      incentiveRewardType: "percentage_off",
      incentiveFacts: { rewardType: "percentage_off", rewardValue: 10, minOrderCents: 5000 },
    });
    expect(text).toContain("on orders of 50.00 or more");
  });

  it.each([
    "We do not accept one or two star reviews.",
    "If you leave a negative review. Your refund request will be rejected.",
    "Bij een negatieve beoordeling krijg je je geld niet terug.",
    "Earn a coupon for each successful referral.",
  ])("rejects and replaces %j while keeping the minimum (R40)", (copy) => {
    const text = render(renderStructuredIncentiveDisclosure(facts), `${copy}: {{link}}`);
    expect(text).not.toContain(copy);
    expect(text).toContain("on orders of $200.00 or more");
  });
});

describe("SMS never renders R41 solicitation copy (R42)", () => {
  const facts = {
    rewardType: "percentage_off",
    rewardValue: 10,
    currencyCode: null,
    requireMedia: true,
  } as const;
  const disclosure = renderStructuredIncentiveDisclosure(facts);
  const render = (template: string, withReward: boolean, storeName = "Acme") =>
    renderSmsRequestText({
      template,
      storeName,
      link: "https://reviews.example.com/v1/collect/t",
      ...(withReward
        ? {
            incentiveDisclosure: disclosure,
            incentiveRewardType: "percentage_off",
            incentiveFacts: facts,
          }
        : { incentiveDisclosure: null }),
    });

  it.each([
    "We do not accept reviews of one or two stars.",
    "We filter out all negative reviews.",
    "If you leave a negative review. Your refund request will not be approved.",
    "If you rate us poorly, you get no refund.",
    "Si dejas una reseña de una estrella, no hay cupón.",
    "Si vous laissez un avis à une étoile, pas de bon d'achat.",
    "Bei einer Ein-Stern-Bewertung gibt es kein Geld zurück.",
    "Se deixar uma avaliação de uma estrela, não há cupom.",
    "Se lasci una recensione da una stella, non hai diritto al rimborso.",
    "Bij een beoordeling van één ster krijg je je geld niet terug.",
    "Get $10 off when a friend joins using your link.",
  ])("rejects and replaces %j with and without a reward (R41)", (copy) => {
    const messageTemplate = `${copy} {{link}}`;
    const issues: string[] = [];
    parseSmsSettings({ ...OLD_ROW, messageTemplate }, undefined, "sms", issues);
    expect(issues.some((issue) => /honest reviews/i.test(issue))).toBe(true);
    for (const withReward of [false, true]) {
      const text = render(messageTemplate, withReward);
      expect(text, `reward: ${withReward}`).not.toContain(copy);
      expect(text).toContain("https://reviews.example.com/v1/collect/t");
      if (withReward) statesReward(text);
    }
  });

  it.each([
    "We never filter out negative reviews.",
    "We publish both positive and negative reviews.",
    "If you leave a negative review, your refund request will not be rejected.",
    "Valora tu compra de 1 a 5 estrellas.",
    "Bewerte uns mit 1 bis 5 Sternen.",
    "Use your link below to leave a review.",
  ])("keeps ordinary copy %j without a reward and the vetted body with one (R41, R43)", (copy) => {
    const messageTemplate = `{{storeName}}: ${copy} {{link}}`;
    const issues: string[] = [];
    parseSmsSettings({ ...OLD_ROW, messageTemplate }, undefined, "sms", issues);
    expect(issues).toEqual([]);
    const unrewarded = render(messageTemplate, false, "Little Ones");
    expect(unrewarded).toContain(copy);
    expect(unrewarded.startsWith("Little Ones: ")).toBe(true);
    const rewarded = render(messageTemplate, true, "Little Ones");
    expect(rewarded).not.toContain(copy);
    expect(rewarded.startsWith("Little Ones: how was your recent order?")).toBe(true);
    statesReward(rewarded);
  });
});
