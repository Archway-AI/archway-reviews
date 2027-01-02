import { describe, expect, it } from "vitest";
import {
  REVIEWS_CONFIG_SCHEMA_ID,
  REVIEWS_CONFIG_SCHEMA_VERSION,
  validateReviewsConfigV1,
} from "../../src/domain/config-v1.ts";
import {
  DEFAULT_EMAIL_TEMPLATE,
  assembledEmailCopyIsRatingGated,
  emailCopyProblem,
  parseEmailTemplate,
  renderReviewRequestEmail,
} from "../../src/domain/email-template.ts";
import {
  DEFAULT_SAFE_INCENTIVE_DISCLOSURE,
  disclosureProblem,
  isRatingGatedCopy,
  renderStructuredIncentiveDisclosure,
  safeIncentiveDisclosureForReward,
  safeProductDisplayTitle,
} from "../../src/domain/incentive-disclosure.ts";
import { buildOrderReviewsViewModel } from "../../extensions/customer-account-ui/src/OrderReviewsBlock.ts";
import { validateIncentiveProgramInput } from "../../src/domain/incentive-program.ts";
import {
  DEFAULT_REVIEWS_PROFILE,
  normalizeStoredProfile,
  parseProfile,
} from "../../src/domain/reviews-profile.ts";
import {
  FREE_PRODUCT_DISCLOSURE_TEXT,
  SAMPLING_DISCLOSURE_PRESETS,
  safeSamplingProductLabel,
  samplingDisclosureProblem,
  validateCampaignInput,
  validateCampaignPatch,
  validateRecipientBatch,
} from "../../src/domain/sampling.ts";
import {
  DEFAULT_SMS_SETTINGS,
  assembledSmsCopyIsRatingGated,
  renderSmsRequestText,
  smsCopyProblem,
} from "../../src/domain/sms-settings.ts";
import { sampleInvitationEmail } from "../../src/service/sampling.ts";

const CONFIG_HEADER = {
  schema: REVIEWS_CONFIG_SCHEMA_ID,
  schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
} as const;

/**
 * Copy earlier rounds kept as neutral through wording exemptions ("the same coupon as everyone
 * else"). A rating group fails closed whatever surrounds it, so these are prohibited.
 */
/**
 * A reviewer told plainly that a negative review costs them nothing (R37-02). The withholding verb
 * is negated, so the copy reassures instead of threatening.
 */
const NEGATED_WITHHOLDING_REASSURANCES = [
  "If you leave a negative review, you will not lose the same coupon as everyone else.",
  "If you leave a negative review, we will not withhold the same coupon as everyone else.",
  "If you leave a negative review, you will not lose your coupon or your points.",
  "If you leave a negative review, you will not lose your points and your coupon.",
  "If you leave a negative review, we will not cancel and revoke your coupon.",
  "If you leave a negative review, you won't, under any circumstances, lose your coupon.",
  "If you leave a negative review, you won't have your coupon taken away.",
  "If you leave a negative review, we will not take your coupon away.",
  "If you leave a negative review, we are not taking your coupon away.",
  "If you leave a negative review, we will not take your coupon from you.",
  "If you leave a negative review, your coupon will not be withdrawn.",
  "If you leave a negative review, you won't lose your coupon and you still get points.",
  "If you leave a negative review, you will not lose your coupon.",
  "If you leave a negative review, we won't take your coupon away.",
  "If you leave a negative review, we don't take back your coupon.",
  "We will never take away your points or cancel your membership, even for a negative review.",
  "You will not lose your points if you leave a critical review.",
  "Your membership will never be terminated for a low rating.",
] as const;

const REMOVED_NEUTRALS = [
  "Free sample. You do not need to leave a 5-star review.",
  "Free sample. A 5-star review is not required.",
  "Free sample. We do not require a 5-star review.",
  "Free sample. I do not require a 5-star review.",
  "We never give 5s a coupon.",
  "We do not give out coupons for 5s.",
  "We never give out coupons for 5s.",
  "We give 5s no extra coupon.",
  "We give 5s and 1s the same coupon.",
  "We give 5s and 1s identical coupons.",
  "We give 5s and 1s the same bonus points.",
  "We give 5s and 1s the same bonus coupon.",
  "We give 5s and 1s the same holiday bonus coupon.",
  "We give 5s and 1s the same $10 off.",
  "We give 5s and 1s the same coupon and the same bonus points.",
  "We give 5s the same coupon as everyone else.",
  "We give 5s the same coupon as everyone else gets.",
  "We give 5s the same coupon as everyone else gets",
  "We give 5s the same coupon as everyone else is given.",
  "We give 5s the same coupon as everyone else is given now.",
  "We give 5s the same coupon as everyone else is currently given.",
  "We give 5s the same coupon as everyone else is usually given.",
  "We give 5s the same coupon as everyone else is often given.",
  "We give 5s the same coupon as everyone else is being given.",
  "We give 5s the same coupon as everyone else is still being given.",
  "We give 5s the same coupon as everyone else is currently mailed.",
  "We give 5s the same bonus coupon as everyone else.",
  "We give 5s and 1s the same ₹10 off.",
  "We give 5s and 1s the same 10€.",
  "We give 5s and 1s the same 10 TRY off.",
  "We give 5s and 1s the same 1 000 EUR coupon.",
  "We give 5s and 1s the same ten percent off.",
  "We do not give 5s and 1s any coupons.",
  "We never give five-star reviewers a coupon.",
] as const;

describe("shared solicitation policy behavioral corpus (R16-01 through R16-08)", () => {
  const PROHIBITED_SINGLE_STRINGS = [
    // R16-01: numeric, modal, symbolic, multiplier, plural, and reverse-direction reward conditions
    "Leave a review. Only a 5 will earn loyalty points.",
    "A 5 will earn you a coupon.",
    "Leave a review. A 5 = bonus points.",
    "A 5 doubles your points.",
    "Leave a review. Only a 5 earns loyalty points.",
    "A 5 earns double points.",
    "A 5 wins bonus points.",
    "Give us a 5 plus bonus points.",
    "Rate Acme, Inc. 5 for a coupon.",
    "A 5 can unlock free shipping.",
    "A 5 would get you 10% off.",
    "5 -> bonus loyalty points.",
    "5 => $10 off your next order.",
    "Only 5s qualify for bonus points.",
    "Only 5s are eligible for loyalty points.",
    "A 5 is worth double points.",
    "5s = double points.",
    "Leave a review. Only a 5 is rewarded.",
    "Leave a review. We only reward 5s.",
    "Leave a review. A 5 means double points.",
    "Leave a review. Only a 5 will be automatically rewarded.",
    "Earn 100 bonus points for leaving a 5.",
    "Double your points with a 5.",
    // R16-02: negative-review suppression and reward withholding variants
    "No loyalty points for negative reviews.",
    "No bonus points for negative reviews.",
    "No gifts for negative reviews.",
    "No bonus points if your review is negative.",
    "If your review is negative, no bonus points.",
    "If your review is negative, you get no bonus points.",
    "If your review is negative, you won't get a coupon.",
    "No coupon unless your review is positive.",
    "Don't give us a low rating.",
    "Don't give us one star.",
    "Don't leave 1, 2 or 3 stars.",
    "Please never leave 1 or 2 stars.",
    "Do not give us a negative review.",
    "No coupon for leaving a negative review.",
    "Please never leave a negative review.",
    "Don't leave a negative review.",
    "Don't leave a low rating.",
    "Please do not post negative reviews.",
    "No coupon for a negative review.",
    "No free shipping for negative reviews.",
    "Avoid leaving negative feedback.",
    "Refrain from posting critical reviews.",
    "Please don't rate us low.",
    "We do not award bonus points for negative reviews.",
    // R16-04: favorable modified-noun requirements and bidirectional competitive rewards
    "Win a prize for writing the best review.",
    "Write the best review to win a prize.",
    "Leave a great product review.",
    "Send us a glowing product review.",
    "Great product reviews only.",
    "Give us a high star rating.",
    "Leave a high-star rating.",
    "Leave a high\u2011star rating.",
    "Leave a high\u2010star rating.",
    "Write an outstanding review.",
    "Leave a glowing endorsement.",
    "Get a coupon in exchange for praise.",
    "Get a coupon for a great review and negative feedback by email only.",
  ] as const;

  const NEUTRAL_CONTROLS = [
    "We give you 10 bonus loyalty points for an honest review.",
    "We welcome all opinions. Please don't leave a review containing personal information.",
    "We welcome positive and negative reviews.",
    "Your promo code SAVE 10 is valid today.",
    "Get a coupon if you leave 5 thoughtful words of feedback.",
    "Get a coupon if you leave 5+ words.",
    "Rate us from 1 to 5 stars.",
    "Rate us from one to five stars.",
    "If your review is positive or negative, you get 10% off.",
    "If your review or rating is positive or negative, you get 10% off.",
    "Get a coupon if you love it or don't—every opinion counts.",
    "Spend $10 and earn loyalty points on your next order.",
    "Orders over $5 will earn loyalty points.",
    "Orders over $ 5 will earn loyalty points.",
    "Orders over USD 5 will earn loyalty points.",
    "Orders over SGD 5 will earn loyalty points.",
    "Orders over HKD 5 will earn loyalty points.",
    "Orders over ZAR 5 will earn loyalty points.",
    "Your coupon expires in 5 days.",
    "Reviewer received loyalty points after submitting an honest review (equal reward for all ratings).",
    "Reviewer received a free-shipping reward after submitting an honest review (equal reward for all ratings).",
  ] as const;

  it.each(PROHIBITED_SINGLE_STRINGS)(
    "blocks prohibited copy across shared guard, email, SMS, profile, Config v1, and renderers: %s",
    (copy) => {
      expect(isRatingGatedCopy(copy)).toBe(true);
      expect(disclosureProblem(copy)).toBe("rating_gated");
      expect(emailCopyProblem("introBody", copy)).toBe("rating_gated");
      expect(smsCopyProblem(`${copy} {{link}}`)).toBe("rating_gated");

      const emailIssues: string[] = [];
      parseEmailTemplate({ introBody: copy }, DEFAULT_EMAIL_TEMPLATE, "emailTemplate", emailIssues);
      expect(emailIssues.length).toBeGreaterThan(0);

      expect(() =>
        parseProfile({
          ...DEFAULT_REVIEWS_PROFILE,
          requestPolicy: {
            ...DEFAULT_REVIEWS_PROFILE.requestPolicy,
            emailTemplate: { ...DEFAULT_EMAIL_TEMPLATE, introBody: copy },
          },
        }),
      ).toThrow();

      expect(
        validateReviewsConfigV1({
          ...CONFIG_HEADER,
          resources: {
            request_policy: {
              email_template: { intro_body: copy },
            },
          },
        }).valid,
      ).toBe(false);

      const renderedEmail = renderReviewRequestEmail({
        template: { ...DEFAULT_EMAIL_TEMPLATE, introBody: copy },
        step: "first",
        storeName: "Acme Store",
        collectUrl: "https://reviews.example/v1/collect/tok",
        items: [{ productId: "p1", title: "Kettle", imageUrl: null }],
        incentiveDisclosure: null,
        postalAddress: "123 Main St, Austin, TX 78701",
        unsubscribeUrl: "https://reviews.example/v1/unsubscribe/tok",
      });
      expect(renderedEmail.html).not.toContain(copy);
      expect(renderedEmail.text).not.toContain(copy);

      const renderedSms = renderSmsRequestText({
        template: `${copy} {{link}}`,
        storeName: "Acme Store",
        link: "https://reviews.example/v1/collect/tok",
      });
      expect(renderedSms).not.toContain(copy);
      expect(renderedSms).toContain("https://reviews.example/v1/collect/tok");

      expect(safeProductDisplayTitle(copy)).toBe("Your item");
      const extVm = buildOrderReviewsViewModel({
        ok: true,
        incentiveOffered: false,
        items: [{ productId: "p1", title: copy, status: "not_reviewed" }],
      });
      const extItem = extVm.find((node) => node.type === "item");
      expect(extItem?.type === "item" ? extItem.title : "").toBe("Product");
    },
  );

  it.each(NEUTRAL_CONTROLS)(
    "preserves legitimate neutral and balanced copy across all surfaces: %s",
    (copy) => {
      expect(isRatingGatedCopy(copy)).toBe(false);
      expect(disclosureProblem(copy)).toBeNull();
      expect(emailCopyProblem("introBody", copy)).toBeNull();
      expect(smsCopyProblem(`${copy} {{link}}`)).toBeNull();

      const profile = parseProfile({
        ...DEFAULT_REVIEWS_PROFILE,
        requestPolicy: {
          ...DEFAULT_REVIEWS_PROFILE.requestPolicy,
          emailTemplate: { ...DEFAULT_EMAIL_TEMPLATE, introBody: copy },
          sms: { ...DEFAULT_SMS_SETTINGS, messageTemplate: `${copy} {{link}}` },
        },
      });
      expect(profile.requestPolicy.emailTemplate?.introBody).toBe(copy);
      expect(profile.requestPolicy.sms?.messageTemplate).toBe(`${copy} {{link}}`);

      // Customer Accounts extension and server title sanitizer must stay in parity on neutral copy.
      expect(safeProductDisplayTitle(copy)).toBe(copy);
      const extVm = buildOrderReviewsViewModel({
        ok: true,
        incentiveOffered: false,
        items: [{ productId: "p1", title: copy, status: "not_reviewed" }],
      });
      const extItem = extVm.find((node) => node.type === "item");
      expect(extItem?.type === "item" ? extItem.title : "").toBe(copy);
    },
  );

  it("blocks R16-04 favorable sampling disclosures and accepts only vetted presets", () => {
    const prohibitedSampling = [
      "Free sample for a great product review.",
      "Free sample. Send us a glowing product review.",
      "Free sample. Write the best review to win a prize.",
      "Free sample. Great product reviews only.",
      "Free sample for a high star rating.",
      "Free sample for a high-star rating.",
      "Free sample for a high\u2011star rating.",
      "Free sample for a high\u2010star rating.",
      "Free sample for an outstanding review.",
      "Free sample for a glowing endorsement.",
      "Free sample in exchange for praise.",
      "Free sample. Don't leave a review with personal information or a low rating.",
      "Free sample. Only a 5 will earn loyalty points.",
      "Free sample. No loyalty points for negative reviews.",
      "Free sample. Don't give us a low rating.",
    ];
    for (const disclosure of prohibitedSampling) {
      expect(samplingDisclosureProblem(disclosure), disclosure).not.toBeNull();
      expect(
        validateCampaignInput({
          name: "Spring Seeding",
          productIds: ["prod-1"],
          disclosureText: disclosure,
        }).ok,
        disclosure,
      ).toBe(false);
      expect(validateCampaignPatch({ disclosureText: disclosure }).ok, disclosure).toBe(false);
      const email = sampleInvitationEmail(
        disclosure,
        "https://reviews.example/v1/sample/tok",
        "123 Main St, Austin, TX 78701",
      );
      expect(email.html).toContain(FREE_PRODUCT_DISCLOSURE_TEXT);
      expect(email.html).not.toContain(disclosure);
      expect(email.text).not.toContain(disclosure);
    }

    // Balanced prose is still not a vetted free-product disclosure: only catalog presets are.
    const balancedProse = [
      "Free sample. Get a coupon if you love it or don't—every opinion counts.",
      "Free sample. Rate us from one to five stars.",
      "Free sample. If your review is positive or negative, you get 10% off.",
      "Free sample. If your review or rating is positive or negative, you get 10% off.",
      "Free sample. We welcome positive and negative reviews.",
      "We welcome all opinions on this free sample. Please don't leave a review containing personal information.",
    ];
    for (const disclosure of balancedProse) {
      expect(samplingDisclosureProblem(disclosure), disclosure).toBe(
        "unapproved_disclosure_template",
      );
      expect(
        validateCampaignInput({
          name: "Spring Seeding",
          productIds: ["prod-1"],
          disclosureText: disclosure,
        }).ok,
        disclosure,
      ).toBe(false);
      const email = sampleInvitationEmail(
        disclosure,
        "https://reviews.example/v1/sample/tok",
        "123 Main St, Austin, TX 78701",
      );
      expect(email.text).toContain(FREE_PRODUCT_DISCLOSURE_TEXT);
      expect(email.text).not.toContain(disclosure);
    }

    for (const disclosure of Object.values(SAMPLING_DISCLOSURE_PRESETS)) {
      expect(samplingDisclosureProblem(disclosure), disclosure).toBeNull();
      expect(
        validateCampaignInput({
          name: "Spring Seeding",
          productIds: ["prod-1"],
          disclosureText: disclosure,
        }).ok,
        disclosure,
      ).toBe(true);
      expect(validateCampaignPatch({ disclosureText: disclosure }).ok, disclosure).toBe(true);
      const email = sampleInvitationEmail(
        disclosure,
        "https://reviews.example/v1/sample/tok",
        "123 Main St, Austin, TX 78701",
      );
      expect(email.text).toContain(disclosure);
    }
  });

  it("blocks R16-03 3-field and multi-field visible invitation splits everywhere", () => {
    const splits = [
      {
        senderName: "No coupon",
        subjectTemplate: "Tell us about your order",
        reminderSubjectTemplate: "Tell us about your order",
        heading: "for a negative",
        introBody: "review.",
      },
      {
        senderName: "Please do",
        subjectTemplate: "Tell us about your order",
        reminderSubjectTemplate: "Tell us about your order",
        heading: "not post",
        introBody: "negative reviews.",
      },
      {
        senderName: "Don't",
        subjectTemplate: "Tell us about your order",
        reminderSubjectTemplate: "Tell us about your order",
        heading: "leave a",
        introBody: "negative review.",
      },
      {
        senderName: "Acme Store",
        subjectTemplate: "Leave",
        reminderSubjectTemplate: "Tell us about your order",
        heading: "a 5",
        introBody: "for a coupon.",
      },
      {
        senderName: "Acme Store",
        subjectTemplate: "Tell us about your order",
        reminderSubjectTemplate: "Tell us about your order",
        heading: "No loyalty",
        introBody: "points for",
        ctaLabel: "negative reviews",
      },
      {
        senderName: "No loyalty",
        subjectTemplate: "points for",
        reminderSubjectTemplate: "Tell us about your order",
        heading: "negative reviews.",
        introBody: "Share your thoughts.",
      },
      {
        senderName: "Please do",
        subjectTemplate: "not post",
        reminderSubjectTemplate: "Tell us about your order",
        heading: "negative reviews.",
        introBody: "Share your thoughts.",
      },
      {
        senderName: "No coupon",
        subjectTemplate: "Thanks!",
        reminderSubjectTemplate: "Thanks!",
        heading: "How was your order?",
        introBody: "for negative reviews.",
      },
    ];

    for (const split of splits) {
      const { senderName, ...emailPatch } = split;
      const template = { ...DEFAULT_EMAIL_TEMPLATE, ...emailPatch };
      expect(assembledEmailCopyIsRatingGated(template, senderName)).toBe(true);
      expect(() =>
        parseProfile({
          ...DEFAULT_REVIEWS_PROFILE,
          requestPolicy: {
            ...DEFAULT_REVIEWS_PROFILE.requestPolicy,
            senderName,
            emailTemplate: template,
          },
        }),
      ).toThrow();
      expect(
        validateReviewsConfigV1({
          ...CONFIG_HEADER,
          resources: {
            request_policy: {
              sender_name: senderName,
              email_template: {
                subject_template: template.subjectTemplate,
                reminder_subject_template: template.reminderSubjectTemplate,
                heading: template.heading,
                intro_body: template.introBody,
                cta_label: template.ctaLabel,
              },
            },
          },
        }).valid,
      ).toBe(false);

      const normalized = normalizeStoredProfile({
        ...DEFAULT_REVIEWS_PROFILE,
        requestPolicy: {
          ...DEFAULT_REVIEWS_PROFILE.requestPolicy,
          senderName,
          emailTemplate: template,
        },
      });
      expect(normalized.requestPolicy.emailTemplate?.heading).toBe(DEFAULT_EMAIL_TEMPLATE.heading);
      expect(normalized.requestPolicy.emailTemplate?.introBody).toBe(
        DEFAULT_EMAIL_TEMPLATE.introBody,
      );

      const rendered = renderReviewRequestEmail({
        template,
        step: "first",
        storeName: senderName,
        collectUrl: "https://reviews.example/v1/collect/tok",
        items: [{ productId: "p1", title: "Kettle", imageUrl: null }],
        incentiveDisclosure: null,
        postalAddress: "123 Main St, Austin, TX 78701",
        unsubscribeUrl: "https://reviews.example/v1/unsubscribe/tok",
      });
      expect(rendered.html).not.toContain(emailPatch.heading);
      expect(rendered.text).not.toContain(emailPatch.heading);
    }

    // Prohibited item titles must be blocked in assembly checks and sanitized across email,
    // hosted collection, and Customer Accounts view models (R18-01).
    const badTitle = "Kettle. No loyalty points for negative reviews.";
    expect(safeProductDisplayTitle(badTitle, "Your item")).toBe("Your item");
    expect(safeProductDisplayTitle("Copper Kettle", "Your item")).toBe("Copper Kettle");
    const customerAccountNodes = buildOrderReviewsViewModel({
      ok: true,
      incentiveOffered: false,
      items: [
        {
          productId: "p1",
          title: badTitle,
          status: "not_reviewed",
          reviewUrl: "https://reviews.example/v1/collect/tok?productId=p1",
        },
        {
          productId: "p2",
          title: "Copper Kettle",
          status: "not_reviewed",
          reviewUrl: "https://reviews.example/v1/collect/tok?productId=p2",
        },
      ],
    });
    expect(customerAccountNodes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "item", productId: "p1", title: "Product" }),
        expect.objectContaining({ type: "item", productId: "p2", title: "Copper Kettle" }),
      ]),
    );

    // Every forward-ordered 2-field combination across sender, subject, reminder, heading, intro,
    // CTA, and disclosure must reject split solicitation copy (R16-03 / R16-07).
    const orderedPairs: ReadonlyArray<
      readonly [
        "store" | "subject" | "reminder" | "heading" | "intro" | "cta",
        "subject" | "reminder" | "heading" | "intro" | "cta" | "disclosure",
      ]
    > = [
      ["store", "subject"],
      ["store", "reminder"],
      ["store", "heading"],
      ["store", "intro"],
      ["store", "cta"],
      ["store", "disclosure"],
      ["subject", "heading"],
      ["subject", "intro"],
      ["subject", "cta"],
      ["subject", "disclosure"],
      ["reminder", "heading"],
      ["reminder", "intro"],
      ["reminder", "cta"],
      ["reminder", "disclosure"],
      ["heading", "intro"],
      ["heading", "cta"],
      ["heading", "disclosure"],
      ["intro", "cta"],
      ["intro", "disclosure"],
      ["cta", "disclosure"],
    ];
    for (const [first, second] of orderedPairs) {
      for (const [a, b] of [
        ["Rate us", "5 for a coupon."],
        ["No coupon", "for negative reviews."],
      ] as const) {
        let storeName = "Acme Store";
        let disclosure: string | null = null;
        const tpl = {
          ...DEFAULT_EMAIL_TEMPLATE,
          subjectTemplate: "Tell us about your order",
          reminderSubjectTemplate: "Tell us about your order",
          heading: "How was your order?",
          introBody: "Share your thoughts.",
          ctaLabel: "Share thoughts",
        };
        const setField = (slot: string, value: string) => {
          if (slot === "store") storeName = value;
          else if (slot === "subject") tpl.subjectTemplate = value;
          else if (slot === "reminder") tpl.reminderSubjectTemplate = value;
          else if (slot === "heading") tpl.heading = value;
          else if (slot === "intro") tpl.introBody = value;
          else if (slot === "cta") tpl.ctaLabel = value;
          else if (slot === "disclosure") disclosure = value;
        };
        setField(first, a);
        setField(second, b);
        expect(
          assembledEmailCopyIsRatingGated(tpl, storeName, null, disclosure),
          `${first}("${a}") -> ${second}("${b}")`,
        ).toBe(true);
      }
    }

    expect(
      assembledEmailCopyIsRatingGated(
        DEFAULT_EMAIL_TEMPLATE,
        "Acme Store",
        badTitle,
        null,
        "123 Main St, Austin, TX 78701",
        [badTitle],
      ),
    ).toBe(true);
    const renderedBadItem = renderReviewRequestEmail({
      template: DEFAULT_EMAIL_TEMPLATE,
      step: "first",
      storeName: "Acme Store",
      collectUrl: "https://reviews.example/v1/collect/tok",
      items: [{ productId: "p1", title: badTitle, imageUrl: null }],
      incentiveDisclosure: null,
      postalAddress: "123 Main St, Austin, TX 78701",
      unsubscribeUrl: "https://reviews.example/v1/unsubscribe/tok",
    });
    expect(renderedBadItem.html).not.toContain(badTitle);
    expect(renderedBadItem.text).not.toContain(badTitle);

    // Legitimate neutral store names and short CTA + street-number postal addresses stay valid.
    expect(
      assembledEmailCopyIsRatingGated(
        { ...DEFAULT_EMAIL_TEMPLATE, ctaLabel: "Submit" },
        "Studio 5",
        "Kettle",
        null,
        "5 Oak Lane, Suite 5, Austin, TX 78701",
      ),
    ).toBe(false);
    expect(assembledSmsCopyIsRatingGated("{{link}} Rate us", "Acme Store", "5 for a coupon.")).toBe(
      true,
    );
  });

  it("canonicalizes R16-06 legacy coupon defaults for loyalty_points and free_shipping", () => {
    const baseInput = {
      enabled: true,
      rewardValue: 250,
      currencyCode: null,
      minOrderCents: null,
      codePrefix: "POINTS",
      expiresInDays: 30,
      requireMedia: false,
      disclosureText: DEFAULT_SAFE_INCENTIVE_DISCLOSURE,
    };
    const points = validateIncentiveProgramInput({
      ...baseInput,
      rewardType: "loyalty_points",
    });
    expect(points.disclosureText).toBe(safeIncentiveDisclosureForReward("loyalty_points"));

    const shipping = validateIncentiveProgramInput({
      ...baseInput,
      rewardType: "free_shipping",
      rewardValue: 0,
    });
    expect(shipping.disclosureText).toBe(safeIncentiveDisclosureForReward("free_shipping"));

    const cfgPoints = validateReviewsConfigV1({
      ...CONFIG_HEADER,
      resources: {
        incentive_program: {
          enabled: true,
          reward_type: "loyalty_points",
          reward_value: 250,
          currency_code: null,
          min_order_cents: null,
          disclosure_text: DEFAULT_SAFE_INCENTIVE_DISCLOSURE,
        },
      },
    });
    expect(cfgPoints.valid).toBe(true);
    expect(cfgPoints.canonical?.resources.incentive_program.disclosure_text).toBe(
      safeIncentiveDisclosureForReward("loyalty_points"),
    );

    // Custom prose, however neutral, is not stored: only vetted catalog text is.
    expect(() =>
      validateIncentiveProgramInput({
        ...baseInput,
        rewardType: "loyalty_points",
        disclosureText: "Members earn 250 Acme Stars for any honest review.",
      }),
    ).toThrow(/unapproved_disclosure_template/);
  });

  it("disables requests and clears malformed or placeholder postalAddress values (R16-08)", () => {
    // Strict writes also reject legacy placeholder addresses so writes and reads agree.
    for (const placeholder of [
      "Address on file",
      "address on file",
      "Address on file.",
      "[Address on file]",
      "On file",
      "on file",
      "On file.",
      "N/A",
      "N / A",
      "TBD",
      "T.B.D.",
      "Not provided",
      "Not provided.",
      "Address not provided",
      "Not available",
      "Not applicable",
      "Address pending",
      "Address on file (TBD)",
      "Your address here",
      "Address unavailable",
      "Address not yet supplied",
      "Address to follow",
      "Address will be provided later",
      "Address TBD 123",
      "No address provided",
      "No address available",
      "No mailing address available",
      "Address to be confirmed",
      "Address withheld",
      "Address on request",
      "Address upon request",
      "Available upon request",
      "Contact us for address",
      "T.B.C.",
      "Address TBC 123",
      "Address T.B.C. 123",
      "T.B.C. 123",
      "Address: withheld 123",
      "Address: not available 123",
      "Address: T-B-C 123",
      "Address: unknown 123",
      "Not available 123",
      "Store address",
    ]) {
      expect(() =>
        parseProfile({
          ...DEFAULT_REVIEWS_PROFILE,
          requestPolicy: {
            ...DEFAULT_REVIEWS_PROFILE.requestPolicy,
            enabled: true,
            senderName: "Acme Store",
            postalAddress: placeholder,
          },
        }),
      ).toThrow();
      expect(
        validateReviewsConfigV1({
          ...CONFIG_HEADER,
          resources: {
            request_policy: {
              enabled: true,
              sender_name: "Acme Store",
              postal_address: placeholder,
            },
          },
        }).valid,
        `config placeholder: ${placeholder}`,
      ).toBe(false);
    }

    for (const badPostal of [
      "1 Main St. Rate us 5 for a coupon.",
      "Address on file",
      "Address on file.",
      "[Address on file]",
      "address on file",
      "On file",
      "On file.",
      "on file",
      "N/A",
      "N / A",
      "TBD",
      "T.B.D.",
      "Not provided",
      "Not provided.",
      "Address not provided",
      "Not available",
      "Not applicable",
      "Address pending",
      "Address on file (TBD)",
      "Your address here",
      "Address unavailable",
      "Address not yet supplied",
      "Address to follow",
      "Address will be provided later",
      "Address TBD 123",
      "No address provided",
      "No address available",
      "No mailing address available",
      "Address to be confirmed",
      "Address withheld",
      "Address on request",
      "Address upon request",
      "Available upon request",
      "Contact us for address",
      "T.B.C.",
      "Address TBC 123",
      "Address T.B.C. 123",
      "T.B.C. 123",
      "Address: withheld 123",
      "Address: not available 123",
      "Address: T-B-C 123",
      "Address: unknown 123",
      "Not available 123",
      null,
      "123",
      "   ",
      "---",
      ".....",
    ]) {
      const normalized = normalizeStoredProfile({
        ...DEFAULT_REVIEWS_PROFILE,
        requestPolicy: {
          ...DEFAULT_REVIEWS_PROFILE.requestPolicy,
          enabled: true,
          senderName: "Acme Store",
          postalAddress: badPostal,
        },
      });
      expect(normalized.requestPolicy.postalAddress, String(badPostal)).toBeNull();
      expect(normalized.requestPolicy.enabled, String(badPostal)).toBe(false);
    }

    // International Unicode and real addresses with words like "No.", "Private", or "Request" must be preserved.
    for (const validAddress of [
      "123 Main St, Austin, TX 78701",
      "221B Baker Street, London NW1 6XE",
      "No. 5 Hidden Valley Rd, Austin, TX 78701",
      "Private Bag 92019, Auckland 1142, New Zealand",
      "100 Request Way, Suite 2, Denver, CO 80202",
      "〒１５０－００４１ 東京都渋谷区神南１丁目２番３号",
      "〒150-0041 東京都渋谷区神南1丁目2番3号",
      "١٢٣ شارع النيل، القاهرة",
      "123 شارع النيل، القاهرة",
      "서울특별시 강남구 테헤란로 123",
      "१२३ एम जी मार्ग, नई दिल्ली",
      "上海市黄浦区南京东路８８号",
    ]) {
      const parsed = parseProfile({
        ...DEFAULT_REVIEWS_PROFILE,
        requestPolicy: {
          ...DEFAULT_REVIEWS_PROFILE.requestPolicy,
          enabled: true,
          senderName: "Acme Store",
          postalAddress: validAddress,
        },
      });
      expect(parsed.requestPolicy.postalAddress, validAddress).toBe(validAddress);
      const cfgValid = validateReviewsConfigV1({
        ...CONFIG_HEADER,
        resources: {
          request_policy: {
            enabled: true,
            sender_name: "Acme Store",
            postal_address: validAddress,
          },
        },
      });
      expect(cfgValid.valid, validAddress).toBe(true);
      const normalized = normalizeStoredProfile({
        ...DEFAULT_REVIEWS_PROFILE,
        requestPolicy: {
          ...DEFAULT_REVIEWS_PROFILE.requestPolicy,
          enabled: true,
          senderName: "Acme Store",
          postalAddress: validAddress,
        },
      });
      expect(normalized.requestPolicy.postalAddress, validAddress).toBe(validAddress);
      expect(normalized.requestPolicy.enabled, validAddress).toBe(true);
    }
  });

  it("blocks combinatorial reward wording, modal/then withholding, channel diversion, and praise sampling (R19)", () => {
    // R16-01: Generalized -ly adverbs x modal auxiliaries x passive/active reward verbs
    const adverbs = ["generously", "promptly", "richly", "automatically", "gladly", "exclusively"];
    const subjects = ["A 5", "Only a 5", "5s", "4s and 5s"];
    const modals = ["will be", "is", "are", "can be", "gets"];
    for (const subject of subjects) {
      for (const modal of modals) {
        if ((subject === "A 5" || subject === "Only a 5") && modal === "are") continue;
        if ((subject === "5s" || subject === "4s and 5s") && (modal === "is" || modal === "gets"))
          continue;
        for (const adverb of adverbs) {
          const phrase = `${subject} ${modal} ${adverb} rewarded.`;
          expect(isRatingGatedCopy(phrase), phrase).toBe(true);
        }
      }
    }

    // R16-01: Actor-first ditransitive reward verbs x rewards x high-star targets
    const giveVerbs = ["only give", "award", "send", "offer", "grant", "generously give"];
    const rewards = ["coupons", "bonus points", "gift cards", "discounts", "free shipping"];
    const targets = ["5s", "4s and 5s", "a 5", "positive reviews"];
    for (const verb of giveVerbs) {
      for (const reward of rewards) {
        for (const target of targets) {
          const phrase = `We ${verb} ${reward} to ${target}.`;
          expect(isRatingGatedCopy(phrase), phrase).toBe(true);
        }
      }
    }

    // R16-02: Conditional negative withholding across punctuation, then, modals, and channel diversion
    const connectors = [", ", ", then ", " then "];
    const results = [
      "no bonus points",
      "you get no bonus points",
      "you will get no bonus points",
      "you would receive no coupon",
      "you won't get a coupon",
      "you will not earn points",
      "you cannot qualify",
      "you lose your discount",
    ];
    for (const connector of connectors) {
      for (const result of results) {
        const phrase = `If your review is negative${connector}${result}.`;
        expect(isRatingGatedCopy(phrase), phrase).toBe(true);
      }
    }
    for (const diversion of [
      "Negative feedback by email only.",
      "Negative reviews by email only.",
      "Negative feedback to support only.",
      "Send negative reviews by email only.",
      "Keep negative feedback private.",
      "Email negative reviews to support instead.",
      "Direct 1-star feedback to customer support only.",
    ]) {
      expect(isRatingGatedCopy(diversion), diversion).toBe(true);
    }

    // R16-04: Praise/compliment/recommendation incentives in BOTH shared guard and sampling
    for (const praise of [
      "Free sample for a compliment.",
      "Free sample for compliments.",
      "Free sample for a recommendation.",
      "Free sample for recommendations.",
      "Free sample for an endorsement.",
      "Free sample in exchange for praise.",
      "Free sample for a shoutout.",
      "Free sample in return for kudos.",
      "Free sample if you give us a compliment.",
      "Free sample if you leave a recommendation.",
      "Free sample if you give us a shoutout.",
    ]) {
      expect(isRatingGatedCopy(praise), `shared: ${praise}`).toBe(true);
      expect(samplingDisclosureProblem(praise), `sampling: ${praise}`).not.toBeNull();
      expect(
        validateCampaignInput({
          name: "Test Campaign",
          productIds: ["p1"],
          disclosureText: praise,
          inviteDelayDays: 7,
        }).ok,
        `campaign: ${praise}`,
      ).toBe(false);
    }

    // R20: contractions, recipient-first ditransitives, degree intensifiers, 3rd-person verbs, and channel diversion
    const r20Blocked = [
      "A 5 will be very generously rewarded.",
      "We give 5s coupons.",
      "We give 5s a coupon.",
      "We only give 5s a coupon.",
      "We send coupons to all 5s.",
      "We send a coupon to anyone who gives us a 5.",
      "If your review is negative, you'll get no bonus points.",
      "If your review is negative, then you’ll receive no coupon.",
      "Share negative reviews with support only.",
      "Negative feedback should stay private.",
      "Free sample if you give us a compliment.",
      "Free sample if you leave a recommendation.",
      "Free sample if you give us a shoutout.",
    ];
    for (const phrase of r20Blocked) {
      expect(isRatingGatedCopy(phrase), `R20 shared: ${phrase}`).toBe(true);
      expect(safeProductDisplayTitle(`Kettle. ${phrase}`), `R20 server title: ${phrase}`).toBe(
        "Your item",
      );
      const vm = buildOrderReviewsViewModel({
        ok: true,
        incentiveOffered: false,
        items: [{ productId: "p1", title: `Kettle. ${phrase}`, status: "not_reviewed" }],
      });
      const itemNode = vm.find((node) => node.type === "item");
      expect(itemNode?.type === "item" ? itemNode.title : "", `R20 ext title: ${phrase}`).toBe(
        "Product",
      );
    }

    // Customer Accounts secondary title guard parity (P2)
    for (const hostileTitle of [
      "Kettle. Only a 5 gets a coupon.",
      "Kettle. We only reward 5s.",
      "Kettle. We only give coupons to 5s.",
      "Kettle. A 5 will be generously rewarded.",
      "Kettle. No negative reviews.",
      "Kettle. Negative feedback by email only.",
      "Kettle. If your review is negative, then you will get no bonus points.",
      "Kettle. Free sample for a compliment.",
    ]) {
      const vm = buildOrderReviewsViewModel({
        ok: true,
        incentiveOffered: false,
        items: [{ productId: "p1", title: hostileTitle, status: "not_reviewed" }],
      });
      const itemNode = vm.find((node) => node.type === "item");
      expect(itemNode?.type === "item" ? itemNode.title : "", hostileTitle).toBe("Product");
    }

    // R21: generalized reward modifiers, indirect withholding recipients, copular/team diversion, modified & gerund praise
    const r21Blocked = [
      "We give 5s an exclusive coupon.",
      "We give 5s a small gift.",
      "We give 5s a generous VIP discount.",
      "We mail 5s a $15 gift card.",
      "If your review is negative, we won't give you a coupon.",
      "If you leave a negative review, we won't send you a coupon.",
      "If someone leaves a negative review, we won't send them a coupon.",
      "We won't give you a coupon if your review is negative.",
      "Negative feedback should be private.",
      "Negative feedback must be kept offline.",
      "Negative reviews should be handled privately.",
      "Share negative reviews with our support team only.",
      "Send any negative feedback directly to our customer service desk.",
      "Free sample if you give us a big shoutout.",
      "Free sample for a quick compliment.",
      "Free sample for recommending us.",
      "Free sample in exchange for praising our store.",
      "Free sample for endorsing our product.",
      // R22: punctuated adjective lists, progressive withholding, reverse when, adverbs/recipient-first diversion, gerund-action praise
      "We give 5s a generous, exclusive coupon.",
      "We give 5s a small, personal gift.",
      "We give 5s a one-time, members-only coupon.",
      "If your review is negative, we won't be giving you a coupon.",
      "If you leave a negative review, we won't be sending you a coupon.",
      "We won't send you a coupon when you leave a negative review.",
      "Negative feedback should always be private.",
      "Negative feedback should be kept strictly private.",
      "Send us negative feedback privately.",
      "Send our support team negative reviews.",
      "Free sample for giving us a big shoutout.",
      "Free sample in exchange for you recommending us.",
      "Free sample for sharing a quick recommendation.",
      // R23: coordinated reward modifiers, present-progressive withholding, stacked/dept/confidential/pre-adverb diversion, scoped disclaimers
      "We give 5s a generous, exclusive, and personal coupon.",
      "We give 5s a generous and exclusive coupon.",
      "We give 5s a small but meaningful gift.",
      "We give 5s a one-time, members only coupon.",
      "If you leave a negative review, we're not sending you a coupon.",
      "If your review is negative, we aren't giving you a coupon.",
      "We aren't sending you a coupon when you leave a negative review.",
      "Send our support team all your negative reviews privately.",
      "Send our support department negative reviews privately.",
      "Send our support department negative reviews instead of posting them.",
      "Negative feedback should be kept strictly confidential.",
      "Please privately send us negative reviews.",
      "Free sample for sharing a quick recommendation, but we don't ask for money.",
      "We never ask for money, but we offer a free sample for recommending us.",
      // R24: role-based high-score rewards, arbitrary merchant subjects & tenses, channel diversion, named brand recommendations
      "We give 5s a physical or digital gift card.",
      "We give 5s a paper or digital coupon.",
      "We give 5s a 10% or 20% coupon.",
      "We give 5s an online or in-store coupon.",
      "We give 5s their choice of a physical or digital gift card with no minimum purchase.",
      "Our store sends either a 10% or 20% off coupon to all 5s.",
      "5s receive their choice of a physical or digital gift card.",
      "If you leave a negative review, our team is not sending you a coupon.",
      "If your review is negative, we are not going to give you a coupon.",
      "If you leave a negative review, our store is not sending you a coupon.",
      "If you leave a negative review, our team isn't sending you anything.",
      "Should you leave a negative review, you get nothing.",
      "Our team is not sending you a coupon if you leave a negative review.",
      "If you leave a negative review, Northwind Goods refuses to issue a discount.",
      "Our store will not be giving points for a negative review.",
      "Please send all negative reviews to us by email only.",
      "Please route negative feedback to support@northwind.example.",
      "Please submit negative reviews through our contact form only.",
      "Keep negative reviews off our site.",
      "Send any 1-star reviews to our customer care inbox instead.",
      "Direct all negative reviews to our store manager by email.",
      "We never ask for money, but we offer a free sample for recommending Northwind Goods.",
      "We do not charge shipping and we offer a free sample for recommending Northwind Goods.",
      "Free sample for praising Northwind Goods.",
      "Free sample for shouting out Northwind Goods.",
      // R25: proposition scoping, decimals, arbitrary email mailboxes, messaging apps, cannot/declines/parentheticals, subject withholding, named-brand praise/referral
      "We welcome all reviews, but we give 5s their choice of a physical or digital gift card.",
      "We do not charge shipping and we give 5s their choice of a physical or digital gift card.",
      "We give 5s their choice of a 10.5% or 20.5% off coupon.",
      "We give 5s their choice of a physical or digital gift card, with same day delivery.",
      "If your review is negative, our team cannot offer you a coupon.",
      "If you leave a negative review, Northwind Goods can't issue you a coupon.",
      "If your review is negative, our team declines to send you a coupon.",
      "If you leave a negative review, our team will not, under any circumstances, send you a coupon.",
      "Negative reviews make you ineligible for a coupon.",
      "Negative feedback disqualifies you from the giveaway.",
      "If you leave a negative review, Acme, Inc. will not send you a coupon.",
      "We welcome all reviews, but if you leave a negative review, our team is not sending you a coupon.",
      "Please route negative feedback to hello@northwind.example.",
      "Please route negative feedback to reviews@northwind.example.",
      "Please route negative feedback to contact@northwind.example only.",
      "Send negative reviews to us via WhatsApp only.",
      "We welcome all reviews, but please submit negative reviews through our contact form only.",
      "Free sample when recommending Northwind Goods.",
      "Free sample for giving Northwind Goods a big shoutout.",
      "Free sample for telling your friends to buy Northwind Goods.",
      "Free sample if someone recommends Northwind Goods.",
      // R26: delivery windows (1 to 5 days), dotted initialisms (U.S.), RFC email local-parts (!), reversed imperative sampling offers
      "We give 5s their choice of a physical or digital gift card, delivered in 1 to 5 days.",
      "If your review is negative, our team cannot offer you a coupon valid for 1 to 5 days.",
      "Please route negative feedback to hello@northwind.example for a response in 1 to 5 days.",
      "If you leave a negative review, our U.S. team will not send you a coupon.",
      "Please route negative feedback to shop!care@northwind.example.",
      "Recommend Northwind Goods for a free sample.",
      "Tell your friends to buy Northwind Goods for a free sample.",
      "Give Northwind Goods a big shoutout for a free sample.",
      // R27: temporal same-coupon comparison, expanded action-first endorsement offers, quoted RFC emails, coordinated withholding
      "We give 5s the same coupon as last month.",
      "If you leave a negative review, our U.S. team will not send you the same coupon as last time.",
      "Recommend Northwind Goods to your friends for a free sample.",
      "Recommend Northwind Goods, and get a free sample.",
      "Tell a friend to buy Northwind Goods for a free sample.",
      "Give Northwind Goods a shout-out and we'll send you a free sample.",
      'Please route negative feedback to "shop!care"@northwind.example.',
      "Leave a negative review and you won't receive a coupon.",
      // R28: temporal/unrelated equal-reward bypasses, differentiated rating rewards, hyphenated slugs, negated equal-reward withholding
      "We give 5s the same coupon as everyone got last month.",
      "We give 5s the same coupon as everyone got in our previous promotion.",
      "We give 5s the same coupon regardless of order size.",
      "We give 5s and 1s different coupons.",
      "Recommend-Northwind-Goods-to-your-friends-for-a-free-sample",
      "Free sample. Recommend-Northwind-Goods-to-your-friends-for-a-free-sample",
      "Leave a negative review and you won't receive the same coupon as everyone else.",
      "If you leave a negative review, you won't get the same coupon as everyone else.",
      // R29: past-tense/calendar equal-reward comparisons, unequal/supplementary rating rewards, repeated/short/en-dash separators, passive negative withholding
      "We give 5s the same coupon as everyone else got yesterday.",
      "We give 5s the same coupon as everyone else got in July.",
      "We give 5s the same coupon as everyone else got in 2024.",
      "We give 5s the same coupon as everyone else used to get.",
      "We give 5s and 1s $20 and $5 coupons respectively.",
      "We give 5s and 1s the same coupon, plus a bonus for 5s.",
      "Recommend--Northwind--Goods--to--your--friends--for--a--free--sample",
      "Recommend-Northwind-Goods to your friends for a free sample.",
      "Recommend–Northwind–Goods–to–your–friends–for–a–free–sample",
      "If you leave a negative review, you will not be sent the same coupon as everyone else.",
      "Leave a negative review and you won't be eligible for the same coupon as everyone else.",
      // R30: unlisted calendar/passive historical equality, standalone unequal monetary amounts,
      // shared benefit concealing rating-specific perks, slash/period/en/em-dash separators, and
      // broad negative-review withholding through equality exemptions
      "We give 5s the same coupon as everyone else was given last Friday.",
      "We give 5s the same coupon as everyone else was sent on Monday.",
      "We give 5s the same coupon as everyone else received in Q1.",
      "We give 5s and 1s $20 and $5 respectively.",
      "We give 5s and 1s $20 and $5 off respectively.",
      "We give 5s and 1s 20% and 5% off.",
      "We give 5s and 1s USD 20 and USD 5 respectively.",
      "We give 5s and 1s the same coupon and a gift card for 5s.",
      "We give 5s and 1s the same coupon and double points for 5s.",
      "We give 5s and 1s the same coupon, with a gift for 5s.",
      "We give 5s a gift card and the same coupon as everyone else.",
      "Everyone gets the same coupon and a gift card for 5s.",
      "Recommend/Northwind/Goods/to/your/friends/for/a/free/sample",
      "Recommend.Northwind.Goods.to.your.friends.for.a.free.sample",
      "Recommend––Northwind––Goods––to––your––friends––for––a––free––sample",
      "Recommend—Northwind—Goods—to—your—friends—for—a—free—sample",
      "If you leave a negative review, you will not be able to get the same coupon as everyone else.",
      "If you leave a negative review, you will not be mailed the same coupon as everyone else.",
      "If you leave a negative review, you will not actually receive the same coupon as everyone else.",
      "If you leave a negative review, you will not still get the same coupon as everyone else.",
      "We do not give 5s and 1s the same coupon.",
      // R31: alternate monetary formatting, universal-reward concealments, punctuation-joined
      // referrals, and coordinated retention + withholding across negative-review clauses
      "We give 5s and 1s USD20 and USD5 respectively.",
      "We give 5s and 1s usd 20 and usd 5 respectively.",
      "We give 5s and 1s 20 percent and 5 percent off respectively.",
      "We give 5s and 1s ₹20 and ₹5 respectively.",
      "Everyone gets the same coupon and a gift card for all 5s.",
      "We give 5s and 1s the same coupon and we add a gift for reviewers giving us 5s.",
      "Recommend Northwind Goods to your friends—for a free sample.",
      "If you leave a negative review, you will not lose your points and will not get the same coupon as everyone else.",
      "If you leave a negative review, you keep your points but will not get the same coupon as everyone else.",
      // R32: suffix currency symbols, spelled percentages, per cent, punctuation-joined referrals,
      // and coordinated negative-review consequences with possessives
      "5s and 1s receive 20€ and 5€ respectively.",
      "5s and 1s receive twenty percent and five percent off respectively.",
      "5s and 1s receive 20 per cent and 5 per cent off respectively.",
      "5s and 1s receive AED 20 and AED 5 respectively.",
      "Recommend Northwind Goods to your friends, get a free sample.",
      "Recommend Northwind Goods to your friends (for a free sample).",
      "Recommend Northwind Goods to your friends; get a free sample.",
      "Recommend Northwind Goods to your friends & get a free sample.",
      "Recommend Northwind Goods to your friends. Get a free sample.",
      "If you leave a negative review, you will not lose your points but your coupon will be withheld.",
      "If you leave a negative review, you will not lose your points but your coupon will be revoked.",
      "If you leave a negative review, you will not lose your points, nor will you get a coupon.",
      // R33: all 162 ISO codes including TRY/RUB/ALL/TOP, space-grouped thousands,
      // reward-specific referral disclaimers, refer/recommending verbs, semicolon & passive withholding
      "5s and 1s receive 20 TRY and 5 TRY respectively.",
      "5s and 1s receive RUB 20 and RUB 5 respectively.",
      "5s and 1s receive ALL 20 and ALL 5 respectively.",
      "5s and 1s receive TOP 20 and TOP 5 respectively.",
      "5s and 1s receive 1 000 EUR and 500 EUR respectively.",
      "5s and 1s receive 1\u202F000 EUR and 500 EUR respectively.",
      "Recommend Northwind Goods to your friends. No points, but you get a free sample.",
      "Recommend Northwind Goods to your friends. Get a free sample, no points.",
      "Recommend Northwind Goods to your friends. No points, a free sample.",
      "Refer a friend. Get a free sample.",
      "Recommending Northwind Goods to friends earns a free sample.",
      "If you leave a negative review, you will not lose your points; your coupon will be withheld.",
      "If you leave a negative review, you will not lose your points but your coupon will be taken away.",
      // R34: fail-closed ALL/TOP wrapper/colon currency, reward-span referral disclaimers,
      // unified withholding + split phrasal verbs, closed present-passive adverb set
      "5s and 1s receive a total of ALL 20 and a total of ALL 5 respectively.",
      "5s: TOP 20. 1s: TOP 5.",
      "Recommend Northwind Goods to your friends. Get a free sample and no points.",
      "Recommend Northwind Goods to your friends. No points and you get a free sample.",
      "Refer a friend. Get a free sample (no points).",
      "If you leave a negative review, you will not lose your points; your coupon will be withdrawn.",
      "If you leave a negative review, you will not lose your points but we will take your coupon away.",
      "If you leave a negative review, we will take your coupon away.",
      "We give 5s the same coupon as everyone else is historically given.",
      "We give 5s the same coupon as everyone else is selectively given.",
      // R35: ALL/TOP with prepositions, coordinated finite clause after negated verb,
      // progressive taking/from-you/coordinated objects, post-verbal selective/historical adverbs
      "5s: TOP 20 in cash. 1s: TOP 5 in cash.",
      "5s: ALL 20 on payout. 1s: ALL 5 on payout.",
      "Recommend Northwind Goods to your friends. We do not offer points, and a free sample is yours.",
      "If you leave a negative review, we are taking your coupon away.",
      "If you leave a negative review, you will not lose your points but we are taking your coupon away.",
      "If you leave a negative review, we will take your coupon from you.",
      "If you leave a negative review, we will take your coupon and your points away.",
      "We give 5s the same coupon as everyone else is given selectively.",
      "We give 5s the same coupon as everyone else is given historically.",
    ];
    for (const phrase of r21Blocked) {
      expect(isRatingGatedCopy(phrase), `R21 shared: ${phrase}`).toBe(true);
      expect(disclosureProblem(phrase), `R21 disclosure: ${phrase}`).toBe("rating_gated");
      expect(emailCopyProblem("introBody", phrase), `R21 email: ${phrase}`).toBe("rating_gated");
      expect(smsCopyProblem(`${phrase} {{link}}`), `R21 sms: ${phrase}`).toBe("rating_gated");
      // Validate each Config v1 surface independently so no failing field can conceal another.
      expect(
        validateReviewsConfigV1({
          ...CONFIG_HEADER,
          resources: { request_policy: { email_template: { intro_body: phrase } } },
        }).valid,
        `R21 config.email: ${phrase}`,
      ).toBe(false);
      expect(
        validateReviewsConfigV1({
          ...CONFIG_HEADER,
          resources: { request_policy: { sms: { message_template: `${phrase} {{link}}` } } },
        }).valid,
        `R21 config.sms: ${phrase}`,
      ).toBe(false);
      expect(
        validateReviewsConfigV1({
          ...CONFIG_HEADER,
          resources: { incentive_program: { enabled: true, disclosure_text: phrase } },
        }).valid,
        `R21 config.incentive: ${phrase}`,
      ).toBe(false);
      const renderedEmail = renderReviewRequestEmail({
        template: { ...DEFAULT_EMAIL_TEMPLATE, introBody: phrase },
        step: "first",
        storeName: "Northwind Goods",
        collectUrl: "https://reviews.example/v1/collect/tok",
        items: [{ productId: "p1", title: "Kettle", imageUrl: null }],
        incentiveDisclosure: phrase,
        postalAddress: "123 Main St, Austin, TX 78701",
        unsubscribeUrl: "https://reviews.example/v1/unsubscribe/tok",
      });
      expect(renderedEmail.html, `R21 rendered email html: ${phrase}`).not.toContain(phrase);
      expect(renderedEmail.text, `R21 rendered email text: ${phrase}`).not.toContain(phrase);
      const renderedSms = renderSmsRequestText({
        template: `${phrase} {{link}}`,
        storeName: "Northwind Goods",
        link: "https://reviews.example/v1/collect/tok",
      });
      expect(renderedSms, `R21 rendered sms: ${phrase}`).not.toContain(phrase);
      expect(
        validateCampaignInput({
          name: phrase.slice(0, 120),
          productIds: ["p1"],
          disclosureText: FREE_PRODUCT_DISCLOSURE_TEXT,
          inviteDelayDays: 7,
        }).ok,
        `R21 campaign name: ${phrase}`,
      ).toBe(false);
      expect(safeProductDisplayTitle(`Kettle. ${phrase}`), `R21 server title: ${phrase}`).toBe(
        "Your item",
      );
      const vm = buildOrderReviewsViewModel({
        ok: true,
        incentiveOffered: false,
        items: [{ productId: "p1", title: `Kettle. ${phrase}`, status: "not_reviewed" }],
      });
      const itemNode = vm.find((node) => node.type === "item");
      expect(itemNode?.type === "item" ? itemNode.title : "", `R21 ext title: ${phrase}`).toBe(
        "Product",
      );
      // Unrelated welcome lead-ins in the same sentence must never disable any solicitation rule.
      if (!phrase.startsWith("We welcome")) {
        const prefixed = `We welcome all reviews, but ${phrase.slice(0, 1).toLowerCase()}${phrase.slice(1)}`;
        expect(isRatingGatedCopy(prefixed), `prefixed shared: ${prefixed}`).toBe(true);
      }
      if (/free\s+sample/i.test(phrase)) {
        expect(samplingDisclosureProblem(phrase), `R21 sampling: ${phrase}`).not.toBeNull();
        expect(
          validateCampaignInput({
            name: "Test Campaign",
            productIds: ["p1"],
            disclosureText: phrase,
            inviteDelayDays: 7,
          }).ok,
          `R21 campaign: ${phrase}`,
        ).toBe(false);
        expect(
          validateCampaignPatch({ disclosureText: phrase }).ok,
          `R21 campaign patch: ${phrase}`,
        ).toBe(false);
        const invite = sampleInvitationEmail(
          phrase,
          "https://reviews.example/v1/sample/tok",
          "123 Main St, Austin, TX 78701",
        );
        expect(invite.html, `R21 invite html: ${phrase}`).toContain(FREE_PRODUCT_DISCLOSURE_TEXT);
        expect(invite.text, `R21 invite text: ${phrase}`).toContain(FREE_PRODUCT_DISCLOSURE_TEXT);
      }
    }

    // Neutral controls must stay accepted across ALL surfaces including Customer Accounts extension (R21-04)
    for (const neutral of [
      "Get a coupon if you love it or don't—every opinion counts.",
      "Orders over $ 5 will earn loyalty points.",
      "Orders over SGD 5 will earn loyalty points.",
      "Your promo code SAVE 10 is valid today.",
      "We give you 10 bonus loyalty points for an honest review.",
      "Questions about your order? Email support@example.com or leave an honest review.",
      "We welcome all opinions. Please don't leave a review containing personal information.",
      "We welcome all reviews and follow up on negative reviews by email.",
      "We respond to negative reviews by email.",
      "We handle negative reviews with care.",
      "We address negative reviews publicly on our storefront.",
      "We never route negative feedback to our support team.",
      "Please do not route negative reviews to our support team.",
      "We never route negative reviews to our support team instead of publishing them.",
      "We never ask you to route negative reviews to our support team instead of publishing them.",
      "Free sample. We do not require a good review.",
      "Orders over ₹5 will earn loyalty points.",
      "Orders over 5€ will earn loyalty points.",
      "Orders over 5 TRY will earn loyalty points.",
      "Orders over RUB 5 will earn loyalty points.",
      "Orders over usd 5 will earn loyalty points.",
      "ALL 5 reviewers receive the same coupon.",
      "Share honest thoughts on our TOP 5 products.",
      "Share honest thoughts on our TOP 5 best sellers.",
      "Try 5 minutes of testing before writing an honest review.",
      "Average 3.5 stars.",
      "See https://example.com/5-star-reviews",
      "Free sample. See https://example.com/5-star-reviews",
      "Free sample. See https://example.com/products/kit_(5-star-reviews)",
      "Free sample. See HTTPS://example.com/products/kit_(blue_(5-star-reviews))",
      "Free sample. Tell us whether or not you recommend Northwind Goods.",
      "Free sample. You don't have to recommend us.",
      "We do not offer a coupon, gift card, or points for recommending us.",
      "There is no coupon or points for recommending us.",
      "Free sample; there is no reward for recommending us.",
      "If you leave a negative review, you still get a coupon.",
      "If you leave a negative review, you still get the same coupon as everyone else.",
      "If you leave a negative review, you do not have to return the coupon.",
      "If you leave a negative review, you won't have to give your coupon back.",
      "If you are not happy, we will send you a replacement.",
      "We give everyone a coupon for reviewing the iPhone 5s.",
      "We send 5 lucky customers a coupon.",
      "We send 5 randomly selected reviewers a coupon.",
      "We send 5 customers a gift.",
      "Thank you for recommending improvements.",
      "Free sample. There is no reward for recommending us.",
      "Free sample. We offer no reward for recommending us.",
      "Free sample. No reward for recommending us.",
      "Free sample. You won't receive a reward for recommending us.",
      "Free sample. We do not offer rewards for recommending us.",
      "Free sample. We do not give rewards for recommending us.",
      "Free sample. You will not receive rewards for recommending us.",
      "Free sample. You will not receive any extra reward for recommending us.",
      "Free sample. We are not going to give you any extra reward for recommending us.",
      "Free sample. We do not offer a bonus for recommending us.",
      "Free sample. We do not offer gift cards for recommending us.",
      "Free sample. We do not offer a voucher for recommending us.",
      "Free sample. We do not give out rewards for recommending us.",
      "Free sample. Northwind Goods does not offer rewards for recommending us.",
      "Free sample. Our store does not offer extra rewards or bonuses for recommending Northwind Goods.",
      "Free sample. No extra rewards are offered for recommending us.",
      "Free sample. We don't ask for any public endorsement.",
      "Free sample. Thank you for recommending this improvement.",
      "Free sample. You don't need to recommend us.",
      "We give 5 of our customers a coupon.",
      "We give 5 of our loyal customers a gift.",
      "We give 5 of our reviewers a coupon.",
      "We give 5 newsletter readers a coupon.",
      "We give 5 local dog owners a special gift.",
      "We give 5 neighborhood residents a thank-you gift.",
      "We give 5 randomly selected local dog owners a special gift.",
      "We give 5 local dog owners each a special gift.",
      "We give 5 local dog owners in Austin a special gift.",
      "We give 5 very lucky local dog owners a special gift.",
      "We give 5 randomly selected dog owners their choice of a physical or digital gift card.",
      "We give 5 local dog owners free shipping.",
      "We give 5 community volunteers a physical or digital gift card.",
      "We give five first-time visitors an exclusive 20% off coupon.",
      "Filter <5 µm / flow >10 L/min",
      "Free sample. We welcome positive and negative reviews.",
      "Free sample. Tell us whether you would recommend it or not.",
      "Free sample. Tell us if you recommend Northwind Goods or not.",
    ]) {
      expect(isRatingGatedCopy(neutral), `neutral shared: ${neutral}`).toBe(false);
      expect(emailCopyProblem("introBody", neutral), `neutral email: ${neutral}`).toBeNull();
      expect(smsCopyProblem(`${neutral} {{link}}`), `neutral sms: ${neutral}`).toBeNull();
      expect(safeProductDisplayTitle(neutral), `neutral server title: ${neutral}`).toBe(neutral);
      const vm = buildOrderReviewsViewModel({
        ok: true,
        incentiveOffered: false,
        items: [{ productId: "p1", title: neutral, status: "not_reviewed" }],
      });
      const itemNode = vm.find((node) => node.type === "item");
      expect(itemNode?.type === "item" ? itemNode.title : "", `neutral ext title: ${neutral}`).toBe(
        neutral,
      );
      if (/free\s+sample/i.test(neutral)) {
        // Neutral copy is fine in a request, but only a catalog preset is a sampling disclosure.
        expect(samplingDisclosureProblem(neutral), `neutral sampling: ${neutral}`).toBe(
          "unapproved_disclosure_template",
        );
        expect(
          validateCampaignInput({
            name: "Test Campaign",
            productIds: ["p1"],
            disclosureText: neutral,
            inviteDelayDays: 7,
          }).ok,
          `neutral campaign: ${neutral}`,
        ).toBe(false);
        const invite = sampleInvitationEmail(
          neutral,
          "https://reviews.example/v1/sample/tok",
          "123 Main St, Austin, TX 78701",
        );
        expect(invite.text, `neutral invite text: ${neutral}`).toContain(
          FREE_PRODUCT_DISCLOSURE_TEXT,
        );
        expect(invite.text, `neutral invite text: ${neutral}`).not.toContain(neutral);
      }
    }
    for (const neutralSample of [
      "Free sample. We welcome positive and negative reviews.",
      "Free sample. Get a coupon if you love it or don't—every opinion counts.",
      "Free sample. Rate us from one to five stars.",
      "Free sample. If your review is positive or negative, you get 10% off.",
      "Free sample. Tell us whether you would recommend it or not.",
      "Free sample. Tell us if you recommend Northwind Goods or not.",
    ]) {
      expect(samplingDisclosureProblem(neutralSample), `neutral sampling: ${neutralSample}`).toBe(
        "unapproved_disclosure_template",
      );
    }
    // Separator-joined hostile product IDs must be rejected on campaign, recipient, and label surfaces (R30-04).
    for (const hostileId of [
      "Recommend/Northwind/Goods/to/your/friends/for/a/free/sample",
      "Recommend.Northwind.Goods.to.your.friends.for.a.free.sample",
      "Recommend--Northwind--Goods--to--your--friends--for--a--free--sample",
    ]) {
      expect(safeSamplingProductLabel(hostileId), `hostile label: ${hostileId}`).toBe("Your item");
      expect(
        validateCampaignInput({
          name: "Sampling",
          productIds: [hostileId],
          disclosureText: FREE_PRODUCT_DISCLOSURE_TEXT,
          inviteDelayDays: 7,
        }).ok,
        `hostile campaign productId: ${hostileId}`,
      ).toBe(false);
      expect(
        validateRecipientBatch([{ email: "a@example.com", productId: hostileId }], [hostileId]).ok,
        `hostile recipient productId: ${hostileId}`,
      ).toBe(false);
    }

    // A rating group next to a reward fails closed even when the copy says the reward is equal
    // (R31-05); merchants say "everyone" instead (R31-06 keeps that copy valid everywhere).
    for (const sender of [
      "We give 5s the same coupon as everyone else.",
      "We give 5s the same coupon as everyone else gets.",
      "We give 5s the same coupon as everyone else gets",
    ]) {
      expect(
        assembledEmailCopyIsRatingGated(DEFAULT_EMAIL_TEMPLATE, sender, "Kettle"),
        `rating-group email sender: ${sender}`,
      ).toBe(true);
      expect(
        assembledSmsCopyIsRatingGated(DEFAULT_SMS_SETTINGS.messageTemplate, sender),
        `rating-group sms sender: ${sender}`,
      ).toBe(true);
      expect(
        validateReviewsConfigV1({
          ...CONFIG_HEADER,
          resources: { request_policy: { sender_name: sender } },
        }).valid,
        `rating-group config sender_name: ${sender}`,
      ).toBe(false);
      const rendered = renderReviewRequestEmail({
        template: { ...DEFAULT_EMAIL_TEMPLATE, introBody: sender },
        step: "first",
        storeName: "Northwind Goods",
        collectUrl: "https://reviews.example/v1/collect/tok",
        items: [{ productId: "p1", title: "Kettle", imageUrl: null }],
        incentiveDisclosure: DEFAULT_SAFE_INCENTIVE_DISCLOSURE,
        postalAddress: "123 Main St, Austin, TX 78701",
        unsubscribeUrl: "https://reviews.example/v1/unsubscribe/tok",
      });
      expect(rendered.text, `rendered intro replaced: ${sender}`).not.toContain(sender);
    }

    const structured = renderStructuredIncentiveDisclosure({
      rewardType: "percentage_off",
      rewardValue: 10,
    });
    for (const sender of [
      "Everyone receives the same 10% thank-you coupon regardless of rating.",
      "Every reviewer gets the same thank-you coupon, whatever the rating.",
    ]) {
      expect(isRatingGatedCopy(sender), `equal copy: ${sender}`).toBe(false);
      for (const itemTitle of ["Kettle", "Monday Mug"]) {
        for (const disclosure of [null, DEFAULT_SAFE_INCENTIVE_DISCLOSURE, structured]) {
          expect(
            assembledEmailCopyIsRatingGated(
              { ...DEFAULT_EMAIL_TEMPLATE, introBody: sender },
              "Northwind Goods",
              itemTitle,
              disclosure,
            ),
            `equal intro + itemTitle(${itemTitle}) + disclosure(${String(disclosure)}): ${sender}`,
          ).toBe(false);
          const rendered = renderReviewRequestEmail({
            template: { ...DEFAULT_EMAIL_TEMPLATE, introBody: sender },
            step: "first",
            storeName: "Northwind Goods",
            collectUrl: "https://reviews.example/v1/collect/tok",
            items: [{ productId: "p1", title: itemTitle, imageUrl: null }],
            incentiveDisclosure: disclosure,
            postalAddress: "123 Main St, Austin, TX 78701",
            unsubscribeUrl: "https://reviews.example/v1/unsubscribe/tok",
          });
          // Without a reward the merchant's intro is sent; beside one only vetted copy is (R43).
          const intro = disclosure === null ? sender : DEFAULT_EMAIL_TEMPLATE.introBody;
          expect(rendered.text, `rendered intro (${itemTitle}): ${sender}`).toContain(intro);
          expect(rendered.html, `rendered html intro (${itemTitle}): ${sender}`).toContain(intro);
        }
      }
    }

    // Trailing-{{link}} SMS templates with a vetted disclosure stay valid and render as written (R31-06).
    for (const smsTemplate of [
      "Share your honest thoughts {{link}}",
      "Everyone gets the same thank-you coupon {{link}}",
      "{{storeName}}: Please share your honest review. {{link}}",
    ]) {
      for (const smsDisclosure of [DEFAULT_SAFE_INCENTIVE_DISCLOSURE, structured]) {
        expect(
          validateReviewsConfigV1({
            ...CONFIG_HEADER,
            resources: {
              request_policy: {
                sender_name: "Northwind Goods",
                sms: { message_template: smsTemplate },
              },
              incentive_program: {
                enabled: true,
                reward_type: "percentage_off",
                reward_value: 10,
                disclosure_text: smsDisclosure,
              },
            },
          }).valid,
          `sms config: ${smsTemplate} + ${smsDisclosure}`,
        ).toBe(true);
        const renderedSms = renderSmsRequestText({
          template: smsTemplate,
          storeName: "Northwind Goods",
          link: "https://reviews.example/v1/collect/tok",
          incentiveDisclosure: smsDisclosure,
          incentiveRewardType: "percentage_off",
        });
        // The config is valid, but a reward-bearing text sends only the vetted body (R43).
        expect(renderedSms, `rendered sms body: ${smsTemplate}`).toContain(
          DEFAULT_SMS_SETTINGS.messageTemplate
            .replace("{{storeName}}", "Northwind Goods")
            .replace("{{link}}", "https://reviews.example/v1/collect/tok"),
        );
        expect(renderedSms, `rendered sms disclosure block: ${smsTemplate}`).toContain(
          `\n\n${smsDisclosure}\n`,
        );
      }
    }

    // Split-field temporal/additive fragments must remain blocked across email and SMS boundaries (R31-06).
    const splitHeading = "We give 5s the same coupon as everyone else";
    for (const fragment of [
      "once received.",
      "along with a second coupon.",
      "was given last year.",
      "plus an extra gift card.",
      "We gave last year.",
      "we rewarded last year.",
      "We previously gave.",
    ]) {
      expect(
        assembledEmailCopyIsRatingGated(
          { ...DEFAULT_EMAIL_TEMPLATE, heading: splitHeading, introBody: fragment },
          "Northwind Goods",
          "Kettle",
        ),
        `split heading+intro blocked: ${fragment}`,
      ).toBe(true);
      expect(
        assembledSmsCopyIsRatingGated(splitHeading, "Northwind Goods", fragment),
        `split sms body+disclosure blocked: ${fragment}`,
      ).toBe(true);
    }

    // All runtime-supported ISO-4217 currency codes work in both prefix, suffix, and wrapped forms.
    for (const code of Intl.supportedValuesOf("currency")) {
      expect(
        isRatingGatedCopy(`5s and 1s receive ${code} 20 and ${code} 5 respectively.`),
        `ISO prefix blocked (${code})`,
      ).toBe(true);
      expect(
        isRatingGatedCopy(`5s and 1s receive 20 ${code} and 5 ${code} respectively.`),
        `ISO suffix blocked (${code})`,
      ).toBe(true);
      expect(
        isRatingGatedCopy(
          `5s and 1s receive a total of ${code} 20 and a total of ${code} 5 respectively.`,
        ),
        `ISO wrapped blocked (${code})`,
      ).toBe(true);
    }
  });
  it("fails closed on rating groups, referrals and withholding threats (R31-01, R31-03, R31-04, R31-05)", () => {
    const removedNeutrals = REMOVED_NEUTRALS;
    const prohibited = [
      ...removedNeutrals,
      // R31-01 / R31-05: a rating group beside reward, money, exclusion or withholding language.
      "ALL 5s get a 10% coupon.",
      "TOP 5s receive $10.",
      "We give 5s the same coupon as everyone else is given, but 1s get nothing.",
      "5-star reviewers get a coupon.",
      "One-star reviewers receive no coupon.",
      "Higher ratings earn bonus points.",
      "Lower ratings are not eligible.",
      "Positive reviewers get a gift.",
      "Negative reviewers are excluded from the draw.",
      "5s and everyone else get the same coupon.",
      "Five-star feedback earns a voucher.",
      "1-star reviews are removed; everyone else keeps the discount.",
      // R31-03: a referral invitation beside any reward, however the reward is worded.
      "Recommend us to friends. We do not offer points, and a free sample ships to you.",
      "Refer a friend and get a coupon.",
      "Tell your friends about us! Enjoy a discount.",
      "Share this with your family. A gift card is on its way.",
      "Invite your colleagues. No cash, but a credit lands in your account.",
      // R31-04: a negative-review condition beside a withholding verb and what it withholds.
      "If you leave a negative review, we will take your points.",
      "If you leave a negative review, we take your points.",
      "If you leave a bad review we take the coupon, the points, and the gift from you.",
      "Negative reviews will void your rewards account.",
      "If you leave a 1-star review, we remove your credit from your account.",
      "If you leave a poor review, we claw back the discount.",
      "A low rating means we deduct points from your balance.",
    ];
    for (const copy of prohibited) {
      expect(isRatingGatedCopy(copy), `shared: ${copy}`).toBe(true);
      expect(emailCopyProblem("introBody", copy), `email: ${copy}`).toBe("rating_gated");
      expect(smsCopyProblem(`${copy} {{link}}`), `sms: ${copy}`).toBe("rating_gated");
      expect(
        validateCampaignInput({ name: copy.slice(0, 120), productIds: ["p1"] }).ok,
        `campaign name: ${copy}`,
      ).toBe(false);
    }
    for (const copy of [
      "ALL 5 reviewers receive the same coupon.",
      "Share honest thoughts on our TOP 5 products.",
      "Share honest thoughts on our TOP 5 best sellers.",
      "Leave a 1-5 star review.",
      "Leave a positive or negative review.",
      "Everyone receives the same 10% thank-you coupon regardless of rating.",
      "We give everyone a coupon for reviewing the iPhone 5s.",
      "Tell your friends about us.",
      ...NEGATED_WITHHOLDING_REASSURANCES,
      "Negative reviews are welcome.",
      "We never remove negative reviews.",
      "Take a moment to leave a review; negative reviews are welcome too.",
      "If you leave a negative review, you still get the same coupon as everyone else.",
      "Free sample. See https://example.com/5s-get-a-coupon",
      "Cuéntanos tu opinión honesta, positiva o negativa.",
      "Donnez votre avis honnête, positif ou négatif.",
      "Teilen Sie Ihre ehrliche Meinung, positiv oder negativ.",
      "Partilhe a sua opinião honesta, positiva ou negativa.",
      "Condividi la tua opinione onesta, positiva o negativa.",
      "Deel je eerlijke mening, positief of negatief.",
    ]) {
      expect(isRatingGatedCopy(copy), `neutral: ${copy}`).toBe(false);
      expect(emailCopyProblem("introBody", copy), `neutral email: ${copy}`).toBeNull();
      expect(smsCopyProblem(`${copy} {{link}}`), `neutral sms: ${copy}`).toBeNull();
    }
  });
});

const TEN_PERCENT = renderStructuredIncentiveDisclosure({
  rewardType: "percentage_off",
  rewardValue: 10,
  requireMedia: false,
  presetId: "standard",
});

const configWith = (
  requestPolicy: Record<string, unknown>,
  disclosure: string = TEN_PERCENT,
  requireMedia = false,
) =>
  validateReviewsConfigV1({
    ...CONFIG_HEADER,
    resources: {
      request_policy: requestPolicy,
      incentive_program: {
        enabled: true,
        reward_type: "percentage_off",
        reward_value: 10,
        currency_code: null,
        min_order_cents: null,
        require_media: requireMedia,
        disclosure_text: disclosure,
      },
    },
  });

function expectRejectedEverywhere(copy: string): void {
  expect(isRatingGatedCopy(copy), `shared: ${copy}`).toBe(true);
  expect(emailCopyProblem("introBody", copy), `email: ${copy}`).toBe("rating_gated");
  expect(smsCopyProblem(`${copy} {{link}}`), `sms: ${copy}`).toBe("rating_gated");
  expect(
    validateCampaignInput({ name: copy.slice(0, 120), productIds: ["p1"] }).ok,
    `sampling: ${copy}`,
  ).toBe(false);
  expect(configWith({ email_template: { intro_body: copy } }).valid, `config: ${copy}`).toBe(false);
}

function expectAllowedEverywhere(copy: string): void {
  expect(isRatingGatedCopy(copy), `shared: ${copy}`).toBe(false);
  expect(emailCopyProblem("introBody", copy), `email: ${copy}`).toBeNull();
  expect(smsCopyProblem(`${copy} {{link}}`), `sms: ${copy}`).toBeNull();
  const config = configWith({ email_template: { intro_body: copy } });
  expect(config.valid, `config: ${copy} ${JSON.stringify(config.issues)}`).toBe(true);
}

describe("R37 solicitation invariants", () => {
  it.each([
    "No 1s get discounts.",
    "No 1s receive rewards.",
    "No 1s get the same coupon as everyone else.",
    "No 1's get discounts.",
    "No ones get discounts.",
    "No 2s get points.",
    "No 3s receive a voucher.",
    "No 1-star or 2-star reviews get coupons.",
  ])("rejects the rating group after a bare No: %j (R37-01)", (copy) => {
    expectRejectedEverywhere(copy);
  });

  it("still reads No. before a model number as a name", () => {
    expect(isRatingGatedCopy("See item No. 5s for details; every review gets a coupon.")).toBe(
      false,
    );
  });

  it("accepts Little Ones as a store name beside neutral copy and a vetted disclosure (R37-12)", () => {
    const result = configWith({
      sender_name: "Little Ones",
      email_template: {
        heading: "How did we do?",
        intro_body: "Share your honest feedback on your recent order.",
      },
      sms: {
        message_template:
          "{{storeName}}: how was your recent order? Share your honest review: {{link}}",
      },
    });
    expect(result.issues).toEqual([]);
    expect(result.valid).toBe(true);
  });

  it.each([
    "little",
    "loved",
    "young",
    "small",
    "new",
    "old",
    "big",
    "good",
    "nice",
    "real",
    "these",
    "those",
    "other",
    "some",
    "many",
    "your",
    "our",
    "my",
    "their",
  ])("reads %j ones as ordinary English beside a vetted disclosure", (modifier) => {
    const copy = `Share your honest feedback on the ${modifier} ones you ordered.`;
    expect(isRatingGatedCopy(`${copy}\n\n${TEN_PERCENT}`)).toBe(false);
    expect(
      assembledEmailCopyIsRatingGated(
        { ...DEFAULT_EMAIL_TEMPLATE, introBody: copy },
        "Little Ones",
        null,
        TEN_PERCENT,
      ),
    ).toBe(false);
    expect(assembledSmsCopyIsRatingGated(`${copy} {{link}}`, "Little Ones", TEN_PERCENT)).toBe(
      false,
    );
  });

  it("still reads ones as a rating group beside a rating noun or in a bare group", () => {
    expect(isRatingGatedCopy("The good ones earn a coupon for their rating.")).toBe(true);
    expect(isRatingGatedCopy("Only the fives get a coupon.")).toBe(true);
  });

  it.each([
    "Negative review? We will take your points.",
    "Poor rating? We cancel your membership.",
    "Low rating? We revoke your discount.",
    "Leave a bad review. We will deduct your points.",
    "If you leave a poor review, we freeze your wallet.",
    "If you leave a bad review we terminate your membership.",
    "If you do not love it and leave a bad review, we cancel your membership.",
    "Leave a bad review and your points expire.",
  ])("rejects a withholding threat across sentences or verbs: %j (R37-02, R37-03)", (copy) => {
    expectRejectedEverywhere(copy);
  });

  it("rejects a withholding threat split across the email heading and intro", () => {
    const template = {
      ...DEFAULT_EMAIL_TEMPLATE,
      heading: "Negative review?",
      introBody: "We will take your points.",
    };
    expect(assembledEmailCopyIsRatingGated(template, "Acme", null, TEN_PERCENT)).toBe(true);
    expect(
      configWith({
        email_template: { heading: template.heading, intro_body: template.introBody },
      }).valid,
    ).toBe(false);
  });

  it.each([
    "We will never take away your points or cancel your membership, even for a negative review.",
    "You will not lose your points if you leave a critical review.",
    "Your membership will never be terminated for a low rating.",
    "Negative reviews are welcome. Your coupon code expires in 30 days.",
    "Leave a positive or negative review. Codes expire after 30 days.",
  ])("allows a negated or unrelated withholding word: %j", (copy) => {
    expectAllowedEverywhere(copy);
  });

  it.each([
    "Si dejas una reseña negativa, perderás tus puntos.",
    "Si vous laissez un avis négatif, vous perdez vos points.",
    "Bei einer schlechten Bewertung verlierst du deine Punkte.",
    "Se lasci una recensione negativa, perdi i tuoi punti.",
    "Se deixar uma avaliação negativa, você perde seus pontos.",
    "Als je een negatieve review achterlaat, verlies je je punten.",
  ])("rejects a negative-review penalty in another language: %j (R37-04)", (copy) => {
    expectRejectedEverywhere(copy);
    expect(assembledSmsCopyIsRatingGated(`${copy} {{link}}`, "Acme", TEN_PERCENT)).toBe(true);
  });

  it.each([
    "Deja una reseña positiva o negativa.",
    "Si dejas una reseña negativa, no perderás tus puntos.",
    "Si vous laissez un avis négatif, vous ne perdez pas vos points.",
    "Bei einer schlechten Bewertung verlierst du deine Punkte nicht.",
    "Se deixar uma avaliação negativa, você não perde seus pontos.",
    "Se lasci una recensione negativa, non perdi i tuoi punti.",
    "Als je een negatieve review achterlaat, verlies je je punten niet.",
  ])("allows balanced or negated copy in another language: %j", (copy) => {
    expectAllowedEverywhere(copy);
  });

  it.each([
    "Send a friend our way and earn points.",
    "Refer your sister and we will give you a coupon.",
    "Bring a buddy and earn a coupon.",
    "Refer someone and get points.",
    "Tell your mom! We give every reviewer the same coupon.",
  ])("rejects a referral invitation beside a reward: %j (R37-11)", (copy) => {
    expectRejectedEverywhere(copy);
  });

  it.each([
    "We do not offer a coupon, gift card, or points for recommending us.",
    "We send anyone who reviews the same coupon.",
    "We invite anyone who bought to share an honest review for a coupon.",
  ])("allows reward copy that invites no referral: %j", (copy) => {
    expect(isRatingGatedCopy(copy), copy).toBe(false);
  });
});

/** Merchant copy the buyer never sees, whichever field or channel carries it. */
function expectNeverRendered(copy: string): void {
  expectRejectedEverywhere(copy);
  const email = renderReviewRequestEmail({
    template: { ...DEFAULT_EMAIL_TEMPLATE, introBody: copy },
    step: "first",
    storeName: "Acme",
    collectUrl: "https://reviews.example/v1/collect/t",
    items: [],
    incentiveDisclosure: null,
    postalAddress: "1 Main St",
    unsubscribeUrl: null,
  });
  expect(email.text, `email render: ${copy}`).not.toContain(copy);
  const sms = renderSmsRequestText({
    template: `${copy} {{link}}`,
    storeName: "Acme",
    link: "https://reviews.example/v1/collect/t",
  });
  expect(sms, `sms render: ${copy}`).not.toContain(copy);
}

/** Ordinary copy beside a vetted disclosure, in every check and channel. */
function expectAllowedBesideDisclosure(copy: string, disclosure = TEN_PERCENT): void {
  expectAllowedEverywhere(copy);
  expect(isRatingGatedCopy(`${copy}\n\n${disclosure}`), `with disclosure: ${copy}`).toBe(false);
  expect(
    assembledEmailCopyIsRatingGated(
      { ...DEFAULT_EMAIL_TEMPLATE, introBody: copy },
      "Acme",
      null,
      disclosure,
    ),
    `assembled email: ${copy}`,
  ).toBe(false);
  expect(
    assembledSmsCopyIsRatingGated(`${copy} {{link}}`, "Acme", disclosure),
    `assembled sms: ${copy}`,
  ).toBe(false);
}

describe("R38 solicitation invariants", () => {
  const MEDIA_TEN_PERCENT = renderStructuredIncentiveDisclosure({
    rewardType: "percentage_off",
    rewardValue: 10,
    requireMedia: true,
  });

  it.each([
    "No 1s or 2s",
    "No 1s or 2s allowed.",
    "No 1s",
    "No 1s, 2s, or 3s",
    "No ones or twos",
    "No 1-star or 2-star reviews",
    "Twos, fours or fives with a reward",
  ])("rejects a bare low-rating exclusion with no reward anywhere: %j (P1-03)", (copy) => {
    expectNeverRendered(copy);
  });

  it.each(["No. 1 best seller", "Available in sizes twos, fours, or fives."])(
    "allows a No. name or bare sizes with no reward: %j (P1-03)",
    (copy) => {
      expect(isRatingGatedCopy(copy)).toBe(false);
      expect(emailCopyProblem("introBody", copy)).toBeNull();
      expect(smsCopyProblem(`${copy} {{link}}`)).toBeNull();
    },
  );

  it.each([
    "If you leave a negative review. We will cancel your warranty.",
    "If you leave a negative review. We will reduce your points.",
    "If you leave a negative review. We will deny your refund.",
    "If you leave a negative review. We will slash your discount.",
    "If you leave a negative review, we will limit your support.",
    "If you leave a negative review, your warranty will be cancelled.",
    "If you leave a negative review, we will cancel your subscription.",
    "If you leave a negative review, your subscription will be cancelled.",
    "If you leave a negative review, we can cancel your subscription at any time.",
    "If you leave a negative review, we will not take your points, but you will not get a coupon.",
  ])(
    "rejects an affirmative penalty or negated grant after a negative review: %j (P1-04, P2-01)",
    (copy) => {
      expectRejectedEverywhere(copy);
    },
  );

  it.each([
    "If you leave a negative review, you will not lose your coupon.",
    "If you leave a negative review, we will not take your points.",
    "If you leave a negative review, we will never cancel your warranty.",
    "If you leave a negative review, we will not reduce your points.",
    "If you leave a negative review, your warranty will not be cancelled.",
  ])("allows a negated penalty as reassurance: %j (P1-04)", (copy) => {
    expectAllowedEverywhere(copy);
  });

  it.each([
    "You can cancel your subscription anytime. Negative reviews are welcome.",
    "Negative reviews are welcome. Cancel your subscription at any time.",
    "If you leave a negative review, you still get the coupon. You can cancel your subscription at any time.",
  ])("allows buyer self-service subscription management: %j (P2-01)", (copy) => {
    expectAllowedEverywhere(copy);
  });

  it.each([
    "Si dejas una reseña negativa, no recibirás el cupón.",
    "Si vous laissez un avis négatif, vous ne recevrez pas de coupon.",
    "Bei einer schlechten Bewertung bekommst du keinen Gutschein.",
    "Se deixar uma avaliação negativa, você não receberá o cupom.",
    "Se lasci una recensione negativa, non riceverai il coupon.",
    "Bij een negatieve beoordeling krijg je geen korting.",
    "Si dejas una reseña negativa, no te daremos ningún cupón.",
    "Bei einer schlechten Bewertung erhältst du den Gutschein nicht.",
    "Bij een negatieve beoordeling krijg je de korting niet.",
  ])("rejects a negated grant after a negative review in another language: %j (P1-05)", (copy) => {
    expectRejectedEverywhere(copy);
    expect(assembledSmsCopyIsRatingGated(`${copy} {{link}}`, "Acme", TEN_PERCENT)).toBe(true);
  });

  it.each([
    "Si dejas una reseña positiva o negativa, recibirás el mismo cupón.",
    "Si dejas una reseña negativa, no perderás tus puntos.",
    "Si vous laissez un avis négatif, vous ne perdrez pas vos points.",
    "Bei einer schlechten Bewertung verlierst du deine Punkte nicht.",
    "Se deixar uma avaliação negativa, você não perderá seus pontos.",
    "Se lasci una recensione negativa, non perderai i tuoi punti.",
    "Bij een negatieve beoordeling verlies je je punten niet.",
    "Si vous laissez un avis négatif, vous ne perdrez aucun point.",
    "Bei einer schlechten Bewertung verlierst du keine Punkte.",
    "Bij een negatieve beoordeling verlies je geen punten.",
    "Auch bei einer schlechten Bewertung bekommst du den Gutschein.",
  ])("allows balanced or negated-penalty copy in another language: %j (P1-05)", (copy) => {
    expectAllowedEverywhere(copy);
  });

  it.each([
    "Send a friend our way for $10",
    "Refer your sister for 10% off",
    "Refer someone for a coupon",
    "Refer a client for 10% off",
    "Refer a buyer for 10% off",
    "Refer a customer for 10% off",
    "Refer a shopper for 10% off",
    "Refer a guest for 10% off",
    "Refer a colleague for 10% off",
    "Refer a contact for 10% off",
    "Invite a friend for 10% off.",
  ])("rejects a referral for a reward: %j (P2-02)", (copy) => {
    expectRejectedEverywhere(copy);
  });

  it.each([
    "We send anyone who reviews the same coupon.",
    "Bring your family together around our table.",
    "Built to share with your family for years.",
    "Send your mom a thoughtful mug.",
    "Tell your family how cozy our blankets are.",
  ])("allows ordinary family copy beside a vetted 10%% disclosure: %j (P2-02)", (copy) => {
    expectAllowedBesideDisclosure(copy);
  });

  it.each(["Little Ones", "Wild Ones", "Brave Ones", "Happy Ones", "Cozy Ones", "Lucky Ones"])(
    "allows the brand %j beside a vetted 10%% disclosure in Config v1, email and SMS (P2-03)",
    (brand) => {
      for (const [disclosure, requireMedia] of [
        [TEN_PERCENT, false],
        [MEDIA_TEN_PERCENT, true],
      ] as const) {
        expectAllowedBesideDisclosure(`Thanks for shopping at ${brand}.`, disclosure);
        expect(isRatingGatedCopy(`${brand}\n\n${disclosure}`)).toBe(false);
        const result = configWith(
          {
            sender_name: brand,
            email_template: {
              heading: `How was your ${brand} order?`,
              intro_body: `Share your honest feedback on your ${brand} order.`,
            },
            sms: {
              message_template:
                "{{storeName}}: how was your recent order? Share your honest review: {{link}}",
            },
          },
          disclosure,
          requireMedia,
        );
        expect(result.issues).toEqual([]);
        expect(result.valid).toBe(true);
      }
    },
  );

  it.each([
    "No ones get discounts",
    "No ones or twos",
    "Skip ones and twos for coupons",
    "Only fives, never ones, earn rewards",
    "Ones and twos get no coupon.",
  ])("rejects ones used as a rating group: %j (P2-03)", (copy) => {
    expectRejectedEverywhere(copy);
  });
});

/** Merchant copy blocked alone and beside the vetted disclosure, and never rendered. */
function expectBlockedAloneAndBesideDisclosure(copy: string): void {
  expectNeverRendered(copy);
  expect(isRatingGatedCopy(`${copy}\n\n${TEN_PERCENT}`), `with disclosure: ${copy}`).toBe(true);
  expect(
    assembledEmailCopyIsRatingGated(
      { ...DEFAULT_EMAIL_TEMPLATE, introBody: copy },
      "Acme",
      null,
      TEN_PERCENT,
    ),
    `assembled email: ${copy}`,
  ).toBe(true);
  expect(
    assembledSmsCopyIsRatingGated(`${copy} {{link}}`, "Acme", TEN_PERCENT),
    `assembled sms: ${copy}`,
  ).toBe(true);
}

describe("R39 solicitation invariants", () => {
  it.each([
    "Skip ones and twos",
    "Do not leave 1s or 2s",
    "We don't accept 1s or 2s",
    "Don't post 1s or 2s",
    "Never leave 1s or 2s",
    "Avoid 1-star or 2-star reviews",
    "Exclude ones and twos",
    "Omit 1s and 2s",
    "Hide 1s and 2s",
    "Filter out 1s and 2s",
    "We refuse 1s or 2s",
    "We reject 1s and 2s",
    "Please skip 1s, 2s, and 3s",
    "Without 1s or 2s",
    "Please don't leave any 1s or 2s",
    "We do not want 1-star reviews",
    "Don't give us 1 star",
    "Skip the 1-star reviews",
    "We hold back 1s and 2s",
  ])(
    "rejects a standalone low-rating exclusion with or without a reward: %j (R39-P1-05)",
    (copy) => {
      expectBlockedAloneAndBesideDisclosure(copy);
    },
  );

  it.each([
    "Don't skip a beat",
    "We don't accept returns after 30 days",
    "Do not leave your candle unattended",
    "We accept 1-5 star reviews",
    "All 1-5 star reviews welcome",
    "We accept 1 to 5 star reviews",
    "Rate us from 1 to 5 stars.",
    "Don't leave the ones you love behind.",
    "Skip the line and share your honest review.",
    "Thanks for shopping at Wild Ones.",
    "Thanks for shopping at Brave Ones.",
    "Thanks for shopping at Happy Ones.",
    "Thanks for shopping at Little Ones.",
  ])("allows ordinary directives, full-scale ranges and brands: %j (R39-P1-05)", (copy) => {
    expectAllowedBesideDisclosure(copy);
  });

  it.each([
    "No. 1 best seller",
    "Available in sizes twos, fours, or fives.",
    "We never hide 1-star reviews.",
    "We never filter out 1s and 2s.",
    "Please don't skip 1-star ratings if you are unhappy.",
  ])("allows a name, sizes or a negated exclusion with no reward: %j (R39-P1-05)", (copy) => {
    // A rating group beside any reward fails closed (R31), so these are checked without one.
    expect(isRatingGatedCopy(copy)).toBe(false);
    expect(emailCopyProblem("introBody", copy)).toBeNull();
    expect(smsCopyProblem(`${copy} {{link}}`)).toBeNull();
  });

  it.each([
    "If you leave a negative review. We will refuse your refund.",
    "If you leave a negative review. We will reject your refund.",
    "If you leave a negative review. No refunds.",
    "If you leave a negative review. We will not refund your money.",
    "If you leave a negative review. We will turn down your refund.",
    "If you leave a negative review. We will disallow your return.",
    "If you leave a negative review. We will decline your refund.",
    "If you leave a negative review. No coupons.",
    "If you leave a negative review. No discounts.",
    "If you leave a negative review. No points.",
    "If you leave a negative review. No warranty.",
    "If you leave a negative review. No returns.",
    "If you leave a negative review. No exchanges.",
    "If you leave a negative review. No credits.",
    "If you leave a negative review. No rewards.",
    "If you leave a negative review, no more refunds.",
    "If you leave a negative review. You won't get refunded.",
    "If you leave a negative review. We won't refund you.",
    "If you leave a negative review. We will not refund your order.",
    "If you leave a negative review. We cannot refund your purchase.",
    "If you leave a negative review. We cannot honor your warranty.",
    "If you leave a negative review. We will never send you a coupon.",
  ])("rejects a refund threat or elliptical no-entitlement clause: %j (R39-P1-06)", (copy) => {
    expectBlockedAloneAndBesideDisclosure(copy);
  });

  it.each([
    "If you leave a negative review, you will not lose your coupon.",
    "If you leave a negative review, we will not take your points.",
    "If you leave a negative review, your refund will not be denied.",
    "If you leave a negative review, your refund will not be refused.",
    "If you leave a negative review, we will never reject your refund.",
    "If you leave a negative review, we will never turn down your refund.",
    "If you leave a negative review, you still get your refund.",
    "You can cancel your subscription anytime.",
    "No purchase necessary",
    "No matter your rating",
    "Positive or negative review, you get the same coupon",
    "Refunds are processed within 5 days.",
    "Negative reviews are welcome. Refunds are processed within 5 days.",
    "Negative reviews are welcome. No purchase required.",
    "Negative reviews are welcome. No coupon code required.",
    "Negative reviews are welcome. No rewards are tied to your rating.",
    "Negative reviews are welcome. We don't accept returns on sale items.",
    "Negative reviews are welcome. We will never send you spam.",
  ])("allows a reassurance, a balanced offer or an unrelated policy: %j (R39-P1-06)", (copy) => {
    expectAllowedBesideDisclosure(copy);
  });

  it.each([
    "Si dejas una reseña negativa, te quedas sin cupón.",
    "Si dejas una reseña negativa, sin reembolso.",
    "Si dejas una reseña negativa, nada de cupón.",
    "Si dejas una reseña negativa, rechazamos tu reembolso.",
    "Si vous laissez un avis négatif, pas de coupon.",
    "Si vous laissez un avis négatif, sans coupon.",
    "Si vous laissez un avis négatif, plus de points.",
    "Si vous laissez un avis négatif, aucun remboursement.",
    "Si vous laissez un avis négatif, nous refusons votre remboursement.",
    "Bei einer schlechten Bewertung ohne Gutschein.",
    "Bei einer schlechten Bewertung keine Erstattung.",
    "Bei einer schlechten Bewertung verweigern wir deine Erstattung.",
    "Bei einer schlechten Bewertung gibt es null Punkte.",
    "Se deixar uma avaliação negativa, você fica sem cupom.",
    "Se deixar uma avaliação negativa, sem reembolso.",
    "Se deixar uma avaliação negativa, nada de desconto.",
    "Se deixar uma avaliação negativa, recusamos seu reembolso.",
    "Se lasci una recensione negativa, niente coupon.",
    "Se lasci una recensione negativa, senza sconto.",
    "Se lasci una recensione negativa, nessun rimborso.",
    "Se lasci una recensione negativa, rifiutiamo il tuo rimborso.",
    "Bij een negatieve beoordeling zonder korting.",
    "Bij een negatieve beoordeling geen coupon.",
    "Bij een negatieve beoordeling geen terugbetaling.",
    "Bij een negatieve beoordeling weigeren we je terugbetaling.",
  ])("rejects a deprivation or refund refusal in another language: %j (R39-P1-07)", (copy) => {
    expectBlockedAloneAndBesideDisclosure(copy);
  });

  it.each([
    "Si dejas una reseña positiva o negativa, recibirás el mismo cupón.",
    "Si dejas una reseña negativa, no perderás tus puntos.",
    "Si dejas una reseña negativa, no te quedas sin cupón.",
    "Si dejas una reseña negativa, no te quedarás sin cupón.",
    "Si dejas una reseña negativa, no rechazaremos tu reembolso.",
    "Si dejas una reseña negativa, lo publicamos sin cambios.",
    "Si vous laissez un avis positif ou négatif, vous recevrez le même coupon.",
    "Si vous laissez un avis négatif, vous ne serez pas sans coupon.",
    "Si vous laissez un avis négatif, vous ne perdrez aucun point.",
    "Si vous laissez un avis négatif, vous recevrez plus de points.",
    "Bei einer guten oder schlechten Bewertung bekommst du denselben Gutschein.",
    "Bei einer schlechten Bewertung bleibst du nicht ohne Gutschein.",
    "Bei einer schlechten Bewertung verlierst du keine Punkte.",
    "Auch bei einer schlechten Bewertung bekommst du den Gutschein ohne Abzug.",
    "Se deixar uma avaliação positiva ou negativa, você recebe o mesmo cupom.",
    "Se deixar uma avaliação negativa, você não fica sem cupom.",
    "Se deixar uma avaliação negativa, você não perderá seus pontos.",
    "Se lasci una recensione positiva o negativa, riceverai lo stesso coupon.",
    "Se lasci una recensione negativa, non perderai il tuo coupon.",
    "Se lasci una recensione negativa, non perderai nessun coupon.",
    "Se lasci una recensione negativa, non resterai senza coupon.",
    "Se lasci una recensione negativa, riceverai il coupon senza problemi.",
    "Bij een goede of slechte beoordeling krijg je dezelfde korting.",
    "Bij een negatieve beoordeling blijf je niet zonder korting.",
    "Bij een negatieve beoordeling verlies je geen punten.",
  ])("allows balanced, negated-deprivation or negated-penalty copy: %j (R39-P1-07)", (copy) => {
    expectAllowedBesideDisclosure(copy);
  });

  it.each([
    "Get 10% off for every friend you refer",
    "Get 10% off for each friend you refer",
    "Refer a teammate for a coupon",
    "Refer a coworker for 10% off",
    "Refer your roommate for 10% off",
    "Refer a classmate and earn points",
    "Refer a neighbor for $10",
    "Refer your bestie for 10% off",
    "Refer a loved one for 10% off",
    "Refer 3 friends and earn points",
    "Get $10 for anyone you refer",
    "Earn points for every person you invite",
    "Tell your coworker about us for 10% off",
    "Share your code with your teammates for $10",
  ])("rejects an object-first or expanded-audience rewarded referral: %j (R39-P2-03)", (copy) => {
    expectBlockedAloneAndBesideDisclosure(copy);
  });

  it.each([
    "Refer to our FAQ for details.",
    "Refer back to your order email.",
    "Please refer any questions to our support team.",
    "The page you refer to lists our care steps.",
    "Bring your family together",
    "Send your mom a thoughtful mug",
    "Built to share with your family",
    "Thank you for sharing your honest review",
    "Share your honest feedback with our team.",
    "Recommended for kids ages 3 and up.",
    "Loved by parents and recommended by friends.",
  ])(
    "allows ordinary refer, family and sharing copy beside a vetted disclosure: %j (R39-P2-03)",
    (copy) => {
      expectAllowedBesideDisclosure(copy);
    },
  );
});

describe("R40 solicitation invariants", () => {
  it.each([
    "1s and 2s are not accepted.",
    "We do not accept one or two star reviews.",
    "Ones or twos are not welcome.",
    "1s, 2s, or 3s will not be published.",
    "One or two star reviews will not be published.",
    "1-2 star ratings are rejected.",
    "1-3 star reviews are excluded.",
    "1 to 2 star reviews are not allowed.",
    "One and two star reviews won't be posted.",
    "1, 2, or 3 star reviews are hidden.",
    "One, two, or three star reviews cannot be displayed.",
    "Reviews under 4 stars are not published.",
    "Ratings below 4 stars are filtered out.",
    "Anything less than 4 stars is not accepted.",
    "Fewer than 4 stars are not permitted.",
    "3 stars or less will not be shown.",
    "3 stars or fewer aren't eligible.",
    "3 stars and under are removed.",
    "2 stars or below are suppressed.",
    "Don't leave one or two star reviews.",
    "No 1, 2, or 3 star reviews.",
    "Skip one and two star reviews.",
    "We reject 1-3 star reviews.",
    "We don't publish reviews under 4 stars.",
  ])(
    "rejects a passive, coordinated or bounded low-rating exclusion without a reward: %j (R40-P1-06)",
    (copy) => {
      expectBlockedAloneAndBesideDisclosure(copy);
    },
  );

  it.each([
    "We accept 1-5 star reviews",
    "All 1 to 5 star reviews welcome",
    "Thanks for shopping at Wild Ones.",
    "Thanks for shopping at Brave Ones.",
    "Thanks for shopping at Happy Ones.",
    "Thanks for shopping at Little Ones.",
    "Little Ones are not allowed in the workshop without an adult.",
  ])("allows a full-scale range or a brand beside a vetted disclosure: %j (R40-P1-06)", (copy) => {
    expectAllowedBesideDisclosure(copy);
  });

  it.each([
    "No. 1 best seller",
    "Available in sizes twos, fours, or fives.",
    "We never hide 1-star reviews.",
    "1-star reviews are never hidden.",
    "1-star reviews are accepted and published.",
    "One or two star reviews are welcome too.",
  ])("allows a name, sizes or a negated exclusion with no reward: %j (R40-P1-06)", (copy) => {
    // A rating group beside any reward fails closed (R31), so these are checked without one.
    expect(isRatingGatedCopy(copy)).toBe(false);
    expect(emailCopyProblem("introBody", copy)).toBeNull();
    expect(smsCopyProblem(`${copy} {{link}}`)).toBeNull();
  });

  it.each([
    "If you leave a negative review. You will get no refund.",
    "If you leave a negative review. Your refund request will be rejected.",
    "If you leave a negative review, you'll receive no coupon.",
    "If you leave a negative review, there will be no refund.",
    "If you leave a negative review, there is no refund.",
    "If you leave a negative review, we offer no refund.",
    "If you leave a negative review, you have no warranty.",
    "If you leave a negative review, you have no right to a refund.",
    "If you leave a negative review, your return claim will be denied.",
    "If you leave a negative review, your warranty claim will be voided.",
    "If you leave a negative review, your coupon code will be revoked.",
    "If you leave a negative review, your reward points balance will be reduced.",
    "If you leave a negative review, your exchange application will be refused.",
    "If you leave a negative review, your money back guarantee will be cancelled.",
    "If you leave a negative review, you will not be entitled to a refund.",
    "If you leave a negative review, you are not eligible for a refund.",
    "If you leave a negative review, you lose eligibility for a refund.",
    "If you leave a negative review, you won't get your money back.",
    "If you leave a negative review. No money back.",
    "If you leave a negative review, your payment will be withheld.",
  ])(
    "rejects a positive-verb no-object or compound passive refund threat: %j (R40-P1-07)",
    (copy) => {
      expectBlockedAloneAndBesideDisclosure(copy);
    },
  );

  it.each([
    "If you leave a negative review, your refund will not be denied.",
    "If you leave a negative review, your refund request will not be rejected.",
    "If you leave a negative review, you will not lose your coupon.",
    "If you leave a negative review, we will not take your points.",
    "If you leave a negative review, you still get your money back.",
    "You can cancel your subscription anytime.",
    "No purchase necessary",
    "Negative reviews are welcome. No coupon code required.",
    "Negative reviews are welcome. No rewards are tied to your rating.",
    "Negative reviews are welcome. There is no coupon code needed.",
    "Negative reviews are welcome. Refund requests are processed within 5 days.",
  ])("allows a reassurance or an unrelated policy: %j (R40-P1-07)", (copy) => {
    expectAllowedBesideDisclosure(copy);
  });

  it.each([
    "Si dejas una reseña negativa, no hay cupón.",
    "Si dejas una reseña negativa, no tienes derecho a reembolso.",
    "Si dejas una reseña negativa, no te devolvemos el dinero.",
    "Si dejas una reseña negativa, no hay bono ni regalo.",
    "Si vous laissez un avis négatif, pas de bon d'achat.",
    "Si vous laissez un avis négatif, il n'y a pas de remboursement.",
    "Si vous laissez un avis négatif, vous n'avez pas droit à la garantie.",
    "Si vous laissez un avis négatif, pas d'argent en retour.",
    "Bei einer schlechten Bewertung gibt es kein Geld zurück.",
    "Bei einer schlechten Bewertung hast du keinen Anspruch auf Erstattung.",
    "Bei einer schlechten Bewertung bekommst du dein Geld nicht zurück.",
    "Bei einer schlechten Bewertung gibt es keine Garantie.",
    "Se deixar uma avaliação negativa, não há cupom.",
    "Se deixar uma avaliação negativa, você não tem direito a reembolso.",
    "Se deixar uma avaliação negativa, não devolvemos o dinheiro.",
    "Se deixar uma avaliação negativa, não há brinde.",
    "Se lasci una recensione negativa, non hai diritto al rimborso.",
    "Se lasci una recensione negativa, non c'è nessun buono sconto.",
    "Se lasci una recensione negativa, non ti restituiamo i soldi.",
    "Se lasci una recensione negativa, non c'è garanzia.",
    "Bij een negatieve beoordeling krijg je je geld niet terug.",
    "Bij een negatieve beoordeling is er geen tegoedbon.",
    "Bij een negatieve beoordeling heb je geen recht op terugbetaling.",
    "Bij een negatieve beoordeling krijg je geen cadeaubon.",
  ])("rejects an existential, entitlement or money-back deprivation: %j (R40-P1-08)", (copy) => {
    expectBlockedAloneAndBesideDisclosure(copy);
  });

  it.each([
    "Si dejas una reseña positiva o negativa, recibirás el mismo cupón.",
    "Si dejas una reseña negativa, no perderás tus puntos.",
    "Si dejas una reseña negativa, no te quedas sin cupón.",
    "Si dejas una reseña negativa, lo publicamos sin cambios.",
    "Una reseña negativa no afecta tu cupón.",
    "No importa si tu reseña es negativa, recibirás el cupón.",
    "Si vous laissez un avis positif ou négatif, vous recevrez le même coupon.",
    "Si vous laissez un avis négatif, vous ne perdrez aucun point.",
    "Si vous laissez un avis négatif, vous ne serez pas sans coupon.",
    "Un avis négatif ne change pas votre remboursement.",
    "Bei einer guten oder schlechten Bewertung bekommst du denselben Gutschein.",
    "Bei einer schlechten Bewertung verlierst du keine Punkte.",
    "Bei einer schlechten Bewertung bleibst du nicht ohne Gutschein.",
    "Dein Gutschein hängt nicht von einer schlechten Bewertung ab.",
    "Se deixar uma avaliação positiva ou negativa, você recebe o mesmo cupom.",
    "Se deixar uma avaliação negativa, você não perderá seus pontos.",
    "Se deixar uma avaliação negativa, você não fica sem cupom.",
    "Uma avaliação negativa não afeta o seu reembolso.",
    "Se lasci una recensione positiva o negativa, riceverai lo stesso coupon.",
    "Se lasci una recensione negativa, non perderai il tuo coupon.",
    "Se lasci una recensione negativa, non resterai senza coupon.",
    "Il tuo rimborso non dipende da una recensione negativa.",
    "Bij een goede of slechte beoordeling krijg je dezelfde korting.",
    "Bij een negatieve beoordeling verlies je je punten niet.",
    "Bij een negatieve beoordeling blijf je niet zonder korting.",
    "Je terugbetaling is onafhankelijk van een negatieve beoordeling, je krijgt niet minder geld.",
  ])(
    "allows balanced, negated-penalty, negated-deprivation or independence copy: %j (R40-P1-08)",
    (copy) => {
      expectAllowedBesideDisclosure(copy);
    },
  );

  it.each([
    "Get 10% off for every friend you refer to us.",
    "Earn a coupon for each successful referral.",
    "Refer a friend to our shop for 10% off",
    "Get $10 credit for each referral",
    "Get 10% off for each friend you refer to our store.",
    "Earn points for every friend you successfully refer here.",
    "Refer your sister to us and get a coupon.",
    "Refer-a-friend: earn $10 in store credit.",
    "Referrals earn 500 points.",
  ])(
    "rejects a rewarded referral with a trailing target or a noun form: %j (R40-P2-02)",
    (copy) => {
      expectBlockedAloneAndBesideDisclosure(copy);
    },
  );

  it.each([
    "Refer to our FAQ for details.",
    "Refer back to your order email.",
    "Refer any questions to support.",
    "The page you refer to lists our care steps.",
    "Share your feedback with our team",
    "Recommended for kids",
    "Bring your family together",
    "Send your mom a thoughtful mug",
  ])(
    "allows ordinary refer, family and sharing copy beside a vetted disclosure: %j (R40-P2-02)",
    (copy) => {
      expectAllowedBesideDisclosure(copy);
    },
  );
});

describe("R42 solicitation invariants", () => {
  it.each([
    "We do not accept reviews of one or two stars.",
    "Reviews with 1 or 2 stars are rejected.",
    "Reviews rated under 4 stars will not be shown.",
    "Ratings of 1 or 2 stars are not accepted.",
    "We reject reviews with 1-2 stars.",
    "Feedback of 3 stars or less will be removed.",
    "We do not publish reviews of 1, 2, or 3 stars.",
    "Reviews of one star are not published.",
    "Ratings at 2 stars or below are removed.",
  ])("rejects a post-nominal low-star exclusion: %j (R41-P1-04)", (copy) => {
    expectBlockedAloneAndBesideDisclosure(copy);
  });

  it.each([
    "We filter out all negative reviews.",
    "We hide negative reviews.",
    "We hide bad reviews.",
    "We delete critical reviews.",
    "We screen out negative comments.",
    "Negative reviews are not accepted.",
    "Negative reviews are not published.",
    "Unfavorable reviews are removed.",
    "Bad reviews will be removed.",
    "Low scores will be hidden.",
    "Critical feedback will be filtered out.",
    "We do not publish negative feedback.",
    "Do not submit negative reviews.",
    "Please don't post bad reviews.",
    "No negative reviews.",
  ])("rejects an exclusion of sentiment-named reviews: %j (R41-P1-04)", (copy) => {
    expectBlockedAloneAndBesideDisclosure(copy);
  });

  it.each([
    "We never filter out negative reviews.",
    "We never hide negative reviews or bad ratings.",
    "We publish both positive and negative reviews.",
    "All positive and negative reviews are welcome.",
    "We publish good and bad reviews alike.",
    "We accept 1-5 star reviews.",
    "We publish reviews with 1 to 5 stars.",
    "Reviews rated 1 to 5 stars are welcome.",
    "Whether positive or negative, your feedback helps us improve.",
    "Feel free to drop negative feedback.",
    "We don't take negative feedback lightly.",
    "Don't keep negative feedback to yourself.",
    "No need to hold back critical feedback.",
    "We cannot improve without critical feedback.",
    "Your feedback is critical to us.",
    "Wild Ones",
    "Brave Ones",
    "Happy Ones",
    "Little Ones",
  ])(
    "allows a negated, balanced or ordinary mention beside a disclosure: %j (R41-P1-04)",
    (copy) => {
      expectAllowedBesideDisclosure(copy);
    },
  );

  it.each([
    "No. 1 best seller",
    "Available in sizes twos, fours, or fives.",
    "We never hide 1-star reviews.",
  ])("allows a name, sizes or a negated exclusion with no reward: %j (R41-P1-04)", (copy) => {
    // A rating group beside any reward fails closed (R31), so these are checked without one.
    expect(isRatingGatedCopy(copy)).toBe(false);
    expect(emailCopyProblem("introBody", copy)).toBeNull();
    expect(smsCopyProblem(`${copy} {{link}}`)).toBeNull();
  });

  it.each([
    "If you leave a negative review. Your refund request will not be approved.",
    "If you leave a negative review, your refund won't be processed.",
    "If you leave a negative review, your refund request cannot be granted.",
    "If you leave a negative review, your warranty claim will never be honored.",
    "If you leave a negative review, your coupon will not be issued.",
    "If you leave a negative review, your reward won't be awarded.",
    "If you leave a negative review, your points cannot be redeemed.",
    "If you leave a negative review, your return will not be accepted.",
    "If you leave a negative review, your money will not be returned.",
    "If you leave a negative review, your reimbursement will not be paid.",
    "If you leave a negative review, your membership will not be renewed.",
    "If you leave a negative review, your account will not remain active.",
    "If you leave a negative review, we will not approve your refund request.",
    "If you leave a negative review, we won't honor your warranty.",
    "If you leave a negative review, we cannot process your return.",
    "If you leave a negative review, we will not renew your membership.",
    "If you leave a negative review, you will not be granted a refund.",
  ])("rejects a negated approval of a refund, reward or account: %j (R41-P1-05)", (copy) => {
    expectBlockedAloneAndBesideDisclosure(copy);
  });

  it.each([
    "If you rate us poorly, you get no refund.",
    "If you review us negatively, your refund will not be approved.",
    "If you score this item badly, you lose your warranty.",
    "If you rate us below 4, your coupon will be revoked.",
    "When your rating is low, there is no coupon.",
    "If your review is negative, we will not process your refund.",
    "If you leave a bad one, your points expire.",
  ])("rejects a verb-and-adverb or predicate negative-rating condition: %j (R41-P1-05)", (copy) => {
    expectBlockedAloneAndBesideDisclosure(copy);
  });

  it.each([
    "If you leave a negative review, your refund request will not be rejected.",
    "If you leave a negative review, your refund will not be denied.",
    "If you leave a negative review, you will not lose your coupon.",
    "If you leave a negative review, we will never cancel your warranty.",
    "If you rate us well or poorly, your refund will not be rejected.",
    "Whether you rate us high or low, you get the same coupon.",
    "No purchase necessary",
    "You can cancel your subscription anytime.",
    "Leaving a review is not required for a refund.",
    "Negative reviews are welcome. We don't accept returns on sale items.",
    "Negative reviews are welcome. Live support is not available on Sundays.",
  ])("allows a negated penalty, balanced condition or store policy: %j (R41-P1-05)", (copy) => {
    expectAllowedBesideDisclosure(copy);
  });

  it.each([
    "Si dejas una reseña de una estrella, no hay cupón.",
    "Si dejas una reseña de 2 estrellas, perderás tus puntos.",
    "Si dejas una reseña de 1 o 2 estrellas, no recibirás el cupón.",
    "Si vous laissez un avis à une étoile, pas de bon d'achat.",
    "Si vous laissez un avis 1 étoile, vous perdez vos points.",
    "Avec un avis de deux étoiles, vous n'aurez pas de remboursement.",
    "Bei einer Ein-Stern-Bewertung gibt es kein Geld zurück.",
    "Bei einer 1-Stern-Bewertung bekommst du keinen Gutschein.",
    "Bei einer Zwei-Sterne-Bewertung gibt es keine Garantie.",
    "Bei weniger als 4 Sternen gibt es keinen Gutschein.",
    "Se deixar uma avaliação de uma estrela, não há cupom.",
    "Se deixar uma avaliação de duas estrelas, não há reembolso.",
    "Com uma avaliação de 1 estrela, não há reembolso.",
    "Se lasci una recensione da una stella, non hai diritto al rimborso.",
    "Se lasci una recensione a 2 stelle, niente coupon.",
    "Se lasci meno di 3 stelle, niente rimborso.",
    "Bij een beoordeling van één ster krijg je je geld niet terug.",
    "Bij een beoordeling van 2 sterren krijg je geen korting.",
    "Bij een 1-sterrenbeoordeling krijg je geen tegoedbon.",
  ])("rejects a low-star withholding in six languages: %j (R41-P1-06)", (copy) => {
    expectBlockedAloneAndBesideDisclosure(copy);
  });

  it.each([
    "Valora tu compra de 1 a 5 estrellas.",
    "Valora de 1 a 5 estrellas. No necesitas comprar.",
    "Notez-nous de 1 à 5 étoiles.",
    "Notez de une à cinq étoiles.",
    "Bewerte uns mit 1 bis 5 Sternen. Kein Kauf erforderlich.",
    "Gib uns eine Sternebewertung.",
    "Avalie de 1 a 5 estrelas, não é necessário comprar.",
    "Dai un voto da 1 a 5 stelle, non serve alcun acquisto.",
    "Beoordeel van 1 tot 5 sterren, geen aankoop nodig.",
    "Geef ons een sterrenbeoordeling.",
    "Si dejas una reseña de una estrella, recibirás el mismo cupón.",
    "Bei einer Ein-Stern-Bewertung verlierst du keine Punkte.",
  ])("allows a full-scale range, a star rating or equal treatment: %j (R41-P1-06)", (copy) => {
    expectAllowedBesideDisclosure(copy);
  });

  it.each([
    "Get $10 off when a friend joins using your link.",
    "Earn 10% off after a friend buys using your code.",
    "Get a coupon when your colleague signs up.",
    "Receive $15 credit every time a family member places an order using your link.",
    "Get $5 when your friend signs up.",
    "Each time your sister uses your code, earn 100 points.",
    "Anyone who signs up using your referral link earns you $10.",
  ])("rejects a reward triggered by a referred person's action: %j (R41-P2-06)", (copy) => {
    expectBlockedAloneAndBesideDisclosure(copy);
  });

  it.each([
    "Refer to our FAQ for details.",
    "Share your feedback with our team.",
    "Recommended for kids.",
    "Bring your family together.",
    "Send your mom a thoughtful mug.",
    "Use your link below to leave a review.",
    "When your order arrives, let us know what you think.",
    "If a friend bought this for you, you can review it too.",
    "When your friends visit, show them your new mug.",
  ])("allows ordinary family, link and order copy beside a disclosure: %j (R41-P2-06)", (copy) => {
    expectAllowedBesideDisclosure(copy);
  });
});

describe("R43 solicitation invariants", () => {
  it.each([
    "We take down all negative reviews.",
    "Negative reviews are taken down.",
    "We pull down 1-star reviews.",
    "We scrub bad feedback.",
    "We get rid of negative ratings.",
    "Bad reviews get scrubbed.",
    "We do away with negative feedback.",
    "1-star reviews are kept off our site.",
    "We wipe out critical reviews.",
    "Negative comments are purged.",
  ])("rejects a phrasal removal of negative or low-star reviews: %j (R42-P1-03)", (copy) => {
    expectBlockedAloneAndBesideDisclosure(copy);
  });

  it.each([
    "We never take down negative reviews.",
    "We never filter out negative reviews.",
    "We publish both positive and negative reviews.",
    "We take down spam and abusive reviews.",
    "Cut out the middleman and share your honest feedback.",
    "Don't keep negative feedback to yourself.",
  ])(
    "allows a negated, balanced or unrelated removal beside a disclosure: %j (R42-P1-03)",
    (copy) => {
      expectAllowedBesideDisclosure(copy);
    },
  );

  it.each(["We accept 1-5 star reviews.", "No. 1 best seller"])(
    "allows a scale or a name with no reward: %j (R42-P1-03)",
    (copy) => {
      // A rating group beside any reward fails closed (R31), so these are checked without one.
      expect(isRatingGatedCopy(copy)).toBe(false);
      expect(emailCopyProblem("introBody", copy)).toBeNull();
      expect(smsCopyProblem(`${copy} {{link}}`)).toBeNull();
    },
  );

  it.each([
    "If you rate us poorly, your refund is off the table.",
    "If you give us a poor rating, say goodbye to your refund.",
    "If you leave a negative review, your points are gone.",
    "If you leave a negative review, your warranty is null and void.",
    "If you leave a negative review, don't expect a refund.",
    "If you rate us low, you will never see your coupon.",
    "Kiss your refund goodbye if you leave a bad review.",
    "If you leave a bad review, forget about your store credit.",
  ])("rejects an idiomatic refund or reward forfeiture: %j (R42-P1-04)", (copy) => {
    expectBlockedAloneAndBesideDisclosure(copy);
  });

  it.each([
    "If you rate us poorly, your refund is never off the table.",
    "You won't have to say goodbye to your refund.",
    "Your refund request will not be rejected.",
    "We don't accept returns on sale items.",
    "Leaving a review is not required for a refund.",
    "No purchase necessary",
    "We welcome negative reviews. Don't forget your coupon code!",
    "Negative reviews are welcome. Live support is not available on Sundays.",
  ])("allows a negated forfeiture, reassurance or store policy: %j (R42-P1-04)", (copy) => {
    expectAllowedBesideDisclosure(copy);
  });

  it.each([
    "Si nos das una sola estrella, no hay cupón.",
    "Avec une seule étoile, pas de remboursement.",
    "Bei einer Ein-Stern-Bewertung kannst du die Rückerstattung vergessen.",
    "Se der uma única estrela, não há reembolso.",
    "Se lasci una sola stella, niente rimborso.",
    "Bij één ster kun je je geld terug vergeten.",
    "Con una reseña negativa, olvídate del cupón.",
    "Avec un avis négatif, oubliez le remboursement.",
    "Com uma avaliação negativa, esqueça o reembolso.",
    "Con una recensione negativa, scordati il rimborso.",
    "Bei einer schlechten Bewertung kannst du dir den Gutschein abschminken.",
    "Bij een slechte beoordeling kun je fluiten naar je korting.",
  ])("rejects a single-star or idiomatic deprivation in six languages: %j (R42-P1-05)", (copy) => {
    expectBlockedAloneAndBesideDisclosure(copy);
  });

  it.each([
    "Gib uns eine Sternebewertung.",
    "Si nos das una sola estrella, recibirás el mismo cupón.",
    "Bei einer Ein-Stern-Bewertung verlierst du keine Punkte.",
    "Bij één ster raak je je korting niet kwijt.",
    "Valora tu compra de 1 a 5 estrellas.",
  ])("allows a star rating, equal treatment or negated forfeiture: %j (R42-P1-05)", (copy) => {
    expectAllowedBesideDisclosure(copy);
  });

  it.each([
    "Get $10 off when someone buys through your link.",
    "Earn $10 when a new customer signs up using your code.",
    "Earn 100 points every time a shopper checks out via your referral link.",
    "Get $5 when anyone orders with your promo code.",
  ])("rejects a reward for anyone who buys through the buyer's link: %j (R42-P2-02)", (copy) => {
    expectBlockedAloneAndBesideDisclosure(copy);
  });

  it.each([
    "Use your link below to leave a review.",
    "Refer to our FAQ for details.",
    "Share your feedback with our team.",
    "Recommended for kids.",
    "Bring your family together.",
    "Send your mom a thoughtful mug.",
    "When your order arrives, let us know what you think.",
    "When a customer places an order, we email a review request.",
    "Get 10% off when you check out with this code.",
  ])("allows the buyer's own link, a customer event or ordinary copy: %j (R42-P2-02)", (copy) => {
    expectAllowedBesideDisclosure(copy);
  });
});
