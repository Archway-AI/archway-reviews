import { describe, expect, it } from "vitest";
import {
  buildAttributeRollups,
  isApplicable,
  parseAnswers,
  parseCustomQuestionCreate,
  parseCustomQuestionPatch,
  questionLimitReason,
  type CustomQuestionDefinition,
} from "../../src/domain/custom-questions.ts";
import { ReviewError } from "../../src/domain/errors.ts";
import { validateReviewAttributes } from "../../src/domain/review-attributes.ts";

const fit = {
  kind: "scale_1_5",
  attributeKey: "fit",
  label: "Fit",
  helpText: "How did it fit?",
  lowLabel: "Runs Small",
  midLabel: "True to Size",
  highLabel: "Runs Large",
};
const skin = {
  kind: "single_choice",
  attributeKey: "skin-type",
  label: "Skin type",
  options: ["Dry", "Oily", "Combination"],
};
const uses = {
  kind: "multi_choice",
  attributeKey: "used_for",
  label: "Used for",
  options: ["Work", "Travel", "Gym"],
};

function created(raw: Record<string, unknown>): CustomQuestionDefinition {
  const parsed = parseCustomQuestionCreate(raw);
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.error));
  return parsed.value;
}

function issues(raw: unknown) {
  const parsed = parseCustomQuestionCreate(raw);
  return parsed.ok ? [] : parsed.error;
}

const longest = (seed: string, length: number) => seed.padEnd(length, "x");
const row = (valueText: string, attributeKey = "fit") => [
  { attributeKey, attributeLabel: "Fit", valueText },
];
const list = (...choices: string[]) => JSON.stringify(choices);
const twenty = (letter: string) => letter.repeat(20);

describe("parseCustomQuestionCreate", () => {
  it("fills the documented defaults", () => {
    expect(created(fit)).toEqual({
      ...fit,
      required: false,
      enabled: true,
      sortOrder: 0,
      scope: "store",
      productIds: [],
    });
    expect(created({ ...skin, helpText: "   " })).toMatchObject({ helpText: null });
    expect(created(uses)).toMatchObject({ maxSelections: 3 });
    const many = { ...uses, options: ["A", "B", "C", "D", "E", "F", "G"] };
    expect(created(many)).toMatchObject({ maxSelections: 5 });
    expect(
      created({
        kind: "profile_attribute",
        attributeKey: "age",
        label: "Age",
        options: ["18-24", "25-34"],
      }),
    ).toMatchObject({ displayOnReviewCard: false });
  });

  it("refuses unknown fields, so a question can never gate on the rating", () => {
    expect(issues({ ...fit, minRating: 4, showIf: { rating: 5 } })).toEqual([
      { field: "minRating", code: "unknown_field" },
      { field: "showIf", code: "unknown_field" },
    ]);
    expect(issues({ ...fit, options: ["A", "B"] })).toEqual([
      { field: "options", code: "unknown_field" },
    ]);
    expect(issues({ ...fit, id: "x" })).toEqual([{ field: "id", code: "unknown_field" }]);
  });

  it("refuses text that names the star rating or a stand-in, also behind look-alike letters", () => {
    expect(issues({ ...fit, label: "Star rating" })).toEqual([
      { field: "label", code: "forbidden_signal" },
    ]);
    expect(issues({ ...fit, attributeKey: "quality-rating", label: "Quality" })).toEqual([
      { field: "attributeKey", code: "forbidden_signal" },
    ]);
    expect(issues({ ...skin, options: ["Dry", "Would return"] })).toEqual([
      { field: "options[1]", code: "forbidden_signal" },
    ]);
    expect(issues({ ...fit, highLabel: "Five stаrs" })).toEqual([
      { field: "highLabel", code: "forbidden_signal" },
    ]);
    expect(issues({ ...fit, label: "Quality", lowLabel: "Poor", highLabel: "Excellent" })).toEqual(
      [],
    );
  });

  it("names each broken field with a code", () => {
    expect(issues(null)).toEqual([{ field: "body", code: "invalid_type" }]);
    expect(issues({ attributeKey: "fit", label: "Fit" })).toEqual([
      { field: "kind", code: "required" },
    ]);
    expect(issues({ ...fit, kind: "stars" })).toEqual([{ field: "kind", code: "invalid_type" }]);
    const { label: _label, ...noLabel } = fit;
    expect(issues(noLabel)).toEqual([{ field: "label", code: "required" }]);
    expect(issues({ ...fit, label: "x".repeat(61) })).toEqual([
      { field: "label", code: "too_long" },
    ]);
    expect(issues({ ...fit, label: " " })).toEqual([{ field: "label", code: "too_short" }]);
    expect(issues({ ...fit, attributeKey: "Fit" })).toEqual([
      { field: "attributeKey", code: "invalid_pattern" },
    ]);
    expect(issues({ ...fit, attributeKey: "a".repeat(50) })).toEqual([
      { field: "attributeKey", code: "invalid_pattern" },
    ]);
    expect(created({ ...fit, attributeKey: "9-a_b".padEnd(49, "z") }).attributeKey).toHaveLength(
      49,
    );
    expect(issues({ ...fit, helpText: "Mail me at sam@example.com" })).toEqual([
      { field: "helpText", code: "email_not_allowed" },
    ]);
    expect(issues({ ...fit, required: "yes" })).toEqual([
      { field: "required", code: "invalid_type" },
    ]);
    expect(issues({ ...fit, sortOrder: 10_001 })).toEqual([
      { field: "sortOrder", code: "out_of_range" },
    ]);
    expect(issues({ ...skin, options: ["Dry"] })).toEqual([
      { field: "options", code: "too_few_options" },
    ]);
    expect(issues({ ...skin, options: Array.from({ length: 13 }, (_, i) => `O${i}`) })).toEqual([
      { field: "options", code: "too_many_options" },
    ]);
    expect(issues({ ...skin, options: ["Dry", " dry "] })).toEqual([
      { field: "options[1]", code: "duplicate_option" },
    ]);
    expect(issues({ ...skin, options: ["Dry", "x".repeat(41)] })).toEqual([
      { field: "options[1]", code: "too_long" },
    ]);
    expect(issues({ ...uses, maxSelections: 4 })).toEqual([
      { field: "maxSelections", code: "out_of_range" },
    ]);
    expect(issues({ ...uses, maxSelections: 0 })).toEqual([
      { field: "maxSelections", code: "out_of_range" },
    ]);
  });

  it("ties product ids to the scope", () => {
    expect(
      created({ ...fit, scope: "products", productIds: ["gid://shopify/Product/1"] }),
    ).toMatchObject({ scope: "products", productIds: ["gid://shopify/Product/1"] });
    expect(issues({ ...fit, productIds: ["p-1"] })).toEqual([
      { field: "productIds", code: "too_many_product_ids" },
    ]);
    expect(issues({ ...fit, scope: "products" })).toEqual([
      { field: "productIds", code: "required" },
    ]);
    expect(issues({ ...fit, scope: "products", productIds: ["p-1", "p-1"] })).toEqual([
      { field: "productIds[1]", code: "duplicate_product_id" },
    ]);
    const tooMany = Array.from({ length: 501 }, (_, i) => `p-${i}`);
    expect(issues({ ...fit, scope: "products", productIds: tooMany })).toEqual([
      { field: "productIds", code: "too_many_product_ids" },
    ]);
    expect(issues({ ...fit, scope: "products", productIds: ["x".repeat(513)] })).toEqual([
      { field: "productIds[0]", code: "too_long" },
    ]);
  });
});

describe("questions for purchased variants", () => {
  const target = { ...fit, scope: "variants", variantProductId: "boots", variantIds: ["S", "M"] };
  it("requires an exact product and known variant, including after an edit", () => {
    const q = created(target);
    expect(isApplicable(q, "boots", "M")).toBe(true);
    expect(isApplicable(q, "boots", "m")).toBe(false);
    expect(isApplicable(q, "boots")).toBe(false);
    expect(isApplicable(q, "gloves", "M")).toBe(false);
    expect(isApplicable(q, null, "M")).toBe(false);
    expect(parseCustomQuestionPatch(q, { label: "Width" })).toMatchObject({
      ok: true,
      value: { variantProductId: "boots", variantIds: ["S", "M"] },
    });
    expect(parseCustomQuestionPatch(q, { scope: "store" })).toEqual({
      ok: true,
      value: created(fit),
    });
  });

  it("refuses empty, unsafe, repeated, oversized or mixed targets", () => {
    for (const patch of [
      { variantProductId: "" },
      { variantProductId: "x y" },
      { variantIds: [] },
      { variantIds: null },
      { variantIds: ["a", 2] },
      { variantIds: ["X", "X"] },
      { variantIds: ["x".repeat(129)] },
      { variantIds: Array.from({ length: 501 }, (_, i) => String(i)) },
      { productIds: ["boots"] },
      { scope: "store" },
      { scope: "products", productIds: ["boots"] },
    ])
      expect(issues({ ...target, ...patch }).length).toBeGreaterThan(0);
  });
});

describe("parseCustomQuestionPatch", () => {
  const stored = created({ ...uses, scope: "products", productIds: ["p-1"] });

  it("applies a subset of the mutable fields and validates the result", () => {
    const patched = parseCustomQuestionPatch(stored, { label: "Use", enabled: false });
    expect(patched).toEqual({ ok: true, value: { ...stored, label: "Use", enabled: false } });
    expect(parseCustomQuestionPatch(stored, { scope: "store" })).toMatchObject({
      ok: true,
      value: { scope: "store", productIds: [] },
    });
    expect(parseCustomQuestionPatch(stored, { options: ["Work"] })).toEqual({
      ok: false,
      error: [{ field: "options", code: "too_few_options" }],
    });
    expect(parseCustomQuestionPatch(stored, { options: ["Work", "Gym"] })).toEqual({
      ok: false,
      error: [{ field: "maxSelections", code: "out_of_range" }],
    });
  });

  it("refuses the immutable fields and another kind's fields", () => {
    expect(
      parseCustomQuestionPatch(stored, {
        kind: "single_choice",
        attributeKey: "other",
        id: "x",
        lowLabel: "Small",
        minRating: 3,
      }),
    ).toEqual({
      ok: false,
      error: [
        { field: "kind", code: "immutable_field" },
        { field: "attributeKey", code: "immutable_field" },
        { field: "id", code: "immutable_field" },
        { field: "lowLabel", code: "unknown_field" },
        { field: "minRating", code: "unknown_field" },
      ],
    });
    expect(parseCustomQuestionPatch(stored, { label: "Rating" })).toEqual({
      ok: false,
      error: [{ field: "label", code: "forbidden_signal" }],
    });
  });
});

describe("parseAnswers", () => {
  const scale = created(fit);
  const single = created({ ...skin, required: true });
  const multi = created({ ...uses, maxSelections: 2 });
  const asked = [scale, single, multi];

  it("stores the label, the scale text and canonical options", () => {
    const parsed = parseAnswers(
      asked,
      { fit: 2, "skin-type": " oily ", used_for: ["gym", "Work"] },
      0,
    );
    expect(parsed).toEqual({
      ok: true,
      value: [
        {
          attributeKey: "fit",
          attributeLabel: "Fit",
          valueText: "Runs Small – True to Size",
          numericScale: 2,
        },
        { attributeKey: "skin-type", attributeLabel: "Skin type", valueText: "Oily" },
        { attributeKey: "used_for", attributeLabel: "Used for", valueText: '["Work","Gym"]' },
      ],
    });
    const texts = [1, 2, 3, 4, 5].map((n) => {
      const one = parseAnswers([scale], { fit: n }, 0);
      return one.ok ? one.value[0]?.valueText : undefined;
    });
    expect(texts).toEqual([
      "Runs Small",
      "Runs Small – True to Size",
      "True to Size",
      "True to Size – Runs Large",
      "Runs Large",
    ]);
  });

  it("names every bad answer", () => {
    expect(
      parseAnswers(asked, { fit: 6, size: "M", used_for: ["Gym", "Travel", "Work"] }, 0),
    ).toEqual({
      ok: false,
      error: [
        { attributeKey: "size", code: "unknown_attribute_key" },
        { attributeKey: "fit", code: "scale_out_of_range" },
        { attributeKey: "skin-type", code: "required_answer_missing" },
        { attributeKey: "used_for", code: "too_many_selections" },
      ],
    });
    const one = (answers: Record<string, unknown>) => {
      const parsed = parseAnswers(asked, { "skin-type": "Dry", ...answers }, 0);
      return parsed.ok ? [] : parsed.error;
    };
    expect(one({ fit: "3" })).toEqual([{ attributeKey: "fit", code: "invalid_value_type" }]);
    expect(one({ fit: 2.5 })).toEqual([{ attributeKey: "fit", code: "scale_out_of_range" }]);
    expect(one({ "skin-type": "Normal" })).toEqual([
      { attributeKey: "skin-type", code: "invalid_option" },
    ]);
    expect(one({ used_for: ["Gym", "gym"] })).toEqual([
      { attributeKey: "used_for", code: "duplicate_selection" },
    ]);
    expect(one({ used_for: [] })).toEqual([
      { attributeKey: "used_for", code: "invalid_value_type" },
    ]);
    expect(one({ used_for: "Gym" })).toEqual([
      { attributeKey: "used_for", code: "invalid_value_type" },
    ]);
  });

  it("stores only rows the admin attribute rule takes back unchanged, at every limit", () => {
    // Quotes and backslashes double in JSON, so this multi_choice answer is far past 80 characters.
    const options = ["a", "b", "c", "d", "e"].map((letter) => longest(`${letter}"\\`, 40));
    const definitions = [
      created({
        ...fit,
        attributeKey: longest("9-", 49),
        label: longest("Fit ", 60),
        lowLabel: longest("Low ", 36),
        midLabel: longest("Mid ", 36),
        highLabel: longest("High ", 36),
      }),
      created({ ...uses, attributeKey: "picks", options, maxSelections: 5 }),
      created({ ...uses, attributeKey: "contact-ish", options: ["a@b", "c.com"] }),
      created({ ...skin, options: [longest("Dry ", 40), "Oily"] }),
    ];
    for (const scaleAnswer of [1, 2, 3, 4, 5]) {
      const parsed = parseAnswers(
        definitions,
        {
          [longest("9-", 49)]: scaleAnswer,
          picks: options,
          "contact-ish": ["a@b", "c.com"],
          "skin-type": longest("Dry ", 40),
        },
        0,
      );
      if (!parsed.ok) throw new Error(JSON.stringify(parsed.error));
      expect(parsed.value.find((stored) => stored.attributeKey === "picks")?.valueText.length).toBe(
        2 + 5 * 44 + 4,
      );
      expect(validateReviewAttributes(parsed.value)).toEqual(parsed.value);
    }
  });

  it("admits no more than custom questions can store", () => {
    expect(() =>
      validateReviewAttributes(row(list(...["a", "b", "c", "d", "e"].map(twenty)))),
    ).not.toThrow();
    for (const valueText of [
      "x".repeat(81),
      list(...["a", "b", "c", "d", "e", "f"].map(twenty)),
      list(twenty("a"), twenty("b"), twenty("c"), "d".repeat(41)),
      list(twenty("a"), twenty("b"), twenty("c"), twenty("a"), twenty("e")),
      ` ${list(...["a", "b", "c", "d", "e"].map(twenty))}`,
      JSON.stringify(["a", "b", "c", "d", "e"].map(twenty), null, 1),
      list(twenty("a"), twenty("b"), twenty("c"), "write to me at sam@example.com"),
    ]) {
      expect(() => validateReviewAttributes(row(valueText))).toThrow(ReviewError);
    }
    for (const key of ["Fit", "-fit", "_fit", "fit.size", "f".repeat(50)]) {
      expect(() => validateReviewAttributes(row("Small", key))).toThrow(ReviewError);
    }
    expect(validateReviewAttributes(row("Small", "9-fit_rating"))).toEqual(
      row("Small", "9-fit_rating"),
    );
  });

  it("keeps the review at 10 rows, counting the rows a submit leaves alone", () => {
    expect(parseAnswers(asked, { "skin-type": "Dry" }, 9).ok).toBe(true);
    expect(parseAnswers(asked, { "skin-type": "Dry", fit: 3 }, 9)).toEqual({
      ok: false,
      error: [{ attributeKey: "*", code: "too_many_answers" }],
    });
    const eleven = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`k${i}`, 1]));
    expect(parseAnswers(asked, eleven, 0)).toEqual({
      ok: false,
      error: [{ attributeKey: "*", code: "too_many_answers" }],
    });
  });
});

describe("isApplicable and questionLimitReason", () => {
  it("asks enabled questions on every product or the listed ones", () => {
    const listed = created({ ...fit, scope: "products", productIds: ["p-1"] });
    expect(isApplicable(listed, "p-1")).toBe(true);
    expect(isApplicable(listed, "p-2")).toBe(false);
    expect(isApplicable(created(fit), null)).toBe(true);
    expect(isApplicable(created({ ...fit, enabled: false }), "p-1")).toBe(false);
  });

  it("refuses the 101st question and the 26th enabled one", () => {
    const add = { addsQuestion: true, enablesQuestion: true };
    expect(questionLimitReason({ total: 99, enabled: 24 }, add)).toBeNull();
    expect(questionLimitReason({ total: 100, enabled: 0 }, add)).toBe("too_many_questions");
    expect(questionLimitReason({ total: 30, enabled: 25 }, add)).toBe("too_many_active_questions");
    expect(
      questionLimitReason(
        { total: 30, enabled: 25 },
        { addsQuestion: true, enablesQuestion: false },
      ),
    ).toBeNull();
  });
});

describe("buildAttributeRollups", () => {
  it("builds a histogram, a 2-decimal average and option percentages, zero responses included", () => {
    const scale = created(fit);
    const single = created(skin);
    const multi = created(uses);
    const profile = created({
      kind: "profile_attribute",
      attributeKey: "age",
      label: "Age",
      options: ["18-24", "25-34"],
      displayOnReviewCard: true,
    });
    const rollups = buildAttributeRollups(
      [scale, single, multi, profile],
      [
        { attributeKey: "fit", valueText: "Runs Small", numericScale: 1, count: 1 },
        { attributeKey: "fit", valueText: "True to Size", numericScale: 3, count: 1 },
        { attributeKey: "fit", valueText: "Runs Large", numericScale: 5, count: 1 },
        { attributeKey: "skin-type", valueText: "Dry", numericScale: null, count: 2 },
        { attributeKey: "skin-type", valueText: "Oily", numericScale: null, count: 1 },
        { attributeKey: "skin-type", valueText: "Normal", numericScale: null, count: 4 },
        { attributeKey: "used_for", valueText: '["Work","Gym"]', numericScale: null, count: 2 },
        { attributeKey: "used_for", valueText: '["Gym"]', numericScale: null, count: 1 },
        { attributeKey: "used_for", valueText: '["Hiking"]', numericScale: null, count: 5 },
      ],
    );
    expect(rollups).toEqual([
      {
        attributeKey: "fit",
        label: "Fit",
        kind: "scale_1_5",
        scaleLabels: { low: "Runs Small", mid: "True to Size", high: "Runs Large" },
        totalResponses: 3,
        averageScale: 3,
        scaleHistogram: [1, 0, 1, 0, 1],
      },
      {
        attributeKey: "skin-type",
        label: "Skin type",
        kind: "single_choice",
        options: ["Dry", "Oily", "Combination"],
        totalResponses: 3,
        optionCounts: [
          { option: "Dry", count: 2, percent: 67 },
          { option: "Oily", count: 1, percent: 33 },
          { option: "Combination", count: 0, percent: 0 },
        ],
      },
      {
        attributeKey: "used_for",
        label: "Used for",
        kind: "multi_choice",
        options: ["Work", "Travel", "Gym"],
        totalResponses: 3,
        optionCounts: [
          { option: "Work", count: 2, percent: 67 },
          { option: "Travel", count: 0, percent: 0 },
          { option: "Gym", count: 3, percent: 100 },
        ],
      },
      {
        attributeKey: "age",
        label: "Age",
        kind: "profile_attribute",
        options: ["18-24", "25-34"],
        totalResponses: 0,
        optionCounts: [
          { option: "18-24", count: 0, percent: 0 },
          { option: "25-34", count: 0, percent: 0 },
        ],
        displayOnReviewCard: true,
      },
    ]);
    const [uneven] = buildAttributeRollups(
      [scale],
      [
        { attributeKey: "fit", valueText: "Runs Small", numericScale: 1, count: 2 },
        { attributeKey: "fit", valueText: "Runs Large", numericScale: 5, count: 1 },
      ],
    );
    expect(uneven).toMatchObject({ averageScale: 2.33, totalResponses: 3 });
    expect(buildAttributeRollups([scale], [])[0]).toMatchObject({
      totalResponses: 0,
      averageScale: null,
      scaleHistogram: [0, 0, 0, 0, 0],
    });
  });
});
