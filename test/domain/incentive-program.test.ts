import { describe, expect, it } from "vitest";
import { currencyMinorUnits } from "../../src/domain/attribution.ts";
import { decimalToMinorUnits } from "../../src/service/order-webhook-payload.ts";
import {
  REVIEWS_CONFIG_SCHEMA_ID,
  REVIEWS_CONFIG_SCHEMA_VERSION,
  incentiveProgramFromDomain,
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
  currencyMinorUnitDigits,
  isRatingGatedCopy,
  normalizeIncentiveDisclosureForReward,
  renderStructuredIncentiveDisclosure,
  safeIncentiveDisclosureForReward,
  vettedIncentiveDisclosureFor,
  vettedIncentiveDisclosures,
  type IncentiveDisclosureFacts,
} from "../../src/domain/incentive-disclosure.ts";
import {
  capStoredRewardOnDisable,
  formatMinorUnitAmount,
  fromMinorUnits,
  minorUnitDigits,
  needsAmountReconciliation,
  parseMinorUnitAmount,
  rewardSummary,
  toMinorUnits,
  validateIncentiveProgramInput,
  withinRewardCap,
  type IncentiveProgramInput,
} from "../../src/domain/incentive-program.ts";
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
      const requireMedia = presetId === "media_required";
      const { disclosureText, ...rest } = {
        ...program,
        requireMedia,
        disclosurePresetId: presetId,
      };
      expect(disclosureText).toBeDefined();
      expect(validateIncentiveProgramInput(rest).disclosureText, presetId).toBe(
        renderStructuredIncentiveDisclosure({
          rewardType: "percentage_off",
          rewardValue: 10,
          requireMedia,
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
      template: "{{storeName}}: How was your order? Share your honest review: {{link}}",
      storeName: "Northwind Goods",
      link: "https://reviews.example/v1/collect/t",
      incentiveDisclosure: disclosure,
      incentiveRewardType: "percentage_off",
    });
    expect(text).toBe(
      `Northwind Goods: How was your order? Share your honest review: https://reviews.example/v1/collect/t\n\n${disclosure}\nReply STOP to opt out.`,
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

const LEGACY_PROSE = "Reviewer received a coupon for sharing an honest review.";
const MEDIA_10 =
  "Reviewer received a thank-you coupon for 10% off after submitting an honest review with a photo or video (equal reward for all ratings).";

describe("required media is always disclosed (R37-07)", () => {
  const facts = { rewardType: "percentage_off", rewardValue: 10 } as const;

  it("vets only media_required when the program asks for media", () => {
    const presets = vettedIncentiveDisclosures({ ...facts, requireMedia: true }).map(
      (entry) => entry.presetId,
    );
    expect(new Set(presets)).toEqual(new Set(["media_required"]));
    for (const presetId of ["standard", "concise"] as const) {
      const text = renderStructuredIncentiveDisclosure({ ...facts, presetId });
      expect(vettedIncentiveDisclosureFor(text, { ...facts, requireMedia: true })).toBeNull();
    }
  });

  it("renders media_required for a media program whatever preset is named", () => {
    for (const presetId of [null, "standard", "concise", "media_required"] as const) {
      expect(
        renderStructuredIncentiveDisclosure({ ...facts, requireMedia: true, presetId }),
        String(presetId),
      ).toBe(MEDIA_10);
    }
  });

  it("refuses a preset or chosen wording that hides the media requirement", () => {
    const media = { ...program, requireMedia: true };
    for (const disclosurePresetId of ["standard", "concise"]) {
      const { disclosureText: _omit, ...rest } = { ...media, disclosurePresetId };
      expect(() => validateIncentiveProgramInput(rest), disclosurePresetId).toThrow(
        expect.objectContaining({
          detail: { field: "disclosurePresetId", reason: "media_requirement_undisclosed" },
        }),
      );
    }
    for (const presetId of ["standard", "concise"] as const) {
      const disclosureText = renderStructuredIncentiveDisclosure({ ...facts, presetId });
      expect(() => validateIncentiveProgramInput({ ...media, disclosureText }), presetId).toThrow(
        expect.objectContaining({
          detail: { field: "disclosureText", reason: "media_requirement_undisclosed" },
        }),
      );
    }
  });

  it("refuses a media disclosure on a program that asks for none", () => {
    const { disclosureText: _omit, ...rest } = { ...program, disclosurePresetId: "media_required" };
    expect(() => validateIncentiveProgramInput(rest)).toThrow(
      expect.objectContaining({
        detail: { field: "disclosurePresetId", reason: "media_not_required" },
      }),
    );
    expect(() => validateIncentiveProgramInput({ ...program, disclosureText: MEDIA_10 })).toThrow(
      expect.objectContaining({
        detail: { field: "disclosureText", reason: "media_not_required" },
      }),
    );
  });

  it("turns the built-in default into the media disclosure", () => {
    expect(validateIncentiveProgramInput({ ...program, requireMedia: true }).disclosureText).toBe(
      MEDIA_10,
    );
    expect(validateIncentiveProgramInput(program).disclosureText).toBe(
      DEFAULT_SAFE_INCENTIVE_DISCLOSURE,
    );
  });

  it("restates a partial Config v1 section that turns media on", () => {
    const result = validateReviewsConfigV1({
      schema: REVIEWS_CONFIG_SCHEMA_ID,
      schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
      resources: {
        incentive_program: {
          enabled: true,
          reward_type: "percentage_off",
          reward_value: 10,
          require_media: true,
        },
      },
    });
    expect(result.valid, JSON.stringify(result.issues)).toBe(true);
    expect(result.canonical?.resources.incentive_program.disclosure_text).toBe(MEDIA_10);
  });

  it("names the media disclosures when Config v1 refuses wording without media", () => {
    const result = validateReviewsConfigV1({
      schema: REVIEWS_CONFIG_SCHEMA_ID,
      schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
      resources: {
        incentive_program: {
          enabled: true,
          reward_type: "percentage_off",
          reward_value: 10,
          require_media: true,
          disclosure_text: renderStructuredIncentiveDisclosure({ ...facts, presetId: "concise" }),
        },
      },
    });
    expect(result.valid).toBe(false);
    const issue = result.issues.find(
      (i) => i.path === "resources.incentive_program.disclosure_text",
    );
    expect(issue?.code).toBe("INVALID_INCENTIVE_PROGRAM");
    expect(issue?.message).toContain(MEDIA_10);
  });
});

describe("legacy incentive disclosures upgrade on read (R37-05)", () => {
  it("keeps a text vetted for the facts in its canonical spelling", () => {
    const facts = { rewardType: "percentage_off", rewardValue: 10, requireMedia: false } as const;
    const concise = renderStructuredIncentiveDisclosure({ ...facts, presetId: "concise" });
    expect(normalizeIncentiveDisclosureForReward(concise.toLowerCase(), facts)).toBe(concise);
    expect(normalizeIncentiveDisclosureForReward(DEFAULT_SAFE_INCENTIVE_DISCLOSURE, facts)).toBe(
      DEFAULT_SAFE_INCENTIVE_DISCLOSURE,
    );
  });

  it.each([
    [
      "pre-catalog prose",
      LEGACY_PROSE,
      { rewardType: "percentage_off", rewardValue: 10, requireMedia: false },
      DEFAULT_SAFE_INCENTIVE_DISCLOSURE,
    ],
    [
      "rating-gated prose",
      "Coupon for 5-star reviews only.",
      { rewardType: "loyalty_points", rewardValue: 250, requireMedia: false },
      safeIncentiveDisclosureForReward("loyalty_points"),
    ],
    [
      "points wording on a free-shipping program",
      "Reviewer received 250 loyalty points after submitting an honest review (equal reward for all ratings).",
      { rewardType: "free_shipping", rewardValue: 0, requireMedia: false },
      safeIncentiveDisclosureForReward("free_shipping"),
    ],
    [
      "a standard text on a media program",
      DEFAULT_SAFE_INCENTIVE_DISCLOSURE,
      { rewardType: "percentage_off", rewardValue: 10, requireMedia: true },
      MEDIA_10,
    ],
    [
      "legacy prose on a media program",
      LEGACY_PROSE,
      { rewardType: "percentage_off", rewardValue: 10, requireMedia: true },
      MEDIA_10,
    ],
  ] as const)("replaces %s with the canonical text", (_label, text, facts, expected) => {
    const normalized = normalizeIncentiveDisclosureForReward(text, facts);
    expect(normalized).toBe(expected);
    expect(vettedIncentiveDisclosureFor(normalized, facts)).not.toBeNull();
  });

  it("lets Config v1 accept and self-diff the upgraded text", () => {
    const facts = { rewardType: "percentage_off", rewardValue: 10, requireMedia: true } as const;
    const result = validateReviewsConfigV1({
      schema: REVIEWS_CONFIG_SCHEMA_ID,
      schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
      resources: {
        incentive_program: {
          enabled: true,
          reward_type: "percentage_off",
          reward_value: 10,
          currency_code: null,
          min_order_cents: null,
          require_media: true,
          disclosure_text: normalizeIncentiveDisclosureForReward(LEGACY_PROSE, facts),
        },
      },
    });
    expect(result.valid, JSON.stringify(result.issues)).toBe(true);
  });
});

describe("disabling a legacy program always succeeds (R37-06)", () => {
  it("replaces pre-catalog wording with the canonical text", () => {
    const disabled = validateIncentiveProgramInput({
      ...program,
      enabled: false,
      disclosureText: "Reviewer received a coupon for sharing an honest review.",
    });
    expect(disabled.enabled).toBe(false);
    expect(disabled.disclosureText).toBe(DEFAULT_SAFE_INCENTIVE_DISCLOSURE);
    expect(
      validateIncentiveProgramInput({
        ...program,
        enabled: false,
        requireMedia: true,
        disclosureText: LEGACY_PROSE,
      }).disclosureText,
    ).toBe(MEDIA_10);
  });

  it("still refuses rating-gated, oversized or markup wording", () => {
    const off = { ...program, enabled: false };
    expect(() =>
      validateIncentiveProgramInput({ ...off, disclosureText: "Coupon for 5-star reviews only." }),
    ).toThrow(expect.objectContaining({ detail: { reason: "rating_gated_incentive_forbidden" } }));
    expect(() =>
      validateIncentiveProgramInput({ ...off, disclosureText: "x".repeat(241) }),
    ).toThrow(expect.objectContaining({ detail: { field: "disclosureText" } }));
    expect(() =>
      validateIncentiveProgramInput({ ...off, disclosureText: "<b>Reviewer got a coupon</b>" }),
    ).toThrow(expect.objectContaining({ detail: { field: "disclosureText" } }));
  });

  it("keeps refusing pre-catalog wording on an enabled program", () => {
    expect(() =>
      validateIncentiveProgramInput({ ...program, disclosureText: LEGACY_PROSE }),
    ).toThrow(
      expect.objectContaining({
        detail: { field: "disclosureText", reason: "unapproved_disclosure_template" },
      }),
    );
  });
});

const conciseAmountOff = (currencyCode: string, rewardValue: number) =>
  renderStructuredIncentiveDisclosure({
    rewardType: "fixed_amount_off",
    rewardValue,
    currencyCode,
    presetId: "concise",
  });

describe("currency minor units (R37-13)", () => {
  const ZERO_DECIMAL = ["JPY", "KRW", "VND", "CLP", "ISK", "PYG", "UGX", "XAF"] as const;
  const THREE_DECIMAL = ["KWD", "BHD", "OMR", "JOD", "TND", "LYD"] as const;

  it("reads each currency's minor-unit digits", () => {
    expect(currencyMinorUnitDigits("USD")).toBe(2);
    expect(currencyMinorUnitDigits("EUR")).toBe(2);
    for (const code of ZERO_DECIMAL) expect(currencyMinorUnitDigits(code), code).toBe(0);
    for (const code of THREE_DECIMAL) expect(currencyMinorUnitDigits(code), code).toBe(3);
  });

  it("states one minor unit as itself, never as zero", () => {
    expect(conciseAmountOff("JPY", 1)).toBe(
      "Reviewer received a thank-you coupon for ¥1 off (same reward for every rating).",
    );
    expect(conciseAmountOff("USD", 500)).toContain("for $5.00 off");
    expect(conciseAmountOff("KWD", 1_000)).toContain("for KWD\u00a01.000 off");
    expect(conciseAmountOff("CLP", 500)).toContain("for CLP\u00a0500 off");
    expect(conciseAmountOff("KRW", 500)).toContain("for ₩500 off");
    for (const code of [...ZERO_DECIMAL, ...THREE_DECIMAL]) {
      const text = conciseAmountOff(code, 1);
      const amount = /for (.+) off/.exec(text)?.[1] ?? "";
      expect(/[1-9]/.test(amount), text).toBe(true);
      expect(isCatalogIncentiveDisclosure(text), text).toBe(true);
      expect(isRatingGatedCopy(text), text).toBe(false);
      expect(
        validateIncentiveProgramInput({
          ...program,
          rewardType: "fixed_amount_off",
          rewardValue: 1,
          currencyCode: code,
          disclosureText: text,
        }).disclosureText,
      ).toBe(text);
    }
  });

  it("formats coupon summaries in the currency's major unit", () => {
    expect(rewardSummary("fixed_amount_off", 1, "JPY")).toBe("¥1 off");
    expect(rewardSummary("fixed_amount_off", 1, "KWD")).toBe("KWD\u00a00.001 off");
    expect(rewardSummary("fixed_amount_off", 500, "USD")).toBe("$5.00 off");
  });
});

describe("amounts in the currency's own minor units (R38 P1-01)", () => {
  it.each([
    ["JPY", "100", 100, "100"],
    ["KRW", "100", 100, "100"],
    ["USD", "5.00", 500, "5.00"],
    ["USD", "5", 500, "5.00"],
    ["KWD", "100", 100_000, "100.000"],
    ["KWD", "10.5", 10_500, "10.500"],
    ["BHD", "10.000", 10_000, "10.000"],
    ["USD", ".5", 50, "0.50"],
    ["USD", "100.", 10_000, "100.00"],
  ] as const)("reads %s %s as %s minor units and writes it as %s", (code, text, minor, shown) => {
    expect(parseMinorUnitAmount(text, code)).toBe(minor);
    expect(formatMinorUnitAmount(minor, code)).toBe(shown);
    expect(toMinorUnits(fromMinorUnits(minor, code), code)).toBe(minor);
  });

  it("refuses more decimals than the currency has and anything that is not a plain decimal", () => {
    for (const [text, code] of [
      ["100.5", "JPY"],
      ["5.001", "USD"],
      ["10.5001", "KWD"],
      ["1,000", "USD"],
      ["-5", "USD"],
      ["1e3", "USD"],
      [".", "USD"],
      ["99999999999999999999", "USD"],
    ] as const) {
      expect(parseMinorUnitAmount(text, code), `${text} ${code}`).toBeNaN();
    }
    expect(parseMinorUnitAmount("  ", "USD")).toBeNull();
  });

  it("counts 2 decimals while the currency is empty or not yet a known code", () => {
    for (const code of [null, undefined, "", "JP", "XYZ"]) {
      expect(minorUnitDigits(code), String(code)).toBe(2);
    }
    expect(parseMinorUnitAmount("100", "JP")).toBe(10_000);
    expect(parseMinorUnitAmount("100", "JPY")).toBe(100);
  });

  it("asks for reconciliation only for a legacy amount in a currency with other than 2 decimals", () => {
    expect(needsAmountReconciliation("legacy_hundredths", "JPY")).toBe(true);
    expect(needsAmountReconciliation("legacy_hundredths", "KWD")).toBe(true);
    expect(needsAmountReconciliation("legacy_hundredths", "USD")).toBe(false);
    expect(needsAmountReconciliation("legacy_hundredths", null)).toBe(false);
    expect(needsAmountReconciliation("iso4217_minor", "JPY")).toBe(false);
    expect(needsAmountReconciliation(undefined, "JPY")).toBe(false);
  });
});

const stored = (over: Partial<IncentiveProgramInput>): IncentiveProgramInput => ({
  ...program,
  enabled: true,
  requireMedia: false,
  ...over,
});

describe("rewards saved under older, higher caps (R38 P2-04)", () => {
  it("brings 100% off and an amount off above 100000 within today's cap, restating the disclosure", () => {
    const percent = stored({
      rewardValue: 100,
      disclosureText: renderStructuredIncentiveDisclosure({
        rewardType: "percentage_off",
        rewardValue: 100,
        presetId: "concise",
      }),
    });
    expect(withinRewardCap(percent)).toEqual({
      ...percent,
      rewardValue: 95,
      disclosureText:
        "Reviewer received a thank-you coupon for 95% off (same reward for every rating).",
    });
    const fixed = stored({
      rewardType: "fixed_amount_off",
      rewardValue: 10_000_000,
      currencyCode: "USD",
      disclosureText: DEFAULT_SAFE_INCENTIVE_DISCLOSURE,
    });
    expect(withinRewardCap(fixed)).toEqual({ ...fixed, rewardValue: 100_000 });
    const valid = stored({ rewardValue: 95 });
    expect(withinRewardCap(valid)).toBe(valid);
  });

  it("caps only a disabled save that sends back the stored over-cap value", () => {
    const legacy = stored({ rewardValue: 100 });
    const off = { ...legacy, enabled: false };
    expect(capStoredRewardOnDisable(off, legacy)).toEqual({ ...off, rewardValue: 95 });
    expect(validateIncentiveProgramInput(capStoredRewardOnDisable(off, legacy))).toMatchObject({
      enabled: false,
      rewardValue: 95,
    });
    for (const [raw, row] of [
      [{ ...legacy }, legacy],
      [{ ...off, rewardValue: 99 }, legacy],
      [{ ...off, rewardType: "loyalty_points" }, legacy],
      [off, stored({ rewardValue: 90 })],
      [off, null],
    ] as const) {
      expect(capStoredRewardOnDisable(raw, row)).toBe(raw);
    }
  });

  it("exports a stored over-cap program that validates and diffs clean, and still refuses the old value", () => {
    const exported = {
      schema: REVIEWS_CONFIG_SCHEMA_ID,
      schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
      resources: { incentive_program: incentiveProgramFromDomain(stored({ rewardValue: 100 })) },
    };
    expect(exported.resources.incentive_program.reward_value).toBe(95);
    expect(validateReviewsConfigV1(exported)).toMatchObject({ valid: true });
    const asked = {
      ...exported,
      resources: {
        incentive_program: { ...exported.resources.incentive_program, reward_value: 100 },
      },
    };
    expect(validateReviewsConfigV1(asked).valid).toBe(false);
  });

  it("uses one authoritative ISO-4217 minor-unit scale across order parsing, attribution, disclosures, and coupon formatting for all supported currencies (R41-P1-01)", () => {
    const divergentInIntl = [
      "AFN",
      "ALL",
      "COP",
      "HUF",
      "IDR",
      "IQD",
      "IRR",
      "KPW",
      "LAK",
      "LBP",
      "MGA",
      "MMK",
      "PKR",
      "SLL",
      "SOS",
      "SYP",
      "YER",
    ] as const;
    for (const code of Intl.supportedValuesOf("currency")) {
      const digits = currencyMinorUnitDigits(code);
      expect(minorUnitDigits(code), code).toBe(digits);
      expect(currencyMinorUnits(code), code).toBe(digits);
      const parsedTen = decimalToMinorUnits("10", code);
      expect(parsedTen, code).toBe(10 * 10 ** digits);
      expect(parseMinorUnitAmount("10", code), code).toBe(parsedTen);
      expect(formatMinorUnitAmount(parsedTen!, code), code).toBe(
        digits === 0 ? "10" : `10.${"0".repeat(digits)}`,
      );
      expect(fromMinorUnits(parsedTen!, code), code).toBe(10);
      expect(toMinorUnits(10, code), code).toBe(parsedTen);
      const summary = rewardSummary("fixed_amount_off", parsedTen!, code);
      expect(summary, code).toContain(digits === 0 ? "10" : `10.${"0".repeat(digits)}`);
      const disclosure = conciseAmountOff(code, parsedTen!);
      expect(disclosure, code).toContain(digits === 0 ? "10" : `10.${"0".repeat(digits)}`);
    }
    expect(currencyMinorUnitDigits("IQD")).toBe(3);
    expect(formatMinorUnitAmount(10_000, "IQD")).toBe("10.000");
    expect(currencyMinorUnitDigits("HUF")).toBe(2);
    expect(formatMinorUnitAmount(1_000, "HUF")).toBe("10.00");
    expect(currencyMinorUnitDigits("COP")).toBe(2);
    expect(formatMinorUnitAmount(1_000, "COP")).toBe("10.00");
    for (const code of divergentInIntl) {
      expect(decimalToMinorUnits("10", code), code).toBe(parseMinorUnitAmount("10", code));
    }
  });
});
