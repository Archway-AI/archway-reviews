import { describe, expect, it } from "vitest";
import {
  REVIEWS_CONFIG_SCHEMA_ID,
  REVIEWS_CONFIG_SCHEMA_VERSION,
  validateReviewsConfigV1,
} from "../../src/domain/config-v1.ts";
import {
  DEFAULT_EMAIL_TEMPLATE,
  assembledEmailCopyIsRatingGated,
  renderReviewRequestEmail,
} from "../../src/domain/email-template.ts";
import {
  DEFAULT_SAFE_INCENTIVE_DISCLOSURE,
  INCENTIVE_DISCLOSURE_PRESET_IDS,
  isCatalogIncentiveDisclosure,
  INCENTIVE_REWARD_TYPES,
  isRatingGatedCopy,
  renderStructuredIncentiveDisclosure,
  safeIncentiveDisclosureForReward,
  vettedIncentiveDisclosureFor,
  vettedIncentiveDisclosures,
  type IncentiveDisclosureFacts,
} from "../../src/domain/incentive-disclosure.ts";
import { validateIncentiveProgramInput } from "../../src/domain/incentive-program.ts";
import {
  DEFAULT_SMS_SETTINGS,
  assembledSmsCopyIsRatingGated,
  renderSmsRequestText,
} from "../../src/domain/sms-settings.ts";

const program = {
  enabled: true,
  rewardType: "percentage_off",
  rewardValue: 10,
  currencyCode: null,
  minOrderCents: null,
  codePrefix: "THANKS",
  expiresInDays: 30,
  requireMedia: false,
  disclosureText: DEFAULT_SAFE_INCENTIVE_DISCLOSURE,
} as const;

const FACTS: readonly IncentiveDisclosureFacts[] = [
  { rewardType: "percentage_off", rewardValue: 5 },
  { rewardType: "percentage_off", rewardValue: 95, requireMedia: true },
  { rewardType: "fixed_amount_off", rewardValue: 500, currencyCode: "USD" },
  { rewardType: "fixed_amount_off", rewardValue: 1_000, currencyCode: "ALL", requireMedia: true },
  { rewardType: "free_shipping", rewardValue: 0 },
  { rewardType: "loyalty_points", rewardValue: 1 },
  { rewardType: "loyalty_points", rewardValue: 5_000, requireMedia: true },
];

describe("structured incentive disclosures", () => {
  it("renders the built-in defaults as the value-free standard preset", () => {
    for (const rewardType of INCENTIVE_REWARD_TYPES) {
      expect(
        renderStructuredIncentiveDisclosure({ rewardType, presetId: "standard" }),
        rewardType,
      ).toBe(safeIncentiveDisclosureForReward(rewardType));
    }
  });

  it("states the reward value in every preset", () => {
    expect(
      renderStructuredIncentiveDisclosure({ rewardType: "percentage_off", rewardValue: 15 }),
    ).toBe(
      "Reviewer received a thank-you coupon for 15% off after submitting an honest review (equal reward for all ratings).",
    );
    expect(
      renderStructuredIncentiveDisclosure({
        rewardType: "fixed_amount_off",
        rewardValue: 500,
        currencyCode: "EUR",
        presetId: "concise",
      }),
    ).toBe("Reviewer received a thank-you coupon for €5.00 off (same reward for every rating).");
    expect(
      renderStructuredIncentiveDisclosure({
        rewardType: "loyalty_points",
        rewardValue: 1_500,
        requireMedia: true,
      }),
    ).toBe(
      "Reviewer received 1,500 loyalty points after submitting an honest review with a photo or video (equal reward for all ratings).",
    );
    expect(
      renderStructuredIncentiveDisclosure({ rewardType: "loyalty_points", rewardValue: 1 }),
    ).toContain("1 loyalty point after");
  });

  it("never states a media requirement the program does not have", () => {
    expect(
      renderStructuredIncentiveDisclosure({
        rewardType: "free_shipping",
        presetId: "media_required",
      }),
    ).toBe(safeIncentiveDisclosureForReward("free_shipping"));
    expect(
      vettedIncentiveDisclosures({ rewardType: "free_shipping" }).map((entry) => entry.presetId),
    ).not.toContain("media_required");
  });

  it("reads as rating-neutral copy alone and beside default email and SMS copy", () => {
    for (const facts of FACTS) {
      for (const { text } of vettedIncentiveDisclosures(facts)) {
        expect(isRatingGatedCopy(text), text).toBe(false);
        expect(
          assembledEmailCopyIsRatingGated(
            DEFAULT_EMAIL_TEMPLATE,
            "Northwind Goods",
            "Kettle",
            text,
          ),
          text,
        ).toBe(false);
        for (const template of [
          DEFAULT_SMS_SETTINGS.messageTemplate,
          "Share your honest thoughts {{link}}",
          "Everyone gets the same thank-you coupon {{link}}",
        ]) {
          expect(assembledSmsCopyIsRatingGated(template, "Northwind Goods", text), text).toBe(
            false,
          );
        }
      }
    }
  });
});

describe("validateIncentiveProgramInput disclosure", () => {
  it("stores a vetted text in its canonical spelling", () => {
    const text = renderStructuredIncentiveDisclosure({
      rewardType: "percentage_off",
      rewardValue: 10,
    });
    for (const spelled of [text, text.toLowerCase(), `  ${text.slice(0, -1)}  `]) {
      expect(
        validateIncentiveProgramInput({ ...program, disclosureText: spelled }).disclosureText,
      ).toBe(text);
    }
  });

  it("maps any built-in default to the program's reward default", () => {
    expect(
      validateIncentiveProgramInput({
        ...program,
        rewardType: "loyalty_points",
        rewardValue: 250,
      }).disclosureText,
    ).toBe(safeIncentiveDisclosureForReward("loyalty_points"));
  });

  it("renders the disclosure from a preset id", () => {
    for (const presetId of INCENTIVE_DISCLOSURE_PRESET_IDS) {
      const input = { ...program, requireMedia: true, disclosurePresetId: presetId };
      const { disclosureText, ...rest } = input;
      expect(disclosureText).toBeDefined();
      expect(validateIncentiveProgramInput(rest).disclosureText, presetId).toBe(
        renderStructuredIncentiveDisclosure({
          rewardType: "percentage_off",
          rewardValue: 10,
          requireMedia: true,
          presetId,
        }),
      );
    }
  });

  it("refuses a preset that disagrees with the program or its text", () => {
    expect(() =>
      validateIncentiveProgramInput({ ...program, disclosurePresetId: "bespoke" }),
    ).toThrow(
      expect.objectContaining({
        detail: { field: "disclosurePresetId", reason: "unknown_preset" },
      }),
    );
    expect(() =>
      validateIncentiveProgramInput({ ...program, disclosurePresetId: "media_required" }),
    ).toThrow(
      expect.objectContaining({
        detail: { field: "disclosurePresetId", reason: "media_not_required" },
      }),
    );
    expect(() =>
      validateIncentiveProgramInput({ ...program, disclosurePresetId: "concise" }),
    ).toThrow(
      expect.objectContaining({
        detail: { field: "disclosureText", reason: "conflicts_with_preset" },
      }),
    );
  });

  it("refuses a value that no longer matches the program's reward", () => {
    const stale = renderStructuredIncentiveDisclosure({
      rewardType: "percentage_off",
      rewardValue: 15,
    });
    expect(
      vettedIncentiveDisclosureFor(stale, { rewardType: "percentage_off", rewardValue: 10 }),
    ).toBeNull();
    expect(() => validateIncentiveProgramInput({ ...program, disclosureText: stale })).toThrow(
      /unapproved_disclosure_template/,
    );
  });

  it.each([
    "Equal thank-you coupon for every 1-5 star review.",
    "Reviewer received a thank-you coupon (equal reward for all ratings).",
    "Thanks for your honest review!",
    "We do not offer points, and a free sample ships to you.",
  ])("refuses unvetted prose %j", (disclosureText) => {
    expect(() => validateIncentiveProgramInput({ ...program, disclosureText })).toThrow(
      expect.objectContaining({
        detail: { field: "disclosureText", reason: "unapproved_disclosure_template" },
      }),
    );
  });

  it("keeps the rating-gate reason for rating-gated prose", () => {
    expect(() =>
      validateIncentiveProgramInput({
        ...program,
        disclosureText: "Coupon for 5-star reviews only.",
      }),
    ).toThrow(expect.objectContaining({ detail: { reason: "rating_gated_incentive_forbidden" } }));
  });
});

describe("catalog disclosure recognition", () => {
  it("recognizes every catalog render, for every currency, and nothing else", () => {
    for (const currencyCode of Intl.supportedValuesOf("currency")) {
      for (const { text } of vettedIncentiveDisclosures({
        rewardType: "fixed_amount_off",
        rewardValue: 123_456,
        currencyCode,
        requireMedia: true,
      })) {
        expect(isCatalogIncentiveDisclosure(text), text).toBe(true);
      }
    }
    for (const facts of FACTS) {
      for (const { text } of vettedIncentiveDisclosures(facts)) {
        expect(isCatalogIncentiveDisclosure(text), text).toBe(true);
      }
    }
    for (const text of [
      "5 for a coupon.",
      "Reviewer received a thank-you coupon for 5s only off (same reward for every rating).",
      "Reviewer received a thank-you coupon (equal reward for all ratings).",
      `${DEFAULT_SAFE_INCENTIVE_DISCLOSURE} Only 5s.`,
    ]) {
      expect(isCatalogIncentiveDisclosure(text), text).toBe(false);
    }
  });

  it("joins legacy disclosure prose to merchant copy, so a split field still fails", () => {
    expect(assembledSmsCopyIsRatingGated("{{link}} Rate us", null, "5 for a coupon.")).toBe(true);
    expect(
      assembledEmailCopyIsRatingGated(
        { ...DEFAULT_EMAIL_TEMPLATE, ctaLabel: "Rate us" },
        "Northwind Goods",
        null,
        "5 for a coupon.",
      ),
    ).toBe(true);
  });
});

describe("incentive disclosure in rendered requests", () => {
  const disclosure = renderStructuredIncentiveDisclosure({
    rewardType: "percentage_off",
    rewardValue: 10,
  });

  it("keeps the disclosure in its own SMS block", () => {
    const text = renderSmsRequestText({
      template: "Share your honest thoughts {{link}}",
      storeName: "Northwind Goods",
      link: "https://reviews.example/v1/collect/t",
      incentiveDisclosure: disclosure,
      incentiveRewardType: "percentage_off",
    });
    expect(text).toBe(
      `Share your honest thoughts https://reviews.example/v1/collect/t\n\n${disclosure}\nReply STOP to opt out.`,
    );
  });

  it("keeps the disclosure in its own email paragraph", () => {
    const email = renderReviewRequestEmail({
      template: DEFAULT_EMAIL_TEMPLATE,
      step: "first",
      storeName: "Northwind Goods",
      collectUrl: "https://reviews.example/v1/collect/tok",
      items: [{ productId: "p1", title: "Kettle", imageUrl: null }],
      incentiveDisclosure: disclosure,
      postalAddress: "123 Main St, Austin, TX 78701",
      unsubscribeUrl: "https://reviews.example/v1/unsubscribe/tok",
    });
    // Its own text paragraph and its own table row, never part of the merchant's sentences.
    expect(email.text).toContain(`\n\nAbout our thank-you reward: ${disclosure}\n\n`);
    expect(email.html).toContain(
      `<strong style="color:#1C1917;">About our thank-you reward</strong><br>${disclosure}\n</td>`,
    );
  });
});

describe("Config v1 incentive_program disclosure", () => {
  const header = {
    schema: REVIEWS_CONFIG_SCHEMA_ID,
    schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
  };
  const section = {
    enabled: true,
    reward_type: "percentage_off",
    reward_value: 10,
    currency_code: null,
    min_order_cents: null,
    code_prefix: "THANKS",
    expires_in_days: 30,
    require_media: false,
  } as const;

  it("names the vetted texts when it refuses custom prose", () => {
    const result = validateReviewsConfigV1({
      ...header,
      resources: {
        incentive_program: { ...section, disclosure_text: "Thanks for your honest review!" },
      },
    });
    expect(result.valid).toBe(false);
    const issue = result.issues.find(
      (i) => i.path === "resources.incentive_program.disclosure_text",
    );
    expect(issue?.code).toBe("INVALID_INCENTIVE_PROGRAM");
    expect(issue?.message).toContain(DEFAULT_SAFE_INCENTIVE_DISCLOSURE);
  });

  it("restates a stored preset when a later section changes only the reward", () => {
    const first = validateReviewsConfigV1({
      ...header,
      resources: {
        incentive_program: {
          ...section,
          disclosure_text: renderStructuredIncentiveDisclosure({
            rewardType: "percentage_off",
            rewardValue: 10,
            presetId: "concise",
          }),
        },
      },
    });
    expect(first.valid).toBe(true);
    const next = validateReviewsConfigV1(
      { ...header, resources: { incentive_program: { reward_value: 20 } } },
      { base: first.canonical!.resources },
    );
    expect(next.valid, JSON.stringify(next.issues)).toBe(true);
    expect(next.canonical?.resources.incentive_program.disclosure_text).toBe(
      "Reviewer received a thank-you coupon for 20% off (same reward for every rating).",
    );
  });
});
