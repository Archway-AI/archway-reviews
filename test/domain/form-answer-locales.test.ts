// Custom-question messages on the hosted review form, in every form locale: a missing required
// answer, an option the question does not offer, a scale value outside 1-5, and more picks than
// the question's maximum.
import { describe, expect, it } from "vitest";
import {
  FORM_ANSWERS_EN,
  FORM_STRINGS,
  SUPPORTED_LOCALES,
  type Locale,
} from "../../src/domain/locales.ts";

const ERROR_KEYS = [
  "required_answer_missing",
  "invalid_option",
  "scale_out_of_range",
  "too_many_selections",
  "other",
] as const;

describe("hosted form custom-question messages", () => {
  it("has every message in English", () => {
    expect(Object.keys(FORM_ANSWERS_EN.errors).toSorted()).toEqual(ERROR_KEYS.toSorted());
    expect(FORM_STRINGS.en.answers).toBe(FORM_ANSWERS_EN);
  });

  it.each(SUPPORTED_LOCALES.filter((l) => l !== "en"))(
    "%s has its own messages",
    (locale: Locale) => {
      const answers = FORM_STRINGS[locale].answers;
      expect(answers, locale).toBeDefined();
      expect(Object.keys(answers!.errors).toSorted()).toEqual(ERROR_KEYS.toSorted());
      expect(answers!.chooseUpTo).toContain("{count}");
      expect(answers!.chooseUpTo).not.toBe(FORM_ANSWERS_EN.chooseUpTo);
      expect(answers!.summary.trim()).not.toBe("");
      expect(answers!.summary).not.toBe(FORM_ANSWERS_EN.summary);
      for (const key of ERROR_KEYS) {
        const text = answers!.errors[key];
        expect(text.trim(), `${locale} ${key}`).not.toBe("");
        expect(text, `${locale} ${key}`).not.toBe(FORM_ANSWERS_EN.errors[key]);
        expect(text, `${locale} ${key}`).not.toMatch(/[<>{}]/);
      }
      // Each error reads differently, so a shopper can tell them apart.
      expect(new Set(ERROR_KEYS.map((k) => answers!.errors[k])).size).toBe(ERROR_KEYS.length);
    },
  );

  it.each([
    ["es", /[a-záéíóúñ¿¡]/i, "Responde a esta pregunta."],
    ["fr", /[a-zàâçéèêëîïôûù]/i, "Veuillez répondre à cette question."],
    ["de", /[a-zäöüß]/i, "Bitte beantworten Sie diese Frage."],
    ["ja", /[぀-ヿ一-鿿]/, "この質問に回答してください。"],
    ["ar", /[؀-ۿ]/, "يرجى الإجابة عن هذا السؤال."],
  ] as const)("%s writes the messages in its own language", (locale, script, required) => {
    const answers = FORM_STRINGS[locale].answers!;
    expect(answers.errors.required_answer_missing).toBe(required);
    for (const key of ERROR_KEYS) expect(answers.errors[key], key).toMatch(script);
    expect(answers.chooseUpTo).toMatch(script);
  });
});
