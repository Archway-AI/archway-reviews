import { describe, expect, it } from "vitest";
import { DEFAULT_EMAIL_TEMPLATE } from "../../src/domain/email-template.ts";
import {
  EMAIL_STRINGS,
  FORM_STRINGS,
  SUPPORTED_LOCALES,
  formatMessage,
  formatPlural,
} from "../../src/domain/locales.ts";

/** Dotted paths of the messages that carry plural variants instead of one string. */
const PLURAL_PATHS = new Set([
  "starLabel",
  "photosHint",
  "videosHint",
  "client.limitPhotos",
  "client.limitVideos",
]);

/** Every message in a dictionary as `[path, variant strings]`; a plain string has one variant. */
function messages(value: unknown, path = ""): [string, string[]][] {
  if (typeof value === "string") return [[path, [value]]];
  // Time cues vary in number across languages. Validate every term as a variant of one key.
  if (Array.isArray(value) && path === "client.writing.durationTerms") return [[path, value]];
  if (Array.isArray(value)) return value.flatMap((v, i) => messages(v, `${path}[${i}]`));
  if (typeof value !== "object" || value === null) return [[path, []]];
  if (PLURAL_PATHS.has(path)) return [[path, Object.values(value as Record<string, string>)]];
  return Object.entries(value).flatMap(([key, v]) => messages(v, path ? `${path}.${key}` : key));
}

function placeholders(text: string): string {
  return [...new Set(text.match(/\{\{?\w+\}?\}/g) ?? [])].toSorted().join(" ");
}

const NON_ENGLISH = SUPPORTED_LOCALES.filter((l) => l !== "en");

describe.each([
  ["form", FORM_STRINGS],
  ["email", EMAIL_STRINGS],
] as const)("%s dictionary", (_name, dictionary) => {
  const english = new Map(messages(dictionary.en));

  it("has an entry for each of the 18 locales", () => {
    expect(SUPPORTED_LOCALES).toHaveLength(18);
    expect(Object.keys(dictionary).toSorted()).toEqual([...SUPPORTED_LOCALES].toSorted());
  });

  it.each(NON_ENGLISH)(
    "%s has the same messages, all non-empty, with the English placeholders",
    (locale) => {
      const own = new Map(messages(dictionary[locale]));
      expect([...own.keys()]).toEqual([...english.keys()]);
      for (const [path, variants] of own) {
        expect(variants.length, path).toBeGreaterThan(0);
        const expected = placeholders(english.get(path)!.at(-1)!);
        for (const variant of variants) {
          expect(typeof variant, path).toBe("string");
          expect(variant.trim(), path).not.toBe("");
          expect(placeholders(variant), `${locale} ${path}`).toBe(expected);
        }
      }
    },
  );
});

it.each(SUPPORTED_LOCALES)("%s provides distinct, usable time cues", (locale) => {
  const terms = FORM_STRINGS[locale].client.writing.durationTerms;
  expect(terms.length).toBeGreaterThan(0);
  expect(new Set(terms).size).toBe(terms.length);
  for (const term of terms) {
    expect(term.trim()).not.toBe("");
    expect(placeholders(term)).toBe("");
    expect(term.toLocaleLowerCase(locale)).toBe(term);
  }
});

describe("form plural messages", () => {
  it.each(SUPPORTED_LOCALES)("%s always carries an `other` fallback", (locale) => {
    for (const path of PLURAL_PATHS) {
      const message = path
        .split(".")
        .reduce<unknown>(
          (value, key) => (value as Record<string, unknown>)[key],
          FORM_STRINGS[locale],
        ) as { other?: unknown };
      expect(typeof message.other, `${locale} ${path}`).toBe("string");
    }
  });
});

describe("translations", () => {
  it.each(NON_ENGLISH)("%s headings differ from English", (locale) => {
    expect(FORM_STRINGS[locale].heading).not.toBe(FORM_STRINGS.en.heading);
    expect(FORM_STRINGS[locale].submit).not.toBe(FORM_STRINGS.en.submit);
    expect(EMAIL_STRINGS[locale].heading).not.toBe(EMAIL_STRINGS.en.heading);
    expect(EMAIL_STRINGS[locale].subject).not.toBe(EMAIL_STRINGS.en.subject);
  });

  it.each(NON_ENGLISH)("%s rating words are five distinct words", (locale) => {
    const words = FORM_STRINGS[locale].ratingWords;
    expect(words).toHaveLength(5);
    expect(new Set(words).size).toBe(5);
  });

  it("English email defaults equal the stored template defaults", () => {
    const en = EMAIL_STRINGS.en;
    expect(en.subject).toBe(DEFAULT_EMAIL_TEMPLATE.subjectTemplate);
    expect(en.reminderSubject).toBe(DEFAULT_EMAIL_TEMPLATE.reminderSubjectTemplate);
    expect(en.heading).toBe(DEFAULT_EMAIL_TEMPLATE.heading);
    expect(en.intro).toBe(DEFAULT_EMAIL_TEMPLATE.introBody);
    expect(en.cta).toBe(DEFAULT_EMAIL_TEMPLATE.ctaLabel);
  });

  it("keeps the English star words and reward disclosure heading exactly", () => {
    expect(FORM_STRINGS.en.ratingWords).toEqual(["Poor", "Fair", "Okay", "Good", "Excellent"]);
    expect(FORM_STRINGS.en.rewardTitle).toBe("About our thank-you reward");
    expect(EMAIL_STRINGS.en.rewardTitle).toBe("About our thank-you reward");
  });
});

describe("formatMessage and formatPlural", () => {
  it("fills known tokens and leaves unknown ones for a later pass", () => {
    expect(formatMessage("{name} is larger than {size}.", { size: "10 MB" })).toBe(
      "{name} is larger than 10 MB.",
    );
    expect(formatMessage("{count} / {max}", { count: 0, max: 5000 })).toBe("0 / 5000");
  });

  it("picks the CLDR plural variant for the language", () => {
    const en = FORM_STRINGS.en.starLabel;
    expect(formatPlural("en", en, 1, { word: "Poor" })).toBe("1 star, Poor");
    expect(formatPlural("en", en, 3, { word: "Good" })).toBe("3 stars, Good");
    // Arabic has distinct one, two and few forms; each must resolve to a non-empty text.
    const ar = FORM_STRINGS.ar.starLabel;
    const seen = new Set([1, 2, 3, 5].map((n) => formatPlural("ar", ar, n, { word: "x" })));
    expect(seen.size).toBe(4);
    // Polish uses `few` for 2 to 4 and `many` for 5.
    const pl = FORM_STRINGS.pl.photosHint;
    expect(formatPlural("pl", pl, 2, { size: "10 MB" })).not.toBe(
      formatPlural("pl", pl, 5, { size: "10 MB" }),
    );
  });
});
